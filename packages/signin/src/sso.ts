import type { PoolClient } from "pg";

import { readPolicy, type SignInService } from "./service.js";
import { mintSecret, parseSecret, randomSecret, sha256 } from "./tokens.js";
import { redirectWith } from "./redirect-uri.js";

/**
 * Per-company single sign-on (docs/ADR-0007): the CRM as a CONFIDENTIAL OpenID Connect client
 * of each tenant's own identity provider, and as the authorization server its own apps sign in
 * through.
 *
 *   app ──(1) /v1/auth/sso/start?company&redirect_uri&state&code_challenge──▶ CRM API
 *   CRM ──(2) 302 to the tenant's IdP, with the CRM's own state, nonce and PKCE──▶ IdP
 *   IdP ──(3) /v1/auth/sso/callback?code&state──▶ CRM: exchanges the code WITH THE CLIENT
 *             SECRET, verifies the ID token, maps (issuer, sub) to a rep
 *   CRM ──(4) 302 to the app's redirect_uri?code=<crm code>&state&iss──▶ app
 *   app ──(5) POST /v1/auth/token (code, code_verifier, redirect_uri)──▶ CRM session
 *
 * Two PKCE legs, deliberately: the app proves to the CRM that it is the one that started (its
 * verifier never leaves it), and the CRM proves the same to the IdP. The phone app holds no IdP
 * secret and never sees the IdP's tokens — it gets a CRM session and nothing else, which is
 * also why nothing here can turn a company account into an ERP credential.
 */

export interface DiscoveryDocument {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly jwks_uri: string;
}

export interface IdTokenClaims {
  readonly sub: string;
  readonly email?: unknown;
  readonly email_verified?: unknown;
  readonly nonce?: unknown;
}

/** The network half, injected: the API implements it over `fetch` and its own JWT verifier. */
export interface OidcClient {
  discover(issuer: string): Promise<DiscoveryDocument>;
  exchangeCode(input: {
    readonly tokenEndpoint: string;
    readonly code: string;
    readonly redirectUri: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly codeVerifier: string;
  }): Promise<{ readonly idToken: string }>;
  verifyIdToken(idToken: string, input: { readonly issuer: string; readonly audience: string; readonly jwksUri: string }): Promise<IdTokenClaims>;
}

export class SsoError extends Error {
  constructor(
    readonly code:
      | "unknown_company"
      | "sso_not_enabled"
      | "redirect_not_allowed"
      | "bad_request"
      | "secret_missing"
      | "state_invalid"
      | "idp_refused"
      | "token_invalid"
      | "not_linked"
      | "rep_inactive"
      | "upstream",
    message: string,
  ) {
    super(message);
    this.name = "SsoError";
  }
}

const PENDING_MINUTES = 10;
const CODE_SECONDS = 120;

export interface SsoStart {
  readonly company: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: string;
}

export interface PendingDetail {
  readonly appRedirectUri: string;
  readonly appState: string;
  readonly codeChallenge: string;
  readonly nonce: string;
  readonly idpCodeVerifier: string;
  readonly issuer: string;
}

export type CallbackResult =
  /** Redirect the browser here: the app's redirect URI with a code, or with an OAuth error. */
  | { readonly kind: "redirect"; readonly location: string }
  /** Nothing safe to redirect to (no valid pending sign-in): show a page instead. */
  | { readonly kind: "page"; readonly reason: string };

export class SsoFlow {
  constructor(
    private readonly service: SignInService,
    private readonly oidc: OidcClient,
    private readonly options: {
      /** The CRM's own callback, registered at each tenant's IdP: `<public url>/v1/auth/sso/callback`. */
      readonly callbackUrl: string;
      readonly env: Readonly<Record<string, string | undefined>>;
    },
  ) {}

  private now(): Date {
    return this.service.config.now?.() ?? new Date();
  }

  /** Step 1→2: validates what the app sent and answers the IdP URL to send the browser to. */
  async start(input: SsoStart): Promise<string> {
    if (input.codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge)) {
      throw new SsoError("bad_request", "code_challenge must be an S256 challenge (RFC 7636)");
    }
    if (input.state.length < 8 || input.state.length > 256) throw new SsoError("bad_request", "state must be 8..256 characters");
    const tenantId = await this.service.resolveCompany(input.company);
    if (tenantId === null) throw new SsoError("unknown_company", "no company with that code signs in here");
    const now = this.now();

    const pending = await this.service.inTenant(tenantId, async (tx) => {
      const policy = await readPolicy(tx, tenantId);
      if (!policy.allowSso || policy.ssoIssuer === null || policy.ssoClientId === null) {
        throw new SsoError("sso_not_enabled", "this company does not sign in with a company account");
      }
      // The allow-list is checked BEFORE anything is redirected anywhere, and the refusal is a
      // page rather than a redirect: an unregistered URI is exactly the one not to send to.
      if (!policy.appRedirectUris.includes(input.redirectUri)) {
        throw new SsoError("redirect_not_allowed", "that redirect URI is not registered for this company");
      }
      const state = mintSecret("cst", tenantId);
      const detail: PendingDetail = {
        appRedirectUri: input.redirectUri,
        appState: input.state,
        codeChallenge: input.codeChallenge,
        nonce: randomSecret(24),
        idpCodeVerifier: randomSecret(48),
        issuer: policy.ssoIssuer,
      };
      await tx.query(
        `INSERT INTO crm.sign_in_ticket (tenant_id, purpose, secret_hash, detail, created_at, expires_at)
         VALUES ($1, 'sso_pending', $2, $3, $4, $4::timestamptz + make_interval(mins => $5))`,
        [tenantId, state.hash, JSON.stringify(detail), now, PENDING_MINUTES],
      );
      return { state: state.value, detail, clientId: policy.ssoClientId, scopes: policy.ssoScopes };
    });

    let discovery: DiscoveryDocument;
    try {
      discovery = await this.oidc.discover(pending.detail.issuer);
    } catch (err) {
      throw new SsoError("upstream", `the company's identity provider could not be reached: ${(err as Error).message}`);
    }
    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", pending.clientId);
    url.searchParams.set("redirect_uri", this.options.callbackUrl);
    url.searchParams.set("scope", pending.scopes);
    url.searchParams.set("state", pending.state);
    url.searchParams.set("nonce", pending.detail.nonce);
    url.searchParams.set("code_challenge", sha256(pending.detail.idpCodeVerifier).toString("base64url"));
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  /** Step 3→4. */
  async callback(input: {
    readonly code?: string | undefined;
    readonly state?: string | undefined;
    readonly error?: string | undefined;
    readonly errorDescription?: string | undefined;
    readonly crmIssuer: string;
  }): Promise<CallbackResult> {
    const parsed = input.state === undefined ? null : parseSecret("cst", input.state);
    if (parsed === null) return { kind: "page", reason: "state_invalid" };
    const tenantId = parsed.tenantId;
    const now = this.now();

    const pending = await this.service.inTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{ detail: PendingDetail }>(
        `UPDATE crm.sign_in_ticket SET consumed_at = $3
          WHERE tenant_id = $1 AND secret_hash = $2 AND purpose = 'sso_pending' AND consumed_at IS NULL AND expires_at > $3
          RETURNING detail`,
        [tenantId, parsed.hash, now],
      );
      return rows[0]?.detail ?? null;
    });
    if (pending === null) return { kind: "page", reason: "state_invalid" };

    const back = (params: Record<string, string>): CallbackResult => ({
      kind: "redirect",
      location: redirectWith(pending.appRedirectUri, { ...params, state: pending.appState, iss: input.crmIssuer }),
    });
    const refuse = async (error: string, description: string, repProfileId: string | null, reason: string): Promise<CallbackResult> => {
      await this.service.inTenant(tenantId, (tx) => this.service.event(tx, tenantId, repProfileId, "sso", "failed", reason));
      return back({ error, error_description: description });
    };

    if (input.error !== undefined || input.code === undefined) {
      return refuse("access_denied", "the company's identity provider did not sign you in", null, "idp_refused");
    }

    let claims: IdTokenClaims;
    let policyClientId: string;
    try {
      const policy = await this.service.inTenant(tenantId, (tx) => readPolicy(tx, tenantId));
      if (!policy.allowSso || policy.ssoIssuer !== pending.issuer || policy.ssoClientId === null || policy.ssoClientSecretEnv === null) {
        return refuse("access_denied", "this company no longer signs in with that account", null, "sso_not_enabled");
      }
      policyClientId = policy.ssoClientId;
      const secret = this.options.env[policy.ssoClientSecretEnv];
      if (secret === undefined || secret === "") {
        return refuse("server_error", "single sign-on is not fully configured on this server", null, "secret_missing");
      }
      const discovery = await this.oidc.discover(pending.issuer);
      const { idToken } = await this.oidc.exchangeCode({
        tokenEndpoint: discovery.token_endpoint,
        code: input.code,
        redirectUri: this.options.callbackUrl,
        clientId: policyClientId,
        clientSecret: secret,
        codeVerifier: pending.idpCodeVerifier,
      });
      claims = await this.oidc.verifyIdToken(idToken, { issuer: pending.issuer, audience: policyClientId, jwksUri: discovery.jwks_uri });
    } catch (err) {
      return refuse("access_denied", "the company account could not be verified", null, err instanceof SsoError ? err.code : "token_invalid");
    }
    if (claims.nonce !== pending.nonce) return refuse("access_denied", "the company account could not be verified", null, "nonce_mismatch");

    const issuer = pending.issuer;
    const linked = await this.service.inTenant(tenantId, async (tx) => {
      // By SUBJECT first, and only by subject once linked: see 0102's header.
      const { rows } = await tx.query<{ rep_profile_id: string; status: string }>(
        `SELECT i.rep_profile_id::text AS rep_profile_id, r.status
           FROM crm.rep_sso_identity i JOIN crm.rep_profile r ON r.tenant_id = i.tenant_id AND r.id = i.rep_profile_id
          WHERE i.tenant_id = $1 AND i.issuer = $2 AND i.subject = $3`,
        [tenantId, issuer, claims.sub],
      );
      if (rows[0] !== undefined) {
        await tx.query(`UPDATE crm.rep_sso_identity SET last_used_at = $4 WHERE tenant_id = $1 AND issuer = $2 AND subject = $3`, [
          tenantId,
          issuer,
          claims.sub,
          now,
        ]);
        return { repProfileId: rows[0].rep_profile_id, status: rows[0].status, newlyLinked: false };
      }
      // The ONE use of an email: a first link, inside an administrator's window, on an email the
      // provider says it verified, for a rep with no account at this issuer yet.
      if (typeof claims.email !== "string" || claims.email_verified !== true) return null;
      const { rows: candidate } = await tx.query<{ rep_profile_id: string; status: string }>(
        `SELECT l.rep_profile_id::text AS rep_profile_id, r.status
           FROM crm.rep_login l JOIN crm.rep_profile r ON r.tenant_id = l.tenant_id AND r.id = l.rep_profile_id
          WHERE l.tenant_id = $1 AND l.email = $2 AND l.sso_link_until > $3
            AND NOT EXISTS (SELECT 1 FROM crm.rep_sso_identity i
                             WHERE i.tenant_id = l.tenant_id AND i.rep_profile_id = l.rep_profile_id AND i.issuer = $4)
          FOR UPDATE OF l`,
        [tenantId, claims.email.trim().toLowerCase(), now, issuer],
      );
      const found = candidate[0];
      if (found === undefined) return null;
      await tx.query(
        `INSERT INTO crm.rep_sso_identity (tenant_id, issuer, subject, rep_profile_id, linked_at, linked_by, last_used_at)
         VALUES ($1, $2, $3, $4, $5, 'verified_email', $5)`,
        [tenantId, issuer, claims.sub, found.rep_profile_id, now],
      );
      await tx.query(`UPDATE crm.rep_login SET sso_link_until = NULL WHERE tenant_id = $1 AND rep_profile_id = $2`, [
        tenantId,
        found.rep_profile_id,
      ]);
      await this.service.event(tx, tenantId, found.rep_profile_id, "sso", "sso_linked", "verified_email");
      return { repProfileId: found.rep_profile_id, status: found.status, newlyLinked: true };
    });

    if (linked === null) {
      return refuse("access_denied", "your company account is not linked to a CRM user; ask your administrator", null, "not_linked");
    }
    if (linked.status !== "active") {
      return refuse("access_denied", "your CRM account is not active; ask your administrator", linked.repProfileId, "rep_inactive");
    }

    const code = await this.service.inTenant(tenantId, async (tx) => {
      const secret = mintSecret("cac", tenantId);
      await tx.query(
        `INSERT INTO crm.sign_in_ticket (tenant_id, purpose, secret_hash, rep_profile_id, detail, created_at, expires_at)
         VALUES ($1, 'sso_code', $2, $3, $4, $5, $5::timestamptz + make_interval(secs => $6))`,
        [
          tenantId,
          secret.hash,
          linked.repProfileId,
          JSON.stringify({ codeChallenge: pending.codeChallenge, redirectUri: pending.appRedirectUri }),
          now,
          CODE_SECONDS,
        ],
      );
      return secret.value;
    });
    return back({ code });
  }
}

// ---- administration ------------------------------------------------------------------------

/**
 * Lets this rep's NEXT company sign-in link by verified email, for `hours`. The administrator's
 * act is what makes the email trustworthy once; after that the subject is the key.
 */
export async function openSsoLinkWindow(
  service: SignInService,
  tx: PoolClient,
  input: { readonly tenantId: string; readonly repProfileId: string; readonly hours: number; readonly actorRepProfileId: string },
): Promise<Date> {
  const hours = Math.min(Math.max(Math.trunc(input.hours), 1), 168);
  const { rows } = await tx.query<{ until: Date }>(
    `UPDATE crm.rep_login SET sso_link_until = now() + make_interval(hours => $3), updated_at = now()
      WHERE tenant_id = $1 AND rep_profile_id = $2 RETURNING sso_link_until AS until`,
    [input.tenantId, input.repProfileId, hours],
  );
  if (rows[0] === undefined) throw new SsoError("not_linked", "that rep has no sign-in email to link by");
  await service.event(tx, input.tenantId, input.repProfileId, "admin", "sso_link_opened", null, input.actorRepProfileId);
  return rows[0].until;
}

/** Links an account the administrator names by its subject (Entra's object id, Google's id). */
export async function linkSsoSubject(
  service: SignInService,
  tx: PoolClient,
  input: { readonly tenantId: string; readonly repProfileId: string; readonly issuer: string; readonly subject: string; readonly actorRepProfileId: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO crm.rep_sso_identity (tenant_id, issuer, subject, rep_profile_id, linked_by)
     VALUES ($1, $2, $3, $4, 'administrator')`,
    [input.tenantId, input.issuer, input.subject, input.repProfileId],
  );
  await service.event(tx, input.tenantId, input.repProfileId, "admin", "sso_linked", "administrator", input.actorRepProfileId);
}

export async function unlinkSso(
  service: SignInService,
  tx: PoolClient,
  input: { readonly tenantId: string; readonly repProfileId: string; readonly actorRepProfileId: string },
): Promise<number> {
  const { rowCount } = await tx.query(`DELETE FROM crm.rep_sso_identity WHERE tenant_id = $1 AND rep_profile_id = $2`, [
    input.tenantId,
    input.repProfileId,
  ]);
  if ((rowCount ?? 0) > 0) {
    await service.event(tx, input.tenantId, input.repProfileId, "admin", "sso_unlinked", null, input.actorRepProfileId);
  }
  return rowCount ?? 0;
}
