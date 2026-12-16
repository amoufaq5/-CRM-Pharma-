import { describe, expect, it } from "vitest";

import { SignInClient, sessionFromTokens, type Tokens } from "./signin-api.js";

const TOKENS: Tokens = {
  access_token: "a.b.c",
  token_type: "Bearer",
  expires_in: 600,
  refresh_token: "crt.t.x",
  tenant: "11111111-1111-4111-8111-111111111111",
  rep_profile_id: "22222222-2222-4222-8222-222222222222",
  session_id: "33333333-3333-4333-8333-333333333333",
};

function fake(status: number, body: unknown, contentType = "application/json"): { fetch: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": contentType } });
    }) as unknown as typeof fetch,
  };
}

describe("SignInClient", () => {
  it("signs in and reads a session out of the answer", async () => {
    const f = fake(200, { status: "signed_in", ...TOKENS });
    const answer = await new SignInClient("https://api.test", f.fetch).signIn("acme", "rep@acme.test", "a phrase here");
    expect(answer.kind).toBe("ok");
    expect(f.calls[0]!.url).toBe("https://api.test/v1/auth/sign-in");
    expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual({ company: "acme", email: "rep@acme.test", password: "a phrase here" });
  });

  it("reads a first-password ticket as its own answer", async () => {
    const f = fake(200, { status: "password_change_required", ticket: "cst.x.y", expiresAt: "2026-01-01T00:00:00Z" });
    const answer = await new SignInClient("", f.fetch).signIn("acme", "rep@acme.test", "temporary");
    expect(answer.kind === "ok" && answer.value.status === "password_change_required").toBe(true);
  });

  it("does not read a captive portal's 200 page as a session", async () => {
    const f = fake(200, "<html>Log in to the hotel wifi</html>", "text/html");
    const answer = await new SignInClient("", f.fetch).refresh("crt.t.x");
    expect(answer.kind).toBe("network");
  });

  it("keeps a problem's detail and per-field errors", async () => {
    const f = fake(422, { type: "x", title: "Validation failed", detail: "not valid", errors: { companyCode: "taken" } });
    const answer = await new SignInClient("", f.fetch).authorised("tok", "PUT", "/v1/admin/sign-in/policy", null, {});
    expect(answer).toEqual({ kind: "refused", status: 422, detail: "not valid", errors: { companyCode: "taken" } });
    expect((f.calls[0]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer tok");
  });

  it("calls a failed fetch offline rather than throwing", async () => {
    const client = new SignInClient("", (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    expect((await client.methods("acme")).kind).toBe("network");
  });

  it("builds the company sign-in URL with the challenge and S256", () => {
    const url = new URL(new SignInClient("https://api.test").ssoStartUrl({ company: "acme", redirectUri: "https://app.test/", state: "s1", codeChallenge: "c1" }));
    expect(url.pathname).toBe("/v1/auth/sso/start");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      company: "acme",
      redirect_uri: "https://app.test/",
      state: "s1",
      code_challenge: "c1",
      code_challenge_method: "S256",
    });
  });
});

describe("sessionFromTokens", () => {
  it("expires a minute early and keeps the refresh token, tenant and rep", () => {
    const s = sessionFromTokens(TOKENS, 1_000_000);
    expect(s).toEqual({
      accessToken: "a.b.c",
      expiresAt: 1_000_000 + 540_000,
      refreshToken: "crt.t.x",
      tenantId: TOKENS.tenant,
      repProfileId: TOKENS.rep_profile_id,
    });
  });
});
