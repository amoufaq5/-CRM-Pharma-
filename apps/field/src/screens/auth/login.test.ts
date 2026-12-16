import { beforeAll, describe, expect, it } from "vitest";

import { setLocale } from "../../i18n/index.js";

/**
 * The sign-in screen's markup, rendered as the shell would, in both languages. The browser gate
 * and the screenshots exercise it live; this is what fails first, without a browser.
 */
(globalThis as Record<string, unknown>)["__DEV_TOKEN_LOGIN__"] = false;

let mod: typeof import("./login.js");
let state: typeof import("../../app/state.js").state;

beforeAll(async () => {
  mod = await import("./login.js");
  state = (await import("../../app/state.js")).state;
  state.config = { apiBaseUrl: "", oidc: { issuer: "", clientId: "crm-field", scope: "openid" } };
});

describe("the sign-in screen", () => {
  it("asks for a company code, an email and a password, each labelled and autocompletable", () => {
    setLocale("en");
    mod.login.view = "main";
    mod.login.methods = null;
    const html = mod.renderLogin();
    expect(html).toContain('id="signin-company"');
    expect(html).toContain('autocomplete="organization"');
    expect(html).toContain('autocomplete="username"');
    expect(html).toContain('autocomplete="current-password"');
    expect(html).toContain('type="submit"');
    expect(html).toContain("Company code");
  });

  it("offers a passkey and the company's account only when the company has them", () => {
    (globalThis as Record<string, unknown>)["PublicKeyCredential"] = function PublicKeyCredential() {};
    Object.defineProperty(globalThis, "navigator", { value: { credentials: { get: () => null }, language: "en" }, configurable: true });
    mod.login.methods = { builtIn: true, password: true, passkey: true, sso: { label: "Acme Entra" }, passwordReset: true };
    const html = mod.renderLogin();
    expect(html).toContain('id="signin-passkey"');
    expect(html).toContain("Sign in with Acme Entra");
    expect(html).toContain('id="signin-forgot"');

    mod.login.methods = { builtIn: true, password: false, passkey: false, sso: { label: "Acme" }, passwordReset: false };
    const noPassword = mod.renderLogin();
    expect(noPassword).not.toContain('id="signin-password"');
    expect(noPassword).not.toContain('id="signin-passkey"');
    expect(noPassword).toContain("Ask your administrator");
  });

  it("escapes the company's own label, which an administrator typed", () => {
    mod.login.methods = { builtIn: true, password: true, passkey: false, sso: { label: "<img src=x onerror=alert(1)>" }, passwordReset: false };
    expect(mod.renderLogin()).not.toContain("<img");
  });

  it("shows the first-password form after a temporary password, and the reset form from a link", () => {
    mod.login.view = "setup";
    const setup = mod.renderLogin();
    expect(setup).toContain('id="setup-password"');
    expect(setup).toContain('autocomplete="new-password"');
    expect(mod.resetTicketFromHash("#/reset?ticket=cst.t.abc")).toBe("cst.t.abc");
    expect(mod.resetTicketFromHash("#/samples")).toBeNull();
    expect(mod.resetTicketFromHash("#/reset?ticket=")).toBeNull();
  });

  it("is in Arabic when the rep reads Arabic", () => {
    setLocale("ar");
    mod.login.view = "main";
    mod.login.methods = { builtIn: true, password: true, passkey: false, sso: null, passwordReset: false };
    const html = mod.renderLogin();
    expect(html).toContain("رمز الشركة");
    expect(html).toContain("كلمة المرور");
    setLocale("en");
  });

  it("shows the server's refusal sentence as it was written", () => {
    mod.login.view = "main";
    mod.login.error = "Sign-in failed. Check the company code, email and password.";
    expect(mod.renderLogin()).toContain('role="alert"');
    mod.login.error = null;
  });

  it("says a refusal in the rep's language, and quotes the server only for one it has no sentence for", () => {
    const refused = (status: number, detail = "the server's own English", errors: Record<string, string> = {}) =>
      ({ kind: "refused", status, detail, errors }) as const;
    setLocale("ar");
    const signIn = mod.refusalText(refused(401), { 401: "x" });
    expect(signIn).toBe("x");
    expect(mod.refusalText(refused(429))).not.toContain("English");
    expect(mod.refusalText(refused(429))).toMatch(/[\u0600-\u06FF]/);
    // The quote is inside an Arabic sentence, not on its own.
    const other = mod.refusalText(refused(500));
    expect(other).toContain("the server's own English");
    expect(other).toMatch(/[\u0600-\u06FF]/);
    expect(mod.passwordRuleText("too_short")).toBe("اثنا عشر حرفًا على الأقل.");
    expect(mod.passwordRuleText("same_as_current")).toMatch(/[\u0600-\u06FF]/);
    expect(mod.passwordRuleText("no_such_rule")).toBeNull();
    expect(mod.passwordRuleText(undefined)).toBeNull();
    setLocale("en");
    expect(mod.passwordRuleText("too_long")).toBe("At most 256 characters.");
  });
});
