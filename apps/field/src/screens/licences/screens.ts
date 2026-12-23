import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * The prescriber licence register (0181, docs/ADR-0018): compliance keeps it; any rep may check a
 * doctor before a hand-over. Nothing is kept on the device — the hand-over itself is checked by
 * the server, whichever way it arrives, so this screen is a courtesy and never the rule.
 */

type Reply<T> = { readonly ok: true; readonly body: T } | { readonly ok: false; readonly message: string };

async function call<T>(method: string, path: string, body?: unknown): Promise<Reply<T>> {
  const transport = runtime.transport;
  if (transport === null) return { ok: false, message: t("offline") };
  const result = body === undefined ? await transport.request(method, path) : await transport.request(method, path, body);
  if (result.kind === "ok") return { ok: true, body: result.body as T };
  if (result.kind === "network") return { ok: false, message: t("noNetwork") };
  return { ok: false, message: t("serverSaid", { detail: result.detail ?? String(result.status) }) };
}

type RequiredFor = "none" | "controlled" | "drug_samples";
type Standing = "valid" | "not_yet_valid" | "expired" | "revoked" | "absent";

export interface Licence {
  readonly id: string;
  readonly erp_contact_id: string;
  readonly hcp_name: string;
  readonly licence_number: string;
  readonly issuing_authority: string;
  readonly country: string;
  readonly region: string | null;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly revoked_at: string | null;
  readonly revocation_reason: string | null;
}
interface Policy {
  readonly required_for: RequiredFor;
  readonly warn_days: number;
  readonly configured: boolean;
}
interface Expiring {
  readonly licence_id: string;
  readonly hcp_name: string;
  readonly licence_number: string;
  readonly valid_to: string;
  readonly days_left: number;
}
interface CheckAnswer {
  readonly policy: Policy;
  readonly standing: {
    readonly standing: Standing;
    readonly licence_number: string | null;
    readonly issuing_authority: string | null;
    readonly valid_from: string | null;
    readonly valid_to: string | null;
  };
}

const KEEPERS = ["compliance", "administrator"];
const isKeeper = (): boolean => state.roles.some((r) => KEEPERS.includes(r));

const register: {
  failed: string | null;
  loaded: boolean;
  search: string;
  licences: readonly Licence[];
  policy: Policy | null;
  expiring: { days: number; data: readonly Expiring[] } | null;
} = { failed: null, loaded: false, search: "", licences: [], policy: null, expiring: null };
const checkView: { answer: CheckAnswer | null; failed: string | null; contact: string } = { answer: null, failed: null, contact: "" };

export function resetLicencesForTest(): void {
  register.failed = null;
  register.loaded = false;
  register.search = "";
  register.licences = [];
  register.policy = null;
  register.expiring = null;
  checkView.answer = null;
  checkView.failed = null;
  checkView.contact = "";
}

function value(root: ParentNode, name: string): string {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

const range = (from: string | null, to: string | null): string =>
  th("validRange", { from: from === null ? t("dash") : formatDate(from), to: to === null ? t("noEnd") : formatDate(to) });

// ---- check, for any rep -----------------------------------------------------------------------

export async function checkContact(contact: string): Promise<void> {
  checkView.contact = contact;
  const r = await call<CheckAnswer>("GET", `/v1/hcp-licences?contact=${encodeURIComponent(contact)}`);
  if (r.ok) {
    checkView.answer = r.body;
    checkView.failed = null;
  } else {
    checkView.answer = null;
    checkView.failed = r.message;
  }
  render();
}

export function renderCheck(): string {
  const a = checkView.answer;
  const result =
    checkView.failed !== null
      ? notice("error", escapeHtml(checkView.failed))
      : a === null
        ? ""
        : `${notice(a.standing.standing === "valid" ? "good" : "warn", th("standingLine", {
            standing: t(`standing_${a.standing.standing}`),
            number: a.standing.licence_number ?? t("dash"),
            authority: a.standing.issuing_authority ?? t("dash"),
          }))}${a.standing.standing === "absent" ? "" : notice("note", range(a.standing.valid_from, a.standing.valid_to))}${notice(
            "note",
            th(`required_${a.policy.required_for}`),
          )}`;
  return section({
    heading: th("checkHeading"),
    body: `<form id="lic-check-form">
      ${field(th("contactLabel"), `<input type="text" name="lic-c-contact" dir="ltr" autocomplete="off" value="${escapeHtml(checkView.contact)}" />`)}
      ${actions(button({ label: th("check"), id: "lic-c-go", disabled: !state.online }))}
    </form>${result}`,
  });
}

export function wireCheck(root: HTMLElement): void {
  root.querySelector("#lic-c-go")?.addEventListener("click", () => {
    const contact = value(root, "lic-c-contact");
    if (contact === "") {
      say("error", t("checkNeedsId"));
      return;
    }
    void checkContact(contact);
  });
}

// ---- the register, for compliance -------------------------------------------------------------

export async function loadRegister(): Promise<void> {
  if (!isKeeper()) {
    register.loaded = true;
    render();
    return;
  }
  const q = register.search === "" ? "" : `?q=${encodeURIComponent(register.search)}&revoked=true`;
  const [licences, policy, expiring] = await Promise.all([
    call<{ data: Licence[] }>("GET", `/v1/admin/hcp-licences${q === "" ? "?revoked=true" : q}`),
    call<Policy>("GET", "/v1/admin/hcp-licences/policy"),
    call<{ days: number; data: Expiring[] }>("GET", "/v1/admin/hcp-licences/expiring"),
  ]);
  if (!licences.ok) {
    register.failed = licences.message;
  } else {
    register.failed = null;
    register.licences = licences.body.data;
    register.policy = policy.ok ? policy.body : null;
    register.expiring = expiring.ok ? expiring.body : null;
  }
  register.loaded = true;
  render();
}

const reasonField = (name: string): string =>
  field(th("yourReason"), `<input type="text" name="${name}" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`);

function renderPolicy(p: Policy): string {
  const option = (v: RequiredFor): string =>
    `<option value="${v}"${p.required_for === v ? " selected" : ""}>${th(`opt_${v}`)}</option>`;
  return section({
    heading: th("policyHeading"),
    body: `<form id="lic-policy-form">
      ${field(th("requiredLabel"), `<select name="lic-p-required">${option("none")}${option("controlled")}${option("drug_samples")}</select>`)}
      ${field(th("warnDays"), `<input type="text" inputmode="numeric" name="lic-p-days" dir="ltr" value="${escapeHtml(String(p.warn_days))}" />`)}
      ${reasonField("lic-p-reason")}
      ${actions(button({ label: th("savePolicy"), id: "lic-p-save", disabled: !state.online }))}
    </form>`,
  });
}

function renderExpiring(): string {
  const e = register.expiring;
  if (e === null) return "";
  return section({
    heading: th("expiringHeading", { days: e.days }),
    body:
      e.data.length === 0
        ? emptyState(th("expiringNone"))
        : list(
            e.data.map((x) =>
              listItem({
                name: th("expiringLine", { name: x.hcp_name, number: x.licence_number, date: formatDate(x.valid_to), days: x.days_left }),
              }),
            ),
          ),
  });
}

function renderList(): string {
  const rows = register.licences.map((l) =>
    listItem({
      name: th("licenceLine", { name: l.hcp_name, number: l.licence_number }),
      meta: [
        th("licenceMeta", {
          authority: l.issuing_authority,
          country: l.country,
          region: l.region === null ? "" : `, ${l.region}`,
          from: formatDate(l.valid_from),
          to: l.valid_to === null ? t("noEnd") : formatDate(l.valid_to),
        }),
        ...(l.revoked_at !== null ? [th("revokedMeta", { reason: l.revocation_reason ?? "" })] : []),
      ],
      ...(l.revoked_at !== null ? { metaTone: "error" as const } : {}),
      ...(l.revoked_at === null
        ? { actions: actions(button({ label: th("revoke"), variant: "secondary", data: { licRevoke: l.id }, disabled: !state.online })) }
        : {}),
    }),
  );
  return section({
    heading: th("registerHeading"),
    body: `<form id="lic-search-form">
      ${field(th("searchLabel"), `<input type="search" name="lic-s-q" autocomplete="off" value="${escapeHtml(register.search)}" />`)}
      ${actions(button({ label: th("search"), id: "lic-s-go", variant: "secondary" }))}
    </form>
    ${rows.length === 0 ? emptyState(th("noLicences")) : list(rows)}
    ${reasonField("lic-r-reason")}`,
  });
}

function renderRecord(): string {
  const input = (name: string, label: string, dir = "auto"): string =>
    field(label, `<input type="text" name="${name}" dir="${dir}" autocomplete="off" />`);
  return section({
    heading: th("recordHeading"),
    body: `<form id="lic-record-form">
      ${input("lic-n-contact", th("contactLabel"), "ltr")}
      ${input("lic-n-name", th("hcpName"))}
      ${input("lic-n-number", th("licenceNumber"), "ltr")}
      ${input("lic-n-authority", th("authority"))}
      ${input("lic-n-country", th("country"), "ltr")}
      ${input("lic-n-region", th("region"))}
      ${input("lic-n-specialty", th("specialty"))}
      ${input("lic-n-from", th("validFrom"), "ltr")}
      ${input("lic-n-to", th("validTo"), "ltr")}
      ${input("lic-n-doc", th("documentReference"), "ltr")}
      ${reasonField("lic-n-reason")}
      ${actions(button({ label: th("recordIt"), id: "lic-n-save", disabled: !state.online }))}
    </form>`,
  });
}

function renderImport(): string {
  return section({
    heading: th("importHeading"),
    body: `${notice("note", th("importIntro"))}<form id="lic-import-form">
      ${field(th("csvLabel"), `<textarea name="lic-i-csv" rows="8" dir="ltr" spellcheck="false"></textarea>`)}
      <label class="check"><input type="checkbox" name="lic-i-dry" checked /> ${th("dryRun")}</label>
      ${reasonField("lic-i-reason")}
      ${actions(button({ label: th("importIt"), id: "lic-i-go", disabled: !state.online }))}
    </form>`,
  });
}

export function renderRegister(): string {
  if (!isKeeper()) return notice("note", th("notKeeper"));
  if (register.failed !== null) return state.online ? errorState(escapeHtml(register.failed)) : offlineState();
  if (!register.loaded) return loadingState();
  return [
    register.policy === null ? "" : renderPolicy(register.policy),
    renderExpiring(),
    renderList(),
    renderRecord(),
    renderImport(),
  ].join("");
}

/** The record form's body, or the reason it cannot be sent. Optional fields left empty are omitted. */
export function recordBody(v: (name: string) => string): { body: Record<string, unknown> } | { error: string } {
  const reason = v("lic-n-reason");
  if (reason.length < 10) return { error: t("sayWhy") };
  const optional = (key: string, name: string): Record<string, string> => (v(name) === "" ? {} : { [key]: v(name) });
  return {
    body: {
      erpContactId: v("lic-n-contact"),
      hcpName: v("lic-n-name"),
      licenceNumber: v("lic-n-number"),
      issuingAuthority: v("lic-n-authority"),
      country: v("lic-n-country").toUpperCase(),
      validFrom: v("lic-n-from"),
      ...optional("region", "lic-n-region"),
      ...optional("specialty", "lic-n-specialty"),
      ...optional("validTo", "lic-n-to"),
      ...optional("documentReference", "lic-n-doc"),
      reason,
    },
  };
}

async function write(method: string, path: string, body: Record<string, unknown>, success: (b: unknown) => string): Promise<void> {
  const r = await call<unknown>(method, path, body);
  if (!r.ok) {
    captureFormDraft();
    say("error", r.message);
    render();
    return;
  }
  clearFormDraft();
  say("good", success(r.body));
  await loadRegister();
}

export function wireRegister(root: HTMLElement): void {
  const v = (name: string): string => value(root, name);
  root.querySelector("#lic-s-go")?.addEventListener("click", () => {
    register.search = v("lic-s-q");
    void loadRegister();
  });
  root.querySelector("#lic-p-save")?.addEventListener("click", () => {
    const days = Number(v("lic-p-days"));
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      say("error", t("badWarnDays"));
      return;
    }
    if (v("lic-p-reason").length < 10) {
      say("error", t("sayWhy"));
      return;
    }
    void write("PUT", "/v1/admin/hcp-licences/policy", { requiredFor: v("lic-p-required"), warnDays: days, reason: v("lic-p-reason") }, () => t("saved"));
  });
  root.querySelector("#lic-n-save")?.addEventListener("click", () => {
    const prepared = recordBody(v);
    if ("error" in prepared) {
      captureFormDraft();
      say("error", prepared.error);
      render();
      return;
    }
    void write("POST", "/v1/admin/hcp-licences", prepared.body, () => t("saved"));
  });
  root.querySelector("#lic-i-go")?.addEventListener("click", () => {
    const reason = v("lic-i-reason");
    if (reason.length < 10) {
      say("error", t("sayWhy"));
      return;
    }
    const dryRun = root.querySelector<HTMLInputElement>('[name="lic-i-dry"]')?.checked === true;
    void write("POST", "/v1/admin/hcp-licences/import", { csv: v("lic-i-csv"), reason, dryRun }, (b) => {
      const r = b as { rows: number; created: number; updated: number; unchanged: number };
      return t(dryRun ? "checked" : "imported", { rows: r.rows, created: r.created, updated: r.updated, unchanged: r.unchanged });
    });
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-lic-revoke]")) {
    b.addEventListener("click", () => {
      const reason = v("lic-r-reason");
      if (reason.length < 10) {
        say("error", t("revokeWhy"));
        return;
      }
      void write("POST", `/v1/admin/hcp-licences/${encodeURIComponent(b.dataset["licRevoke"] ?? "")}/revoke`, { reason }, () => t("saved"));
    });
  }
}
