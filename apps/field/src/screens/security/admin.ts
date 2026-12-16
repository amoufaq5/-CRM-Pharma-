import { z } from "zod";

import { clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { ensureFreshSession } from "../auth/session-keeper.js";
import { SignInClient, type Answer } from "../auth/signin-api.js";
import type { en } from "./i18n.en.js";
import { t, th } from "./i18n.js";

type Key = keyof typeof en;

/**
 * Administering sign-in (docs/ADR-0007): creating reps who sign in with the CRM's own
 * credentials, handing out a first password, disabling and re-enabling a rep, and the
 * company's sign-in settings.
 *
 * A TEMPORARY PASSWORD IS SHOWN ONCE, and the screen says so: the server keeps only its hash,
 * so there is nothing to show again, and the rep must replace it at their first sign-in. It is
 * forgotten by this screen the moment anything else is done.
 *
 * Every write here is refused by the server for anyone but an administrator; the screen asks
 * the server rather than hiding itself on a role it read earlier.
 */

const RepRow = z.object({
  repProfileId: z.string(),
  displayName: z.string(),
  employeeNumber: z.string(),
  status: z.string(),
  email: z.string().nullable(),
  hasPassword: z.boolean(),
  mustChangePassword: z.boolean(),
  lockedUntil: z.string().nullable(),
  ssoLinkOpenUntil: z.string().nullable(),
  ssoLinked: z.boolean(),
  passkeys: z.number(),
  activeSessions: z.number(),
  lastSignInAt: z.string().nullable(),
});
type RepRow = z.infer<typeof RepRow>;

const EventRow = z.object({
  id: z.string(),
  displayName: z.string().nullable(),
  method: z.string(),
  outcome: z.string(),
  reason: z.string().nullable(),
  actorDisplayName: z.string().nullable(),
  at: z.string(),
});
type EventRow = z.infer<typeof EventRow>;

const Policy = z.object({
  companyCode: z.string().nullable(),
  allowPassword: z.boolean(),
  allowPasskey: z.boolean(),
  allowSso: z.boolean(),
  sso: z
    .object({
      issuer: z.string(),
      clientId: z.string().nullable(),
      clientSecretEnv: z.string().nullable(),
      secretPresent: z.boolean(),
      scopes: z.string(),
      displayName: z.string().nullable(),
    })
    .nullable(),
  appRedirectUris: z.array(z.string()),
  ssoCallbackUrl: z.string().nullable(),
  passkeysConfigured: z.boolean(),
});
type Policy = z.infer<typeof Policy>;

export const admin: {
  reps: readonly RepRow[] | null;
  events: readonly EventRow[];
  policy: Policy | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  /** The one moment a temporary password exists outside a hash. */
  issued: { readonly name: string; readonly password: string } | null;
  fieldErrors: Readonly<Record<string, string>>;
} = { reps: null, events: [], policy: null, loading: false, error: null, busy: false, issued: null, fieldErrors: {} };

function api(): SignInClient {
  return new SignInClient(state.config?.apiBaseUrl ?? "");
}

async function call<T>(method: string, path: string, schema: z.ZodType<T> | null, body?: unknown): Promise<Answer<T>> {
  // The sign-in client, not the transport, keeps the problem's field codes; the refresh the
  // transport would do first is done here.
  await ensureFreshSession();
  return api().authorised(state.session?.accessToken ?? "", method, path, schema, body);
}

export async function loadAdmin(): Promise<void> {
  admin.loading = true;
  render();
  const [reps, events, policy] = await Promise.all([
    call("GET", "/v1/admin/sign-in/reps", z.object({ reps: z.array(RepRow) })),
    call("GET", "/v1/admin/sign-in/events?limit=30", z.object({ events: z.array(EventRow) })),
    call("GET", "/v1/admin/sign-in/policy", Policy),
  ]);
  admin.loading = false;
  if (reps.kind === "ok") {
    admin.reps = reps.value.reps;
    admin.error = null;
  } else {
    admin.error = reps.kind === "network" ? null : refusal(reps);
  }
  if (events.kind === "ok") admin.events = events.value.events;
  if (policy.kind === "ok") admin.policy = policy.value;
  render();
}

function lastSeen(r: RepRow): string {
  return r.lastSignInAt === null ? th("neverSignedIn") : th("lastSignIn", { date: formatDate(r.lastSignInAt) });
}

function renderRep(r: RepRow): string {
  const meta: string[] = [`<bdi dir="ltr">${escapeHtml(r.email ?? "—")}</bdi> · ${escapeHtml(r.employeeNumber)}`, lastSeen(r)];
  if (r.status !== "active") meta.push(th("statusDisabled"));
  if (r.lockedUntil !== null) meta.push(th("lockedUntil", { date: formatDate(r.lockedUntil) }));
  if (r.mustChangePassword) meta.push(th("mustChange"));
  if (r.ssoLinked) meta.push(th("ssoLinked"));
  else if (r.ssoLinkOpenUntil !== null) meta.push(th("ssoLinkOpen", { date: formatDate(r.ssoLinkOpenUntil) }));
  meta.push(th("repCounts", { passkeys: r.passkeys, sessions: r.activeSessions }));

  const off = admin.busy || !state.online;
  const buttons = [
    button({ label: r.hasPassword ? th("resetPassword") : th("issuePassword"), variant: "secondary", data: { signinAct: "password", rep: r.repProfileId }, disabled: off || r.email === null }),
    r.status === "active"
      ? button({ label: th("disable"), variant: "secondary", data: { signinAct: "disable", rep: r.repProfileId }, disabled: off })
      : button({ label: th("enable"), variant: "secondary", data: { signinAct: "enable", rep: r.repProfileId }, disabled: off || r.status === "departed" }),
    ...(r.lockedUntil !== null ? [button({ label: th("unlock"), variant: "secondary", data: { signinAct: "unlock", rep: r.repProfileId }, disabled: off })] : []),
    ...(r.activeSessions > 0
      ? [button({ label: th("endSessions"), variant: "secondary", data: { signinAct: "sessions/revoke", rep: r.repProfileId }, disabled: off })]
      : []),
    ...(admin.policy?.allowSso === true && !r.ssoLinked
      ? [button({ label: th("openSsoLink"), variant: "secondary", data: { signinAct: "sso-link", rep: r.repProfileId }, disabled: off })]
      : []),
  ];
  return listItem({
    name: escapeHtml(r.displayName),
    meta,
    metaTone: "",
    actions: `<span class="actions">${buttons.join("")}</span>`,
  });
}

function inputFor(id: string, opts: { type?: string; value?: string; ltr?: boolean; placeholder?: string; autocomplete?: string } = {}): string {
  const err = admin.fieldErrors[id];
  return `<input id="${id}" name="${id}" type="${opts.type ?? "text"}" autocomplete="${opts.autocomplete ?? "off"}" spellcheck="false"${
    opts.value !== undefined ? ` value="${escapeHtml(opts.value)}"` : ""
  }${opts.ltr === true ? ` dir="ltr"` : ""}${opts.placeholder !== undefined ? ` placeholder="${escapeHtml(opts.placeholder)}"` : ""}${
    err !== undefined ? ` aria-invalid="true"` : ""
  } />${err !== undefined ? `<span class="error" role="alert">${escapeHtml(err)}</span>` : ""}`;
}

function renderIssued(): string {
  if (admin.issued === null) return "";
  return section({
    heading: th("issuedHeading"),
    body: `${notice("good", th("issuedFor", { name: admin.issued.name }))}
      <p><code dir="ltr" id="issued-password" style="font-size:1.25rem">${escapeHtml(admin.issued.password)}</code></p>
      ${notice("warn", th("issuedOnce"))}
      ${actions(button({ id: "issued-done", label: th("done") }))}`,
  });
}

function renderCreate(): string {
  return section({
    heading: th("createHeading"),
    body: `<form id="create-rep-form" novalidate>
      ${field(th("repName"), inputFor("rep-name", { autocomplete: "off" }))}
      ${field(th("employeeNumber"), inputFor("rep-number", { ltr: true }))}
      ${field(th("repEmail"), inputFor("rep-email", { type: "email", ltr: true }))}
      ${notice("note", th("createNote"))}
      ${actions(button({ id: "create-rep", type: "submit", label: th("createRep"), disabled: admin.busy || !state.online }))}
    </form>`,
  });
}

/** The server's outcome codes, each with its sentence; an unknown one is shown as the code. */
const OUTCOME_KEYS: Readonly<Record<string, Key>> = {
  signed_in: "outcome_signed_in",
  failed: "outcome_failed",
  locked: "outcome_locked",
  password_change_required: "outcome_password_change_required",
  password_changed: "outcome_password_changed",
  password_issued: "outcome_password_issued",
  signed_out: "outcome_signed_out",
  refresh_reused: "outcome_refresh_reused",
  disabled: "outcome_disabled",
  enabled: "outcome_enabled",
  passkey_added: "outcome_passkey_added",
  passkey_removed: "outcome_passkey_removed",
  sso_linked: "outcome_sso_linked",
  sso_unlinked: "outcome_sso_unlinked",
  sso_link_opened: "outcome_sso_link_opened",
  reset_requested: "outcome_reset_requested",
  refused: "outcome_refused",
};

function outcomeText(e: EventRow): string {
  const key = OUTCOME_KEYS[e.outcome];
  return key !== undefined ? th(key) : escapeHtml(e.outcome);
}

const DONE_KEYS: Readonly<Record<string, Key>> = {
  disable: "done_disable",
  enable: "done_enable",
  unlock: "done_unlock",
  "sessions/revoke": "done_sessions_revoke",
  "sso-link": "done_sso_link",
};

const METHOD_KEYS: Readonly<Record<string, Key>> = {
  password: "via_password",
  passkey: "via_passkey",
  sso: "via_sso",
  refresh: "via_refresh",
  admin: "via_admin",
};

/**
 * The reasons an administrator acts on, in their language. The rest are verifier details
 * (a WebAuthn check, an identity provider's refusal) and are shown as the code, left to right,
 * because the code is what a support engineer searches for.
 */
const REASON_KEYS: Readonly<Record<string, Key>> = {
  unknown_account: "reason_unknown_account",
  wrong_password: "reason_wrong_password",
  locked: "reason_locked",
  no_password: "reason_no_password",
  rep_inactive: "reason_rep_inactive",
  method_not_allowed: "reason_method_not_allowed",
  tenant_inactive: "reason_tenant_inactive",
  change_wrong_current: "reason_change_wrong_current",
  self_service: "reason_self_service",
  first_password: "reason_first_password",
  reset_link: "reason_reset_link",
  not_linked: "reason_not_linked",
  session_revoked: "reason_session_revoked",
};

export function eventMeta(e: Pick<EventRow, "method" | "reason">): string {
  const method = METHOD_KEYS[e.method];
  const how = method !== undefined ? th(method) : `<bdi dir="ltr">${escapeHtml(e.method)}</bdi>`;
  if (e.reason === null) return how;
  const reason = REASON_KEYS[e.reason];
  return `${how} · ${reason !== undefined ? th(reason) : `<bdi dir="ltr">${escapeHtml(e.reason)}</bdi>`}`;
}

function renderEvents(): string {
  const rows = admin.events.map((e) =>
    listItem({
      name: `${escapeHtml(e.displayName ?? t("unknownAccount"))} — ${outcomeText(e)}`,
      meta: [
        `${formatDate(e.at)} · ${eventMeta(e)}`,
        ...(e.actorDisplayName !== null ? [th("byActor", { name: e.actorDisplayName })] : []),
      ],
      metaTone: e.outcome === "failed" || e.outcome === "locked" || e.outcome === "refresh_reused" ? "error" : "",
    }),
  );
  return section({ heading: th("activityHeading"), body: rows.length > 0 ? list(rows) : emptyState(th("noActivity")) });
}

function check(id: string, label: string, on: boolean): string {
  return `<label class="check"><input type="checkbox" id="${id}" name="${id}"${on ? " checked" : ""} /> ${label}</label>`;
}

function renderPolicy(): string {
  const p = admin.policy;
  if (p === null) return "";
  const sso = p.sso;
  return section({
    heading: th("policyHeading"),
    body: `<form id="policy-form" novalidate>
      ${field(th("companyCode"), inputFor("policy-code", { value: p.companyCode ?? "", ltr: true, placeholder: "acme" }))}
      ${notice("note", th("companyCodeNote"))}
      ${check("policy-password", th("allowPassword"), p.allowPassword)}
      ${check("policy-passkey", th("allowPasskey"), p.allowPasskey)}
      ${p.passkeysConfigured ? "" : notice("note", th("passkeysNotConfigured"))}
      ${check("policy-sso", th("allowSso"), p.allowSso)}
      ${field(th("ssoIssuer"), inputFor("policy-issuer", { value: sso?.issuer ?? "", ltr: true, placeholder: "https://login.microsoftonline.com/…/v2.0" }))}
      ${field(th("ssoClientId"), inputFor("policy-client", { value: sso?.clientId ?? "", ltr: true }))}
      ${field(th("ssoSecretEnv"), inputFor("policy-secret", { value: sso?.clientSecretEnv ?? "CRM_SSO_SECRET_", ltr: true }))}
      ${sso !== null && !sso.secretPresent ? notice("warn", th("secretMissing")) : ""}
      ${field(th("ssoDisplayName"), inputFor("policy-display", { value: sso?.displayName ?? "" }))}
      ${p.ssoCallbackUrl !== null ? notice("note", th("callbackNote", { url: p.ssoCallbackUrl })) : ""}
      ${field(th("redirectUris"), `<textarea id="policy-redirects" name="policy-redirects" dir="ltr" spellcheck="false" rows="3">${escapeHtml(p.appRedirectUris.join("\n"))}</textarea>`)}
      ${notice("note", th("redirectNote"))}
      ${Object.entries(admin.fieldErrors)
        .filter(([k]) => k.startsWith("appRedirectUris") || k === "allowPassword" || k === "allowSso")
        .map(([k, v]) => {
          const line = /^appRedirectUris\.(\d+)$/.exec(k);
          return notice("error", line !== null ? th("redirectLine", { line: Number(line[1]) + 1, problem: v }) : escapeHtml(v));
        })
        .join("")}
      ${field(th("reason"), inputFor("policy-reason", { placeholder: t("reasonPlaceholder") }))}
      ${actions(button({ id: "policy-save", type: "submit", label: th("savePolicy"), disabled: admin.busy || !state.online }))}
    </form>`,
  });
}

export function renderAdmin(): string {
  if (!state.online && admin.reps === null) return offlineState();
  if (admin.loading && admin.reps === null) return loadingState();
  if (admin.error !== null) return errorState(escapeHtml(admin.error), "admin-retry");
  const reps = admin.reps;
  if (reps === null) return loadingState();
  return `${renderIssued()}${section({
    heading: th("repsHeading", { count: reps.length }),
    body: reps.length > 0 ? list(reps.map(renderRep)) : emptyState(th("noReps")),
  })}${renderCreate()}${renderPolicy()}${renderEvents()}`;
}

// ---- actions ---------------------------------------------------------------------------------

function valueOf(id: string): string {
  return (document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? "";
}

function checked(id: string): boolean {
  return (document.getElementById(id) as HTMLInputElement | null)?.checked ?? false;
}

function refusal<T>(answer: Answer<T>): string {
  return answer.kind === "network" ? t("offline") : answer.kind === "refused" ? t("serverSaid", { detail: answer.detail }) : "";
}

const POLICY_CODE_TEXT = {
  taken: () => t("code_taken"),
  no_primary_method: () => t("code_no_primary_method"),
  required: () => t("code_required"),
  not_set: () => t("code_not_set"),
  openid_required: () => t("code_openid_required"),
  no_public_url: () => t("code_no_public_url"),
  not_a_uri: () => t("code_not_a_uri"),
  insecure_http: () => t("code_insecure_http"),
  has_fragment: () => t("code_has_fragment"),
  has_credentials: () => t("code_has_credentials"),
  scheme_not_reverse_dns: () => t("code_scheme_not_reverse_dns"),
} as const;

/** A field code from the server, said in the administrator's language. */
export function policyCodeText(code: string): string {
  return code in POLICY_CODE_TEXT ? POLICY_CODE_TEXT[code as keyof typeof POLICY_CODE_TEXT]() : t("code_invalid");
}

async function act(action: string, rep: RepRow): Promise<void> {
  if (action === "disable" && !confirm(t("disableConfirm", { name: rep.displayName }))) return;
  admin.busy = true;
  admin.issued = null;
  render();
  const path = `/v1/admin/sign-in/reps/${encodeURIComponent(rep.repProfileId)}/${action}`;
  const answer = await call("POST", path, z.record(z.unknown()), action === "sso-link" ? { hours: 72 } : {});
  admin.busy = false;
  if (answer.kind === "ok") {
    if (action === "password") {
      admin.issued = { name: rep.displayName, password: String(answer.value["temporaryPassword"] ?? "") };
    } else {
      const key = DONE_KEYS[action];
      if (key !== undefined) say("good", t(key, { name: rep.displayName }));
    }
  } else {
    say("error", refusal(answer));
  }
  await loadAdmin();
}

async function createRep(): Promise<void> {
  const name = valueOf("rep-name").trim();
  const number = valueOf("rep-number").trim();
  const email = valueOf("rep-email").trim();
  const errors: Record<string, string> = {};
  if (name === "") errors["rep-name"] = t("required");
  if (number === "") errors["rep-number"] = t("required");
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) errors["rep-email"] = t("notAnEmail");
  admin.fieldErrors = errors;
  if (Object.keys(errors).length > 0) return render();
  admin.busy = true;
  render();
  const answer = await call(
    "POST",
    "/v1/admin/sign-in/reps",
    z.object({ repProfileId: z.string(), temporaryPassword: z.string().nullable() }),
    { displayName: name, employeeNumber: number, email },
  );
  admin.busy = false;
  if (answer.kind === "ok") {
    admin.fieldErrors = {};
    // The form was submitted: a fresh one starts blank, not with the last rep's details.
    clearFormDraft();
    admin.issued = answer.value.temporaryPassword !== null ? { name, password: answer.value.temporaryPassword } : null;
    await loadAdmin();
    return;
  }
  if (answer.kind === "refused" && answer.status === 409) admin.fieldErrors = { "rep-email": t("emailTaken") };
  else say("error", refusal(answer));
  render();
}

const POLICY_FIELD: Readonly<Record<string, string>> = {
  companyCode: "policy-code",
  "sso.issuer": "policy-issuer",
  "sso.clientId": "policy-client",
  "sso.clientSecretEnv": "policy-secret",
  "sso.scopes": "policy-issuer",
  sso: "policy-issuer",
  reason: "policy-reason",
};

async function savePolicy(): Promise<void> {
  const allowSso = checked("policy-sso");
  const issuer = valueOf("policy-issuer").trim();
  const clientId = valueOf("policy-client").trim();
  const secretEnv = valueOf("policy-secret").trim();
  const displayName = valueOf("policy-display").trim();
  const reason = valueOf("policy-reason").trim();
  if (reason.length < 10) {
    admin.fieldErrors = { "policy-reason": t("reasonTooShort") };
    return render();
  }
  const ssoGiven = issuer !== "" || clientId !== "";
  const body = {
    companyCode: valueOf("policy-code").trim() === "" ? null : valueOf("policy-code").trim().toLowerCase(),
    allowPassword: checked("policy-password"),
    allowPasskey: checked("policy-passkey"),
    allowSso,
    sso: ssoGiven ? { issuer, clientId, clientSecretEnv: secretEnv, ...(displayName !== "" ? { displayName } : {}) } : null,
    appRedirectUris: valueOf("policy-redirects")
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s !== ""),
    reason,
  };
  admin.busy = true;
  render();
  const answer = await call("PUT", "/v1/admin/sign-in/policy", null, body);
  admin.busy = false;
  if (answer.kind === "ok") {
    admin.fieldErrors = {};
    clearFormDraft();
    say("good", t("policySaved"));
    await loadAdmin();
    return;
  }
  if (answer.kind === "refused" && answer.status === 422) {
    const mapped: Record<string, string> = {};
    for (const [key, code] of Object.entries(answer.errors)) mapped[POLICY_FIELD[key] ?? key] = policyCodeText(code);
    admin.fieldErrors = mapped;
    say("error", t("policyInvalid"));
  } else {
    say("error", refusal(answer));
  }
  render();
}

export function wireAdmin(root: HTMLElement): void {
  root.querySelector("#admin-retry")?.addEventListener("click", () => void loadAdmin());
  root.querySelector("#issued-done")?.addEventListener("click", () => {
    admin.issued = null;
    render();
  });
  root.querySelector("#create-rep-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void createRep();
  });
  root.querySelector("#policy-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void savePolicy();
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-signin-act]")) {
    b.addEventListener("click", () => {
      const rep = admin.reps?.find((r) => r.repProfileId === b.dataset["rep"]);
      const action = b.dataset["signinAct"];
      if (rep !== undefined && action !== undefined) void act(action, rep);
    });
  }
}
