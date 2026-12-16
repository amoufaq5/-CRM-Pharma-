import { createHash, randomBytes, randomUUID, sign as edSign, timingSafeEqual } from "node:crypto";

import type { SessionSigningKey } from "./secrets.js";

/**
 * The CRM's session tokens and one-shot secrets (docs/ADR-0007).
 *
 * ACCESS TOKEN: a JWT, Ed25519-signed by the API, ten minutes. A JWT rather than an opaque
 * handle because the API already verifies JWTs on every request (`jwt.ts`) and the field app
 * already reads `tenant` and `sub` out of one (`claimsOf`), so the CRM's token travels the same
 * road as an external IdP's. It carries `sid`, and the API checks that session is still live on
 * every request in the same query that resolves the rep — so a sign-out, a password change or a
 * disabled rep takes effect at the next request, not when the token runs out.
 *
 * REFRESH TOKEN, SSO CODE, TICKET: `<kind>.<tenant>.<secret>`, 256 random bits. The tenant is in
 * the clear because a refresh arrives with no other way to know which tenant's RLS context to
 * look it up under, and a tenant id is not a secret. Only the SHA-256 of the whole string is
 * stored. Dots, because base64url uses both `-` and `_` and a separator must not occur in the
 * parts.
 */

export const ACCESS_TOKEN_SECONDS = 600;
export const SESSION_AUDIENCE = "crm-field";

export type SecretKind = "crt" | "cac" | "cst";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function randomSecret(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256(value: string | Buffer): Buffer {
  return createHash("sha256").update(value).digest();
}

export function mintSecret(kind: SecretKind, tenantId: string): { readonly value: string; readonly hash: Buffer } {
  const value = `${kind}.${tenantId}.${randomSecret()}`;
  return { value, hash: sha256(value) };
}

/** The tenant a secret names, or null when it is not one of ours. Never verifies it. */
export function parseSecret(kind: SecretKind, value: string): { readonly tenantId: string; readonly hash: Buffer } | null {
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== kind) return null;
  const tenantId = parts[1]!;
  if (!UUID_RE.test(tenantId) || !/^[A-Za-z0-9_-]{43}$/.test(parts[2]!)) return null;
  return { tenantId, hash: sha256(value) };
}

export function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** RFC 7636 §4.6: `BASE64URL(SHA256(verifier)) == challenge`. Only S256 is accepted. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return constantTimeEqual(Buffer.from(sha256(verifier).toString("base64url")), Buffer.from(challenge));
}

export type SignInMethod = "password" | "passkey" | "sso";

export interface AccessClaimsInput {
  readonly issuer: string;
  readonly tenantId: string;
  readonly subject: string;
  readonly repProfileId: string;
  readonly sessionId: string;
  readonly method: SignInMethod;
  readonly authenticatedAt: Date;
  readonly now: Date;
}

const AMR: Readonly<Record<SignInMethod, readonly string[]>> = {
  password: ["pwd"],
  passkey: ["hwk", "user"],
  sso: ["fed"],
};

export function mintAccessToken(key: SessionSigningKey, input: AccessClaimsInput): string {
  const iat = Math.floor(input.now.getTime() / 1000);
  const header = { alg: "EdDSA", kid: key.kid, typ: "JWT" };
  const payload = {
    iss: input.issuer,
    aud: SESSION_AUDIENCE,
    sub: input.subject,
    tenant: input.tenantId,
    rep: input.repProfileId,
    sid: input.sessionId,
    amr: AMR[input.method],
    auth_time: Math.floor(input.authenticatedAt.getTime() / 1000),
    iat,
    exp: iat + ACCESS_TOKEN_SECONDS,
    jti: randomUUID(),
  };
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  const signingInput = `${b64(header)}.${b64(payload)}`;
  const signature = edSign(null, Buffer.from(signingInput), key.privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

/** What `/v1/auth/token` and a sign-in answer with: RFC 6749 §5.1's names, so AppAuth reads it. */
export interface TokenResponse {
  readonly access_token: string;
  readonly token_type: "Bearer";
  readonly expires_in: number;
  readonly refresh_token: string;
  readonly tenant: string;
  readonly rep_profile_id: string;
  readonly session_id: string;
}
