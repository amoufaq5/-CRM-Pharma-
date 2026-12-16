import type { PoolClient } from "pg";

import { readPolicy, type SignInService } from "./service.js";
import { randomSecret, sha256, type TokenResponse } from "./tokens.js";
import {
  SUPPORTED_ALGORITHMS,
  WebAuthnError,
  b64urlDecode,
  userHandleOf,
  verifyAssertion,
  verifyRegistration,
  type AssertionResponseJSON,
  type RegistrationResponseJSON,
} from "./webauthn.js";

/**
 * Passkeys as a second way into the CRM (docs/ADR-0007), over `webauthn.ts`'s ceremonies.
 *
 * A challenge is a `crm.sign_in_ticket` like every other one-shot secret: stored as its
 * SHA-256, five minutes, consumed by the statement that uses it. The challenge travels to the
 * browser in the clear — it is not a secret, it is a nonce — and comes back inside
 * `clientDataJSON`, which is how the ticket is found again. The WebAuthn ceremony then checks
 * that the challenge the AUTHENTICATOR signed is that one.
 */

export const CHALLENGE_MINUTES = 5;

export class PasskeyError extends Error {
  constructor(
    readonly code: "not_enabled" | "challenge_invalid" | "unknown_credential" | "already_registered" | "rejected" | "reauthenticate",
    message: string,
  ) {
    super(message);
    this.name = "PasskeyError";
  }
}

function challengeOf(clientDataJSON: string): string {
  try {
    const parsed = JSON.parse(b64urlDecode(clientDataJSON, "clientDataJSON").toString("utf8")) as { challenge?: unknown };
    if (typeof parsed.challenge === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(parsed.challenge)) return parsed.challenge;
  } catch {
    // fall through
  }
  throw new PasskeyError("challenge_invalid", "the passkey response carries no challenge this server issued");
}

async function issueChallenge(
  tx: PoolClient,
  tenantId: string,
  purpose: "webauthn_register" | "webauthn_authenticate",
  repProfileId: string | null,
  now: Date,
): Promise<string> {
  const challenge = randomSecret(32);
  await tx.query(
    `INSERT INTO crm.sign_in_ticket (tenant_id, purpose, secret_hash, rep_profile_id, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $5::timestamptz + make_interval(mins => $6))`,
    [tenantId, purpose, sha256(challenge), repProfileId, now, CHALLENGE_MINUTES],
  );
  return challenge;
}

async function spendChallenge(
  tx: PoolClient,
  tenantId: string,
  purpose: "webauthn_register" | "webauthn_authenticate",
  challenge: string,
  repProfileId: string | null,
  now: Date,
): Promise<void> {
  const { rowCount } = await tx.query(
    `UPDATE crm.sign_in_ticket SET consumed_at = $5
      WHERE tenant_id = $1 AND purpose = $2 AND secret_hash = $3 AND consumed_at IS NULL AND expires_at > $5
        AND rep_profile_id IS NOT DISTINCT FROM $4::uuid`,
    [tenantId, purpose, sha256(challenge), repProfileId, now],
  );
  if ((rowCount ?? 0) === 0) throw new PasskeyError("challenge_invalid", "that passkey request expired or was already used; try again");
}

export interface PasskeyRow {
  readonly id: string;
  readonly label: string;
  readonly created_at: Date;
  readonly last_used_at: Date | null;
  readonly backup_eligible: boolean;
  readonly transports: readonly string[];
}

/** A passkey may be added only this soon after the person proved who they are. */
export const RECENT_SIGN_IN_MINUTES = 15;

export class Passkeys {
  constructor(private readonly service: SignInService) {}

  private rp() {
    const rp = this.service.config.relyingParty;
    if (rp === null) throw new PasskeyError("not_enabled", "passkeys are not configured for this deployment");
    return rp;
  }

  private now(): Date {
    return this.service.config.now?.() ?? new Date();
  }

  /**
   * `PublicKeyCredentialCreationOptions` for the signed-in rep, as JSON the client turns into
   * buffers. Resident key and user verification REQUIRED (see `webauthn.ts`); the rep's
   * existing passkeys are excluded so the same authenticator is not registered twice.
   *
   * Only after a RECENT sign-in by a person — password, passkey or SSO, not a refresh weeks
   * later: a phone left signed in for a month must not be the place somebody else adds their
   * own passkey to the account.
   */
  async registrationOptions(input: {
    readonly tenantId: string;
    readonly repProfileId: string;
    readonly displayName: string;
    readonly authenticatedAt: Date;
  }): Promise<Record<string, unknown>> {
    const rp = this.rp();
    const now = this.now();
    if (now.getTime() - input.authenticatedAt.getTime() > RECENT_SIGN_IN_MINUTES * 60_000) {
      throw new PasskeyError("reauthenticate", "sign in again to add a passkey: it has been a while since you last did");
    }
    return this.service.inTenant(input.tenantId, async (tx) => {
      const policy = await readPolicy(tx, input.tenantId);
      if (!policy.allowPasskey) throw new PasskeyError("not_enabled", "this company does not allow passkeys");
      const { rows: login } = await tx.query<{ email: string }>(
        `SELECT email FROM crm.rep_login WHERE tenant_id = $1 AND rep_profile_id = $2`,
        [input.tenantId, input.repProfileId],
      );
      const { rows: existing } = await tx.query<{ credential_id: string; transports: string[] }>(
        `SELECT credential_id, transports FROM crm.rep_passkey WHERE tenant_id = $1 AND rep_profile_id = $2`,
        [input.tenantId, input.repProfileId],
      );
      const challenge = await issueChallenge(tx, input.tenantId, "webauthn_register", input.repProfileId, now);
      return {
        challenge,
        rp: { id: rp.id, name: rp.name },
        user: {
          id: userHandleOf(input.repProfileId).toString("base64url"),
          name: login[0]?.email ?? input.displayName,
          displayName: input.displayName,
        },
        pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
        timeout: CHALLENGE_MINUTES * 60_000,
        attestation: "none",
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        excludeCredentials: existing.map((c) => ({ type: "public-key", id: c.credential_id, transports: c.transports })),
      };
    });
  }

  async register(input: {
    readonly tenantId: string;
    readonly repProfileId: string;
    readonly response: RegistrationResponseJSON;
    readonly label: string;
  }): Promise<PasskeyRow> {
    const rp = this.rp();
    const now = this.now();
    const challenge = challengeOf(input.response.response.clientDataJSON);
    return this.service.inTenant(input.tenantId, async (tx) => {
      await spendChallenge(tx, input.tenantId, "webauthn_register", challenge, input.repProfileId, now);
      let verified;
      try {
        verified = verifyRegistration({ rp, expectedChallenge: challenge, response: input.response });
      } catch (err) {
        if (err instanceof WebAuthnError) throw new PasskeyError("rejected", `the passkey was not accepted (${err.reason})`);
        throw err;
      }
      const clash = await tx.query(`SELECT 1 FROM crm.rep_passkey WHERE tenant_id = $1 AND credential_id = $2`, [
        input.tenantId,
        verified.credentialId,
      ]);
      if ((clash.rowCount ?? 0) > 0) throw new PasskeyError("already_registered", "that passkey is already registered");
      const { rows } = await tx.query<PasskeyRow>(
        `INSERT INTO crm.rep_passkey
           (tenant_id, rep_profile_id, credential_id, public_key_spki, algorithm, sign_count, aaguid, backup_eligible, transports, label)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id::text AS id, label, created_at, last_used_at, backup_eligible, transports`,
        [
          input.tenantId,
          input.repProfileId,
          verified.credentialId,
          verified.publicKeySpki,
          verified.algorithm,
          verified.signCount,
          verified.aaguid,
          verified.backupEligible,
          verified.transports,
          input.label,
        ],
      );
      await this.service.event(tx, input.tenantId, input.repProfileId, "passkey", "passkey_added");
      return rows[0]!;
    });
  }

  async list(tenantId: string, repProfileId: string): Promise<readonly PasskeyRow[]> {
    return this.service.inTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<PasskeyRow>(
        `SELECT id::text AS id, label, created_at, last_used_at, backup_eligible, transports
           FROM crm.rep_passkey WHERE tenant_id = $1 AND rep_profile_id = $2 ORDER BY created_at`,
        [tenantId, repProfileId],
      );
      return rows;
    });
  }

  async remove(tenantId: string, repProfileId: string, passkeyId: string): Promise<boolean> {
    return this.service.inTenant(tenantId, async (tx) => {
      const { rowCount } = await tx.query(`DELETE FROM crm.rep_passkey WHERE tenant_id = $1 AND rep_profile_id = $2 AND id = $3`, [
        tenantId,
        repProfileId,
        passkeyId,
      ]);
      if ((rowCount ?? 0) > 0) await this.service.event(tx, tenantId, repProfileId, "passkey", "passkey_removed");
      return (rowCount ?? 0) > 0;
    });
  }

  /** `PublicKeyCredentialRequestOptions`: no allow-list, because the passkey says who it is. */
  async authenticationOptions(tenantId: string): Promise<Record<string, unknown>> {
    const rp = this.rp();
    const now = this.now();
    return this.service.inTenant(tenantId, async (tx) => {
      const policy = await readPolicy(tx, tenantId);
      if (!policy.allowPasskey) throw new PasskeyError("not_enabled", "this company does not allow passkeys");
      const challenge = await issueChallenge(tx, tenantId, "webauthn_authenticate", null, now);
      return { challenge, rpId: rp.id, timeout: CHALLENGE_MINUTES * 60_000, userVerification: "required", allowCredentials: [] };
    });
  }

  async authenticate(input: {
    readonly tenantId: string;
    readonly response: AssertionResponseJSON;
    readonly deviceLabel?: string | null;
  }): Promise<TokenResponse> {
    const rp = this.rp();
    const now = this.now();
    const { tenantId } = input;
    const challenge = challengeOf(input.response.response.clientDataJSON);
    const outcome = await this.service.inTenant(tenantId, async (tx) => {
      const policy = await readPolicy(tx, tenantId);
      if (!policy.allowPasskey) throw new PasskeyError("not_enabled", "this company does not allow passkeys");
      await spendChallenge(tx, tenantId, "webauthn_authenticate", challenge, null, now);
      const { rows } = await tx.query<{
        id: string;
        rep_profile_id: string;
        public_key_spki: Buffer;
        algorithm: number;
        sign_count: string;
        status: string;
        subject: string;
      }>(
        `SELECT p.id::text AS id, p.rep_profile_id::text AS rep_profile_id, p.public_key_spki, p.algorithm,
                p.sign_count::text AS sign_count, r.status, r.subject
           FROM crm.rep_passkey p
           JOIN crm.rep_profile r ON r.tenant_id = p.tenant_id AND r.id = p.rep_profile_id
          WHERE p.tenant_id = $1 AND p.credential_id = $2
          FOR UPDATE OF p`,
        [tenantId, input.response.rawId],
      );
      const stored = rows[0];
      if (stored === undefined) return { kind: "unknown" as const };
      try {
        const { signCount } = verifyAssertion({
          rp,
          expectedChallenge: challenge,
          response: input.response,
          credential: { publicKeySpki: stored.public_key_spki, algorithm: stored.algorithm, signCount: Number(stored.sign_count) },
          expectedUserHandle: userHandleOf(stored.rep_profile_id),
        });
        if (stored.status !== "active") return { kind: "refused" as const, repProfileId: stored.rep_profile_id, reason: "rep_inactive" };
        await tx.query(`UPDATE crm.rep_passkey SET sign_count = $3, last_used_at = $4 WHERE tenant_id = $1 AND id = $2`, [
          tenantId,
          stored.id,
          signCount,
          now,
        ]);
        const tokens = await this.service.openSession(tx, {
          tenantId,
          repProfileId: stored.rep_profile_id,
          subject: stored.subject,
          method: "passkey",
          deviceLabel: input.deviceLabel ?? null,
        });
        await this.service.event(tx, tenantId, stored.rep_profile_id, "passkey", "signed_in");
        return { kind: "ok" as const, tokens };
      } catch (err) {
        if (err instanceof WebAuthnError) return { kind: "refused" as const, repProfileId: stored.rep_profile_id, reason: err.reason };
        throw err;
      }
    });
    if (outcome.kind === "ok") return outcome.tokens;
    // The refusal is recorded in its own transaction, so it survives the rollback that a thrown
    // error would cause — a failed passkey attempt is exactly the activity an administrator needs.
    await this.service.inTenant(tenantId, (tx) =>
      this.service.event(tx, tenantId, outcome.kind === "refused" ? outcome.repProfileId : null, "passkey", "failed", outcome.kind === "refused" ? outcome.reason : "unknown_credential"),
    );
    throw new PasskeyError(outcome.kind === "unknown" ? "unknown_credential" : "rejected", "the passkey could not be used to sign in");
  }
}
