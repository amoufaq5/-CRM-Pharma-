import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { LOCALES, locale } from "../../i18n/index.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { ensureFreshSession } from "../auth/session-keeper.js";
import { t, th } from "./i18n.js";

/**
 * The transfers-of-value disclosure (0210, docs/ADR-0021): compliance prepares one export per
 * reporting year and country, a second person approves it, and a final export never changes.
 * Nothing is kept on the device: the disclosure is computed and stored by the server.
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

const LINE_TREATMENTS = [
  "record",
  "donation_grant",
  "event_sponsorship",
  "event_registration",
  "event_travel_accommodation",
  "fee_for_service",
  "fee_for_service_expenses",
  "excluded",
] as const;
const EXPENSE_TREATMENTS = [
  "event_registration",
  "event_travel_accommodation",
  "fee_for_service",
  "fee_for_service_expenses",
  "excluded_meal",
  "excluded_other",
] as const;
type LineTreatment = (typeof LINE_TREATMENTS)[number];
type ExpenseTreatment = (typeof EXPENSE_TREATMENTS)[number];
type Kind = "hcp" | "hco";
type Decision = "granted" | "refused" | "withdrawn";
type IssueCode =
  | "no_rate"
  | "expense_category_unmapped"
  | "category_other"
  | "hco_category_paid_to_hcp"
  | "no_country"
  | "recipient_details_missing"
  | "rd_not_stated";

interface Issue {
  readonly code: IssueCode;
  readonly source?: "marketing" | "expense";
  readonly sourceId?: string;
  readonly recipientKind?: Kind;
  readonly erpId?: string;
  readonly name?: string;
  readonly detail: string;
}
interface IndividualRow {
  readonly recipientKind: Kind;
  readonly erpId: string;
  readonly fullName: string;
  readonly city: string | null;
  readonly country: string;
  readonly address: string | null;
  readonly uniqueIdentifier: string | null;
  readonly total: string;
}
interface AggregateRow {
  readonly total: string;
  readonly totalRecipients: number;
  readonly totalPercent: string | null;
}
interface RecipientDetail {
  readonly fullName: string | null;
  readonly city: string | null;
  readonly country: string | null;
  readonly address: string | null;
  readonly uniqueIdentifier: string | null;
}
export interface RecipientSummary {
  readonly recipientKind: Kind;
  readonly erpId: string;
  readonly fullName: string;
  readonly country: string | null;
  readonly consent: Decision | null;
  readonly disclosedAs: "individual" | "aggregate";
  readonly lines: number;
  readonly total: string;
  readonly detail: RecipientDetail | null;
}
export interface Disclosure {
  readonly year: number;
  readonly country: string | null;
  readonly currency: string;
  readonly individual: { readonly hcp: readonly IndividualRow[]; readonly hco: readonly IndividualRow[] };
  readonly aggregate: { readonly hcp: AggregateRow; readonly hco: AggregateRow; readonly rd: { readonly amount: string | null; readonly source: string | null } };
  readonly exclusions: {
    readonly samples: { readonly lines: number };
    readonly meals: { readonly lines: number };
    readonly other: { readonly lines: number };
  };
  readonly linesIncluded: number;
  readonly linesOtherCountries: number;
  readonly issues: readonly Issue[];
  readonly methodology: readonly string[];
  /**
   * Every transfer converted through other currencies, with the rates it was built from
   * (docs/ADR-0026). Absent from an export prepared before the CRM kept it.
   */
  readonly conversions?: readonly ConvertedTransfer[];
}
interface ConversionLeg {
  readonly from: string;
  readonly to: string;
  readonly rate: string;
  readonly inverse: boolean;
  readonly source: "erp" | "company";
  readonly rateOn: string;
}
export interface ConvertedTransfer {
  readonly source: "marketing" | "expense";
  readonly id: string;
  readonly on: string;
  readonly use: "disclosed" | "excluded";
  readonly amount: string;
  readonly currency: string;
  readonly converted: string;
  readonly rate: string;
  readonly rateOn: string;
  readonly via: string;
  readonly legs: readonly ConversionLeg[];
}
export interface ExportRow {
  readonly id: string;
  readonly reportingYear: number;
  readonly country: string;
  readonly currency: string;
  readonly status: "draft" | "final" | "discarded";
  readonly preparedByName: string;
  readonly preparedAt: string;
  readonly contentSha256: string;
  readonly blockingIssues: number;
  readonly approvedByName: string | null;
  readonly approvedAt: string | null;
  readonly discardedAt: string | null;
  readonly discardReason: string | null;
  readonly supersedesId: string | null;
  readonly supersedeReason: string | null;
  readonly current: boolean;
}
interface ExportEvent {
  readonly kind: "prepared" | "approved" | "discarded" | "downloaded";
  readonly actorName: string;
  readonly detail: string | null;
  readonly at: string;
}
interface ExportDetail extends ExportRow {
  readonly content?: Disclosure;
  readonly events: readonly ExportEvent[];
}
interface Treatment {
  readonly category: string;
  readonly treatment: ExpenseTreatment | null;
  readonly claimsNamingDoctors: number;
}
interface ConsentRow {
  readonly year: number;
  readonly decision: Decision;
  readonly recordedByName: string;
  readonly recordedAt: string;
}

/** A company's own disclosure date for one country (0270, docs/ADR-0027). */
export interface CountryDeadline {
  readonly country: string;
  readonly month: number;
  readonly day: number;
  readonly template: string;
  readonly updatedAt: string;
}
type DeadlineStage = "not_yet" | "nothing_to_disclose" | "finished" | "approaching" | "passed";
interface DeadlineGroup {
  readonly deadline: string;
  readonly daysLeft: number;
  readonly stage: "not_yet" | "approaching" | "passed";
  readonly outstanding: readonly string[];
  readonly unplaced: number;
  readonly nationalFor: readonly string[];
}
export interface DeadlineStanding {
  readonly code: { readonly month: number; readonly day: number; readonly template: string };
  readonly warningDays: number;
  readonly countries: readonly CountryDeadline[];
  readonly year: {
    readonly year: number;
    readonly stage: DeadlineStage;
    readonly unplaced: number;
    readonly countries: readonly {
      readonly country: string;
      readonly deadline: string;
      readonly template: string;
      readonly national: boolean;
      readonly final: boolean;
    }[];
    readonly groups: readonly DeadlineGroup[];
  } | null;
}

const KEEPERS = ["compliance", "administrator"];
const isKeeper = (): boolean => state.roles.some((r) => KEEPERS.includes(r));

interface FormValues {
  year: string;
  country: string;
  currency: string;
  rdAmount: string;
  rdSource: string;
  supersedeReason: string;
}

const home: {
  loaded: boolean;
  failed: string | null;
  exports: readonly ExportRow[];
  treatments: readonly Treatment[];
  preview: Disclosure | null;
  form: FormValues;
  /** The deadlines per country; null until read, and when the read failed (`deadlinesFailed`). */
  deadlines: DeadlineStanding | null;
  deadlinesFailed: string | null;
} = {
  loaded: false,
  failed: null,
  exports: [],
  treatments: [],
  preview: null,
  deadlines: null,
  deadlinesFailed: null,
  form: { year: String(new Date().getFullYear() - 1), country: "", currency: "", rdAmount: "", rdSource: "", supersedeReason: "" },
};
const one: { id: string; loaded: boolean; failed: string | null; row: ExportDetail | null } = { id: "", loaded: false, failed: null, row: null };
const people: {
  year: string;
  loaded: boolean;
  failed: string | null;
  recipients: readonly RecipientSummary[];
  selected: string | null;
  history: readonly ConsentRow[];
} = { year: String(new Date().getFullYear() - 1), loaded: false, failed: null, recipients: [], selected: null, history: [] };

export function resetDisclosureForTest(): void {
  home.loaded = false;
  home.failed = null;
  home.exports = [];
  home.treatments = [];
  home.preview = null;
  home.deadlines = null;
  home.deadlinesFailed = null;
  home.form = { year: "2025", country: "", currency: "", rdAmount: "", rdSource: "", supersedeReason: "" };
  one.id = "";
  one.loaded = false;
  one.failed = null;
  one.row = null;
  people.year = "2025";
  people.loaded = false;
  people.failed = null;
  people.recipients = [];
  people.selected = null;
  people.history = [];
}

function value(root: ParentNode, name: string): string {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

const reasonField = (name: string): string =>
  field(th("yourReason"), `<input type="text" name="${name}" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`);
const lineTreatmentLabel = (v: LineTreatment): string => th(`tr_${v}`);
const expenseTreatmentLabel = (v: ExpenseTreatment): string => th(`tr_${v}`);
const kindLabel = (k: Kind): string => t(`kind_${k}`);
const statusLabel = (r: ExportRow): string =>
  r.status === "final" ? t(r.current ? "currentFinal" : "supersededFinal") : t(`status_${r.status}`);
const orDash = (v: string | null): string => (v === null || v === "" ? t("dash") : v);

// ---- the home screen -----------------------------------------------------------------------------

export async function loadHome(): Promise<void> {
  if (!isKeeper()) {
    home.loaded = true;
    render();
    return;
  }
  const year = Number(home.form.year);
  const deadlinesPath = Number.isInteger(year) && year >= 2015 && year <= 2100 ? `/v1/disclosure/deadlines?year=${year}` : "/v1/disclosure/deadlines";
  const [exports, treatments, deadlines] = await Promise.all([
    call<{ data: ExportRow[] }>("GET", "/v1/disclosure/exports"),
    call<{ data: Treatment[] }>("GET", "/v1/disclosure/expense-treatments"),
    call<DeadlineStanding>("GET", deadlinesPath),
  ]);
  if (!exports.ok) {
    home.failed = exports.message;
  } else {
    home.failed = null;
    home.exports = exports.body.data;
    home.treatments = treatments.ok ? treatments.body.data : [];
  }
  // A failed deadlines read costs that one section, not the screen: exports are the work.
  home.deadlines = deadlines.ok ? deadlines.body : null;
  home.deadlinesFailed = deadlines.ok ? null : deadlines.message;
  home.loaded = true;
  render();
}

/** The query or body the form describes, or the reason it cannot be sent. */
export function formRequest(f: FormValues): { query: string; body: Record<string, unknown> } | { error: string } {
  const year = Number(f.year);
  if (!Number.isInteger(year) || !/^[A-Za-z]{2}$/.test(f.country)) return { error: t("needYearCountry") };
  if ((f.rdAmount === "") !== (f.rdSource === "")) return { error: t("rdTogether") };
  const body: Record<string, unknown> = { year, country: f.country.toUpperCase() };
  if (f.currency !== "") body["currency"] = f.currency.toUpperCase();
  if (f.rdAmount !== "") {
    body["rdAmount"] = f.rdAmount;
    body["rdSource"] = f.rdSource;
  }
  if (f.supersedeReason !== "") body["supersedeReason"] = f.supersedeReason;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) if (k !== "supersedeReason") q.set(k, String(v));
  return { query: q.toString(), body };
}

export async function previewDisclosure(f: FormValues): Promise<void> {
  home.form = f;
  const req = formRequest(f);
  if ("error" in req) {
    say("error", req.error);
    return;
  }
  const r = await call<Disclosure>("GET", `/v1/disclosure/preview?${req.query}`);
  if (!r.ok) {
    say("error", r.message);
    return;
  }
  home.preview = r.body;
  render();
}

function renderForm(): string {
  const f = home.form;
  const input = (name: string, label: string, v: string, dir = "ltr"): string =>
    field(label, `<input type="text" name="${name}" dir="${dir}" autocomplete="off" value="${escapeHtml(v)}" />`);
  return section({
    heading: th("formHeading"),
    body: `${notice("note", th("formIntro"))}<form id="dsc-form">
      ${input("dsc-year", th("year"), f.year)}
      ${input("dsc-country", th("country"), f.country)}
      ${input("dsc-currency", th("currency"), f.currency)}
      ${input("dsc-rd-amount", th("rdAmount"), f.rdAmount)}
      ${input("dsc-rd-source", th("rdSource"), f.rdSource, "auto")}
      ${input("dsc-supersede", th("supersedeReason"), f.supersedeReason, "auto")}
      ${actions(
        button({ label: th("preview"), id: "dsc-preview", variant: "secondary", disabled: !state.online }),
        button({ label: th("prepare"), id: "dsc-prepare", disabled: !state.online }),
      )}
    </form>`,
  });
}

function renderIssue(issue: Issue): string {
  const head = `${th(`issue_${issue.code}`)}${issue.name === undefined ? "" : ` · ${escapeHtml(issue.name)}`}`;
  const classifiable = issue.source !== undefined && issue.sourceId !== undefined;
  const id = issue.sourceId ?? "";
  const form = classifiable
    ? `${field(th("classifyAs"), `<select name="dsc-cls-${escapeHtml(id)}">${LINE_TREATMENTS.map((v) => `<option value="${v}">${lineTreatmentLabel(v)}</option>`).join("")}</select>`)}
       ${field(th("paidTo"), `<select name="dsc-rcp-${escapeHtml(id)}"><option value="hcp">${th("paidToHcp")}</option><option value="hco">${th("paidToHco")}</option></select>`)}
       ${actions(button({ label: th("classify"), variant: "secondary", data: { dscClassify: id, dscSource: issue.source ?? "" }, disabled: !state.online }))}`
    : "";
  return listItem({ name: head, meta: [escapeHtml(issue.detail)], metaTone: "error", extra: form });
}

export function renderPreview(): string {
  const p = home.preview;
  if (p === null) return "";
  const individual = p.individual.hcp.length + p.individual.hco.length;
  return section({
    heading: th("previewHeading", { year: String(p.year), country: p.country ?? t("dash"), currency: p.currency }),
    body: `${notice("note", th("summaryLine", { individual, lines: p.linesIncluded, other: p.linesOtherCountries }))}
      ${notice("note", th("hcpAggregate", { amount: p.aggregate.hcp.total, count: p.aggregate.hcp.totalRecipients }))}
      ${notice("note", th("hcoTotal", { amount: p.individual.hco.reduce((s, r) => s + Number(r.total), 0).toFixed(2) }))}
      ${notice("note", th("excludedLine", { meals: p.exclusions.meals.lines, other: p.exclusions.other.lines, samples: p.exclusions.samples.lines }))}
      <h3>${th("issuesHeading", { count: p.issues.length })}</h3>
      ${p.issues.length === 0 ? notice("good", th("noIssues")) : `${list(p.issues.map(renderIssue))}${reasonField("dsc-cls-reason")}`}`,
  });
}

function renderTreatments(): string {
  const rows = home.treatments.map((tr) =>
    listItem({
      name: th("treatmentLine", { category: tr.category, count: tr.claimsNamingDoctors }),
      ...(tr.treatment === null ? { meta: [th("unmapped")], metaTone: "error" as const } : {}),
      extra: `${field(
        th("classifyAs"),
        `<select name="dsc-tr-${escapeHtml(tr.category)}">${EXPENSE_TREATMENTS.map(
          (v) => `<option value="${v}"${tr.treatment === v ? " selected" : ""}>${expenseTreatmentLabel(v)}</option>`,
        ).join("")}</select>`,
      )}${actions(button({ label: th("saveTreatment"), variant: "secondary", data: { dscTreatment: tr.category }, disabled: !state.online }))}`,
    }),
  );
  return section({
    heading: th("treatmentsHeading"),
    body: `${notice("note", th("treatmentsIntro"))}${rows.length === 0 ? emptyState(th("treatmentsNone")) : `${list(rows)}${reasonField("dsc-tr-reason")}`}`,
  });
}

function renderExports(): string {
  const rows = home.exports.map((e) =>
    listItem({
      name: th("exportLine", { year: String(e.reportingYear), country: e.country, currency: e.currency }),
      meta: [escapeHtml(statusLabel(e)), th("exportMeta", { name: e.preparedByName, date: formatDate(e.preparedAt) })],
      ...(e.status === "draft" ? { metaTone: "error" as const } : {}),
      actions: actions(`<a class="button secondary" href="#/admin/disclosure/exports/${encodeURIComponent(e.id)}">${th("open")}</a>`),
    }),
  );
  return section({ heading: th("exportsHeading"), body: rows.length === 0 ? emptyState(th("exportsNone")) : list(rows) });
}

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

/** A date the company sets each year, as the reader's language writes a month and a day (no year: it recurs). */
function monthDay(month: number, day: number): string {
  return new Intl.DateTimeFormat(LOCALES[locale()].dateTag, { month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(2001, month - 1, day)));
}
function monthName(month: number): string {
  return new Intl.DateTimeFormat(LOCALES[locale()].dateTag, { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2001, month - 1, 1)));
}

const stageLabel = (stage: DeadlineStage): string => t(`deadlineStage_${stage}`);

function renderYearStanding(d: DeadlineStanding): string {
  const y = d.year;
  if (y === null) return "";
  const rows = y.countries.map((c) =>
    listItem({
      name: th("deadlineCountryLine", { country: c.country, date: formatDate(c.deadline) }),
      meta: [
        escapeHtml(c.national ? t("deadlineCompanyDate") : t("deadlineCodeDate")),
        escapeHtml(c.final ? t("deadlineFinal") : t("deadlineNotFinal")),
      ],
      ...(c.final ? {} : { metaTone: "error" as const }),
    }),
  );
  return `<h3>${th("deadlineYearHeading", { year: String(y.year), stage: stageLabel(y.stage) })}</h3>
    ${y.countries.length === 0 ? emptyState(th("deadlineYearNone")) : list(rows)}
    ${y.unplaced > 0 ? notice("warn", th("deadlineUnplaced", { count: y.unplaced })) : ""}`;
}

export function renderDeadlines(): string {
  if (home.deadlinesFailed !== null) {
    return section({ heading: th("deadlinesHeading"), body: notice("warn", th("deadlinesUnread", { detail: home.deadlinesFailed })) });
  }
  const d = home.deadlines;
  if (d === null) return "";
  const settings = d.countries.map((c) =>
    listItem({
      name: th("deadlineSettingLine", { country: c.country, date: monthDay(c.month, c.day) }),
      meta: [th("deadlineSettingMeta", { date: formatDate(c.updatedAt) })],
      actions: actions(button({ label: th("deadlineClear"), variant: "secondary", data: { dscClearDeadline: c.country }, disabled: !state.online })),
    }),
  );
  const monthOptions = MONTHS.map((m) => `<option value="${m}">${escapeHtml(monthName(m))}</option>`).join("");
  return section({
    heading: th("deadlinesHeading"),
    body: `${notice("note", th("deadlinesIntro", { date: monthDay(d.code.month, d.code.day), days: d.warningDays }))}
      ${renderYearStanding(d)}
      <h3>${th("deadlineSettingsHeading")}</h3>
      ${settings.length === 0 ? emptyState(th("deadlineSettingsNone")) : list(settings)}
      <form id="dsc-deadline-form">
        ${field(th("country"), `<input type="text" name="dsc-dl-country" dir="ltr" autocomplete="off" maxlength="2" />`)}
        ${field(th("deadlineMonth"), `<select name="dsc-dl-month">${monthOptions}</select>`)}
        ${field(th("deadlineDay"), `<input type="number" name="dsc-dl-day" min="1" max="31" inputmode="numeric" dir="ltr" />`)}
        ${reasonField("dsc-dl-reason")}
        ${actions(button({ label: th("deadlineSave"), id: "dsc-deadline-save", disabled: !state.online }))}
      </form>`,
  });
}

/** The body `PUT /v1/disclosure/deadlines/:country` takes, or why the form cannot be sent. */
export function deadlineRequest(country: string, month: string, day: string, reason: string): { country: string; body: Record<string, unknown> } | { error: string } {
  if (!/^[A-Za-z]{2}$/.test(country)) return { error: t("deadlineNeedCountry") };
  const m = Number(month);
  const dd = Number(day);
  // The same real-date rule the server holds: 29 February never, the 31st only in a long month.
  const longest = m === 2 ? 28 : [4, 6, 9, 11].includes(m) ? 30 : 31;
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(dd) || dd < 1 || dd > longest) return { error: t("deadlineNeedDate") };
  if (reason.length < 10) return { error: t("sayWhy") };
  return { country: country.toUpperCase(), body: { month: m, day: dd, reason } };
}

export function renderHome(): string {
  if (!isKeeper()) return notice("note", th("notKeeper"));
  if (home.failed !== null) return state.online ? errorState(escapeHtml(home.failed)) : offlineState();
  if (!home.loaded) return loadingState();
  return [renderForm(), renderPreview(), renderExports(), renderDeadlines(), renderTreatments()].join("");
}

async function write(method: string, path: string, body: Record<string, unknown>, success: string, after: () => Promise<void>): Promise<unknown> {
  const r = await call<unknown>(method, path, body);
  if (!r.ok) {
    captureFormDraft();
    say("error", r.message);
    render();
    return null;
  }
  clearFormDraft();
  say("good", success);
  await after();
  return r.body;
}

function readForm(root: ParentNode): FormValues {
  const v = (n: string): string => value(root, n);
  return {
    year: v("dsc-year"),
    country: v("dsc-country"),
    currency: v("dsc-currency"),
    rdAmount: v("dsc-rd-amount"),
    rdSource: v("dsc-rd-source"),
    supersedeReason: v("dsc-supersede"),
  };
}

export function wireHome(root: HTMLElement): void {
  const v = (n: string): string => value(root, n);
  const refreshPreview = async (): Promise<void> => {
    if (home.preview !== null) await previewDisclosure(home.form);
    await loadHome();
  };
  root.querySelector("#dsc-preview")?.addEventListener("click", () => void previewDisclosure(readForm(root)));
  root.querySelector("#dsc-prepare")?.addEventListener("click", () => {
    home.form = readForm(root);
    const req = formRequest(home.form);
    if ("error" in req) {
      say("error", req.error);
      return;
    }
    void (async () => {
      const created = (await write("POST", "/v1/disclosure/exports", req.body, t("prepared"), loadHome)) as { id?: string } | null;
      if (created?.id !== undefined) globalThis.location.hash = `#/admin/disclosure/exports/${encodeURIComponent(created.id)}`;
    })();
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-dsc-classify]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["dscClassify"] ?? "";
      const reason = v("dsc-cls-reason");
      if (reason.length < 10) {
        say("error", t("sayWhy"));
        return;
      }
      const treatment = v(`dsc-cls-${id}`);
      const fee = treatment === "fee_for_service" || treatment === "fee_for_service_expenses";
      const body: Record<string, unknown> = { treatment, reason, ...(fee ? { recipient: v(`dsc-rcp-${id}`) } : {}) };
      void write("PUT", `/v1/disclosure/lines/${encodeURIComponent(b.dataset["dscSource"] ?? "")}/${encodeURIComponent(id)}`, body, t("saved"), refreshPreview);
    });
  }
  root.querySelector("#dsc-deadline-save")?.addEventListener("click", () => {
    const req = deadlineRequest(v("dsc-dl-country"), v("dsc-dl-month"), v("dsc-dl-day"), v("dsc-dl-reason"));
    if ("error" in req) {
      say("error", req.error);
      return;
    }
    void write("PUT", `/v1/disclosure/deadlines/${encodeURIComponent(req.country)}`, req.body, t("deadlineSaved"), loadHome);
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-dsc-clear-deadline]")) {
    b.addEventListener("click", () => {
      const reason = v("dsc-dl-reason");
      if (reason.length < 10) {
        say("error", t("sayWhy"));
        return;
      }
      void write("DELETE", `/v1/disclosure/deadlines/${encodeURIComponent(b.dataset["dscClearDeadline"] ?? "")}`, { reason }, t("deadlineCleared"), loadHome);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-dsc-treatment]")) {
    b.addEventListener("click", () => {
      const category = b.dataset["dscTreatment"] ?? "";
      const reason = v("dsc-tr-reason");
      if (reason.length < 10) {
        say("error", t("sayWhy"));
        return;
      }
      void write(
        "PUT",
        `/v1/disclosure/expense-treatments/${encodeURIComponent(category)}`,
        { treatment: v(`dsc-tr-${category}`), reason },
        t("saved"),
        refreshPreview,
      );
    });
  }
}

// ---- one export ----------------------------------------------------------------------------------

export async function loadExport(id: string): Promise<void> {
  one.id = id;
  if (!isKeeper()) {
    one.loaded = true;
    render();
    return;
  }
  const r = await call<ExportDetail>("GET", `/v1/disclosure/exports/${encodeURIComponent(id)}`);
  one.row = r.ok ? r.body : null;
  one.failed = r.ok ? null : r.message;
  one.loaded = true;
  render();
}

/** One converted transfer and the legs it was converted through, each leg's figure as stored. */
function renderConversion(c: ConvertedTransfer, currency: string): string {
  const legs = c.legs
    .map((l) =>
      th("conversionLeg", {
        from: l.from,
        to: l.to,
        rate: l.rate,
        date: formatDate(l.rateOn),
        source: t(l.inverse ? `conversion_leg_inverse_${l.source}` : `conversion_leg_${l.source}`),
      }),
    )
    .join(" × ");
  return listItem({
    name: th("conversionLine", {
      source: t(`conversion_source_${c.source}`),
      date: formatDate(c.on),
      amount: `${c.amount} ${c.currency}`,
      converted: `${c.converted} ${currency}`,
      use: t(`conversion_use_${c.use}`),
    }),
    meta: [`${th("conversionRate", { rate: c.rate, date: formatDate(c.rateOn), via: c.via.split(",").join(", ") })} ${legs}`],
  });
}

function renderRow(r: IndividualRow): string {
  return listItem({
    name: th("rowLine", { name: r.fullName, kind: kindLabel(r.recipientKind), total: r.total }),
    meta: [th("rowMeta", { city: orDash(r.city), country: r.country, address: orDash(r.address), identifier: orDash(r.uniqueIdentifier) })],
  });
}

export function renderExport(): string {
  if (!isKeeper()) return notice("note", th("notKeeper"));
  if (one.failed !== null) return state.online ? errorState(escapeHtml(one.failed)) : offlineState();
  if (!one.loaded || one.row === null) return loadingState();
  const e = one.row;
  const c = e.content;
  const back = `<p><a href="#/admin/disclosure">${th("back")}</a></p>`;
  const status = [
    notice(e.status === "final" ? "good" : e.status === "draft" ? "warn" : "note", th("statusLine", { status: statusLabel(e), sha: e.contentSha256.slice(0, 16) })),
    e.approvedAt !== null ? notice("note", th("approvedLine", { name: e.approvedByName ?? t("dash"), date: formatDate(e.approvedAt) })) : "",
    e.discardedAt !== null ? notice("note", th("discardedLine", { date: formatDate(e.discardedAt), reason: e.discardReason ?? "" })) : "",
    e.supersedeReason !== null ? notice("note", th("supersedesLine", { reason: e.supersedeReason })) : "",
    e.status === "draft" && e.blockingIssues > 0 ? notice("error", th("blockingLine", { count: e.blockingIssues })) : "",
  ].join("");
  const rows = c === undefined ? [] : [...c.individual.hco, ...c.individual.hcp];
  const content =
    c === undefined
      ? ""
      : `${section({ heading: th("individualHeading"), body: rows.length === 0 ? emptyState(th("individualNone")) : list(rows.map(renderRow)) })}
        ${section({
          heading: th("aggregateHeading"),
          body: `${notice("note", th("aggregateLine", { amount: c.aggregate.hcp.total, count: c.aggregate.hcp.totalRecipients, percent: c.aggregate.hcp.totalPercent ?? "0" }))}${
            c.aggregate.rd.amount === null ? "" : notice("note", th("rdLine", { amount: c.aggregate.rd.amount, source: c.aggregate.rd.source ?? "" }))
          }`,
        })}
        ${section({ heading: th("issuesHeading", { count: c.issues.length }), body: c.issues.length === 0 ? notice("good", th("noIssues")) : list(c.issues.map(renderIssue)) })}
        ${
          c.conversions === undefined || c.conversions.length === 0
            ? ""
            : section({
                heading: th("conversionsHeading", { count: c.conversions.length }),
                body: `${notice("note", th("conversionsIntro"))}<details class="disclose"><summary>${th("conversionsShow")}</summary>${list(c.conversions.map((x) => renderConversion(x, c.currency)))}</details>`,
              })
        }
        ${section({ heading: th("noteHeading"), body: c.methodology.map((p) => `<p dir="ltr">${escapeHtml(p)}</p>`).join("") })}`;
  const files = section({
    heading: th("downloadsHeading"),
    body: `${e.status === "final" ? "" : notice("warn", th("draftWarning"))}${actions(
      button({ label: th("downloadCsv"), variant: "secondary", data: { dscFile: "csv" }, disabled: !state.online }),
      button({ label: th("downloadXlsx"), variant: "secondary", data: { dscFile: "xlsx" }, disabled: !state.online }),
      button({ label: th("downloadExcel"), variant: "secondary", data: { dscFile: "excel" }, disabled: !state.online }),
      button({ label: th("downloadNote"), variant: "secondary", data: { dscFile: "note" }, disabled: !state.online }),
    )}`,
  });
  const decide =
    e.status === "draft"
      ? `${section({
          heading: th("approveHeading"),
          body: `<form id="dsc-approve-form">${field(th("approveNote"), `<input type="text" name="dsc-approve-note" maxlength="1000" />`)}
            ${actions(button({ label: th("approve"), id: "dsc-approve", disabled: !state.online || e.blockingIssues > 0 }))}</form>`,
        })}${section({
          heading: th("discardHeading"),
          body: `<form id="dsc-discard-form">${reasonField("dsc-discard-reason")}${actions(button({ label: th("discard"), id: "dsc-discard", variant: "secondary", disabled: !state.online }))}</form>`,
        })}`
      : e.status === "final"
        ? notice("note", th("finalIsFixed"))
        : "";
  const events = section({
    heading: th("eventsHeading"),
    body: list(
      e.events.map((ev) =>
        listItem({ name: th("eventLine", { kind: t(`event_${ev.kind}`), name: ev.actorName, date: formatDate(ev.at) }), ...(ev.detail === null ? {} : { meta: [escapeHtml(ev.detail)] }) }),
      ),
    ),
  });
  return [
    back,
    section({ heading: th("exportHeading", { year: String(e.reportingYear), country: e.country, currency: e.currency }), body: status }),
    files,
    decide,
    content,
    events,
  ].join("");
}

/** The export's file, fetched with this session and handed to the browser. */
async function download(id: string, format: string): Promise<void> {
  await ensureFreshSession();
  try {
    const headers: Record<string, string> = { authorization: `Bearer ${state.session?.accessToken ?? ""}` };
    const tenant = state.session?.tenantId;
    if (typeof tenant === "string" && tenant !== "") headers["x-tenant-id"] = tenant;
    const response = await fetch(`${state.config?.apiBaseUrl ?? ""}/v1/disclosure/exports/${encodeURIComponent(id)}/file?format=${format}`, { headers });
    if (!response.ok) {
      say("error", t("downloadFailed", { status: response.status }));
      return;
    }
    const disposition = response.headers.get("content-disposition") ?? "";
    const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `transfers-of-value.${format === "note" ? "txt" : format === "xlsx" ? "xlsx" : "csv"}`;
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    await loadExport(id);
  } catch {
    say("error", t("offline"));
  }
}

export function wireExport(root: HTMLElement): void {
  const id = one.id;
  root.querySelector("#dsc-approve")?.addEventListener("click", () => {
    const note = value(root, "dsc-approve-note");
    void write("POST", `/v1/disclosure/exports/${encodeURIComponent(id)}/approve`, note === "" ? {} : { note }, t("approved"), () => loadExport(id));
  });
  root.querySelector("#dsc-discard")?.addEventListener("click", () => {
    const reason = value(root, "dsc-discard-reason");
    if (reason.length < 10) {
      say("error", t("sayWhy"));
      return;
    }
    void write("POST", `/v1/disclosure/exports/${encodeURIComponent(id)}/discard`, { reason }, t("discarded"), () => loadExport(id));
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-dsc-file]")) {
    b.addEventListener("click", () => void download(id, b.dataset["dscFile"] ?? "csv"));
  }
}

// ---- recipients ----------------------------------------------------------------------------------

const keyOf = (r: RecipientSummary): string => `${r.recipientKind}:${r.erpId}`;

export async function loadRecipients(): Promise<void> {
  if (!isKeeper()) {
    people.loaded = true;
    render();
    return;
  }
  const year = Number(people.year);
  const [r, h] = await Promise.all([
    call<{ recipients: RecipientSummary[] }>("GET", `/v1/disclosure/recipients?year=${year}`),
    call<{ data: ConsentRow[] }>("GET", `/v1/disclosure/consents?year=${year}`),
  ]);
  people.failed = r.ok ? null : r.message;
  people.recipients = r.ok ? r.body.recipients : [];
  people.history = h.ok ? h.body.data : [];
  people.loaded = true;
  render();
}

export function selectRecipient(key: string | null): void {
  people.selected = key;
  render();
}

function renderSelected(r: RecipientSummary): string {
  const d = r.detail;
  const input = (name: string, label: string, v: string | null | undefined, dir = "auto"): string =>
    field(label, `<input type="text" name="${name}" dir="${dir}" autocomplete="off" value="${escapeHtml(v ?? "")}" />`);
  const consent =
    r.recipientKind === "hcp"
      ? section({
          heading: th("consentHeading", { name: r.fullName, year: people.year }),
          body: `${notice("note", th("consentIntro"))}<form id="dsc-consent-form">
            ${field(th("decision"), `<select name="dsc-c-decision"><option value="granted">${th("decision_granted")}</option><option value="refused">${th("decision_refused")}</option><option value="withdrawn">${th("decision_withdrawn")}</option></select>`)}
            ${input("dsc-c-evidence", th("evidence"), "")}
            ${reasonField("dsc-c-reason")}
            ${actions(button({ label: th("recordConsent"), id: "dsc-c-save", disabled: !state.online }))}
          </form>`,
        })
      : "";
  return `${consent}${section({
    heading: th("detailsHeading", { name: r.fullName }),
    body: `<form id="dsc-detail-form">
      ${input("dsc-d-name", th("fullName"), d?.fullName ?? r.fullName)}
      ${input("dsc-d-city", th("city"), d?.city)}
      ${input("dsc-d-country", th("country"), d?.country ?? r.country, "ltr")}
      ${input("dsc-d-address", th("address"), d?.address)}
      ${input("dsc-d-identifier", th("identifier"), d?.uniqueIdentifier, "ltr")}
      ${reasonField("dsc-d-reason")}
      ${actions(button({ label: th("saveDetails"), id: "dsc-d-save", disabled: !state.online }))}
    </form>`,
  })}`;
}

export function renderRecipients(): string {
  if (!isKeeper()) return notice("note", th("notKeeper"));
  if (people.failed !== null) return state.online ? errorState(escapeHtml(people.failed)) : offlineState();
  if (!people.loaded) return loadingState();
  const rows = people.recipients.map((r) =>
    listItem({
      name: th("recipientLine", { name: r.fullName, kind: kindLabel(r.recipientKind), total: r.total }),
      meta: [
        th("recipientMeta", {
          country: orDash(r.country),
          consent: r.recipientKind === "hco" ? t("dash") : t(`consent_${r.consent ?? "none"}`),
          disclosedAs: t(`as_${r.disclosedAs}`),
        }),
      ],
      actions: actions(button({ label: th("edit"), variant: "secondary", data: { dscPick: keyOf(r) } })),
    }),
  );
  const chosen = people.recipients.find((r) => keyOf(r) === people.selected);
  const history = section({
    heading: th("historyHeading"),
    body:
      people.history.length === 0
        ? emptyState(th("historyNone"))
        : list(
            people.history.map((h) =>
              listItem({ name: th("historyLine", { year: String(h.year), decision: t(`decision_${h.decision}`), name: h.recordedByName, date: formatDate(h.recordedAt) }) }),
            ),
          ),
  });
  return [
    section({
      heading: th("recipientsHeading", { year: people.year }),
      body: `<form id="dsc-year-form">${field(th("recipientsYear"), `<input type="text" name="dsc-r-year" dir="ltr" value="${escapeHtml(people.year)}" />`)}
        ${actions(button({ label: th("show"), id: "dsc-r-show", variant: "secondary" }))}</form>
        ${rows.length === 0 ? emptyState(th("recipientsNone")) : list(rows)}`,
    }),
    chosen === undefined ? "" : renderSelected(chosen),
    history,
  ].join("");
}

/** The consent body for the selected doctor, or the reason it cannot be sent. */
export function consentBody(r: RecipientSummary, year: number, v: (n: string) => string): { body: Record<string, unknown> } | { error: string } {
  const reason = v("dsc-c-reason");
  if (reason.length < 10) return { error: t("sayWhy") };
  const decision = v("dsc-c-decision");
  const evidence = v("dsc-c-evidence");
  if (decision === "granted" && evidence === "") return { error: t("evidenceNeeded") };
  return {
    body: { erpContactId: r.erpId, hcpName: r.fullName, year, decision, ...(evidence === "" ? {} : { evidenceReference: evidence }), reason },
  };
}

export function wireRecipients(root: HTMLElement): void {
  const v = (n: string): string => value(root, n);
  root.querySelector("#dsc-r-show")?.addEventListener("click", () => {
    people.year = v("dsc-r-year");
    people.selected = null;
    void loadRecipients();
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-dsc-pick]")) {
    b.addEventListener("click", () => selectRecipient(b.dataset["dscPick"] ?? null));
  }
  const chosen = people.recipients.find((r) => keyOf(r) === people.selected);
  if (chosen === undefined) return;
  root.querySelector("#dsc-c-save")?.addEventListener("click", () => {
    const prepared = consentBody(chosen, Number(people.year), v);
    if ("error" in prepared) {
      say("error", prepared.error);
      return;
    }
    void write("POST", "/v1/disclosure/consents", prepared.body, t("saved"), loadRecipients);
  });
  root.querySelector("#dsc-d-save")?.addEventListener("click", () => {
    const reason = v("dsc-d-reason");
    if (reason.length < 10) {
      say("error", t("sayWhy"));
      return;
    }
    const opt = (n: string): string | null => (v(n) === "" ? null : v(n));
    const body = {
      fullName: opt("dsc-d-name"),
      city: opt("dsc-d-city"),
      country: opt("dsc-d-country")?.toUpperCase() ?? null,
      address: opt("dsc-d-address"),
      uniqueIdentifier: opt("dsc-d-identifier"),
      reason,
    };
    void write("PUT", `/v1/disclosure/recipients/${chosen.recipientKind}/${encodeURIComponent(chosen.erpId)}`, body, t("saved"), loadRecipients);
  });
}
