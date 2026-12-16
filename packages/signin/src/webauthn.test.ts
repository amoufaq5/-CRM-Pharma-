import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { decodeCbor, encodeCbor, CborError } from "./cbor.js";
import { SoftwareAuthenticator } from "./software-authenticator.js";
import {
  COSE_EDDSA,
  COSE_ES256,
  WebAuthnError,
  coseToPublicKey,
  userHandleOf,
  verifyAssertion,
  verifyRegistration,
  type RelyingParty,
} from "./webauthn.js";

const RP: RelyingParty = { id: "crm.example.com", name: "CRM", origins: ["https://crm.example.com"] };
const REP = "11111111-2222-3333-4444-555555555555";
const CHALLENGE = "c2VydmVyLWlzc3VlZC1jaGFsbGVuZ2UtMTIzNDU2";

function register(auth: SoftwareAuthenticator, over: Partial<{ origin: string; rpId: string; uv: boolean; challenge: string }> = {}) {
  return auth.create({
    rpId: over.rpId ?? RP.id,
    origin: over.origin ?? RP.origins[0]!,
    challenge: over.challenge ?? CHALLENGE,
    userId: userHandleOf(REP).toString("base64url"),
    ...(over.uv !== undefined ? { userVerified: over.uv } : {}),
  });
}

function reason(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof WebAuthnError) return err.reason;
    throw err;
  }
  return "accepted";
}

describe("CBOR", () => {
  it("round-trips the shapes WebAuthn uses", () => {
    const value = new Map<number | string, unknown>([
      [1, 2],
      [-1, 1],
      ["fmt", "none"],
      [-2, new Uint8Array([1, 2, 3])],
      ["list", [true, false, null, 300, -70000]],
    ]);
    expect(decodeCbor(encodeCbor(value as never))).toEqual(value);
  });

  it("refuses what WebAuthn never sends, rather than guessing", () => {
    expect(() => decodeCbor(Uint8Array.of(0xf9, 0x3c, 0x00))).toThrow(CborError); // a half-float
    expect(() => decodeCbor(Uint8Array.of(0xc1, 0x00))).toThrow(CborError); // a tag
    expect(() => decodeCbor(Uint8Array.of(0x9f))).toThrow(CborError); // indefinite length
    expect(() => decodeCbor(Uint8Array.of(0x42, 0x01))).toThrow(/truncated/);
    expect(() => decodeCbor(Uint8Array.of(0x01, 0x02))).toThrow(/trailing/);
    expect(() => decodeCbor(encodeCbor(new Map([[1, 1]])).slice(0, 1))).toThrow(CborError);
  });
});

describe("WebAuthn registration", () => {
  it("accepts a resident ES256 credential with user verification", () => {
    const auth = new SoftwareAuthenticator(COSE_ES256);
    const reg = verifyRegistration({ rp: RP, expectedChallenge: CHALLENGE, response: register(auth) });
    expect(reg.credentialId).toBe(auth.id);
    expect(reg.algorithm).toBe(COSE_ES256);
    expect(reg.backupEligible).toBe(true);
    expect(reg.transports).toEqual(["internal", "hybrid"]);
    expect(reg.aaguid).toBeNull();
  });

  it("accepts an EdDSA credential", () => {
    const auth = new SoftwareAuthenticator(COSE_EDDSA);
    expect(verifyRegistration({ rp: RP, expectedChallenge: CHALLENGE, response: register(auth) }).algorithm).toBe(COSE_EDDSA);
  });

  it("refuses another origin, another RP, a replayed challenge and no user verification", () => {
    const auth = new SoftwareAuthenticator();
    expect(reason(() => verifyRegistration({ rp: RP, expectedChallenge: CHALLENGE, response: register(auth, { origin: "https://evil.example" }) }))).toBe("wrong_origin");
    expect(reason(() => verifyRegistration({ rp: RP, expectedChallenge: CHALLENGE, response: register(auth, { rpId: "evil.example" }) }))).toBe("wrong_rp");
    expect(reason(() => verifyRegistration({ rp: RP, expectedChallenge: "somethingelse-entirely-0000", response: register(auth) }))).toBe("wrong_challenge");
    expect(reason(() => verifyRegistration({ rp: RP, expectedChallenge: CHALLENGE, response: register(auth, { uv: false }) }))).toBe("user_not_verified");
  });

  it("refuses a rawId that is not the credential the authenticator made", () => {
    const auth = new SoftwareAuthenticator();
    const response = register(auth);
    const forged = { ...response, id: "AAAAAAAAAAAAAAAAAAAAAA", rawId: "AAAAAAAAAAAAAAAAAAAAAA" };
    expect(reason(() => verifyRegistration({ rp: RP, expectedChallenge: CHALLENGE, response: forged }))).toBe("credential_mismatch");
  });

  it("refuses an unsupported key type and a short RSA key", () => {
    expect(() => coseToPublicKey(new Map([[1, 2], [3, -35], [-1, 2]]))).toThrow(/not accepted/);
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const jwk = publicKey.export({ format: "jwk" });
    const cose = new Map<number, number | Uint8Array>([
      [1, 3],
      [3, -257],
      [-1, Buffer.from(jwk.n!, "base64url")],
      [-2, Buffer.from(jwk.e!, "base64url")],
    ]);
    expect(() => coseToPublicKey(cose)).toThrow(/2048/);
  });
});

describe("WebAuthn assertion", () => {
  const setup = (alg: typeof COSE_ES256 | typeof COSE_EDDSA = COSE_ES256, counter = 0) => {
    const auth = new SoftwareAuthenticator(alg, { counter });
    const reg = verifyRegistration({ rp: RP, expectedChallenge: CHALLENGE, response: register(auth) });
    const stored = { publicKeySpki: reg.publicKeySpki, algorithm: reg.algorithm, signCount: reg.signCount };
    return { auth, stored };
  };
  const NEXT = "bmV4dC1jaGFsbGVuZ2UtZm9yLXNpZ24taW4tMDAwMQ";

  it("verifies a signature from the registered key, for both algorithms", () => {
    for (const alg of [COSE_ES256, COSE_EDDSA] as const) {
      const { auth, stored } = setup(alg);
      const response = auth.get({ rpId: RP.id, origin: RP.origins[0]!, challenge: NEXT });
      expect(verifyAssertion({ rp: RP, expectedChallenge: NEXT, response, credential: stored, expectedUserHandle: userHandleOf(REP) }).signCount).toBe(0);
    }
  });

  it("refuses a key that is not the registered one", () => {
    const { stored } = setup();
    const other = new SoftwareAuthenticator();
    register(other);
    const response = other.get({ rpId: RP.id, origin: RP.origins[0]!, challenge: NEXT });
    expect(reason(() => verifyAssertion({ rp: RP, expectedChallenge: NEXT, response, credential: stored, expectedUserHandle: userHandleOf(REP) }))).toBe("bad_signature");
  });

  it("refuses a passkey answering for another user, and no user verification", () => {
    const { auth, stored } = setup();
    const response = auth.get({ rpId: RP.id, origin: RP.origins[0]!, challenge: NEXT });
    expect(
      reason(() =>
        verifyAssertion({ rp: RP, expectedChallenge: NEXT, response, credential: stored, expectedUserHandle: userHandleOf("99999999-2222-3333-4444-555555555555") }),
      ),
    ).toBe("wrong_user");
    const noUv = auth.get({ rpId: RP.id, origin: RP.origins[0]!, challenge: NEXT, userVerified: false });
    expect(reason(() => verifyAssertion({ rp: RP, expectedChallenge: NEXT, response: noUv, credential: stored, expectedUserHandle: userHandleOf(REP) }))).toBe("user_not_verified");
  });

  it("advances a counter, and refuses one that did not move (a cloned authenticator)", () => {
    const { auth, stored } = setup(COSE_ES256, 5);
    const first = auth.get({ rpId: RP.id, origin: RP.origins[0]!, challenge: NEXT });
    const { signCount } = verifyAssertion({ rp: RP, expectedChallenge: NEXT, response: first, credential: stored, expectedUserHandle: userHandleOf(REP) });
    expect(signCount).toBe(6);
    const clone = auth.get({ rpId: RP.id, origin: RP.origins[0]!, challenge: NEXT, freezeCounter: true });
    expect(
      reason(() => verifyAssertion({ rp: RP, expectedChallenge: NEXT, response: clone, credential: { ...stored, signCount }, expectedUserHandle: userHandleOf(REP) })),
    ).toBe("counter_regressed");
  });

  it("refuses a challenge it did not issue and a tampered client data", () => {
    const { auth, stored } = setup();
    const response = auth.get({ rpId: RP.id, origin: RP.origins[0]!, challenge: NEXT });
    expect(reason(() => verifyAssertion({ rp: RP, expectedChallenge: CHALLENGE, response, credential: stored, expectedUserHandle: userHandleOf(REP) }))).toBe("wrong_challenge");
    const tampered = {
      ...response,
      response: {
        ...response.response,
        clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: NEXT, origin: RP.origins[0], extra: 1 })).toString("base64url"),
      },
    };
    expect(reason(() => verifyAssertion({ rp: RP, expectedChallenge: NEXT, response: tampered, credential: stored, expectedUserHandle: userHandleOf(REP) }))).toBe("bad_signature");
  });
});
