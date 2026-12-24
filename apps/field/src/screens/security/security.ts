import { z } from "zod";

import { clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { forgetPlaceCaches } from "../../app/device-caches.js";
import { clearSession } from "../../session-store.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { ensureFreshSession } from "../auth/session-keeper.js";
import { SignInClient } from "../auth/signin-api.js";
import { creationOptions, passkeysAvailable, registrationJson } from "../auth/webauthn-json.js";
import { t, th } from "./i18n.js";

/**
 * A rep's own sign-in: how they are signed in, their password, their passkeys, and signing out
 * (docs/ADR-0007).
 *
 * SIGNING OUT ENDS THE SESSION AT THE SERVER, not only on this device: the refresh token is the
 * thing worth stealing from a phone, and a sign-out that left it valid would leave a lost phone
 * signed in for a month. Offline, the device forgets the session and says the server could not
 * be told.
 *
 * ADDING A PASSKEY ASKS FOR A RECENT SIGN-IN: the server refuses one more than fifteen minutes
 * after the password was typed, so a phone left unlocked on a café table cannot have a passkey
 * quietly added to it. The screen says so rather than failing.
 */

export const MySignIn = z.object({
  email: z.string().nullable(),
  hasPassword: z.boolean(),
  passwordSetAt: z.string().nullable(),
  passwordAllowed: z.boolean(),
  passkeysAllowed: z.boolean(),
  passkeys: z.array(z.object({ id: z.string(), label: z.string(), createdAt: z.string(), lastUsedAt: z.string().nullable(), synced: z.boolean() })),
  ssoLinked: z.boolean(),
  activeSessions: z.number(),
  session: z.object({ method: z.enum(["password", "passkey", "sso"]), authenticatedAt: z.string() }).nullable(),
});
export type MySignIn = z.infer<typeof MySignIn>;

export const security: {
  me: MySignIn | null;
  loading: boolean;
  /** `unavailable` is the deployment without the CRM's own sign-in: only signing out is offered. */
  error: "unavailable" | string | null;
  busy: boolean;
  pwErrors: Readonly<Record<string, string>>;
} = { me: null, loading: false, error: null, busy: false, pwErrors: {} };

export async function loadSecurity(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  security.loading = true;
  render();
  const res = await transport.get("/v1/me/sign-in");
  security.loading = false;
  if (res.kind === "ok") {
    const parsed = MySignIn.safeParse(res.body);
    security.me = parsed.success ? parsed.data : null;
    security.error = parsed.success ? null : t("unreadable");
  } else if (res.kind === "status" && res.status === 404) {
    security.error = "unavailable";
  } else {
    security.error = res.kind === "network" ? null : serverSaid(res.detail, res.status);
  }
  render();
}

function methodName(method: "password" | "passkey" | "sso"): string {
  return method === "password" ? th("methodPassword") : method === "passkey" ? th("methodPasskey") : th("methodSso");
}

function renderSession(me: MySignIn | null): string {
  const lines: string[] = [];
  if (me?.session !== null && me?.session !== undefined) {
    lines.push(th("signedInWith", { method: methodName(me.session.method), date: formatDate(me.session.authenticatedAt) }));
  }
  if (me?.email !== null && me?.email !== undefined) lines.push(th("signInEmail", { email: me.email }));
  if (me !== null) lines.push(th("activeSessions", { count: me.activeSessions }));
  return section({
    heading: th("sessionHeading"),
    body: `${lines.map((l) => `<p class="note">${l}</p>`).join("")}${actions(button({ id: "security-sign-out", label: th("signOut"), variant: "secondary", disabled: security.busy }))}`,
  });
}

function pwInput(id: string, autocomplete: string): string {
  const err = security.pwErrors[id];
  return `<input id="${id}" name="${id}" type="password" autocomplete="${autocomplete}" dir="ltr" required${err !== undefined ? ` aria-invalid="true"` : ""} />${
    err !== undefined ? `<span class="error" role="alert">${escapeHtml(err)}</span>` : ""
  }`;
}

function renderPassword(me: MySignIn): string {
  if (!me.passwordAllowed || !me.hasPassword) {
    return section({ heading: th("passwordHeading"), body: notice("note", me.passwordAllowed ? th("noPasswordYet") : th("passwordOff")) });
  }
  return section({
    heading: th("passwordHeading"),
    body: `${me.passwordSetAt !== null ? `<p class="note">${th("passwordSetOn", { date: formatDate(me.passwordSetAt) })}</p>` : ""}
      <form id="password-form" novalidate>
        ${field(th("currentPassword"), pwInput("pw-current", "current-password"))}
        ${field(th("newPassword"), pwInput("pw-new", "new-password"))}
        ${field(th("confirmPassword"), pwInput("pw-confirm", "new-password"))}
        <p class="note">${th("passwordRules")}</p>
        ${actions(button({ id: "pw-submit", type: "submit", label: th("changePassword"), disabled: security.busy || !state.online }))}
      </form>`,
  });
}

function renderPasskeys(me: MySignIn): string {
  if (!me.passkeysAllowed) return section({ heading: th("passkeysHeading"), body: notice("note", th("passkeysOff")) });
  const rows = me.passkeys.map((k) =>
    listItem({
      name: escapeHtml(k.label),
      meta: [
        th("passkeyAdded", { date: formatDate(k.createdAt) }),
        k.lastUsedAt !== null ? th("passkeyUsed", { date: formatDate(k.lastUsedAt) }) : th("passkeyNeverUsed"),
        k.synced ? th("passkeySynced") : th("passkeyDeviceOnly"),
      ],
      actions: button({ label: th("remove"), variant: "secondary", data: { removePasskey: k.id }, disabled: security.busy || !state.online }),
    }),
  );
  const add = passkeysAvailable()
    ? `<form id="passkey-form" novalidate>
         ${field(th("passkeyName"), `<input id="passkey-label" name="passkey-label" type="text" maxlength="80" autocomplete="off" placeholder="${escapeHtml(t("passkeyNamePlaceholder"))}" required />`)}
         ${actions(button({ id: "passkey-add", type: "submit", label: th("addPasskey"), disabled: security.busy || !state.online }))}
       </form>`
    : notice("note", th("passkeysUnsupported"));
  return section({
    heading: th("passkeysHeading"),
    body: `${notice("note", th("passkeysLead"))}${rows.length > 0 ? list(rows) : emptyState(th("noPasskeys"))}${add}`,
  });
}

export function renderSecurity(): string {
  if (!state.online && security.me === null) return `${offlineState()}${renderSession(null)}`;
  if (security.loading && security.me === null) return loadingState();
  if (security.error === "unavailable") return `${renderSession(null)}${section({ body: notice("note", th("externalProvider")) })}`;
  if (security.error !== null) return `${errorState(escapeHtml(security.error), "security-retry")}${renderSession(null)}`;
  const me = security.me;
  if (me === null) return loadingState();
  return `${renderSession(me)}${renderPassword(me)}${renderPasskeys(me)}`;
}

// ---- actions ---------------------------------------------------------------------------------

function valueOf(id: string): string {
  return (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
}

/** Signs out here and at the server. Exported for the shell's other ways out. */
export async function signOut(): Promise<void> {
  const transport = runtime.transport;
  security.busy = true;
  render();
  let told = true;
  if (transport !== null && state.session?.refreshToken !== undefined) {
    const res = await transport.request("POST", "/v1/auth/sign-out", {});
    // 401 means the session had already ended at the server, which is what was asked for.
    told = res.kind === "ok" || (res.kind === "status" && res.status === 401);
  }
  security.busy = false;
  security.me = null;
  clearSession();
  forgetPlaceCaches();
  state.session = null;
  clearFormDraft();
  state.phase = "login";
  state.message = told ? { kind: "good", text: t("signedOut") } : { kind: "warn", text: t("signedOutLocally") };
  render();
}

async function changePassword(): Promise<void> {
  const current = valueOf("pw-current");
  const next = valueOf("pw-new");
  const confirm = valueOf("pw-confirm");
  const errors: Record<string, string> = {};
  if (current === "") errors["pw-current"] = t("required");
  if ([...next].length < 12) errors["pw-new"] = t("tooShort");
  else if (next !== confirm) errors["pw-confirm"] = t("mismatch");
  security.pwErrors = errors;
  if (Object.keys(errors).length > 0 || runtime.transport === null) return render();
  security.busy = true;
  render();
  // Through the sign-in client rather than the transport, because the transport keeps the
  // problem's `detail` and drops its `errors` — and the field codes are what let the screen say
  // which box is wrong in the rep's language rather than quote the server's English.
  // Not through the transport, so the refresh it would do first is done here.
  await ensureFreshSession();
  const res = await new SignInClient(state.config?.apiBaseUrl ?? "").authorised(
    state.session?.accessToken ?? "",
    "POST",
    "/v1/auth/password",
    z.object({ revokedSessions: z.number().optional() }).passthrough(),
    { currentPassword: current, newPassword: next },
  );
  security.busy = false;
  if (res.kind === "ok") {
    // Nothing typed into a password box outlives the change it was for.
    clearFormDraft();
    say("good", t("passwordChanged", { count: res.value.revokedSessions ?? 0 }));
    await loadSecurity();
    return;
  }
  const rule = res.kind === "refused" ? passwordRuleText(res.errors["newPassword"]) : null;
  if (res.kind === "refused" && res.errors["currentPassword"] !== undefined) security.pwErrors = { "pw-current": t("currentWrong") };
  else if (rule !== null) security.pwErrors = { "pw-new": rule };
  else say("error", res.kind === "network" ? t("offline") : serverSaid(res.detail));
  render();
}

const RULE_TEXT = {
  too_short: () => t("rule_too_short"),
  too_long: () => t("rule_too_long"),
  same_as_email: () => t("rule_same_as_email"),
  same_as_current: () => t("rule_same_as_current"),
} as const;

function passwordRuleText(code: string | undefined): string | null {
  return code !== undefined && code in RULE_TEXT ? RULE_TEXT[code as keyof typeof RULE_TEXT]() : null;
}

/** A refusal the screen has no sentence for, quoted inside one that is in the rep's language. */
function serverSaid(detail: string | undefined, status?: number): string {
  return t("serverSaid", { detail: detail ?? String(status ?? "") });
}

async function addPasskey(): Promise<void> {
  const transport = runtime.transport;
  const label = valueOf("passkey-label").trim();
  if (transport === null) return;
  if (label === "") {
    say("error", t("passkeyNameRequired"));
    return render();
  }
  security.busy = true;
  render();
  const options = await transport.request("POST", "/v1/auth/passkeys/options", {});
  if (options.kind !== "ok") {
    security.busy = false;
    const reauth = options.kind === "status" && options.status === 403;
    say(reauth ? "warn" : "error", options.kind === "network" ? t("offline") : reauth ? t("reauthenticate") : serverSaid(options.detail, options.status));
    return render();
  }
  let credential: PublicKeyCredential | null;
  try {
    credential = (await navigator.credentials.create({
      publicKey: creationOptions(options.body as Record<string, unknown>),
    })) as PublicKeyCredential | null;
  } catch {
    credential = null;
  }
  if (credential === null) {
    security.busy = false;
    say("warn", t("passkeyNotCreated"));
    return render();
  }
  const res = await transport.request("POST", "/v1/auth/passkeys", { label, credential: registrationJson(credential) });
  security.busy = false;
  if (res.kind === "ok") {
    clearFormDraft();
    say("good", t("passkeyAdded2"));
  }
  else say("error", res.kind === "network" ? t("offline") : serverSaid(res.detail, res.status));
  await loadSecurity();
}

async function removePasskey(id: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || !confirm(t("removeConfirm"))) return;
  security.busy = true;
  render();
  const res = await transport.request("DELETE", `/v1/auth/passkeys/${encodeURIComponent(id)}`);
  security.busy = false;
  if (res.kind === "ok") say("good", t("passkeyRemoved"));
  else say("error", res.kind === "network" ? t("offline") : serverSaid(res.detail, res.status));
  await loadSecurity();
}

export function wireSecurity(root: HTMLElement): void {
  root.querySelector("#security-sign-out")?.addEventListener("click", () => void signOut());
  root.querySelector("#security-retry")?.addEventListener("click", () => void loadSecurity());
  root.querySelector("#password-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void changePassword();
  });
  root.querySelector("#passkey-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void addPasskey();
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-remove-passkey]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["removePasskey"];
      if (id !== undefined) void removePasskey(id);
    });
  }
}
