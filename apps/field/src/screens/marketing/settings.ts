import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import {
  call,
  currentMe,
  date,
  knownProducts,
  loadMe,
  loadProducts,
  money,
  productLabel,
  type Policy,
  type RateLeg,
  type RateSource,
  type Stage,
} from "./api.js";
import { t, th } from "./i18n.js";
import { rateBasisLine } from "./requests.js";

/**
 * Marketing settings (docs/ADR-0015): the approval rules, the marketing approvers, exchange rates
 * and adoption stages for an administrator, and budgets for an administrator or a marketing
 * approver. Every change carries a reason the server records with the author (0061).
 */

interface Approver {
  readonly repProfileId: string;
  readonly displayName: string;
  readonly active: boolean;
}
interface Rate {
  readonly fromCurrency: string;
  readonly toCurrency: string;
  readonly validFrom: string;
  readonly rate: string;
}
export interface Budget {
  readonly id: string;
  readonly erpItemId: string;
  readonly productName: string | null;
  readonly territoryId: string | null;
  readonly territoryName: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly amount: string;
  readonly currency: string;
  readonly active: boolean;
  readonly committed: string;
  readonly remaining: string;
  readonly unconvertible: readonly string[];
  /** The budget converted into the reporting currency (ADR-0019); absent from older servers. */
  readonly reporting?: {
    readonly currency: string;
    readonly rate: string | null;
    readonly rateOn: string | null;
    readonly source: RateSource | null;
    /** The third currency and both legs, for a rate converted through one (docs/ADR-0023). */
    readonly via?: string | null;
    readonly legs?: readonly RateLeg[] | null;
    readonly amount: string | null;
    readonly committed: string | null;
    readonly remaining: string | null;
  } | null;
}
interface BudgetTotals {
  readonly currency: string;
  readonly amount: string;
  readonly committed: string;
  readonly remaining: string;
  readonly budgets: number;
  readonly unconverted: readonly { readonly currency: string; readonly amount: string; readonly budgets: number }[];
}

const view: {
  failed: string | null;
  loaded: boolean;
  policy: Policy | null;
  approvers: readonly Approver[];
  rates: readonly Rate[];
  budgets: readonly Budget[] | null;
  budgetTotals: BudgetTotals | null;
} = { failed: null, loaded: false, policy: null, approvers: [], rates: [], budgets: null, budgetTotals: null };

export function resetSettingsForTest(): void {
  view.failed = null;
  view.loaded = false;
  view.policy = null;
  view.approvers = [];
  view.rates = [];
  view.budgets = null;
  view.budgetTotals = null;
}

const isAdmin = (): boolean => state.roles.includes("administrator");

export async function loadSettings(): Promise<void> {
  const me = await loadMe();
  await loadProducts();
  if (me === null) {
    view.failed = t("loadFailed");
    render();
    return;
  }
  if (isAdmin()) {
    const [policy, approvers, rates] = await Promise.all([
      call<Policy>("GET", "/v1/admin/marketing/policy"),
      call<{ data: Approver[] }>("GET", "/v1/admin/marketing/approvers"),
      call<{ data: Rate[] }>("GET", "/v1/admin/marketing/fx-rates"),
    ]);
    if (!policy.ok) {
      view.failed = policy.message;
      render();
      return;
    }
    view.policy = policy.body;
    view.approvers = approvers.ok ? approvers.body.data : [];
    view.rates = rates.ok ? rates.body.data : [];
  }
  if (me.tenantScope) {
    const budgets = await call<{ data: Budget[]; totals?: BudgetTotals | null }>("GET", "/v1/marketing/budgets?includeInactive=true");
    view.budgets = budgets.ok ? budgets.body.data : [];
    view.budgetTotals = budgets.ok ? (budgets.body.totals ?? null) : null;
  }
  view.failed = null;
  view.loaded = true;
  render();
}

const reasonField = (name: string): string =>
  field(th("yourReason"), `<input type="text" name="${name}" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`);

function check(name: string, label: string, on: boolean): string {
  return `<label class="check"><input type="checkbox" name="${name}"${on ? " checked" : ""} /> ${label}</label>`;
}

function renderPolicy(p: Policy): string {
  return section({
    heading: th("policyHeading"),
    body: `<form id="mkt-policy-form">
      ${field(th("reportingCurrency"), `<input type="text" name="mkt-p-currency" maxlength="3" dir="ltr" value="${escapeHtml(p.reportingCurrency ?? "")}" />`)}
      ${check("mkt-p-manager", th("requireManager"), p.requireManagerApproval)}
      ${check("mkt-p-marketing", th("requireMarketing"), p.requireMarketingApproval)}
      ${field(th("threshold"), `<input type="text" inputmode="decimal" name="mkt-p-threshold" dir="ltr" value="${escapeHtml(p.marketingApprovalThreshold ?? "")}" />`)}
      ${check("mkt-p-budget", th("requireBudget"), p.requireBudget)}
      ${field(th("hcpCap"), `<input type="text" inputmode="decimal" name="mkt-p-cap" dir="ltr" value="${escapeHtml(p.hcpAnnualCap ?? "")}" />`)}
      ${field(th("functionalCurrency"), `<input type="text" name="mkt-p-functional" maxlength="3" dir="ltr" value="${escapeHtml(p.functionalCurrency ?? "")}" />`)}
      ${reasonField("mkt-p-reason")}
      ${actions(button({ label: th("savePolicy"), id: "mkt-p-save", disabled: !state.online }))}
    </form>`,
  });
}

function renderApprovers(): string {
  const rows = view.approvers.map((a) =>
    listItem({
      name: th("approverLine", { name: a.displayName }),
      meta: a.active ? th("approverActive") : th("approverRetired"),
      ...(a.active
        ? { actions: actions(button({ label: th("retireApprover"), variant: "secondary", data: { mktApprover: `${a.repProfileId}:off` }, disabled: !state.online })) }
        : {}),
    }),
  );
  return section({
    heading: th("approversHeading"),
    body: `<form id="mkt-approver-form">${view.approvers.length === 0 ? notice("warn", th("noApprovers")) : list(rows)}
      ${field(th("repId"), `<input type="text" name="mkt-a-rep" dir="ltr" autocomplete="off" />`)}
      ${reasonField("mkt-a-reason")}
      ${actions(button({ label: th("addApprover"), id: "mkt-a-add", disabled: !state.online }))}
    </form>`,
  });
}

function renderRates(): string {
  const rows = view.rates.map((r) =>
    listItem({ name: th("rateLine", { from: r.fromCurrency, rate: r.rate, to: r.toCurrency, date: date(r.validFrom) }) }),
  );
  return section({
    heading: th("ratesHeading"),
    body: `<form id="mkt-rate-form">${view.rates.length === 0 ? notice("note", th("noRates")) : list(rows)}
      ${field(th("fromCurrency"), `<input type="text" name="mkt-r-from-ccy" maxlength="3" dir="ltr" />`)}
      ${field(th("toCurrency"), `<input type="text" name="mkt-r-to-ccy" maxlength="3" dir="ltr" value="${escapeHtml(view.policy?.reportingCurrency ?? "")}" />`)}
      ${field(th("rate"), `<input type="text" inputmode="decimal" name="mkt-r-rate" dir="ltr" />`)}
      ${field(th("validFrom"), `<input type="date" name="mkt-r-valid" />`)}
      ${reasonField("mkt-r-reason")}
      ${actions(button({ label: th("addRate"), id: "mkt-r-add", disabled: !state.online }))}
    </form>`,
  });
}

/** The stage list as the editor's text: one stage per line. Exported for the tests. */
export function stagesToText(stages: readonly Stage[]): string {
  return stages
    .map((s) => [s.code, s.nameEn, s.nameAr, ...(s.converted ? ["converted"] : []), ...(s.lost ? ["lost"] : [])].join(" | "))
    .join("\n");
}

/** And back. Null when a line is not `code | English | Arabic [| converted|lost]`. */
export function textToStages(textValue: string): Stage[] | null {
  const out: Stage[] = [];
  const lines = textValue.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  for (const [i, line] of lines.entries()) {
    const parts = line.split("|").map((x) => x.trim());
    const [code, nameEn, nameAr, ...flags] = parts;
    if (code === undefined || nameEn === undefined || nameAr === undefined || code === "" || nameEn === "" || nameAr === "") return null;
    if (flags.some((f) => f !== "converted" && f !== "lost")) return null;
    out.push({ code, sortOrder: (i + 1) * 10, nameEn, nameAr, converted: flags.includes("converted"), lost: flags.includes("lost") });
  }
  return out;
}

function renderStages(): string {
  const me = currentMe();
  if (me === null) return "";
  return section({
    heading: th("stagesAdminHeading"),
    body: `${notice("note", me.stages.custom ? th("stagesCustom") : th("stagesDefault"))}${notice("note", th("stagesEditNote"))}<form id="mkt-stages-form">
      <textarea name="mkt-s-text" rows="8" dir="auto">${escapeHtml(stagesToText(me.stages.stages))}</textarea>
      ${reasonField("mkt-s-reason")}
      ${actions(button({ label: th("saveStages"), id: "mkt-s-save", disabled: !state.online }))}
    </form>`,
  });
}

function renderBudgets(): string {
  if (view.budgets === null) return section({ heading: th("budgetsHeading"), body: notice("note", th("notBudgetReader")) });
  const rows = view.budgets.map((b) =>
    listItem({
      name: th("budgetLine", {
        product: productLabel(b.erpItemId, b.productName),
        territory: b.territoryName ?? t("allTerritories"),
        from: date(b.periodStart),
        to: date(b.periodEnd),
      }),
      meta: [
        th("budgetMeta", { amount: money(b.amount, b.currency), committed: money(b.committed, b.currency), remaining: money(b.remaining, b.currency) }),
        ...(b.unconvertible.length > 0 ? [th("budgetUnconvertible", { currencies: b.unconvertible.join(", ") })] : []),
        ...budgetInReportingCurrency(b),
        ...(b.active ? [] : [th("inactive")]),
      ],
      ...(b.active
        ? { actions: actions(button({ label: th("deactivate"), variant: "secondary", data: { mktBudget: b.id }, disabled: !state.online })) }
        : {}),
    }),
  );
  const products = knownProducts()
    .map((p) => `<option value="${escapeHtml(p.erpItemId)}">${escapeHtml(p.name ?? p.erpItemId)}</option>`)
    .join("");
  return section({
    heading: th("budgetsHeading"),
    body: `<form id="mkt-budget-form">${view.budgets.length === 0 ? notice("note", th("noBudgets")) : list(rows)}${budgetTotalsNotice()}
      ${field(th("product"), `<select name="mkt-b-item"><option value="">${th("chooseProduct")}</option>${products}</select>`)}
      ${field(th("territoryId"), `<input type="text" name="mkt-b-territory" dir="ltr" autocomplete="off" />`)}
      ${field(th("periodStart"), `<input type="date" name="mkt-b-from" />`)}
      ${field(th("periodEnd"), `<input type="date" name="mkt-b-to" />`)}
      ${field(th("amount"), `<input type="text" inputmode="decimal" name="mkt-b-amount" dir="ltr" />`)}
      ${field(th("currency"), `<input type="text" name="mkt-b-currency" maxlength="3" dir="ltr" value="${escapeHtml(currentMe()?.policy.reportingCurrency ?? "")}" />`)}
      ${reasonField("mkt-b-reason")}
      ${actions(button({ label: th("addBudget"), id: "mkt-b-add", disabled: !state.online }))}
    </form>`,
  });
}

export function renderSettings(): string {
  if (view.failed !== null) return state.online ? errorState(escapeHtml(view.failed)) : offlineState();
  if (!view.loaded) return loadingState();
  const parts: string[] = [];
  if (isAdmin() && view.policy !== null) {
    parts.push(renderPolicy(view.policy), renderApprovers(), renderRates(), renderStages());
  } else {
    parts.push(notice("note", th("notAdmin")));
  }
  parts.push(renderBudgets());
  return parts.join("");
}

// ---- actions ----------------------------------------------------------------------------------

function value(root: ParentNode, name: string): string {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}
function checked(root: ParentNode, name: string): boolean {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement && el.checked;
}
const orNull = (v: string): string | null => (v === "" ? null : v.replace(",", "."));

async function write(method: string, path: string, body: Record<string, unknown>): Promise<void> {
  if (typeof body["reason"] !== "string" || body["reason"].length < 10) {
    captureFormDraft();
    say("error", t("sayWhy"));
    render();
    return;
  }
  const r = await call<unknown>(method, path, body);
  if (!r.ok) {
    captureFormDraft();
    say("error", r.message);
    render();
    return;
  }
  clearFormDraft();
  say("good", t("saved"));
  await loadSettings();
}

export function wireSettings(root: HTMLElement): void {
  root.querySelector("#mkt-p-save")?.addEventListener("click", () => {
    void write("PUT", "/v1/admin/marketing/policy", {
      reportingCurrency: orNull(value(root, "mkt-p-currency").toUpperCase()),
      requireManagerApproval: checked(root, "mkt-p-manager"),
      requireMarketingApproval: checked(root, "mkt-p-marketing"),
      marketingApprovalThreshold: orNull(value(root, "mkt-p-threshold")),
      requireBudget: checked(root, "mkt-p-budget"),
      hcpAnnualCap: orNull(value(root, "mkt-p-cap")),
      functionalCurrency: orNull(value(root, "mkt-p-functional").toUpperCase()),
      reason: value(root, "mkt-p-reason"),
    });
  });
  root.querySelector("#mkt-a-add")?.addEventListener("click", () => {
    const rep = value(root, "mkt-a-rep");
    void write("PUT", `/v1/admin/marketing/approvers/${encodeURIComponent(rep)}`, { active: true, reason: value(root, "mkt-a-reason") });
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-mkt-approver]")) {
    b.addEventListener("click", () => {
      const [rep] = (b.dataset["mktApprover"] ?? "").split(":");
      void write("PUT", `/v1/admin/marketing/approvers/${encodeURIComponent(rep ?? "")}`, { active: false, reason: value(root, "mkt-a-reason") });
    });
  }
  root.querySelector("#mkt-r-add")?.addEventListener("click", () => {
    void write("PUT", "/v1/admin/marketing/fx-rates", {
      fromCurrency: value(root, "mkt-r-from-ccy").toUpperCase(),
      toCurrency: value(root, "mkt-r-to-ccy").toUpperCase(),
      validFrom: value(root, "mkt-r-valid"),
      rate: value(root, "mkt-r-rate").replace(",", "."),
      reason: value(root, "mkt-r-reason"),
    });
  });
  root.querySelector("#mkt-s-save")?.addEventListener("click", () => {
    const stages = textToStages(value(root, "mkt-s-text"));
    if (stages === null) {
      captureFormDraft();
      say("error", t("stagesEditNote"));
      render();
      return;
    }
    void write("PUT", "/v1/admin/marketing/stages", { stages, reason: value(root, "mkt-s-reason") });
  });
  root.querySelector("#mkt-b-add")?.addEventListener("click", () => {
    const territory = value(root, "mkt-b-territory");
    void write("POST", "/v1/admin/marketing/budgets", {
      erpItemId: value(root, "mkt-b-item"),
      ...(territory !== "" ? { territoryId: territory } : {}),
      periodStart: value(root, "mkt-b-from"),
      periodEnd: value(root, "mkt-b-to"),
      amount: value(root, "mkt-b-amount").replace(",", "."),
      currency: value(root, "mkt-b-currency").toUpperCase(),
      reason: value(root, "mkt-b-reason"),
    });
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-mkt-budget]")) {
    b.addEventListener("click", () => {
      void write("PATCH", `/v1/admin/marketing/budgets/${encodeURIComponent(b.dataset["mktBudget"] ?? "")}`, {
        active: false,
        reason: value(root, "mkt-b-reason"),
      });
    });
  }
}

/**
 * A budget as the reporting currency reads it (docs/ADR-0019 §3). The budget is kept in its own
 * currency; this line only shows it converted, at the rate for the end of its period (or today), and
 * names the rate — so a change of reporting currency never rewrites what somebody signed.
 */
export function budgetInReportingCurrency(b: Budget): readonly string[] {
  const r = b.reporting;
  if (r === undefined || r === null || r.currency === b.currency) return [];
  if (r.rate === null || r.amount === null || r.committed === null || r.remaining === null || r.rateOn === null || r.source === null) {
    return [th("budgetReportingNoRate", { from: b.currency, to: r.currency })];
  }
  return [
    th("budgetReporting", {
      amount: money(r.amount, r.currency),
      committed: money(r.committed, r.currency),
      remaining: money(r.remaining, r.currency),
      rate: r.rate,
      date: date(r.rateOn),
      source: t(`rateSource_${r.source}`),
    }),
    ...(r.legs === undefined || r.legs === null ? [] : [rateBasisLine(r.legs)]),
  ];
}

function budgetTotalsNotice(): string {
  const totals = view.budgetTotals;
  if (totals === null) return "";
  const lines = [
    th("budgetTotals", {
      count: totals.budgets,
      amount: money(totals.amount, totals.currency),
      committed: money(totals.committed, totals.currency),
      remaining: money(totals.remaining, totals.currency),
    }),
    ...totals.unconverted.map((u) => th("budgetTotalsUnconverted", { count: u.budgets, amount: money(u.amount, u.currency), to: totals.currency })),
    th("budgetsKept"),
  ];
  return notice("note", lines.join("<br />"));
}
