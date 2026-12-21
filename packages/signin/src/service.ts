import { withTenantContext } from "@crm/db";
import type { Pool, PoolClient } from "pg";

import { Admission } from "./admission.js";
import { recordSignInEvent, type SignInEventMethod } from "./events.js";
import {
  PASSWORD_SCRYPT_DEFAULTS,
  hashPassword,
  passwordHashIsStale,
  passwordProblem,
  spendPasswordWork,
  verifyPassword,
  type PasswordProblem,
  type PasswordScryptParams,
  type PepperRing,
} from "./password.js";
import type { SessionSigningKey } from "./secrets.js";
import {
  ACCESS_TOKEN_SECONDS,
  mintAccessToken,
  mintSecret,
  parseSecret,
  pkceMatches,
  type SignInMethod,
  type TokenResponse,
} from "./tokens.js";
import type { RelyingParty } from "./webauthn.js";

/**
 * The CRM's own sign-in, as operations over the database (docs/ADR-0007).
 *
 * Every operation that reads a person's credential runs in that tenant's RLS context, and the
 * tenant is always known BEFORE any credential is looked at — from the company code, or from
 * the tenant segment of a refresh token or ticket. Nothing here can read across tenants, which
 * is the point of putting the credential tables under the same policy as every other.
 *
 * WHAT THIS GIVES A REP AND NOTHING ELSE: a CRM session. There is no ERP credential anywhere in
 * this package, and nothing here can mint one; the ERP isolation rule (docs/ADR-0002) is that a
 * rep's token arrives at the API and the API holds no way to reach the ERP. A CRM access token
 * is audience `crm-field`, signed by a key only the API holds, and the ERP trusts neither.
 */

export interface LockoutPolicy {
  /** Failures before the account pauses. */
  readonly maxAttempts: number;
  readonly lockMinutes: number;
}

export const DEFAULT_LOCKOUT: LockoutPolicy = { maxAttempts: 5, lockMinutes: 15 };

/** Sent to a rep whose administrator has armed it; see `mailer.ts`. */
export interface ResetMailer {
  sendResetLink(input: {
    readonly to: string;
    readonly displayName: string;
    readonly link: string;
    readonly expiresAt: Date;
  }): Promise<void>;
}

export interface SignInConfig {
  readonly pool: Pool;
  /** The `iss` of the access tokens this deployment mints. */
  readonly issuer: string;
  readonly signingKey: SessionSigningKey;
  readonly pepper: PepperRing;
  readonly scrypt?: PasswordScryptParams;
  readonly lockout?: LockoutPolicy;
  /** Sliding: a device unused this long is signed out. Default 30 days. */
  readonly sessionIdleDays?: number;
  /** Absolute: no session outlives this. Default 90 days. */
  readonly sessionMaxDays?: number;
  /** Passkeys need a relying party; null switches them off for the whole deployment. */
  readonly relyingParty: RelyingParty | null;
  /** The reset-link email. Null (the default) means the flag is off. */
  readonly resetMailer?: ResetMailer | null;
  /** The web app's address, which a reset link opens: `<base>#/reset?ticket=…`. */
  readonly appUrl?: string | null;
  readonly now?: () => Date;
  readonly admission?: Admission;
}

export type RefusalReason =
  | "unknown_account"
  | "wrong_password"
  | "locked"
  | "no_password"
  | "rep_inactive"
  | "method_not_allowed"
  | "unreadable_hash"
  | "tenant_inactive";

export type PasswordSignInResult =
  | { readonly kind: "signed_in"; readonly tokens: TokenResponse }
  | { readonly kind: "password_change_required"; readonly ticket: string; readonly expiresAt: Date }
  | { readonly kind: "refused"; readonly reason: RefusalReason };

export type RefreshResult =
  | { readonly kind: "refreshed"; readonly tokens: TokenResponse }
  | { readonly kind: "invalid" }
  /** The same token twice within the grace window: a second tab racing the first. Nothing is revoked. */
  | { readonly kind: "in_flight" }
  /** A used token presented again after the grace window: the session is revoked. */
  | { readonly kind: "reused" };

export class PasswordRuleError extends Error {
  constructor(readonly problem: PasswordProblem) {
    super(`the new password is not acceptable: ${problem}`);
    this.name = "PasswordRuleError";
  }
}

export class SignInStateError extends Error {
  constructor(
    readonly code:
      | "ticket_invalid"
      | "rep_not_found"
      | "email_taken"
      | "current_password_wrong"
      | "password_not_allowed"
      | "session_not_found",
    message: string,
  ) {
    super(message);
    this.name = "SignInStateError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFRESH_REUSE_GRACE_SECONDS = 10;
const SETUP_TICKET_MINUTES = 15;
const RESET_TICKET_MINUTES = 60;
/**
 * docs/ADR-0016: how many reset links one address may receive an hour, and the least time between
 * two. Three is enough for "I asked, it went to spam, I asked again"; anything past it is not a
 * person trying to sign in.
 */
export const RESET_EMAILS_PER_HOUR = 3;
export const RESET_EMAIL_MIN_GAP_SECONDS = 60;

/** One of a rep's live sessions, as an administrator reads it (docs/ADR-0016). */
export interface LiveSession {
  readonly id: string;
  readonly method: "password" | "passkey" | "sso";
  readonly device_label: string | null;
  readonly authenticated_at: Date;
  readonly created_at: Date;
  readonly last_used_at: Date;
  readonly idle_expires_at: Date;
  readonly expires_at: Date;
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface TenantPolicy {
  readonly allowPassword: boolean;
  readonly allowPasskey: boolean;
  readonly allowSso: boolean;
  readonly ssoIssuer: string | null;
  readonly ssoClientId: string | null;
  readonly ssoClientSecretEnv: string | null;
  readonly ssoScopes: string;
  readonly ssoDisplayName: string | null;
  readonly appRedirectUris: readonly string[];
}

/** What a tenant with no policy row gets: password and passkeys, no SSO. */
export const DEFAULT_POLICY: TenantPolicy = {
  allowPassword: true,
  allowPasskey: true,
  allowSso: false,
  ssoIssuer: null,
  ssoClientId: null,
  ssoClientSecretEnv: null,
  ssoScopes: "openid email profile",
  ssoDisplayName: null,
  appRedirectUris: [],
};

export async function readPolicy(tx: PoolClient, tenantId: string): Promise<TenantPolicy> {
  const { rows } = await tx.query<{
    allow_password: boolean;
    allow_passkey: boolean;
    allow_sso: boolean;
    sso_issuer: string | null;
    sso_client_id: string | null;
    sso_client_secret_env: string | null;
    sso_scopes: string;
    sso_display_name: string | null;
    app_redirect_uris: string[];
  }>(
    `SELECT allow_password, allow_passkey, allow_sso, sso_issuer, sso_client_id, sso_client_secret_env,
            sso_scopes, sso_display_name, app_redirect_uris
       FROM crm.sign_in_policy WHERE tenant_id = $1`,
    [tenantId],
  );
  const r = rows[0];
  if (r === undefined) return DEFAULT_POLICY;
  return {
    allowPassword: r.allow_password,
    allowPasskey: r.allow_passkey,
    allowSso: r.allow_sso,
    ssoIssuer: r.sso_issuer,
    ssoClientId: r.sso_client_id,
    ssoClientSecretEnv: r.sso_client_secret_env,
    ssoScopes: r.sso_scopes,
    ssoDisplayName: r.sso_display_name,
    appRedirectUris: r.app_redirect_uris,
  };
}

export class SignInService {
  readonly admission: Admission;
  private readonly scrypt: PasswordScryptParams;
  private readonly lockout: LockoutPolicy;

  constructor(readonly config: SignInConfig) {
    this.admission = config.admission ?? new Admission();
    this.scrypt = config.scrypt ?? PASSWORD_SCRYPT_DEFAULTS;
    this.lockout = config.lockout ?? DEFAULT_LOCKOUT;
  }

  private now(): Date {
    return this.config.now?.() ?? new Date();
  }

  async inTenant<T>(tenantId: string, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.config.pool.connect();
    try {
      return await withTenantContext(client, tenantId, fn);
    } finally {
      client.release();
    }
  }

  /**
   * One derivation's worth of work, discarded: for a refusal that knows nothing (an unknown
   * company), so it costs what an unknown email does.
   */
  async spendWork(password: string): Promise<void> {
    await this.admission.run(() => spendPasswordWork(password, this.config.pepper, this.scrypt));
  }

  // ---- the company code ----------------------------------------------------------------------

  /**
   * The tenant a sign-in names. A company code, or the tenant's id itself.
   *
   * Read from the registry, which is the one table outside RLS, so this needs no tenant
   * context — which is the whole reason the code lives there. A tenant that is not `active`
   * answers null like an unknown one: a paused or deleted tenant signs nobody in, and saying so
   * differently would tell a stranger which codes exist.
   */
  async resolveCompany(company: string): Promise<string | null> {
    const value = company.trim().toLowerCase();
    if (value === "" || value.length > 64) return null;
    const client = await this.config.pool.connect();
    try {
      const { rows } = await client.query<{ tenant_id: string }>(
        UUID_RE.test(value)
          ? "SELECT tenant_id::text AS tenant_id FROM crm.tenant WHERE tenant_id = $1::uuid AND status = 'active'"
          : "SELECT tenant_id::text AS tenant_id FROM crm.tenant WHERE sign_in_code = $1 AND status = 'active'",
        [value],
      );
      return rows[0]?.tenant_id ?? null;
    } finally {
      client.release();
    }
  }

  // ---- sessions ------------------------------------------------------------------------------

  /** A new session, its first refresh token and an access token — inside the caller's transaction. */
  async openSession(
    tx: PoolClient,
    input: {
      readonly tenantId: string;
      readonly repProfileId: string;
      readonly subject: string;
      readonly method: SignInMethod;
      readonly deviceLabel?: string | null;
    },
  ): Promise<TokenResponse> {
    const now = this.now();
    const idleDays = this.config.sessionIdleDays ?? 30;
    const maxDays = this.config.sessionMaxDays ?? 90;
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.rep_session
         (tenant_id, rep_profile_id, method, authenticated_at, created_at, last_used_at, idle_expires_at, expires_at, device_label)
       VALUES ($1, $2, $3, $4, $4, $4, $4::timestamptz + make_interval(days => $5), $4::timestamptz + make_interval(days => $6), $7)
       RETURNING id::text AS id`,
      [input.tenantId, input.repProfileId, input.method, now, idleDays, maxDays, input.deviceLabel ?? null],
    );
    const sessionId = rows[0]!.id;
    const refresh = mintSecret("crt", input.tenantId);
    await tx.query(
      `INSERT INTO crm.rep_refresh_token (tenant_id, session_id, token_hash, issued_at) VALUES ($1, $2, $3, $4)`,
      [input.tenantId, sessionId, refresh.hash, now],
    );
    return {
      access_token: mintAccessToken(this.config.signingKey, {
        issuer: this.config.issuer,
        tenantId: input.tenantId,
        subject: input.subject,
        repProfileId: input.repProfileId,
        sessionId,
        method: input.method,
        authenticatedAt: now,
        now,
      }),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: refresh.value,
      tenant: input.tenantId,
      rep_profile_id: input.repProfileId,
      session_id: sessionId,
    };
  }

  /**
   * A rep's sessions that can still be used, newest first, for an administrator to read one by one
   * (docs/ADR-0016). Never a token: the id, the method, the device label and the times.
   */
  async listLiveSessions(tx: PoolClient, tenantId: string, repProfileId: string): Promise<readonly LiveSession[]> {
    const { rows } = await tx.query<LiveSession>(
      `SELECT id::text AS id, method, device_label, authenticated_at, created_at, last_used_at,
              idle_expires_at, expires_at
         FROM crm.rep_session
        WHERE tenant_id = $1 AND rep_profile_id = $2 AND revoked_at IS NULL
          AND expires_at > $3 AND idle_expires_at > $3
        ORDER BY last_used_at DESC, id`,
      [tenantId, repProfileId, this.now()],
    );
    return rows;
  }

  /**
   * Revokes ONE session of a rep (docs/ADR-0016): the lost phone, without signing the rep out of
   * the laptop they are using to report it. Answers false when the session is not this rep's, or is
   * already over — so an id from another rep or another tenant revokes nothing.
   */
  async revokeSession(tx: PoolClient, tenantId: string, repProfileId: string, sessionId: string): Promise<boolean> {
    const { rowCount } = await tx.query(
      `UPDATE crm.rep_session SET revoked_at = $4, revoked_reason = 'admin_revoked'
        WHERE tenant_id = $1 AND rep_profile_id = $2 AND id = $3 AND revoked_at IS NULL`,
      [tenantId, repProfileId, sessionId, this.now()],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Revokes every live session of a rep, optionally sparing one (the one asking). */
  async revokeSessions(
    tx: PoolClient,
    tenantId: string,
    repProfileId: string,
    reason: "password_changed" | "password_reset" | "rep_disabled" | "admin_revoked",
    except: string | null = null,
  ): Promise<number> {
    const { rowCount } = await tx.query(
      `UPDATE crm.rep_session SET revoked_at = $4, revoked_reason = $3
        WHERE tenant_id = $1 AND rep_profile_id = $2 AND revoked_at IS NULL
          AND ($5::uuid IS NULL OR id <> $5::uuid)`,
      [tenantId, repProfileId, reason, this.now(), except],
    );
    return rowCount ?? 0;
  }

  async signOut(tenantId: string, sessionId: string, repProfileId: string): Promise<void> {
    await this.inTenant(tenantId, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE crm.rep_session SET revoked_at = $4, revoked_reason = 'sign_out'
          WHERE tenant_id = $1 AND id = $2 AND rep_profile_id = $3 AND revoked_at IS NULL`,
        [tenantId, sessionId, repProfileId, this.now()],
      );
      if ((rowCount ?? 0) > 0) {
        await recordSignInEvent(tx, { tenantId, repProfileId, method: "refresh", outcome: "signed_out" });
      }
    });
  }

  /**
   * Rotates a refresh token (OAuth 2.0 Security BCP §4.14.2).
   *
   * Every token is single-use. Presenting one that was already used is the theft signal — a
   * copy is being used alongside the original — and revokes the whole session, so the thief and
   * the rep are both signed out and the rep signs in again. The one exception is a reuse within
   * ten seconds of the first use, which is a second tab or a retried request racing the first:
   * it is answered `in_flight` and revokes nothing, and it NEVER yields tokens, so the window
   * buys an attacker nothing. The row lock is what makes "first use" well defined.
   */
  async refresh(refreshToken: string): Promise<RefreshResult> {
    const parsed = parseSecret("crt", refreshToken);
    if (parsed === null) return { kind: "invalid" };
    const now = this.now();
    return this.inTenant(parsed.tenantId, async (tx) => {
      const { rows } = await tx.query<{
        token_id: string;
        used_at: Date | null;
        session_id: string;
        rep_profile_id: string;
        revoked_at: Date | null;
        idle_expires_at: Date;
        expires_at: Date;
        method: SignInMethod;
        authenticated_at: Date;
        rep_status: string;
        subject: string;
        tenant_status: string | null;
      }>(
        `SELECT t.id::text AS token_id, t.used_at, s.id::text AS session_id, s.rep_profile_id::text AS rep_profile_id,
                s.revoked_at, s.idle_expires_at, s.expires_at, s.method, s.authenticated_at,
                r.status AS rep_status, r.subject, g.status AS tenant_status
           FROM crm.rep_refresh_token t
           JOIN crm.rep_session s ON s.tenant_id = t.tenant_id AND s.id = t.session_id
           JOIN crm.rep_profile r ON r.tenant_id = s.tenant_id AND r.id = s.rep_profile_id
           LEFT JOIN crm.tenant g ON g.tenant_id = t.tenant_id
          WHERE t.tenant_id = $1 AND t.token_hash = $2
          FOR UPDATE OF t, s`,
        [parsed.tenantId, parsed.hash],
      );
      const row = rows[0];
      if (row === undefined) return { kind: "invalid" };

      if (row.used_at !== null) {
        if (row.revoked_at === null && now.getTime() - row.used_at.getTime() <= REFRESH_REUSE_GRACE_SECONDS * 1000) {
          return { kind: "in_flight" };
        }
        if (row.revoked_at === null) {
          await tx.query(
            `UPDATE crm.rep_session SET revoked_at = $3, revoked_reason = 'refresh_token_reused' WHERE tenant_id = $1 AND id = $2`,
            [parsed.tenantId, row.session_id, now],
          );
          await recordSignInEvent(tx, {
            tenantId: parsed.tenantId,
            repProfileId: row.rep_profile_id,
            method: "refresh",
            outcome: "refresh_reused",
            reason: "session_revoked",
          });
        }
        return { kind: "reused" };
      }
      if (
        row.revoked_at !== null ||
        row.idle_expires_at <= now ||
        row.expires_at <= now ||
        row.rep_status !== "active" ||
        (row.tenant_status !== null && row.tenant_status !== "active")
      ) {
        return { kind: "invalid" };
      }

      await tx.query(`UPDATE crm.rep_refresh_token SET used_at = $3 WHERE tenant_id = $1 AND id = $2`, [
        parsed.tenantId,
        row.token_id,
        now,
      ]);
      const next = mintSecret("crt", parsed.tenantId);
      await tx.query(
        `INSERT INTO crm.rep_refresh_token (tenant_id, session_id, token_hash, issued_at) VALUES ($1, $2, $3, $4)`,
        [parsed.tenantId, row.session_id, next.hash, now],
      );
      await tx.query(
        `UPDATE crm.rep_session
            SET last_used_at = $3,
                idle_expires_at = LEAST(expires_at, $3::timestamptz + make_interval(days => $4))
          WHERE tenant_id = $1 AND id = $2`,
        [parsed.tenantId, row.session_id, now, this.config.sessionIdleDays ?? 30],
      );
      return {
        kind: "refreshed",
        tokens: {
          access_token: mintAccessToken(this.config.signingKey, {
            issuer: this.config.issuer,
            tenantId: parsed.tenantId,
            subject: row.subject,
            repProfileId: row.rep_profile_id,
            sessionId: row.session_id,
            method: row.method,
            // A refresh is not a sign-in: the session keeps the moment the person last proved who
            // they are, so "signed in recently" cannot be manufactured by refreshing.
            authenticatedAt: row.authenticated_at,
            now,
          }),
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_SECONDS,
          refresh_token: next.value,
          tenant: parsed.tenantId,
          rep_profile_id: row.rep_profile_id,
          session_id: row.session_id,
        },
      };
    });
  }

  // ---- passwords -----------------------------------------------------------------------------

  /**
   * Email and password.
   *
   * The lockout is RESERVED before the password is checked: one conditional `UPDATE` adds the
   * attempt, and only an account that is not paused gets a row back. CrossEngin measured the
   * naive order (verify, then count) letting fifty parallel guesses through a limit of five,
   * because every one of them read the counter before any of them wrote it (ADR-0427). A good
   * password then takes the attempt back.
   *
   * EVERY refusal is the same answer to the caller — `refused`, which the route turns into one
   * sentence — and EVERY path spends one password derivation, so neither the body nor the time
   * says whether the email exists, whether the account is paused, or whether it has a password.
   * The reason is kept for the activity log, which only an administrator reads.
   */
  async passwordSignIn(input: {
    readonly tenantId: string;
    readonly email: string;
    readonly password: string;
    readonly deviceLabel?: string | null;
  }): Promise<PasswordSignInResult> {
    const { tenantId, password } = input;
    const email = normaliseEmail(input.email);
    const now = this.now();

    const reserved = await this.inTenant(tenantId, async (tx) => {
      const policy = await readPolicy(tx, tenantId);
      const { rows } = await tx.query<{
        rep_profile_id: string;
        password_hash: string | null;
        must_change_password: boolean;
        rep_status: string;
        subject: string;
        failed_attempts: number;
      }>(
        `UPDATE crm.rep_login l
            SET failed_attempts = CASE WHEN l.locked_until IS NOT NULL AND l.locked_until <= $3
                                       THEN 1 ELSE l.failed_attempts + 1 END,
                locked_until = CASE
                  WHEN (CASE WHEN l.locked_until IS NOT NULL AND l.locked_until <= $3 THEN 1 ELSE l.failed_attempts + 1 END) >= $4
                  THEN $3::timestamptz + make_interval(mins => $5)
                  WHEN l.locked_until IS NOT NULL AND l.locked_until <= $3 THEN NULL
                  ELSE l.locked_until END
           FROM crm.rep_profile r
          WHERE l.tenant_id = $1 AND l.email = $2
            AND r.tenant_id = l.tenant_id AND r.id = l.rep_profile_id
            AND (l.locked_until IS NULL OR l.locked_until <= $3)
          RETURNING l.rep_profile_id::text AS rep_profile_id, l.password_hash, l.must_change_password,
                    r.status AS rep_status, r.subject, l.failed_attempts`,
        [tenantId, email, now, this.lockout.maxAttempts, this.lockout.lockMinutes],
      );
      const row = rows[0];
      if (row !== undefined) return { policy, row, lockedRep: null as string | null };
      const { rows: locked } = await tx.query<{ rep_profile_id: string }>(
        `SELECT rep_profile_id::text AS rep_profile_id FROM crm.rep_login WHERE tenant_id = $1 AND email = $2`,
        [tenantId, email],
      );
      return { policy, row: null, lockedRep: locked[0]?.rep_profile_id ?? null };
    });

    const refuse = async (repProfileId: string | null, reason: RefusalReason, outcome: "failed" | "locked" | "refused"): Promise<PasswordSignInResult> => {
      await this.inTenant(tenantId, (tx) =>
        recordSignInEvent(tx, { tenantId, repProfileId, method: "password", outcome, reason }),
      );
      return { kind: "refused", reason };
    };

    if (reserved.row === null) {
      await this.admission.run(() => spendPasswordWork(password, this.config.pepper, this.scrypt));
      return reserved.lockedRep === null
        ? refuse(null, "unknown_account", "failed")
        : refuse(reserved.lockedRep, "locked", "locked");
    }
    const row = reserved.row;
    if (!reserved.policy.allowPassword || row.password_hash === null || row.rep_status !== "active") {
      await this.admission.run(() => spendPasswordWork(password, this.config.pepper, this.scrypt));
      const reason: RefusalReason = !reserved.policy.allowPassword
        ? "method_not_allowed"
        : row.password_hash === null
          ? "no_password"
          : "rep_inactive";
      return refuse(row.rep_profile_id, reason, "refused");
    }

    const hash = row.password_hash;
    const outcome = await this.admission.run(() => verifyPassword(password, hash, this.config.pepper));
    if (outcome === "unreadable_hash") {
      // Not the rep's fault and not a guess: the attempt is given back, so a corrupt row
      // cannot lock somebody out of an account whose password they typed correctly.
      await this.inTenant(tenantId, (tx) =>
        tx.query(`UPDATE crm.rep_login SET failed_attempts = GREATEST(failed_attempts - 1, 0) WHERE tenant_id = $1 AND rep_profile_id = $2`, [
          tenantId,
          row.rep_profile_id,
        ]),
      );
      return refuse(row.rep_profile_id, "unreadable_hash", "refused");
    }
    if (outcome === "mismatched") {
      return refuse(row.rep_profile_id, "wrong_password", row.failed_attempts >= this.lockout.maxAttempts ? "locked" : "failed");
    }

    const rehash = passwordHashIsStale(hash, this.config.pepper, this.scrypt)
      ? await this.admission.run(() => hashPassword(password, this.config.pepper, this.scrypt))
      : null;

    return this.inTenant(tenantId, async (tx) => {
      await tx.query(
        `UPDATE crm.rep_login
            SET failed_attempts = 0, locked_until = NULL, updated_at = now(),
                password_hash = COALESCE($3, password_hash)
          WHERE tenant_id = $1 AND rep_profile_id = $2`,
        [tenantId, row.rep_profile_id, rehash],
      );
      if (row.must_change_password) {
        const ticket = await this.mintTicket(tx, tenantId, row.rep_profile_id, "password_setup", SETUP_TICKET_MINUTES);
        await recordSignInEvent(tx, { tenantId, repProfileId: row.rep_profile_id, method: "password", outcome: "password_change_required" });
        return { kind: "password_change_required", ticket: ticket.value, expiresAt: ticket.expiresAt };
      }
      const tokens = await this.openSession(tx, {
        tenantId,
        repProfileId: row.rep_profile_id,
        subject: row.subject,
        method: "password",
        deviceLabel: input.deviceLabel ?? null,
      });
      await recordSignInEvent(tx, { tenantId, repProfileId: row.rep_profile_id, method: "password", outcome: "signed_in" });
      return { kind: "signed_in", tokens };
    });
  }

  private async mintTicket(
    tx: PoolClient,
    tenantId: string,
    repProfileId: string,
    purpose: "password_setup" | "password_reset",
    minutes: number,
  ): Promise<{ readonly value: string; readonly expiresAt: Date }> {
    const secret = mintSecret("cst", tenantId);
    const now = this.now();
    const expiresAt = new Date(now.getTime() + minutes * 60_000);
    // One live ticket per rep and purpose: an older one is spent the moment a newer one exists,
    // so a reset link in an old email stops working when a new one is asked for.
    await tx.query(
      `UPDATE crm.sign_in_ticket SET consumed_at = $4
        WHERE tenant_id = $1 AND rep_profile_id = $2 AND purpose = $3 AND consumed_at IS NULL`,
      [tenantId, repProfileId, purpose, now],
    );
    await tx.query(
      `INSERT INTO crm.sign_in_ticket (tenant_id, purpose, secret_hash, rep_profile_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenantId, purpose, secret.hash, repProfileId, now, expiresAt],
    );
    return { value: secret.value, expiresAt };
  }

  /**
   * Sets the password a ticket allows: the first one after an administrator's temporary
   * password, or a reset from an emailed link. Both end the same way — every other session of
   * the rep is revoked (the temporary password was known to somebody else; a reset is what a
   * rep does when they think theirs is) and a fresh one is opened on this device.
   */
  async setPasswordWithTicket(input: {
    readonly ticket: string;
    readonly newPassword: string;
    readonly deviceLabel?: string | null;
  }): Promise<TokenResponse> {
    const parsed = parseSecret("cst", input.ticket);
    if (parsed === null) throw new SignInStateError("ticket_invalid", "that link or setup step is no longer valid");
    const tenantId = parsed.tenantId;
    const now = this.now();

    const ticket = await this.inTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{ id: string; rep_profile_id: string; purpose: string; email: string }>(
        `SELECT t.id::text AS id, t.rep_profile_id::text AS rep_profile_id, t.purpose, l.email
           FROM crm.sign_in_ticket t
           JOIN crm.rep_login l ON l.tenant_id = t.tenant_id AND l.rep_profile_id = t.rep_profile_id
           JOIN crm.rep_profile r ON r.tenant_id = t.tenant_id AND r.id = t.rep_profile_id
          WHERE t.tenant_id = $1 AND t.secret_hash = $2 AND t.purpose IN ('password_setup', 'password_reset')
            AND t.consumed_at IS NULL AND t.expires_at > $3 AND r.status = 'active'`,
        [tenantId, parsed.hash, now],
      );
      return rows[0] ?? null;
    });
    if (ticket === null) throw new SignInStateError("ticket_invalid", "that link or setup step is no longer valid");

    const problem = passwordProblem(input.newPassword, { email: ticket.email });
    if (problem !== null) throw new PasswordRuleError(problem);
    const hash = await this.admission.run(() => hashPassword(input.newPassword, this.config.pepper, this.scrypt));

    return this.inTenant(tenantId, async (tx) => {
      // Consumed with a predicate on its own state, so two submissions of one ticket cannot both
      // set a password: the second finds it spent.
      const { rowCount } = await tx.query(
        `UPDATE crm.sign_in_ticket SET consumed_at = $3 WHERE tenant_id = $1 AND id = $2 AND consumed_at IS NULL`,
        [tenantId, ticket.id, now],
      );
      if ((rowCount ?? 0) === 0) throw new SignInStateError("ticket_invalid", "that link or setup step is no longer valid");
      const policy = await readPolicy(tx, tenantId);
      if (!policy.allowPassword) throw new SignInStateError("password_not_allowed", "this company does not sign in with passwords");
      await tx.query(
        `UPDATE crm.rep_login
            SET password_hash = $3, password_set_at = $4, must_change_password = false,
                failed_attempts = 0, locked_until = NULL, updated_at = $4
          WHERE tenant_id = $1 AND rep_profile_id = $2`,
        [tenantId, ticket.rep_profile_id, hash, now],
      );
      await this.revokeSessions(tx, tenantId, ticket.rep_profile_id, "password_reset");
      await recordSignInEvent(tx, {
        tenantId,
        repProfileId: ticket.rep_profile_id,
        method: "password",
        outcome: "password_changed",
        reason: ticket.purpose === "password_reset" ? "reset_link" : "first_password",
      });
      const { rows } = await tx.query<{ subject: string }>(`SELECT subject FROM crm.rep_profile WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        ticket.rep_profile_id,
      ]);
      const tokens = await this.openSession(tx, {
        tenantId,
        repProfileId: ticket.rep_profile_id,
        subject: rows[0]!.subject,
        method: "password",
        deviceLabel: input.deviceLabel ?? null,
      });
      await recordSignInEvent(tx, { tenantId, repProfileId: ticket.rep_profile_id, method: "password", outcome: "signed_in" });
      return tokens;
    });
  }

  /**
   * A signed-in rep changes their own password. The current one is checked under the same
   * lockout as a sign-in, because a held session must not become an unlimited guessing oracle
   * for the password (CrossEngin ADR-0364's addendum found exactly that door). Every other
   * session is revoked; the one asking stays signed in.
   */
  async changePassword(input: {
    readonly tenantId: string;
    readonly repProfileId: string;
    readonly sessionId: string | null;
    readonly currentPassword: string;
    readonly newPassword: string;
  }): Promise<{ readonly revokedSessions: number }> {
    const { tenantId, repProfileId } = input;
    const now = this.now();
    const reserved = await this.inTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{ password_hash: string | null; email: string }>(
        `UPDATE crm.rep_login l
            SET failed_attempts = l.failed_attempts + 1,
                locked_until = CASE WHEN l.failed_attempts + 1 >= $4 THEN $3::timestamptz + make_interval(mins => $5) ELSE l.locked_until END
          WHERE l.tenant_id = $1 AND l.rep_profile_id = $2 AND (l.locked_until IS NULL OR l.locked_until <= $3)
          RETURNING l.password_hash, l.email`,
        [tenantId, repProfileId, now, this.lockout.maxAttempts, this.lockout.lockMinutes],
      );
      return { row: rows[0] ?? null, policy: await readPolicy(tx, tenantId) };
    });
    if (reserved.row === null || reserved.row.password_hash === null) {
      await this.admission.run(() => spendPasswordWork(input.currentPassword, this.config.pepper, this.scrypt));
      throw new SignInStateError("current_password_wrong", "the current password is not correct, or changing it is paused for a while");
    }
    if (!reserved.policy.allowPassword) throw new SignInStateError("password_not_allowed", "this company does not sign in with passwords");
    const currentHash = reserved.row.password_hash;
    const outcome = await this.admission.run(() => verifyPassword(input.currentPassword, currentHash, this.config.pepper));
    if (outcome !== "matched") {
      await this.inTenant(tenantId, (tx) =>
        recordSignInEvent(tx, { tenantId, repProfileId, method: "password", outcome: "failed", reason: "change_wrong_current" }),
      );
      throw new SignInStateError("current_password_wrong", "the current password is not correct, or changing it is paused for a while");
    }
    const problem = passwordProblem(input.newPassword, { email: reserved.row.email, current: input.currentPassword });
    if (problem !== null) {
      await this.inTenant(tenantId, (tx) =>
        tx.query(`UPDATE crm.rep_login SET failed_attempts = 0, locked_until = NULL WHERE tenant_id = $1 AND rep_profile_id = $2`, [tenantId, repProfileId]),
      );
      throw new PasswordRuleError(problem);
    }
    const hash = await this.admission.run(() => hashPassword(input.newPassword, this.config.pepper, this.scrypt));
    return this.inTenant(tenantId, async (tx) => {
      await tx.query(
        `UPDATE crm.rep_login
            SET password_hash = $3, password_set_at = $4, must_change_password = false,
                failed_attempts = 0, locked_until = NULL, updated_at = $4
          WHERE tenant_id = $1 AND rep_profile_id = $2`,
        [tenantId, repProfileId, hash, now],
      );
      const revokedSessions = await this.revokeSessions(tx, tenantId, repProfileId, "password_changed", input.sessionId);
      await recordSignInEvent(tx, { tenantId, repProfileId, method: "password", outcome: "password_changed", reason: "self_service" });
      return { revokedSessions };
    });
  }

  /**
   * "Forgot password", behind the flag. Answers nothing about whether anything happened — the
   * route always says "if the account exists and has an email address, a link is on its way" —
   * and sends the mail AFTER the transaction, without waiting, so the response time does not
   * depend on whether a message went out.
   */
  async requestReset(input: { readonly tenantId: string; readonly email: string }): Promise<void> {
    const mailer = this.config.resetMailer ?? null;
    const appUrl = this.config.appUrl ?? null;
    if (mailer === null || appUrl === null) return;
    const { tenantId } = input;
    const email = normaliseEmail(input.email);
    const outgoing = await this.inTenant(tenantId, async (tx) => {
      const policy = await readPolicy(tx, tenantId);
      if (!policy.allowPassword) return null;
      // The destination is the rep's notify address (0065): set deliberately by an administrator
      // and attributed. Never the address that was typed — that would let anybody send a reset
      // link for an account to a mailbox of their choosing.
      const { rows } = await tx.query<{ rep_profile_id: string; display_name: string; address: string | null }>(
        `SELECT l.rep_profile_id::text AS rep_profile_id, r.display_name, a.address
           FROM crm.rep_login l
           JOIN crm.rep_profile r ON r.tenant_id = l.tenant_id AND r.id = l.rep_profile_id
           LEFT JOIN crm.rep_notify_address a ON a.tenant_id = l.tenant_id AND a.rep_profile_id = l.rep_profile_id
          WHERE l.tenant_id = $1 AND l.email = $2 AND r.status = 'active'`,
        [tenantId, email],
      );
      const row = rows[0];
      if (row === undefined || row.address === null) return null;
      // docs/ADR-0016: at most RESET_EMAILS_PER_HOUR links per address an hour, and none within
      // RESET_EMAIL_MIN_GAP_SECONDS of the last. The route still answers 202 either way, so this
      // reveals nothing a caller could not already learn; what it stops is somebody filling a
      // rep's personal inbox with reset links from the public route. Counted from the activity
      // log on the DATABASE clock, which is the clock `crm.sign_in_event.at` is written with.
      const { rows: recent } = await tx.query<{ hour: string; gap: string }>(
        `SELECT count(*)::text AS hour,
                count(*) FILTER (WHERE at > clock_timestamp() - make_interval(secs => $3))::text AS gap
           FROM crm.sign_in_event
          WHERE tenant_id = $1 AND rep_profile_id = $2 AND outcome = 'reset_requested'
            AND at > clock_timestamp() - interval '1 hour'`,
        [tenantId, row.rep_profile_id, RESET_EMAIL_MIN_GAP_SECONDS],
      );
      if (Number(recent[0]?.hour ?? "0") >= RESET_EMAILS_PER_HOUR || Number(recent[0]?.gap ?? "0") > 0) {
        await recordSignInEvent(tx, { tenantId, repProfileId: row.rep_profile_id, method: "password", outcome: "refused", reason: "reset_rate_limited" });
        return null;
      }
      const ticket = await this.mintTicket(tx, tenantId, row.rep_profile_id, "password_reset", RESET_TICKET_MINUTES);
      await recordSignInEvent(tx, { tenantId, repProfileId: row.rep_profile_id, method: "password", outcome: "reset_requested" });
      return { to: row.address, displayName: row.display_name, ticket };
    });
    if (outgoing === null) return;
    const link = `${appUrl.replace(/#.*$/, "")}#/reset?ticket=${encodeURIComponent(outgoing.ticket.value)}`;
    void mailer
      .sendResetLink({ to: outgoing.to, displayName: outgoing.displayName, link, expiresAt: outgoing.ticket.expiresAt })
      .catch(() => {
        // A relay that refused leaves a ticket nobody holds, which expires in an hour. The rep
        // asks again; nothing is gained by failing a request whose answer reveals nothing.
      });
  }

  // ---- administration -------------------------------------------------------------------------

  /**
   * An administrator creates a rep who signs in with the CRM's own credentials. The subject is
   * minted (`crm:<uuid>`), because there is no external identity to take one from — and if
   * the tenant later links an SSO account, that is keyed on the PROVIDER's subject in
   * `crm.rep_sso_identity`, never on this one.
   */
  async createRep(
    tx: PoolClient,
    input: {
      readonly tenantId: string;
      readonly actorRepProfileId: string;
      readonly displayName: string;
      readonly employeeNumber: string;
      readonly email: string;
    },
  ): Promise<{ readonly repProfileId: string }> {
    const email = normaliseEmail(input.email);
    const taken = await tx.query(`SELECT 1 FROM crm.rep_login WHERE tenant_id = $1 AND email = $2`, [input.tenantId, email]);
    if ((taken.rowCount ?? 0) > 0) throw new SignInStateError("email_taken", "another rep already signs in with that email");
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, work_email_hint)
       VALUES ($1, 'crm:' || gen_random_uuid()::text, $2, $3, $4)
       RETURNING id::text AS id`,
      [input.tenantId, input.employeeNumber, input.displayName, email],
    );
    const repProfileId = rows[0]!.id;
    await tx.query(`INSERT INTO crm.rep_login (tenant_id, rep_profile_id, email) VALUES ($1, $2, $3)`, [input.tenantId, repProfileId, email]);
    return { repProfileId };
  }

  /** Gives an existing rep (one made before this existed, or by SSO) a sign-in email. */
  async setLoginEmail(tx: PoolClient, tenantId: string, repProfileId: string, emailRaw: string): Promise<void> {
    const email = normaliseEmail(emailRaw);
    const taken = await tx.query(`SELECT 1 FROM crm.rep_login WHERE tenant_id = $1 AND email = $2 AND rep_profile_id <> $3`, [
      tenantId,
      email,
      repProfileId,
    ]);
    if ((taken.rowCount ?? 0) > 0) throw new SignInStateError("email_taken", "another rep already signs in with that email");
    await tx.query(
      `INSERT INTO crm.rep_login (tenant_id, rep_profile_id, email) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, rep_profile_id) DO UPDATE SET email = EXCLUDED.email, updated_at = now()`,
      [tenantId, repProfileId, email],
    );
  }

  /**
   * A first password, or a reset by an administrator. The plaintext is returned ONCE, to be
   * handed over in person or read out; it is never stored or logged. It must be changed at the
   * next sign-in, and every session the rep holds ends now.
   */
  async issueTemporaryPassword(
    tx: PoolClient,
    input: { readonly tenantId: string; readonly repProfileId: string; readonly actorRepProfileId: string; readonly password: string },
  ): Promise<void> {
    const hash = await this.admission.run(() => hashPassword(input.password, this.config.pepper, this.scrypt));
    const { rowCount } = await tx.query(
      `UPDATE crm.rep_login
          SET password_hash = $3, password_set_at = now(), must_change_password = true,
              failed_attempts = 0, locked_until = NULL, updated_at = now()
        WHERE tenant_id = $1 AND rep_profile_id = $2`,
      [input.tenantId, input.repProfileId, hash],
    );
    if ((rowCount ?? 0) === 0) throw new SignInStateError("rep_not_found", "that rep has no sign-in email yet");
    await this.revokeSessions(tx, input.tenantId, input.repProfileId, "password_reset");
    await recordSignInEvent(tx, {
      tenantId: input.tenantId,
      repProfileId: input.repProfileId,
      method: "admin",
      outcome: "password_issued",
      actorRepProfileId: input.actorRepProfileId,
    });
  }

  /** Disables or re-enables a rep. Disabling ends every session at once. */
  async setRepActive(
    tx: PoolClient,
    input: { readonly tenantId: string; readonly repProfileId: string; readonly actorRepProfileId: string; readonly active: boolean },
  ): Promise<void> {
    const { rowCount } = await tx.query(
      `UPDATE crm.rep_profile SET status = $3, updated_at = now() WHERE tenant_id = $1 AND id = $2 AND status <> 'departed'`,
      [input.tenantId, input.repProfileId, input.active ? "active" : "suspended"],
    );
    if ((rowCount ?? 0) === 0) throw new SignInStateError("rep_not_found", "no such rep, or the rep has departed");
    if (!input.active) await this.revokeSessions(tx, input.tenantId, input.repProfileId, "rep_disabled");
    await recordSignInEvent(tx, {
      tenantId: input.tenantId,
      repProfileId: input.repProfileId,
      method: "admin",
      outcome: input.active ? "enabled" : "disabled",
      actorRepProfileId: input.actorRepProfileId,
    });
  }

  /** Clears a lockout early, for a rep on the phone to their administrator. */
  async unlock(tx: PoolClient, tenantId: string, repProfileId: string): Promise<void> {
    await tx.query(`UPDATE crm.rep_login SET failed_attempts = 0, locked_until = NULL WHERE tenant_id = $1 AND rep_profile_id = $2`, [
      tenantId,
      repProfileId,
    ]);
  }

  /** Records an event from another module (passkeys, SSO) in the caller's transaction. */
  async event(
    tx: PoolClient,
    tenantId: string,
    repProfileId: string | null,
    method: SignInEventMethod,
    outcome: Parameters<typeof recordSignInEvent>[1]["outcome"],
    reason: string | null = null,
    actorRepProfileId: string | null = null,
  ): Promise<void> {
    await recordSignInEvent(tx, { tenantId, repProfileId, method, outcome, reason, actorRepProfileId });
  }

  // ---- the code an SSO sign-in hands the app -----------------------------------------------

  /**
   * Redeems the one-time code an SSO sign-in delivered to the app's redirect URI (RFC 6749
   * §4.1.3 with RFC 7636 PKCE): only the app that started the sign-in holds the verifier, so a
   * code intercepted on the way (another app registered for the same scheme) is useless.
   */
  async redeemSsoCode(input: { readonly code: string; readonly codeVerifier: string; readonly redirectUri: string }): Promise<TokenResponse | null> {
    const parsed = parseSecret("cac", input.code);
    if (parsed === null) return null;
    const now = this.now();
    return this.inTenant(parsed.tenantId, async (tx) => {
      const { rows } = await tx.query<{ id: string; rep_profile_id: string; detail: { codeChallenge?: string; redirectUri?: string } }>(
        `UPDATE crm.sign_in_ticket SET consumed_at = $3
          WHERE tenant_id = $1 AND secret_hash = $2 AND purpose = 'sso_code' AND consumed_at IS NULL AND expires_at > $3
          RETURNING id::text AS id, rep_profile_id::text AS rep_profile_id, detail`,
        [parsed.tenantId, parsed.hash, now],
      );
      const ticket = rows[0];
      if (ticket === undefined) return null;
      if (ticket.detail.redirectUri !== input.redirectUri) return null;
      if (ticket.detail.codeChallenge === undefined || !pkceMatches(input.codeVerifier, ticket.detail.codeChallenge)) return null;
      const { rows: rep } = await tx.query<{ subject: string; status: string }>(
        `SELECT subject, status FROM crm.rep_profile WHERE tenant_id = $1 AND id = $2`,
        [parsed.tenantId, ticket.rep_profile_id],
      );
      if (rep[0] === undefined || rep[0].status !== "active") return null;
      const tokens = await this.openSession(tx, {
        tenantId: parsed.tenantId,
        repProfileId: ticket.rep_profile_id,
        subject: rep[0].subject,
        method: "sso",
      });
      await recordSignInEvent(tx, { tenantId: parsed.tenantId, repProfileId: ticket.rep_profile_id, method: "sso", outcome: "signed_in" });
      return tokens;
    });
  }
}
