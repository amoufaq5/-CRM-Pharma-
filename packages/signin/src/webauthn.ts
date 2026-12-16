import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";

import { decodeCbor, decodeCborItem, type CborValue } from "./cbor.js";

/**
 * Passkeys: WebAuthn Level 2 registration and authentication ceremonies, server side
 * (docs/ADR-0007). No dependency, for `cbor.ts`'s reason.
 *
 * What is checked, in the order §7.1 and §7.2 give it, and what is deliberately not:
 *
 *   * `clientDataJSON.type`, `challenge` and `origin` — the origin against an allow-list, so a
 *     phishing page on another domain cannot use a challenge it relayed;
 *   * the RP ID hash in the authenticator data, so a credential scoped to another site cannot
 *     answer for this one;
 *   * User Presence AND User Verification. UV is REQUIRED: a passkey here replaces a password, so
 *     it has to prove the person (biometric or device PIN), not that somebody holds an unlocked
 *     phone;
 *   * the signature over `authenticatorData ‖ SHA-256(clientDataJSON)`, for ES256, EdDSA and RS256;
 *   * the signature counter, where the authenticator keeps one: a counter that does not move
 *     forward is the clone signal §6.1.1 describes, and is refused;
 *   * NOT the attestation statement. Registration asks for `attestation: "none"`, and an
 *     attestation that is not checked against a trust store would be decoration: the CRM does
 *     not restrict which authenticator a rep may use, so it neither asks nor pretends to verify.
 */

export class WebAuthnError extends Error {
  constructor(
    readonly reason:
      | "malformed"
      | "wrong_type"
      | "wrong_challenge"
      | "wrong_origin"
      | "wrong_rp"
      | "user_not_present"
      | "user_not_verified"
      | "no_credential_data"
      | "unsupported_algorithm"
      | "bad_signature"
      | "counter_regressed"
      | "wrong_user"
      | "credential_mismatch",
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = "WebAuthnError";
  }
}

export interface RelyingParty {
  /** The RP ID: a registrable domain, e.g. `crm.example.com`. */
  readonly id: string;
  readonly name: string;
  /**
   * Origins a ceremony may come from: the web app's, and for an Android app using the platform
   * API, `android:apk-key-hash:<base64url sha256 of the signing certificate>`.
   */
  readonly origins: readonly string[];
}

export const COSE_ES256 = -7;
export const COSE_EDDSA = -8;
export const COSE_RS256 = -257;
export type CoseAlgorithm = typeof COSE_ES256 | typeof COSE_EDDSA | typeof COSE_RS256;
export const SUPPORTED_ALGORITHMS: readonly CoseAlgorithm[] = [COSE_ES256, COSE_EDDSA, COSE_RS256];

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_AT = 0x40;

export function b64urlDecode(value: string, field: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new WebAuthnError("malformed", `${field} is not base64url`);
  return Buffer.from(value, "base64url");
}

interface ClientData {
  readonly type: string;
  readonly challenge: string;
  readonly origin: string;
  readonly crossOrigin?: boolean;
}

function readClientData(encoded: string): { readonly data: ClientData; readonly raw: Buffer } {
  const raw = b64urlDecode(encoded, "clientDataJSON");
  let data: unknown;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new WebAuthnError("malformed", "clientDataJSON is not JSON");
  }
  const d = data as Record<string, unknown>;
  if (typeof d["type"] !== "string" || typeof d["challenge"] !== "string" || typeof d["origin"] !== "string") {
    throw new WebAuthnError("malformed", "clientDataJSON lacks type, challenge or origin");
  }
  return {
    raw,
    data: {
      type: d["type"],
      challenge: d["challenge"],
      origin: d["origin"],
      ...(typeof d["crossOrigin"] === "boolean" ? { crossOrigin: d["crossOrigin"] } : {}),
    },
  };
}

function checkClientData(data: ClientData, type: string, rp: RelyingParty, expectedChallenge: string): void {
  if (data.type !== type) throw new WebAuthnError("wrong_type", `expected ${type}, got ${data.type}`);
  // Compared as strings of the same encoding: the challenge was issued base64url without
  // padding and the browser echoes it that way (§5.8.1).
  if (data.challenge !== expectedChallenge) throw new WebAuthnError("wrong_challenge", "the challenge is not the one issued");
  if (!rp.origins.includes(data.origin)) throw new WebAuthnError("wrong_origin", `origin ${data.origin} is not allowed`);
  if (data.crossOrigin === true) throw new WebAuthnError("wrong_origin", "a cross-origin iframe ceremony is not accepted");
}

export interface AuthenticatorData {
  readonly rpIdHash: Buffer;
  readonly flags: number;
  readonly signCount: number;
  readonly attested?: {
    readonly aaguid: Buffer;
    readonly credentialId: Buffer;
    readonly cose: ReadonlyMap<CborValue, CborValue>;
  };
}

export function parseAuthenticatorData(bytes: Buffer): AuthenticatorData {
  if (bytes.length < 37) throw new WebAuthnError("malformed", "authenticator data is shorter than 37 bytes");
  const rpIdHash = bytes.subarray(0, 32);
  const flags = bytes[32]!;
  const signCount = bytes.readUInt32BE(33);
  if ((flags & FLAG_AT) === 0) return { rpIdHash, flags, signCount };
  if (bytes.length < 55) throw new WebAuthnError("malformed", "attested credential data is truncated");
  const aaguid = bytes.subarray(37, 53);
  const idLength = bytes.readUInt16BE(53);
  if (idLength < 16 || idLength > 1023 || bytes.length < 55 + idLength) {
    throw new WebAuthnError("malformed", "credential id length is out of range");
  }
  const credentialId = bytes.subarray(55, 55 + idLength);
  let item;
  try {
    item = decodeCborItem(bytes, 55 + idLength);
  } catch (err) {
    throw new WebAuthnError("malformed", `credential public key: ${(err as Error).message}`);
  }
  if (!(item.value instanceof Map)) throw new WebAuthnError("malformed", "credential public key is not a COSE map");
  return { rpIdHash, flags, signCount, attested: { aaguid, credentialId, cose: item.value } };
}

function bytesField(map: ReadonlyMap<CborValue, CborValue>, key: number, name: string): Buffer {
  const v = map.get(key);
  if (!(v instanceof Uint8Array)) throw new WebAuthnError("malformed", `COSE key lacks ${name}`);
  return Buffer.from(v);
}

/** A COSE_Key (RFC 9053) as a node public key, refusing anything but the three offered. */
export function coseToPublicKey(cose: ReadonlyMap<CborValue, CborValue>): { readonly key: KeyObject; readonly algorithm: CoseAlgorithm } {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (alg === COSE_ES256 && kty === 2 && cose.get(-1) === 1) {
    const jwk = { kty: "EC", crv: "P-256", x: bytesField(cose, -2, "x").toString("base64url"), y: bytesField(cose, -3, "y").toString("base64url") };
    return { key: createPublicKey({ key: jwk, format: "jwk" }), algorithm: COSE_ES256 };
  }
  if (alg === COSE_EDDSA && kty === 1 && cose.get(-1) === 6) {
    const jwk = { kty: "OKP", crv: "Ed25519", x: bytesField(cose, -2, "x").toString("base64url") };
    return { key: createPublicKey({ key: jwk, format: "jwk" }), algorithm: COSE_EDDSA };
  }
  if (alg === COSE_RS256 && kty === 3) {
    const jwk = { kty: "RSA", n: bytesField(cose, -1, "n").toString("base64url"), e: bytesField(cose, -2, "e").toString("base64url") };
    const key = createPublicKey({ key: jwk, format: "jwk" });
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new WebAuthnError("unsupported_algorithm", "RSA keys under 2048 bits are refused");
    return { key, algorithm: COSE_RS256 };
  }
  throw new WebAuthnError("unsupported_algorithm", `COSE kty ${String(kty)} alg ${String(alg)} is not accepted (ES256, EdDSA, RS256)`);
}

function checkFlags(flags: number): void {
  if ((flags & FLAG_UP) === 0) throw new WebAuthnError("user_not_present", "the authenticator did not test user presence");
  if ((flags & FLAG_UV) === 0) throw new WebAuthnError("user_not_verified", "the authenticator did not verify the user");
}

function rpIdHash(rp: RelyingParty): Buffer {
  return createHash("sha256").update(rp.id).digest();
}

export interface RegistrationResponseJSON {
  readonly id: string;
  readonly rawId: string;
  readonly type: string;
  readonly response: {
    readonly clientDataJSON: string;
    readonly attestationObject: string;
    readonly transports?: readonly string[];
  };
}

export interface VerifiedRegistration {
  readonly credentialId: string;
  readonly publicKeySpki: Buffer;
  readonly algorithm: CoseAlgorithm;
  readonly signCount: number;
  readonly aaguid: string | null;
  readonly backupEligible: boolean;
  readonly transports: readonly string[];
}

const KNOWN_TRANSPORTS = new Set(["usb", "nfc", "ble", "internal", "hybrid", "smart-card"]);

export function verifyRegistration(input: {
  readonly rp: RelyingParty;
  readonly expectedChallenge: string;
  readonly response: RegistrationResponseJSON;
}): VerifiedRegistration {
  const { rp, response } = input;
  if (response.type !== "public-key") throw new WebAuthnError("malformed", "type is not public-key");
  const { data } = readClientData(response.response.clientDataJSON);
  checkClientData(data, "webauthn.create", rp, input.expectedChallenge);

  let attestation: CborValue;
  try {
    attestation = decodeCbor(b64urlDecode(response.response.attestationObject, "attestationObject"));
  } catch (err) {
    if (err instanceof WebAuthnError) throw err;
    throw new WebAuthnError("malformed", `attestationObject: ${(err as Error).message}`);
  }
  if (!(attestation instanceof Map)) throw new WebAuthnError("malformed", "attestationObject is not a map");
  const authData = attestation.get("authData");
  if (!(authData instanceof Uint8Array)) throw new WebAuthnError("malformed", "attestationObject lacks authData");

  const parsed = parseAuthenticatorData(Buffer.from(authData));
  if (!parsed.rpIdHash.equals(rpIdHash(rp))) throw new WebAuthnError("wrong_rp", "the credential is scoped to another relying party");
  checkFlags(parsed.flags);
  if (parsed.attested === undefined) throw new WebAuthnError("no_credential_data", "registration carried no credential");

  const credentialId = parsed.attested.credentialId.toString("base64url");
  if (credentialId !== response.rawId || response.id !== response.rawId) {
    throw new WebAuthnError("credential_mismatch", "rawId does not match the credential the authenticator created");
  }
  const { key, algorithm } = coseToPublicKey(parsed.attested.cose);
  const aaguidHex = parsed.attested.aaguid.toString("hex");
  return {
    credentialId,
    publicKeySpki: key.export({ format: "der", type: "spki" }),
    algorithm,
    signCount: parsed.signCount,
    aaguid: /^0+$/.test(aaguidHex)
      ? null
      : `${aaguidHex.slice(0, 8)}-${aaguidHex.slice(8, 12)}-${aaguidHex.slice(12, 16)}-${aaguidHex.slice(16, 20)}-${aaguidHex.slice(20)}`,
    backupEligible: (parsed.flags & FLAG_BE) !== 0,
    transports: (response.response.transports ?? []).filter((t) => KNOWN_TRANSPORTS.has(t)),
  };
}

export interface AssertionResponseJSON {
  readonly id: string;
  readonly rawId: string;
  readonly type: string;
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly userHandle?: string | null;
  };
}

export interface StoredCredential {
  readonly publicKeySpki: Buffer;
  readonly algorithm: number;
  readonly signCount: number;
}

export function verifyAssertion(input: {
  readonly rp: RelyingParty;
  readonly expectedChallenge: string;
  readonly response: AssertionResponseJSON;
  readonly credential: StoredCredential;
  /** The rep the credential belongs to, as the 16 bytes the registration used as `user.id`. */
  readonly expectedUserHandle: Buffer;
}): { readonly signCount: number } {
  const { rp, response, credential } = input;
  if (response.type !== "public-key" || response.id !== response.rawId) {
    throw new WebAuthnError("malformed", "not a public-key assertion");
  }
  const { data, raw: clientDataRaw } = readClientData(response.response.clientDataJSON);
  checkClientData(data, "webauthn.get", rp, input.expectedChallenge);

  const authBytes = b64urlDecode(response.response.authenticatorData, "authenticatorData");
  const parsed = parseAuthenticatorData(authBytes);
  if (!parsed.rpIdHash.equals(rpIdHash(rp))) throw new WebAuthnError("wrong_rp", "the assertion is for another relying party");
  checkFlags(parsed.flags);

  // A discoverable credential returns the user handle; when it does, it must be this rep's.
  const handle = response.response.userHandle;
  if (handle !== undefined && handle !== null && handle !== "") {
    if (!b64urlDecode(handle, "userHandle").equals(input.expectedUserHandle)) {
      throw new WebAuthnError("wrong_user", "the passkey answered for a different user");
    }
  }

  const signed = Buffer.concat([authBytes, createHash("sha256").update(clientDataRaw).digest()]);
  const signature = b64urlDecode(response.response.signature, "signature");
  const key = createPublicKey({ key: credential.publicKeySpki, format: "der", type: "spki" });
  let ok: boolean;
  switch (credential.algorithm) {
    case COSE_ES256:
      ok = cryptoVerify("sha256", signed, { key, dsaEncoding: "der" }, signature);
      break;
    case COSE_EDDSA:
      ok = cryptoVerify(null, signed, key, signature);
      break;
    case COSE_RS256:
      ok = cryptoVerify("sha256", signed, key, signature);
      break;
    default:
      throw new WebAuthnError("unsupported_algorithm", `stored algorithm ${credential.algorithm}`);
  }
  if (!ok) throw new WebAuthnError("bad_signature", "the assertion signature does not verify");

  // §6.1.1: an authenticator that keeps a counter must move it forward. Both zero is a synced
  // passkey that keeps none, which is legitimate and common.
  if ((parsed.signCount !== 0 || credential.signCount !== 0) && parsed.signCount <= credential.signCount) {
    throw new WebAuthnError("counter_regressed", "the signature counter did not advance; the authenticator may have been cloned");
  }
  return { signCount: parsed.signCount };
}

/** The 16 bytes of a rep's UUID — the `user.id` a registration hands the authenticator. */
export function userHandleOf(repProfileId: string): Buffer {
  return Buffer.from(repProfileId.replace(/-/g, ""), "hex");
}
