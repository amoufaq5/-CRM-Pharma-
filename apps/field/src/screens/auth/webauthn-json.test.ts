import { describe, expect, it } from "vitest";

import { assertionJson, creationOptions, fromBase64Url, registrationJson, requestOptions, toBase64Url } from "./webauthn-json.js";

describe("base64url", () => {
  it("round-trips every byte value, unpadded", () => {
    const bytes = new Uint8Array(256).map((_, i) => i);
    const encoded = toBase64Url(bytes);
    expect(encoded).not.toMatch(/[+/=]/);
    expect(new Uint8Array(fromBase64Url(encoded))).toEqual(bytes);
  });
});

describe("options for the browser", () => {
  it("turns the server's registration options into buffers", () => {
    const opts = creationOptions({
      challenge: toBase64Url(new Uint8Array([1, 2, 3])),
      rp: { id: "crm.test", name: "CRM" },
      user: { id: toBase64Url(new Uint8Array(16).fill(7)), name: "rep@acme.test", displayName: "Rania" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      timeout: 300000,
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: [{ id: toBase64Url(new Uint8Array([9, 9])), type: "public-key", transports: ["internal"] }],
    });
    expect(new Uint8Array(opts.challenge as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(new Uint8Array(opts.user.id as ArrayBuffer)).toEqual(new Uint8Array(16).fill(7));
    expect(opts.authenticatorSelection).toEqual({ residentKey: "required", userVerification: "required" });
    expect(new Uint8Array(opts.excludeCredentials![0]!.id as ArrayBuffer)).toEqual(new Uint8Array([9, 9]));
  });

  it("asks for a discoverable credential with user verification on sign-in", () => {
    const opts = requestOptions({ challenge: "AQID", rpId: "crm.test", timeout: 300000 });
    expect(opts.allowCredentials).toEqual([]);
    expect(opts.userVerification).toBe("required");
    expect(opts.rpId).toBe("crm.test");
  });
});

describe("credentials for the server", () => {
  it("encodes a registration and an assertion as base64url strings", () => {
    const buf = (n: number): ArrayBuffer => new Uint8Array([n, n + 1]).buffer;
    const reg = registrationJson({
      id: "AQI",
      rawId: buf(1),
      type: "public-key",
      response: { clientDataJSON: buf(3), attestationObject: buf(5), getTransports: () => ["internal"] },
    } as unknown as PublicKeyCredential);
    expect(reg).toEqual({ id: "AQI", rawId: "AQI", type: "public-key", response: { clientDataJSON: "AwQ", attestationObject: "BQY", transports: ["internal"] } });
    const asn = assertionJson({
      id: "AQI",
      rawId: buf(1),
      type: "public-key",
      response: { clientDataJSON: buf(3), authenticatorData: buf(5), signature: buf(7), userHandle: null },
    } as unknown as PublicKeyCredential);
    expect(asn["response"]).toEqual({ clientDataJSON: "AwQ", authenticatorData: "BQY", signature: "Bwg", userHandle: null });
  });
});
