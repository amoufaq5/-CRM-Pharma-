import { beforeAll, describe, expect, it } from "vitest";

import { setLocale } from "../../i18n/index.js";

let sec: typeof import("./security.js");
let adm: typeof import("./admin.js");
let state: typeof import("../../app/state.js").state;

beforeAll(async () => {
  sec = await import("./security.js");
  adm = await import("./admin.js");
  state = (await import("../../app/state.js")).state;
  state.online = true;
  (globalThis as Record<string, unknown>)["PublicKeyCredential"] = function PublicKeyCredential() {};
  Object.defineProperty(globalThis, "navigator", { value: { credentials: { get: () => null, create: () => null }, language: "en" }, configurable: true });
});

const ME = {
  email: "rep@acme.test",
  hasPassword: true,
  passwordSetAt: "2026-11-01T10:00:00Z",
  passwordAllowed: true,
  passkeysAllowed: true,
  passkeys: [{ id: "pk-1", label: "Work phone", createdAt: "2026-11-02T10:00:00Z", lastUsedAt: null, synced: true }],
  ssoLinked: false,
  activeSessions: 2,
  session: { method: "password" as const, authenticatedAt: "2026-12-16T08:00:00Z" },
};

describe("the sign-in and security screen", () => {
  it("shows the session, the password form and the passkeys, with a way to sign out", () => {
    setLocale("en");
    sec.security.me = sec.MySignIn.parse(ME);
    sec.security.error = null;
    const html = sec.renderSecurity();
    expect(html).toContain('id="security-sign-out"');
    expect(html).toContain('id="password-form"');
    expect(html).toContain('autocomplete="current-password"');
    expect(html).toContain("Work phone");
    expect(html).toContain('data-remove-passkey="pk-1"');
    expect(html).toContain('id="passkey-form"');
    expect(html).toContain("2 devices are signed in.");
    for (const id of ["pw-current", "pw-new", "pw-confirm", "passkey-label"]) expect(html).toContain(`name="${id}"`);
  });

  it("offers only signing out on a deployment that signs in through an external provider", () => {
    sec.security.me = null;
    sec.security.error = "unavailable";
    const html = sec.renderSecurity();
    expect(html).toContain('id="security-sign-out"');
    expect(html).not.toContain('id="password-form"');
    sec.security.error = null;
  });

  it("is in Arabic, with Arabic plural forms", () => {
    setLocale("ar");
    sec.security.me = sec.MySignIn.parse(ME);
    const html = sec.renderSecurity();
    expect(html).toContain("تسجيل الخروج");
    expect(html).toContain("جهازان مسجّل دخولهما.");
    setLocale("en");
  });
});

describe("the sign-in administration screen", () => {
  const rep = {
    repProfileId: "rep-1",
    displayName: "Rania Haddad",
    employeeNumber: "R-1",
    status: "active",
    email: "rania@acme.test",
    hasPassword: true,
    mustChangePassword: true,
    lockedUntil: "2026-12-16T09:00:00Z",
    ssoLinkOpenUntil: null,
    ssoLinked: false,
    passkeys: 1,
    activeSessions: 1,
    lastSignInAt: null,
  };

  it("lists reps with what can be done to each, and the forms", () => {
    adm.admin.reps = [rep];
    adm.admin.error = null;
    adm.admin.events = [
      { id: "e1", displayName: "Rania Haddad", method: "password", outcome: "locked", reason: "wrong_password", actorDisplayName: null, at: "2026-12-16T08:45:00Z" },
    ];
    adm.admin.policy = {
      companyCode: "acme",
      allowPassword: true,
      allowPasskey: true,
      allowSso: true,
      sso: { issuer: "https://login.example.com", clientId: "c", clientSecretEnv: "CRM_SSO_SECRET_ACME", secretPresent: false, scopes: "openid", displayName: "Acme" },
      appRedirectUris: ["com.acme.crm:/oauth/callback"],
      ssoCallbackUrl: "https://crm.test/v1/auth/sso/callback",
      passkeysConfigured: true,
    };
    const html = adm.renderAdmin();
    for (const act of ["password", "disable", "unlock", "sessions/revoke", "sso-link"]) expect(html).toContain(`data-signin-act="${act}"`);
    expect(html).toContain('id="create-rep-form"');
    expect(html).toContain('id="policy-form"');
    expect(html).toContain("The server does not have that variable set");
    expect(html).toContain("paused after failed attempts");
    expect(html).toContain("com.acme.crm:/oauth/callback");
    // Every field is named, so a background re-render keeps what the administrator typed
    // (app/draft.ts restores by name).
    for (const id of ["rep-email", "policy-code", "policy-issuer", "policy-redirects", "policy-reason", "policy-sso"]) {
      expect(html).toContain(`name="${id}"`);
    }
  });

  it("shows a temporary password once, with the warning that it is not shown again", () => {
    adm.admin.issued = { name: "Rania Haddad", password: "abcde-fghij-kmnpq" };
    const html = adm.renderAdmin();
    expect(html).toContain("abcde-fghij-kmnpq");
    expect(html).toContain("This is shown once");
    adm.admin.issued = null;
    expect(adm.renderAdmin()).not.toContain("abcde-fghij-kmnpq");
  });

  it("shows the server's refusal for a rep who is not an administrator", () => {
    adm.admin.reps = null;
    adm.admin.error = "this action requires the administrator role";
    expect(adm.renderAdmin()).toContain("this action requires the administrator role");
    adm.admin.error = null;
  });

  it("says each policy field code in the administrator's language, and names an address by its line", () => {
    setLocale("ar");
    expect(adm.policyCodeText("taken")).toBe("تستخدم شركة أخرى هذا الرمز بالفعل.");
    expect(adm.policyCodeText("scheme_not_reverse_dns")).toContain("com.example.crm:/oauth/callback");
    expect(adm.policyCodeText("a code nobody wrote")).toBe("قيمة غير صالحة.");
    setLocale("en");
    adm.admin.reps = [];
    adm.admin.fieldErrors = { "appRedirectUris.1": adm.policyCodeText("insecure_http"), "policy-code": adm.policyCodeText("taken") };
    const html = adm.renderAdmin();
    expect(html).toContain("Address 2: Must use https");
    expect(html).toContain("Another company already uses this code.");
    adm.admin.fieldErrors = {};
  });

  it("says how and why an event happened in the administrator's language, and a verifier code as itself", () => {
    setLocale("ar");
    expect(adm.eventMeta({ method: "password", reason: "wrong_password" })).toBe("كلمة المرور · كلمة مرور خاطئة");
    expect(adm.eventMeta({ method: "passkey", reason: "bad_signature" })).toBe('مفتاح المرور · <bdi dir="ltr">bad_signature</bdi>');
    setLocale("en");
    expect(adm.eventMeta({ method: "admin", reason: null })).toBe("administrator");
  });
});

describe("the sign-in activity filter and per-session sign-out (docs/ADR-0016)", () => {
  it("builds the events query for a filter, with 'to' covering the whole day", () => {
    expect(adm.activityPath({ outcome: "", method: "", from: "", to: "" }, "json")).toBe("/v1/admin/sign-in/events?limit=30");
    const path = adm.activityPath({ outcome: "failed", method: "password", from: "2026-03-01", to: "2026-03-01" }, "csv");
    const q = new URL(`https://x${path}`).searchParams;
    expect(q.get("outcome")).toBe("failed");
    expect(q.get("method")).toBe("password");
    expect(q.get("format")).toBe("csv");
    expect(q.get("limit")).toBeNull();
    const from = new Date(q.get("from") ?? "");
    const to = new Date(q.get("to") ?? "");
    expect(to.getTime() - from.getTime()).toBe(24 * 3600 * 1000);
    // A half-typed date is not sent rather than sent as something the server refuses.
    expect(adm.activityPath({ outcome: "", method: "", from: "2026-3", to: "" }, "json")).not.toContain("from=");
  });

  it("offers the filter and the export, and lists one rep's sessions with a sign-out for each", () => {
    adm.admin.reps = [];
    adm.admin.error = null;
    adm.admin.events = [];
    adm.admin.filter = { outcome: "locked", method: "", from: "", to: "" };
    adm.admin.sessions = {
      rep: "r1",
      name: "Rania Haddad",
      rows: [
        { id: "s1", method: "password", deviceLabel: "Pixel 8", authenticatedAt: "2026-03-01T08:00:00Z", lastUsedAt: null, expiresAt: "2026-03-31T08:00:00Z", current: false },
      ],
    };
    const html = adm.renderAdmin();
    expect(html).toContain('id="activity-filter"');
    expect(html).toContain('id="activity-export"');
    expect(html).toMatch(/<option value="locked" selected>/);
    expect(html).toContain("Rania Haddad's sessions");
    expect(html).toContain('data-signin-session="s1"');
    expect(html).toContain("Pixel 8");
    adm.admin.sessions = null;
    adm.admin.filter = { outcome: "", method: "", from: "", to: "" };
  });
});
