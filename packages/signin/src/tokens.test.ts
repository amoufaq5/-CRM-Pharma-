import { createHash, verify } from "node:crypto";
import { describe, expect, it } from "vitest";

import { Admission, DerivationBusyError } from "./admission.js";
import { composeResetMessage } from "./mailer.js";
import { issuerProblem, redirectUriProblem, redirectWith } from "./redirect-uri.js";
import { WeakSecretError, pepperRingFromEnv, sessionKeysFromEnv, signingKeyFromSeed } from "./secrets.js";
import { ACCESS_TOKEN_SECONDS, SESSION_AUDIENCE, mintAccessToken, mintSecret, parseSecret, pkceMatches } from "./tokens.js";

const TENANT = "0a0a0a0a-1111-2222-3333-444444444444";
const SEED = Buffer.from("00112233445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f", "hex");

describe("one-shot secrets", () => {
  it("name their tenant and hash to what is stored, and nothing else parses", () => {
    const s = mintSecret("crt", TENANT);
    expect(s.value).toMatch(new RegExp(`^crt\\.${TENANT}\\.[A-Za-z0-9_-]{43}$`));
    const parsed = parseSecret("crt", s.value);
    expect(parsed?.tenantId).toBe(TENANT);
    expect(parsed?.hash.equals(s.hash)).toBe(true);
    expect(parseSecret("cac", s.value)).toBeNull();
    expect(parseSecret("crt", `crt.not-a-tenant.${"a".repeat(43)}`)).toBeNull();
    expect(parseSecret("crt", "eyJhbGciOi.x.y")).toBeNull();
  });

  it("checks PKCE S256 only", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(pkceMatches(verifier, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")).toBe(true);
    expect(pkceMatches(verifier, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cN")).toBe(false);
    expect(pkceMatches("short", "anything")).toBe(false);
  });
});

describe("access tokens", () => {
  it("are EdDSA JWTs with the session, the tenant and a ten-minute life", () => {
    const key = signingKeyFromSeed(SEED);
    const now = new Date("2026-12-16T10:00:00Z");
    const token = mintAccessToken(key, {
      issuer: "https://crm.example.com",
      tenantId: TENANT,
      subject: "crm:abc",
      repProfileId: "rep-1",
      sessionId: "sess-1",
      method: "password",
      authenticatedAt: new Date("2026-12-16T09:55:00Z"),
      now,
    });
    const [h, p, s] = token.split(".") as [string, string, string];
    expect(verify(null, Buffer.from(`${h}.${p}`), key.publicKey, Buffer.from(s, "base64url"))).toBe(true);
    const header = JSON.parse(Buffer.from(h, "base64url").toString());
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(header).toMatchObject({ alg: "EdDSA", kid: key.kid });
    expect(claims).toMatchObject({ aud: SESSION_AUDIENCE, tenant: TENANT, sid: "sess-1", sub: "crm:abc", amr: ["pwd"] });
    expect(claims.exp - claims.iat).toBe(ACCESS_TOKEN_SECONDS);
    expect(claims.auth_time).toBe(Math.floor(new Date("2026-12-16T09:55:00Z").getTime() / 1000));
  });
});

describe("secrets from the environment", () => {
  it("refuses a missing, short, uniform or placeholder pepper", () => {
    expect(() => pepperRingFromEnv({})).toThrow(WeakSecretError);
    expect(() => pepperRingFromEnv({ CRM_PASSWORD_PEPPER: "short" })).toThrow(/32 bytes/);
    expect(() => pepperRingFromEnv({ CRM_PASSWORD_PEPPER: "a".repeat(64) })).toThrow(/distinct/);
    expect(() => pepperRingFromEnv({ CRM_PASSWORD_PEPPER: "REPLACE_WITH_32_PLUS_RANDOM_CHARS_xyz123" })).toThrow(/placeholder/);
    const ring = pepperRingFromEnv({
      CRM_PASSWORD_PEPPER: SEED.toString("base64"),
      CRM_PASSWORD_PEPPER_VERSION: "2",
      CRM_PASSWORD_PEPPER_RETIRED: `1:${Buffer.from("an old pepper that was random enough, honestly").toString("base64")}`,
    });
    expect(ring.version).toBe(2);
    expect(ring.pepper.equals(SEED)).toBe(true);
    expect(ring.retired.has(1)).toBe(true);
  });

  it("derives the public half of the session key, and a previous key verifies only", () => {
    const keys = sessionKeysFromEnv({ CRM_SESSION_KEY: SEED.toString("base64"), CRM_SESSION_KEY_PREVIOUS: createHash("sha256").update("x").digest("base64") });
    expect(keys.current.kid).toMatch(/^crm-[0-9a-f]{16}$/);
    expect(keys.previous?.kid).not.toBe(keys.current.kid);
    expect(() => sessionKeysFromEnv({})).toThrow(/CRM_SESSION_KEY is not set/);
  });
});

describe("redirect URIs and issuers", () => {
  it("accepts the three RFC 8252 kinds and refuses the rest", () => {
    expect(redirectUriProblem("https://crm.example.com/")).toBeNull();
    expect(redirectUriProblem("http://127.0.0.1:8080/cb")).toBeNull();
    expect(redirectUriProblem("com.example.crm:/oauth")).toBeNull();
    expect(redirectUriProblem("http://crm.example.com/")).toBe("insecure_http");
    expect(redirectUriProblem("crm:/oauth")).toBe("scheme_not_reverse_dns");
    expect(redirectUriProblem("https://crm.example.com/#x")).toBe("has_fragment");
    expect(redirectUriProblem("https://u:p@crm.example.com/")).toBe("has_credentials");
    expect(redirectUriProblem("not a uri")).toBe("not_a_uri");
  });

  it("puts the code on a private-use scheme redirect intact", () => {
    expect(redirectWith("com.example.crm:/oauth", { code: "a.b.c", state: "s" })).toBe("com.example.crm:/oauth?code=a.b.c&state=s");
  });

  it("wants an https issuer, or a loopback one", () => {
    expect(issuerProblem("https://login.microsoftonline.com/tid/v2.0")).toBeNull();
    expect(issuerProblem("http://127.0.0.1:9999")).toBeNull();
    expect(issuerProblem("http://idp.example.com")).toBe("insecure_http");
    expect(issuerProblem("ftp://idp")).toBe("not_a_uri");
  });
});

describe("the derivation admission", () => {
  it("never runs more than its concurrency, and refuses past its waiting limit", async () => {
    const admission = new Admission(2, 1);
    let running = 0;
    let peak = 0;
    const release: (() => void)[] = [];
    const job = () =>
      admission.run(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise<void>((r) => release.push(r));
        running -= 1;
      });
    const a = job();
    const b = job();
    const c = job();
    await expect(job()).rejects.toThrow(DerivationBusyError);
    await new Promise((r) => setTimeout(r, 0));
    release.shift()?.();
    await new Promise((r) => setTimeout(r, 0));
    while (release.length > 0) {
      release.shift()?.();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all([a, b, c]);
    expect(peak).toBe(2);
  });
});

describe("the reset email", () => {
  it("carries the link and nothing from the account", () => {
    const msg = composeResetMessage({
      from: "crm@example.com",
      to: "rep@example.com",
      displayName: "Rana Haddad",
      link: "https://crm.example.com/#/reset?ticket=cst.x.y",
      expiresAt: new Date("2026-12-16T11:00:00Z"),
      nowMs: Date.parse("2026-12-16T10:00:00Z"),
    });
    expect(msg).toContain("Subject: Reset your CRM password");
    expect(msg).toContain("https://crm.example.com/#/reset?ticket=cst.x.y");
    expect(msg).toContain("2026-12-16 11:00 UTC");
    expect(msg).toContain("Content-Transfer-Encoding: 7bit");
  });

  it("base64-encodes a body with an Arabic name rather than sending raw high bytes", () => {
    const msg = composeResetMessage({
      from: "crm@example.com",
      to: "rep@example.com",
      displayName: "رنا حداد",
      link: "https://crm.example.com/#/reset?ticket=t",
      expiresAt: new Date(),
      nowMs: Date.now(),
    });
    expect(msg).toContain("Content-Transfer-Encoding: base64");
    expect(msg).not.toMatch(/[^\x00-\x7f]/);
  });
});
