import { describe, expect, it } from "vitest";

import { InvalidCorsOriginError, NATIVE_APP_ORIGINS, corsPolicyFromEnv, decideCors, normaliseOrigin } from "./cors.js";

const policy = corsPolicyFromEnv({ CORS_ALLOWED_ORIGINS: "https://crm.example.com", CORS_ALLOW_NATIVE_APP: "true" });
const req = (method: string, headers: Record<string, string>) => ({ method, headers });

describe("which origins may call the API", () => {
  it("allows nothing when nothing is configured", () => {
    const none = corsPolicyFromEnv({});
    expect(none.origins.size).toBe(0);
    expect(decideCors(none, req("OPTIONS", { origin: "capacitor://localhost", "access-control-request-method": "GET" }))).toMatchObject({
      kind: "refused",
    });
  });

  it("adds the app's two WebView origins only when asked", () => {
    expect([...policy.origins].sort()).toEqual(["capacitor://localhost", "https://crm.example.com", "https://localhost"]);
    expect(NATIVE_APP_ORIGINS).toEqual(["capacitor://localhost", "https://localhost"]);
    expect(corsPolicyFromEnv({ CORS_ALLOW_NATIVE_APP: "false" }).origins.size).toBe(0);
  });

  it("refuses at startup what would never match, or match too much", () => {
    for (const bad of ["*", "https://*.example.com", "https://crm.example.com/", "https://crm.example.com/app", "crm.example.com", "null", "http://crm.example.com"]) {
      expect(() => normaliseOrigin(bad), bad).toThrow(InvalidCorsOriginError);
    }
    expect(() => corsPolicyFromEnv({ CORS_ALLOW_NATIVE_APP: "maybe" })).toThrow(InvalidCorsOriginError);
    expect(normaliseOrigin(" HTTPS://CRM.Example.com:8443 ")).toBe("https://crm.example.com:8443");
    expect(normaliseOrigin("http://localhost:5173")).toBe("http://localhost:5173");
  });
});

describe("answering a cross-origin request", () => {
  it("is not CORS at all without an Origin header — the same-origin web app", () => {
    expect(decideCors(policy, req("GET", {}))).toEqual({ kind: "not_cors" });
  });

  it("answers an allowed preflight with exactly what the app sends, and never credentials", () => {
    const d = decideCors(
      policy,
      req("OPTIONS", {
        origin: "capacitor://localhost",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "Authorization, Content-Type, X-Tenant-Id",
      }),
    );
    expect(d.kind).toBe("preflight");
    const headers = d.kind === "preflight" ? d.headers : {};
    expect(headers["access-control-allow-origin"]).toBe("capacitor://localhost");
    expect(headers["access-control-allow-headers"]).toContain("authorization");
    expect(headers["vary"]).toContain("Origin");
    expect(Object.keys(headers)).not.toContain("access-control-allow-credentials");
    expect(Object.values(headers)).not.toContain("*");
  });

  it("refuses a preflight for a header or a method the app never sends", () => {
    expect(
      decideCors(policy, req("OPTIONS", { origin: "https://localhost", "access-control-request-method": "GET", "access-control-request-headers": "x-api-key" })),
    ).toMatchObject({ kind: "refused" });
    expect(decideCors(policy, req("OPTIONS", { origin: "https://localhost", "access-control-request-method": "TRACE" }))).toMatchObject({
      kind: "refused",
    });
  });

  it("compares origins whole: a lookalike gets nothing", () => {
    for (const origin of ["https://crm.example.com.evil.test", "https://evil-crm.example.com", "capacitor://localhost.evil", "https://localhost:8443"]) {
      expect(decideCors(policy, req("GET", { origin })), origin).toEqual({ kind: "not_allowed" });
    }
  });

  it("puts the origin and the readable headers on an allowed actual request", () => {
    const d = decideCors(policy, req("GET", { origin: "https://crm.example.com" }));
    expect(d).toEqual({
      kind: "allowed",
      headers: {
        "access-control-allow-origin": "https://crm.example.com",
        vary: "Origin",
        "access-control-expose-headers": "x-correlation-id, retry-after",
      },
    });
  });
});
