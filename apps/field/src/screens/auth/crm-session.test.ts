import { describe, expect, it } from "vitest";

import type { Session } from "../../auth.js";
import { beginCompanySignIn, completeCompanySignIn, refreshSession, type PendingStore } from "./crm-session.js";
import { SignInClient } from "./signin-api.js";

const TOKENS = {
  access_token: "new.access.token",
  token_type: "Bearer",
  expires_in: 600,
  refresh_token: "crt.t.next",
  tenant: "11111111-1111-4111-8111-111111111111",
  rep_profile_id: "22222222-2222-4222-8222-222222222222",
  session_id: "33333333-3333-4333-8333-333333333333",
};

function server(responses: { status: number; body?: unknown }[] | "offline"): { client: SignInClient; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls.push(String(init.body));
    if (responses === "offline") throw new TypeError("Failed to fetch");
    const next = responses.shift() ?? { status: 500 };
    return new Response(next.body === undefined ? "" : JSON.stringify(next.body), { status: next.status });
  }) as unknown as typeof fetch;
  return { client: new SignInClient("", fetchImpl), calls };
}

function memory(initial: Session | null): { read: () => Session | null; write: (s: Session) => void; value: () => Session | null } {
  let value = initial;
  return { read: () => value, write: (s) => (value = s), value: () => value };
}

const NOW = 10_000_000;
const expiring: Session = { accessToken: "old", expiresAt: NOW + 30_000, refreshToken: "crt.t.old", tenantId: TOKENS.tenant };

describe("refreshSession", () => {
  it("does nothing while the token has minutes left", async () => {
    const s = server([]);
    const store = memory({ ...expiring, expiresAt: NOW + 9 * 60_000 });
    const r = await refreshSession({ client: s.client, ...store, now: () => NOW });
    expect(r.outcome).toBe("still_valid");
    expect(s.calls).toHaveLength(0);
  });

  it("refreshes near expiry and stores the new pair", async () => {
    const s = server([{ status: 200, body: TOKENS }]);
    const store = memory(expiring);
    const r = await refreshSession({ client: s.client, ...store, now: () => NOW });
    expect(r.outcome).toBe("refreshed");
    expect(store.value()?.refreshToken).toBe("crt.t.next");
    expect(JSON.parse(s.calls[0]!)).toEqual({ grant_type: "refresh_token", refresh_token: "crt.t.old" });
  });

  it("is single-flight: two callers share one request, because a refresh token is single-use", async () => {
    const s = server([{ status: 200, body: TOKENS }]);
    const store = memory(expiring);
    const deps = { client: s.client, ...store, now: () => NOW };
    const [a, b] = await Promise.all([refreshSession(deps), refreshSession(deps)]);
    expect(s.calls).toHaveLength(1);
    expect(a).toBe(b);
  });

  it("on 409 (another tab refreshed first) reads what that tab stored, and does not sign out", async () => {
    const s = server([{ status: 409, body: { detail: "refresh_in_flight" } }]);
    const store = memory(expiring);
    const r = await refreshSession({
      client: s.client,
      read: store.read,
      write: store.write,
      now: () => NOW,
      wait: async () => store.write({ ...expiring, accessToken: "from-other-tab", refreshToken: "crt.t.other" }),
    });
    expect(r.outcome).toBe("refreshed");
    expect(r.session?.accessToken).toBe("from-other-tab");
  });

  it("ends the session on 401", async () => {
    const s = server([{ status: 401, body: { detail: "invalid_grant" } }]);
    const r = await refreshSession({ client: s.client, ...memory(expiring), now: () => NOW });
    expect(r).toEqual({ outcome: "ended", session: null });
  });

  it("keeps the session when offline: no signal is not signed out", async () => {
    const s = server("offline");
    const r = await refreshSession({ client: s.client, ...memory(expiring), now: () => NOW });
    expect(r.outcome).toBe("offline");
    expect(r.session?.accessToken).toBe("old");
  });

  it("leaves an external identity provider's session (no refresh token) alone", async () => {
    const s = server([]);
    const r = await refreshSession({ client: s.client, ...memory({ accessToken: "idp", expiresAt: NOW }), now: () => NOW });
    expect(r.outcome).toBe("no_refresh_token");
    expect(s.calls).toHaveLength(0);
  });
});

function pendingStore(): PendingStore & { raw: () => string | null } {
  let v: string | null = null;
  return { get: () => v, set: (x) => (v = x), clear: () => (v = null), raw: () => v };
}

describe("a company sign-in", () => {
  it("stores a verifier and state, and sends an S256 challenge of the verifier", async () => {
    const store = pendingStore();
    const url = new URL(await beginCompanySignIn(new SignInClient("https://api.test"), "acme", "https://app.test/", store));
    const pending = JSON.parse(store.raw()!) as { state: string; verifier: string };
    expect(url.searchParams.get("state")).toBe(pending.state);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pending.verifier)));
    const expected = Buffer.from(digest).toString("base64url");
    expect(url.searchParams.get("code_challenge")).toBe(expected);
  });

  it("leaves a callback it did not start alone", async () => {
    const store = pendingStore();
    store.set(JSON.stringify({ state: "mine", verifier: "v", redirectUri: "r", company: "acme" }));
    const result = await completeCompanySignIn(server([]).client, "?code=x&state=not-mine", store);
    expect(result).toEqual({ kind: "not_ours" });
    expect(store.raw()).not.toBeNull();
  });

  it("redeems the code with the stored verifier and redirect", async () => {
    const store = pendingStore();
    store.set(JSON.stringify({ state: "mine", verifier: "the-verifier", redirectUri: "https://app.test/", company: "acme" }));
    const s = server([{ status: 200, body: TOKENS }]);
    const result = await completeCompanySignIn(s.client, "?code=cac.t.x&state=mine&iss=https%3A%2F%2Fcrm.test", store);
    expect(result.kind).toBe("signed_in");
    expect(JSON.parse(s.calls[0]!)).toEqual({
      grant_type: "authorization_code",
      code: "cac.t.x",
      code_verifier: "the-verifier",
      redirect_uri: "https://app.test/",
    });
    expect(store.raw()).toBeNull();
  });

  it("reports the provider's refusal, and spends the pending state", async () => {
    const store = pendingStore();
    store.set(JSON.stringify({ state: "mine", verifier: "v", redirectUri: "r", company: "acme" }));
    const result = await completeCompanySignIn(server([]).client, "?error=access_denied&error_description=not+linked&state=mine", store);
    expect(result).toEqual({ kind: "failed", detail: "not linked" });
    expect(store.raw()).toBeNull();
  });
});
