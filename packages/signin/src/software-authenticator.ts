import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";

import { encodeCbor, type CborEncodable } from "./cbor.js";
import { COSE_EDDSA, COSE_ES256, type AssertionResponseJSON, type RegistrationResponseJSON } from "./webauthn.js";

/**
 * A WebAuthn authenticator in software, for tests: it builds the exact bytes a browser and a
 * platform authenticator would — clientDataJSON, authenticator data, a `none` attestation, a
 * COSE public key, the assertion signature — so the server ceremony is exercised end to end
 * without a browser. Not used by any server code path.
 *
 * Every knob a test needs to make it misbehave is here: a different origin or RP, user
 * verification switched off, a counter that does not advance.
 */
export class SoftwareAuthenticator {
  readonly credentialId: Buffer = randomBytes(32);
  private readonly privateKey: KeyObject;
  private readonly cose: Map<number, number | Uint8Array>;
  private counter: number;
  private userHandle: Buffer | null = null;

  constructor(readonly algorithm: typeof COSE_ES256 | typeof COSE_EDDSA = COSE_ES256, options: { readonly counter?: number } = {}) {
    this.counter = options.counter ?? 0;
    if (algorithm === COSE_ES256) {
      const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const jwk = publicKey.export({ format: "jwk" });
      this.privateKey = privateKey;
      this.cose = new Map<number, number | Uint8Array>([
        [1, 2],
        [3, COSE_ES256],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, "base64url")],
        [-3, Buffer.from(jwk.y!, "base64url")],
      ]);
    } else {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const jwk = publicKey.export({ format: "jwk" });
      this.privateKey = privateKey;
      this.cose = new Map<number, number | Uint8Array>([
        [1, 1],
        [3, COSE_EDDSA],
        [-1, 6],
        [-2, Buffer.from(jwk.x!, "base64url")],
      ]);
    }
  }

  get id(): string {
    return this.credentialId.toString("base64url");
  }

  private authData(rpId: string, flags: number, attested: boolean): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const parts: Buffer[] = [createHash("sha256").update(rpId).digest(), Buffer.of(flags), count];
    if (attested) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(this.credentialId.length);
      parts.push(Buffer.alloc(16), len, this.credentialId, Buffer.from(encodeCbor(this.cose)));
    }
    return Buffer.concat(parts);
  }

  private static clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  create(input: {
    readonly rpId: string;
    readonly origin: string;
    readonly challenge: string;
    readonly userId: string;
    readonly userVerified?: boolean;
  }): RegistrationResponseJSON {
    this.userHandle = Buffer.from(input.userId, "base64url");
    const flags = 0x01 | (input.userVerified === false ? 0 : 0x04) | 0x08 | 0x40;
    const attestationObject = encodeCbor(
      new Map<string, CborEncodable>([
        ["fmt", "none"],
        ["attStmt", new Map<string, CborEncodable>()],
        ["authData", this.authData(input.rpId, flags, true)],
      ]),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: SoftwareAuthenticator.clientData("webauthn.create", input.challenge, input.origin).toString("base64url"),
        attestationObject: Buffer.from(attestationObject).toString("base64url"),
        transports: ["internal", "hybrid"],
      },
    };
  }

  get(input: {
    readonly rpId: string;
    readonly origin: string;
    readonly challenge: string;
    readonly userVerified?: boolean;
    /** Leave the counter where it was, as a cloned authenticator would. */
    readonly freezeCounter?: boolean;
  }): AssertionResponseJSON {
    if (input.freezeCounter !== true && this.counter !== 0) this.counter += 1;
    const flags = 0x01 | (input.userVerified === false ? 0 : 0x04) | 0x08;
    const authenticatorData = this.authData(input.rpId, flags, false);
    const clientData = SoftwareAuthenticator.clientData("webauthn.get", input.challenge, input.origin);
    const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientData).digest()]);
    const signature =
      this.algorithm === COSE_ES256 ? cryptoSign("sha256", signed, this.privateKey) : cryptoSign(null, signed, this.privateKey);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: clientData.toString("base64url"),
        authenticatorData: authenticatorData.toString("base64url"),
        signature: signature.toString("base64url"),
        userHandle: this.userHandle?.toString("base64url") ?? null,
      },
    };
  }
}
