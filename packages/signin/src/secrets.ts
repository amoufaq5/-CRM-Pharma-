import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";

import type { PepperRing } from "./password.js";

/**
 * The two secrets the CRM's sign-in needs, read from the API's environment and nowhere else.
 *
 * Neither lives in the database, on purpose: a pepper the database holds is no pepper, and a
 * signing key in a table is readable by every connection that can read the table. Both are
 * refused at boot if they are weak — the CrossEngin rule (`refuseWeakSecret`) of a length floor
 * AND a distinct-byte floor, because an operator satisfying a length check types `aaaa…` — and
 * refused if they still carry the example file's placeholder.
 */
export class WeakSecretError extends Error {
  constructor(readonly variable: string, reason: string) {
    super(`${variable} ${reason}`);
    this.name = "WeakSecretError";
  }
}

export const SECRET_PLACEHOLDER_PREFIX = "REPLACE_WITH";

function decodeSecret(variable: string, raw: string): Buffer {
  if (raw.startsWith(SECRET_PLACEHOLDER_PREFIX)) {
    throw new WeakSecretError(variable, "still holds the example placeholder; generate one with `openssl rand -base64 32`");
  }
  // Base64 when it decodes cleanly to at least 32 bytes, raw text otherwise: both spellings
  // turn up in a .env file and neither should be silently halved.
  const b64 = /^[A-Za-z0-9+/_-]+={0,2}$/.test(raw) ? Buffer.from(raw, raw.includes("-") || raw.includes("_") ? "base64url" : "base64") : null;
  const bytes = b64 !== null && b64.length >= 32 ? b64 : Buffer.from(raw, "utf8");
  if (bytes.length < 32) throw new WeakSecretError(variable, "must be at least 32 bytes");
  if (new Set(bytes).size < 16) throw new WeakSecretError(variable, "has fewer than 16 distinct byte values; it is not random");
  return bytes;
}

/**
 * `CRM_PASSWORD_PEPPER` (required), `CRM_PASSWORD_PEPPER_VERSION` (default 1), and
 * `CRM_PASSWORD_PEPPER_RETIRED` — `2:<secret>,3:<secret>` — for earlier versions still keying
 * some hashes. Rotating: set the new pepper and version, move the old one to RETIRED; each
 * hash is re-derived under the new one at its owner's next sign-in.
 */
export function pepperRingFromEnv(env: Readonly<Record<string, string | undefined>>): PepperRing {
  const raw = env["CRM_PASSWORD_PEPPER"];
  if (raw === undefined || raw === "") throw new WeakSecretError("CRM_PASSWORD_PEPPER", "is not set");
  const version = Number(env["CRM_PASSWORD_PEPPER_VERSION"] ?? "1");
  if (!Number.isInteger(version) || version < 1 || version > 9999) {
    throw new WeakSecretError("CRM_PASSWORD_PEPPER_VERSION", "must be an integer 1..9999");
  }
  const retired = new Map<number, Buffer>();
  for (const entry of (env["CRM_PASSWORD_PEPPER_RETIRED"] ?? "").split(",").filter((s) => s.trim() !== "")) {
    const at = entry.indexOf(":");
    const v = Number(entry.slice(0, at));
    if (at < 1 || !Number.isInteger(v) || v < 1 || v === version) {
      throw new WeakSecretError("CRM_PASSWORD_PEPPER_RETIRED", "must be a list of <version>:<secret> with versions other than the current one");
    }
    retired.set(v, decodeSecret(`CRM_PASSWORD_PEPPER_RETIRED[${v}]`, entry.slice(at + 1).trim()));
  }
  return { version, pepper: decodeSecret("CRM_PASSWORD_PEPPER", raw), retired };
}

export interface SessionSigningKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** An Ed25519 key from its 32-byte seed. The public half is derived, never configured beside it. */
export function signingKeyFromSeed(seed: Buffer): SessionSigningKey {
  if (seed.length !== 32) throw new WeakSecretError("CRM_SESSION_KEY", "must decode to a 32-byte Ed25519 seed");
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  const raw = publicKey.export({ format: "der", type: "spki" });
  const kid = `crm-${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
  return { kid, privateKey, publicKey };
}

/**
 * `CRM_SESSION_KEY` — the seed of the key session tokens are signed with — and, while a
 * rotation drains, `CRM_SESSION_KEY_PREVIOUS`, which verifies and never signs. Access tokens
 * live ten minutes, so the previous key can be dropped ten minutes after the switch.
 */
export function sessionKeysFromEnv(env: Readonly<Record<string, string | undefined>>): {
  readonly current: SessionSigningKey;
  readonly previous: SessionSigningKey | null;
} {
  const raw = env["CRM_SESSION_KEY"];
  if (raw === undefined || raw === "") throw new WeakSecretError("CRM_SESSION_KEY", "is not set");
  const seed = (name: string, value: string): Buffer => {
    const bytes = decodeSecret(name, value);
    // A 32-byte seed decodes to exactly 32; raw text longer than that is hashed down rather
    // than truncated, so two operators' differently-long phrases cannot share a prefix key.
    return bytes.length === 32 ? bytes : createHash("sha256").update(bytes).digest();
  };
  const previousRaw = env["CRM_SESSION_KEY_PREVIOUS"];
  return {
    current: signingKeyFromSeed(seed("CRM_SESSION_KEY", raw)),
    previous: previousRaw === undefined || previousRaw === "" ? null : signingKeyFromSeed(seed("CRM_SESSION_KEY_PREVIOUS", previousRaw)),
  };
}
