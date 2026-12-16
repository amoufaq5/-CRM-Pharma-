import { describe, expect, it } from "vitest";

import { callbackFromUrl, isPrivateUseRedirect, localStorageAuth } from "./oidc.js";

const REDIRECT = "com.crossengin.crm:/oauth/callback";

describe("callbackFromUrl", () => {
  it("reads the code and state off the app's own redirect", () => {
    expect(callbackFromUrl(`${REDIRECT}?code=abc&state=xyz`, REDIRECT)).toEqual({ code: "abc", state: "xyz" });
  });

  it("reads an identity provider's refusal", () => {
    expect(callbackFromUrl(`${REDIRECT}?error=access_denied&error_description=no`, REDIRECT)).toEqual({
      error: "access_denied",
      errorDescription: "no",
    });
  });

  it("ignores any URL that is not exactly the redirect, so a stray deep link cannot reach the token exchange", () => {
    expect(callbackFromUrl("com.crossengin.crm:/somewhere-else?code=abc&state=x", REDIRECT)).toBeNull();
    expect(callbackFromUrl("com.attacker.app:/oauth/callback?code=abc&state=x", REDIRECT)).toBeNull();
    expect(callbackFromUrl(`${REDIRECT}/extra?code=abc`, REDIRECT)).toBeNull();
  });

  it("ignores the redirect with neither a code nor an error", () => {
    expect(callbackFromUrl(REDIRECT, REDIRECT)).toBeNull();
    expect(callbackFromUrl(`${REDIRECT}?state=only`, REDIRECT)).toBeNull();
  });

  it("drops a fragment after the query", () => {
    expect(callbackFromUrl(`${REDIRECT}?code=abc&state=s#frag`, REDIRECT)).toEqual({ code: "abc", state: "s" });
  });
});

describe("isPrivateUseRedirect", () => {
  it("accepts a reverse-domain scheme with a single slash (RFC 8252 §7.1)", () => {
    expect(isPrivateUseRedirect(REDIRECT)).toBe(true);
  });
  it("refuses http(s), a dotless scheme, and the `scheme://` form", () => {
    expect(isPrivateUseRedirect("https://crm.example/cb")).toBe(false);
    expect(isPrivateUseRedirect("crm:/oauth/callback")).toBe(false);
    expect(isPrivateUseRedirect("com.crossengin.crm://oauth/callback")).toBe(false);
  });
});

describe("localStorageAuth", () => {
  it("keeps the verifier across a restart of the WebView, and survives blocked storage", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    } as unknown as Storage;
    const auth = localStorageAuth(storage);
    auth.set("crm.pkce.verifier", "v");
    expect(localStorageAuth(storage).get("crm.pkce.verifier")).toBe("v");
    auth.remove("crm.pkce.verifier");
    expect(auth.get("crm.pkce.verifier")).toBeNull();

    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    } as unknown as Storage;
    const blocked = localStorageAuth(throwing);
    expect(() => blocked.set("k", "v")).not.toThrow();
    expect(blocked.get("k")).toBeNull();
    expect(localStorageAuth(null).get("k")).toBeNull();
  });
});
