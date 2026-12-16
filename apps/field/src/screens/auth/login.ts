import { beginLogin, sessionStorageAuth, type Session } from "../../auth.js";
import type { FieldConfig } from "../../config.js";
import { clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { isNative } from "../../native/bridge.js";
import { nativeSignIn } from "../device/native-shell.js";
import { adoptSession } from "../../app/sync.js";
import { render } from "../../shell/render.js";
import { actions, button, field, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { beginCompanySignIn, sessionStoragePending } from "./crm-session.js";
import { t, th } from "./i18n.js";
import { SignInClient, sessionFromTokens, type Answer, type Methods } from "./signin-api.js";
import { assertionJson, passkeysAvailable, requestOptions } from "./webauthn-json.js";

declare const __DEV_TOKEN_LOGIN__: boolean;

/**
 * Signing in (docs/ADR-0007).
 *
 * The CRM's own sign-in first: a company code, an email and a password; a passkey once the rep
 * has added one; and "sign in with your company" where the tenant has set up its own identity
 * provider. The external OIDC redirect this screen used to be is still offered when
 * `config.json` names an issuer — a deployment that already signs reps in that way keeps doing
 * so — but it is no longer the only door.
 *
 * THE COMPANY CODE IS REMEMBERED ON THE DEVICE, because a rep types it once and then never
 * again; the email is not, because a shared device is the normal case and a pre-filled email is
 * one more thing the next rep has to notice and clear.
 *
 * Every refusal shows the server's own sentence. The server is careful that a wrong password,
 * an unknown email and an unknown company all read the same; this screen must not undo that by
 * guessing which it was.
 */

/** The OIDC parameters for an external identity provider. Shared with boot, which completes it. */
export function oidcParams(config: FieldConfig): Parameters<typeof beginLogin>[0] {
  return {
    issuer: config.oidc.issuer,
    clientId: config.oidc.clientId,
    // The native app's redirect is a private-use scheme the identity provider can hand the
    // code back to (ADR-0006); its own page (`capacitor://localhost/`) is one no browser can.
    redirectUri:
      isNative() && config.oidc.nativeRedirectUri !== undefined
        ? config.oidc.nativeRedirectUri
        : new URL("./", location.href).toString(),
    scope: config.oidc.scope,
    ...(config.oidc.audience !== undefined ? { audience: config.oidc.audience } : {}),
  };
}

const COMPANY_KEY = "crm.field.company";

type View = "main" | "setup" | "forgot" | "forgot_sent" | "reset";

/** The screen's own state. Module-level, like every area's; reset when a session is adopted. */
export const login: {
  view: View;
  company: string;
  email: string;
  ticket: string | null;
  methods: Methods | null;
  methodsFor: string | null;
  busy: boolean;
  error: string | null;
  fieldErrors: Readonly<Record<string, string>>;
} = {
  view: "main",
  company: readCompany(),
  email: "",
  ticket: null,
  methods: null,
  methodsFor: null,
  busy: false,
  error: null,
  fieldErrors: {},
};

function readCompany(): string {
  try {
    return globalThis.localStorage?.getItem(COMPANY_KEY) ?? "";
  } catch {
    return "";
  }
}

function rememberCompany(value: string): void {
  try {
    globalThis.localStorage?.setItem(COMPANY_KEY, value);
  } catch {
    /* remembered for this page only */
  }
}

/** A reset link arrives as `#/reset?ticket=…`; the shell shows this screen whatever the route. */
export function resetTicketFromHash(hash: string): string | null {
  const m = /^#\/reset\?(.*)$/.exec(hash);
  if (m === null) return null;
  const ticket = new URLSearchParams(m[1]).get("ticket");
  return ticket !== null && ticket !== "" ? ticket : null;
}

function client(): SignInClient {
  return new SignInClient(state.config?.apiBaseUrl ?? "");
}

function input(opts: {
  id: string;
  type: string;
  autocomplete: string;
  value?: string;
  ltr?: boolean;
  inputmode?: string;
}): string {
  const err = login.fieldErrors[opts.id];
  return `<input id="${opts.id}" name="${opts.id}" type="${opts.type}" autocomplete="${opts.autocomplete}"${
    opts.value !== undefined ? ` value="${escapeHtml(opts.value)}"` : ""
  }${opts.ltr === true ? ` dir="ltr"` : ""}${opts.inputmode !== undefined ? ` inputmode="${opts.inputmode}"` : ""} required spellcheck="false"${
    err !== undefined ? ` aria-invalid="true"` : ""
  } />${err !== undefined ? `<span class="error" role="alert">${escapeHtml(err)}</span>` : ""}`;
}

type Refused = Extract<Answer<unknown>, { kind: "refused" }>;

/**
 * What a refusal says, in the rep's language. The server's `detail` is English and for an
 * operator; the screen says the sentence for the status it knows, and quotes the server only
 * for a refusal it has no sentence for.
 */
export function refusalText(answer: Refused, known: Readonly<Partial<Record<number, string>>> = {}): string {
  const sentence = known[answer.status];
  if (sentence !== undefined) return sentence;
  if (answer.status === 429) return t("tooBusy");
  return t("serverSaid", { detail: answer.detail });
}

const RULE_TEXT = {
  too_short: () => t("rule_too_short"),
  too_long: () => t("rule_too_long"),
  same_as_email: () => t("rule_same_as_email"),
  same_as_current: () => t("rule_same_as_current"),
} as const;

/** The password rule the server named, said beside the box, or null when it named none. */
export function passwordRuleText(code: string | undefined): string | null {
  return code !== undefined && code in RULE_TEXT ? RULE_TEXT[code as keyof typeof RULE_TEXT]() : null;
}

function errorBlock(): string {
  return login.error !== null ? `<p class="error" role="alert">${escapeHtml(login.error)}</p>` : "";
}

function renderMain(): string {
  const issuer = state.config?.oidc.issuer ?? "";
  const m = login.methods;
  const builtIn = m === null || m.builtIn;
  const offerPassword = builtIn && (m === null || m.password);
  const offerPasskey = builtIn && m !== null && m.passkey && passkeysAvailable();
  const offerSso = builtIn && m !== null && m.sso !== null;

  const form = builtIn
    ? `<form id="signin-form" novalidate>
         ${field(th("companyLabel"), input({ id: "signin-company", type: "text", autocomplete: "organization", value: login.company, ltr: true }))}
         <p class="note">${th("companyHelp")}</p>
         ${
           offerPassword
             ? `${field(th("emailLabel"), input({ id: "signin-email", type: "email", autocomplete: "username", value: login.email, ltr: true, inputmode: "email" }))}
                ${field(th("passwordLabel"), input({ id: "signin-password", type: "password", autocomplete: "current-password", ltr: true }))}
                ${actions(button({ id: "signin-submit", type: "submit", label: login.busy ? th("signingIn") : th("signIn"), disabled: login.busy }))}`
             : notice("note", th("passwordOff"))
         }
       </form>`
    : "";

  const others: string[] = [];
  if (offerPasskey) others.push(button({ id: "signin-passkey", label: th("usePasskey"), variant: "secondary", disabled: login.busy }));
  if (offerSso) {
    others.push(button({ id: "signin-sso", label: th("signInWithCompany", { name: m?.sso?.label ?? "" }), variant: "secondary", disabled: login.busy }));
  }
  if (issuer !== "") others.push(button({ id: "login", label: th("signInWithProvider"), variant: "secondary" }));
  const otherWays = others.length > 0 ? `<div class="actions">${others.join("")}</div>` : "";

  const forgot =
    builtIn && m !== null && m.passwordReset
      ? actions(button({ id: "signin-forgot", label: th("forgotPassword"), variant: "secondary" }))
      : builtIn
        ? notice("note", th("forgotAskAdmin"))
        : "";

  const nothing = !builtIn && issuer === "" ? `${notice("warn", th("noIssuer"))}${notice("note", th("noIssuerHelp"))}` : "";

  return section({ heading: th("heading"), body: `${errorBlock()}${form}${otherWays}${forgot}${nothing}${renderDev()}` });
}

function renderSetup(heading: string, lead: string): string {
  return section({
    heading,
    body: `${errorBlock()}${notice("note", lead)}
      <form id="setup-form" novalidate>
        ${field(th("newPasswordLabel"), input({ id: "setup-password", type: "password", autocomplete: "new-password", ltr: true }))}
        ${field(th("confirmPasswordLabel"), input({ id: "setup-confirm", type: "password", autocomplete: "new-password", ltr: true }))}
        <p class="note">${th("passwordRules")}</p>
        ${actions(
          button({ id: "setup-submit", type: "submit", label: login.busy ? th("saving") : th("setPassword"), disabled: login.busy }),
          button({ id: "setup-cancel", label: th("back"), variant: "secondary" }),
        )}
      </form>`,
  });
}

function renderForgot(): string {
  if (login.view === "forgot_sent") {
    return section({
      heading: th("forgotHeading"),
      body: `${notice("good", th("forgotSent"))}${actions(button({ id: "forgot-back", label: th("back"), variant: "secondary" }))}`,
    });
  }
  return section({
    heading: th("forgotHeading"),
    body: `${errorBlock()}${notice("note", th("forgotLead"))}
      <form id="forgot-form" novalidate>
        ${field(th("companyLabel"), input({ id: "forgot-company", type: "text", autocomplete: "organization", value: login.company, ltr: true }))}
        ${field(th("emailLabel"), input({ id: "forgot-email", type: "email", autocomplete: "username", value: login.email, ltr: true, inputmode: "email" }))}
        ${actions(
          button({ id: "forgot-submit", type: "submit", label: th("sendLink"), disabled: login.busy }),
          button({ id: "forgot-back", label: th("back"), variant: "secondary" }),
        )}
      </form>`,
  });
}

function renderDev(): string {
  if (!__DEV_TOKEN_LOGIN__) return "";
  return `<div class="dev">
       <strong>${th("devTitle")}</strong> ${th("devBody")}
       <label class="dev-first">${th("devToken")}
         <input id="dev-token" type="text" autocomplete="off" spellcheck="false" placeholder="eyJ…" dir="ltr" />
       </label>
       <label>${th("devTenant")}
         <input id="dev-tenant" type="text" autocomplete="off" spellcheck="false" placeholder="00000000-0000-0000-0000-000000000000" dir="ltr" />
       </label>
       ${actions(button({ id: "dev-login", label: th("devUse"), variant: "secondary" }))}
     </div>`;
}

export function renderLogin(): string {
  const resetTicket = resetTicketFromHash(globalThis.location?.hash ?? "");
  if (resetTicket !== null && login.ticket !== resetTicket && login.view !== "reset") {
    login.view = "reset";
    login.ticket = resetTicket;
  }
  switch (login.view) {
    case "setup":
      return renderSetup(th("setupHeading"), th("setupLead"));
    case "reset":
      return renderSetup(th("resetHeading"), th("resetLead"));
    case "forgot":
    case "forgot_sent":
      return renderForgot();
    default:
      return renderMain();
  }
}

// ---- actions ---------------------------------------------------------------------------------

function valueOf(id: string): string {
  return (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
}

function backToMain(): void {
  login.view = "main";
  login.ticket = null;
  login.error = null;
  login.fieldErrors = {};
  login.busy = false;
  if (resetTicketFromHash(location.hash) !== null) history.replaceState(null, "", "#/");
}

function finish(session: Session): void {
  backToMain();
  // The sign-in form's password must not be waiting in the draft for the next sign-in screen.
  clearFormDraft();
  adoptSession(session);
}

async function loadMethods(company: string): Promise<void> {
  login.methodsFor = company;
  const answer = await client().methods(company);
  if (login.methodsFor !== company) return;
  login.methods = answer.kind === "ok" ? answer.value : null;
  render();
}

async function submitSignIn(): Promise<void> {
  const company = valueOf("signin-company").trim();
  const email = valueOf("signin-email").trim();
  const password = valueOf("signin-password");
  const errors: Record<string, string> = {};
  if (company === "") errors["signin-company"] = t("required");
  if (email === "") errors["signin-email"] = t("required");
  if (password === "") errors["signin-password"] = t("required");
  login.company = company;
  login.email = email;
  login.fieldErrors = errors;
  if (Object.keys(errors).length > 0) return render();
  rememberCompany(company);
  login.busy = true;
  login.error = null;
  render();
  const answer = await client().signIn(company, email, password);
  login.busy = false;
  if (answer.kind === "network") {
    login.error = t("offline");
  } else if (answer.kind === "refused") {
    // One sentence for every 401, whatever the cause: the server answers a wrong password, an
    // unknown email and a paused account alike, and so does the screen.
    login.error = refusalText(answer, { 401: t("signInRefused"), 403: t("passwordOff") });
  } else if (answer.value.status === "password_change_required") {
    login.view = "setup";
    login.ticket = answer.value.ticket;
  } else {
    finish(sessionFromTokens(answer.value));
    return;
  }
  render();
}

async function submitSetup(): Promise<void> {
  const password = valueOf("setup-password");
  const confirm = valueOf("setup-confirm");
  const errors: Record<string, string> = {};
  if ([...password].length < 12) errors["setup-password"] = t("tooShort");
  else if (password !== confirm) errors["setup-confirm"] = t("mismatch");
  login.fieldErrors = errors;
  if (Object.keys(errors).length > 0 || login.ticket === null) return render();
  login.busy = true;
  login.error = null;
  render();
  const answer = await client().setupPassword(login.ticket, password);
  login.busy = false;
  if (answer.kind === "ok") return finish(sessionFromTokens(answer.value));
  if (answer.kind === "refused" && answer.status === 401) {
    // The ticket is spent or expired: the only way forward is a fresh sign-in or link.
    backToMain();
    login.error = t("ticketExpired");
  } else if (answer.kind === "refused" && passwordRuleText(answer.errors["newPassword"]) !== null) {
    login.fieldErrors = { "setup-password": passwordRuleText(answer.errors["newPassword"]) ?? "" };
  } else {
    login.error = answer.kind === "network" ? t("offline") : refusalText(answer);
  }
  render();
}

async function submitForgot(): Promise<void> {
  const company = valueOf("forgot-company").trim();
  const email = valueOf("forgot-email").trim();
  login.company = company;
  login.email = email;
  if (company === "" || email === "") {
    login.fieldErrors = {
      ...(company === "" ? { "forgot-company": t("required") } : {}),
      ...(email === "" ? { "forgot-email": t("required") } : {}),
    };
    return render();
  }
  login.busy = true;
  render();
  const answer = await client().forgot(company, email);
  login.busy = false;
  if (answer.kind === "ok") login.view = "forgot_sent";
  else login.error = answer.kind === "network" ? t("offline") : refusalText(answer, { 404: t("forgotOff") });
  render();
}

async function signInWithPasskey(): Promise<void> {
  const company = valueOf("signin-company").trim();
  if (company === "") {
    login.fieldErrors = { "signin-company": t("required") };
    return render();
  }
  rememberCompany(company);
  login.company = company;
  login.busy = true;
  login.error = null;
  render();
  const api = client();
  const options = await api.passkeyOptions(company);
  if (options.kind !== "ok") {
    login.busy = false;
    login.error = options.kind === "network" ? t("offline") : refusalText(options, { 404: t("passkeyOff") });
    return render();
  }
  let credential: PublicKeyCredential | null;
  try {
    credential = (await navigator.credentials.get({ publicKey: requestOptions(options.value) })) as PublicKeyCredential | null;
  } catch {
    credential = null;
  }
  if (credential === null) {
    login.busy = false;
    login.error = t("passkeyCancelled");
    return render();
  }
  const answer = await api.passkeySignIn(company, assertionJson(credential));
  login.busy = false;
  if (answer.kind === "ok") return finish(sessionFromTokens(answer.value));
  login.error = answer.kind === "network" ? t("offline") : t("passkeyRefused");
  render();
}

async function signInWithCompany(): Promise<void> {
  const company = valueOf("signin-company").trim();
  if (company === "") {
    login.fieldErrors = { "signin-company": t("required") };
    return render();
  }
  rememberCompany(company);
  // The app's own page is the redirect URI; an administrator lists it in the company's
  // sign-in settings, and the API refuses one that is not listed before going anywhere.
  const redirectUri = new URL("./", location.href).toString();
  location.assign(await beginCompanySignIn(client(), company, redirectUri, sessionStoragePending()));
}

export function wireLogin(): void {
  const company = document.getElementById("signin-company") as HTMLInputElement | null;
  if (company !== null) {
    if (login.methodsFor !== login.company) void loadMethods(login.company);
    company.addEventListener("change", () => {
      login.company = company.value.trim();
      void loadMethods(login.company);
    });
  }
  document.getElementById("signin-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void submitSignIn();
  });
  document.getElementById("setup-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void submitSetup();
  });
  document.getElementById("forgot-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void submitForgot();
  });
  document.getElementById("signin-passkey")?.addEventListener("click", () => void signInWithPasskey());
  document.getElementById("signin-sso")?.addEventListener("click", () => void signInWithCompany());
  document.getElementById("signin-forgot")?.addEventListener("click", () => {
    login.company = valueOf("signin-company").trim() || login.company;
    login.view = "forgot";
    login.error = null;
    render();
  });
  for (const id of ["setup-cancel", "forgot-back"]) {
    document.getElementById(id)?.addEventListener("click", () => {
      backToMain();
      render();
    });
  }

  document.getElementById("login")?.addEventListener("click", () => {
    void (async () => {
      const config = state.config;
      if (config === null) return;
      try {
        if (isNative()) {
          await nativeSignIn(config);
          return;
        }
        const url = await beginLogin(oidcParams(config), { storage: sessionStorageAuth() });
        location.assign(url);
      } catch (err) {
        say("error", t("startFailed", { detail: (err as Error).message }));
        render();
      }
    })();
  });

  if (__DEV_TOKEN_LOGIN__) {
    document.getElementById("dev-login")?.addEventListener("click", () => {
      const token = (document.getElementById("dev-token") as HTMLInputElement | null)?.value.trim() ?? "";
      const tenant = (document.getElementById("dev-tenant") as HTMLInputElement | null)?.value.trim() ?? "";
      if (token === "") {
        say("error", t("devPasteFirst"));
        render();
        return;
      }
      // One hour, arbitrarily: a dev token's real expiry is in the token, and this path
      // exists to drive the app in a test rather than to manage a session.
      const session: Session = {
        accessToken: token,
        expiresAt: Date.now() + 3_600_000,
        ...(tenant !== "" ? { tenantId: tenant } : {}),
      };
      adoptSession(session);
    });
  }
}
