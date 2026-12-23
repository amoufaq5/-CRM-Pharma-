import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { href, type RouteContext } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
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
  stageName,
  todayIso,
  type MarketingRequest,
  type StageEvent,
} from "./api.js";
import { t, th } from "./i18n.js";
import { requestRows } from "./requests.js";

/**
 * A doctor's page (docs/ADR-0015 §2–§3): the adoption stage per product with its history, the
 * control that sets it, what the company spent on the doctor, and their marketing requests.
 *
 * The CRM keeps no list of doctors of its own — contacts live in the ERP — so a doctor is opened
 * by account and contact id, from the finder below or from a link that carries them.
 */

interface CostCard {
  readonly from: string;
  readonly to: string;
  readonly currency: string;
  readonly scope: "team" | "tenant";
  readonly totals: { readonly samples: string; readonly expenses: string; readonly marketing: string; readonly total: string };
  readonly committed: { readonly requests: number; readonly estimate: string };
  readonly unconverted: readonly { readonly source: string; readonly currency: string; readonly amount: string }[];
  readonly uncosted: { readonly lines: number; readonly quantity: number };
  /** Sample lines recorded before the CRM kept a disbursement's cost; absent from older servers. */
  readonly costedAtCurrentCost?: { readonly lines: number; readonly amount: string };
}

interface DoctorPage {
  readonly current: readonly StageEvent[];
  readonly history: readonly StageEvent[];
  readonly requests: readonly MarketingRequest[];
}

const view: {
  key: string;
  failed: string | null;
  page: DoctorPage | null;
  cost: CostCard | null;
  costFailed: string | null;
} = { key: "", failed: null, page: null, cost: null, costFailed: null };

export function resetDoctorsForTest(): void {
  view.key = "";
  view.failed = null;
  view.page = null;
  view.cost = null;
  view.costFailed = null;
}

function value(root: ParentNode, name: string): string {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

// ---- the finder -------------------------------------------------------------------------------

export function renderFinder(): string {
  const accounts = state.accounts
    .map((a) => `<option value="${escapeHtml(a.erp_account_id)}">${escapeHtml(text(a.name, a.erp_account_id))}</option>`)
    .join("");
  return section({
    heading: th("finderHeading"),
    body: `${notice("note", th("finderNote"))}<form id="mkt-finder">
      ${field(th("account"), `<select name="mkt-find-account"><option value="">${th("chooseAccount")}</option>${accounts}</select>`)}
      ${field(th("contactId"), `<input type="text" name="mkt-find-contact" dir="ltr" autocomplete="off" />`)}
      ${field(th("hcpName"), `<input type="text" name="mkt-find-name" maxlength="200" />`)}
      ${actions(button({ label: th("open"), id: "mkt-find" }))}
    </form>`,
  });
}

export function wireFinder(root: HTMLElement): void {
  root.querySelector("#mkt-find")?.addEventListener("click", () => {
    const account = value(root, "mkt-find-account");
    const contact = value(root, "mkt-find-contact");
    const name = value(root, "mkt-find-name");
    if (account === "" || contact === "" || name === "") {
      captureFormDraft();
      say("error", t("fillFinder"));
      render();
      return;
    }
    clearFormDraft();
    globalThis.location.hash = href("/doctors/:accountId/:contactId", { accountId: account, contactId: contact }, { name });
  });
}

// ---- the page ---------------------------------------------------------------------------------

function costPath(contactId: string, q: URLSearchParams): string {
  const params = new URLSearchParams();
  const from = q.get("from");
  const to = q.get("to");
  if (from !== null && from !== "") params.set("from", from);
  if (to !== null && to !== "") params.set("to", to);
  const qs = params.toString();
  return `/v1/hcps/${encodeURIComponent(contactId)}/cost${qs === "" ? "" : `?${qs}`}`;
}

export async function loadDoctor(ctx: RouteContext): Promise<void> {
  const contactId = ctx.params["contactId"] ?? "";
  view.key = `${ctx.params["accountId"] ?? ""}/${contactId}`;
  view.page = null;
  view.cost = null;
  const [page, cost] = await Promise.all([
    call<DoctorPage>("GET", `/v1/hcps/${encodeURIComponent(contactId)}`),
    call<CostCard>("GET", costPath(contactId, ctx.query)),
    loadMe(),
    loadProducts(),
  ]);
  if (page.ok) {
    view.page = page.body;
    view.failed = null;
  } else {
    view.failed = page.message;
  }
  if (cost.ok) {
    view.cost = cost.body;
    view.costFailed = null;
  } else {
    view.costFailed = cost.message;
  }
  render();
}

function stageOptions(): string {
  const stages = currentMe()?.stages.stages ?? [];
  return `<option value="">${th("chooseStage")}</option>${stages
    .map((s) => `<option value="${escapeHtml(s.code)}">${escapeHtml(stageName(s.code))}</option>`)
    .join("")}`;
}

function productOptions(): string {
  return `<option value="">${th("chooseProduct")}</option>${knownProducts()
    .map((p) => `<option value="${escapeHtml(p.erpItemId)}">${escapeHtml(p.name ?? p.erpItemId)}</option>`)
    .join("")}`;
}

function stageFlag(e: StageEvent): string {
  return e.converted ? ` (${th("converted")})` : e.lost ? ` (${th("lost")})` : "";
}

function renderCost(ctx: RouteContext): string {
  const form = `<form id="mkt-cost-form" class="inline">${field(
    th("from"),
    `<input type="date" name="mkt-cost-from" value="${escapeHtml(ctx.query.get("from") ?? view.cost?.from ?? "")}" />`,
  )}${field(th("to"), `<input type="date" name="mkt-cost-to" value="${escapeHtml(ctx.query.get("to") ?? view.cost?.to ?? "")}" />`)}${actions(
    button({ label: th("show"), id: "mkt-cost-show", variant: "secondary" }),
  )}</form>`;
  if (view.cost === null) {
    const policy = currentMe()?.policy;
    const why = policy !== undefined && policy.reportingCurrency === null ? th("costNoCurrency") : escapeHtml(view.costFailed ?? "");
    return section({ heading: th("costHeading"), body: view.costFailed === null ? loadingState() : notice("note", why) });
  }
  const c = view.cost;
  const rows = [
    listItem({ name: th("costSamples"), meta: money(c.totals.samples, c.currency) }),
    listItem({ name: th("costExpenses"), meta: money(c.totals.expenses, c.currency) }),
    listItem({ name: th("costMarketing"), meta: money(c.totals.marketing, c.currency) }),
    listItem({ name: `<strong>${th("costTotal")}</strong>`, meta: `<strong>${escapeHtml(money(c.totals.total, c.currency))}</strong>` }),
  ];
  const extra = [
    c.committed.requests > 0 ? notice("note", th("costCommitted", { count: c.committed.requests, amount: money(c.committed.estimate, c.currency) })) : "",
    ...c.unconverted.map((u) => notice("warn", th("costUnconverted", { source: u.source, amount: u.amount, currency: u.currency }))),
    c.uncosted.lines > 0 ? notice("warn", th("costUncosted", { count: c.uncosted.lines, quantity: c.uncosted.quantity })) : "",
    c.costedAtCurrentCost !== undefined && c.costedAtCurrentCost.lines > 0
      ? notice("note", th("costAtCurrentCost", { count: c.costedAtCurrentCost.lines, amount: money(c.costedAtCurrentCost.amount, c.currency) }))
      : "",
  ].join("");
  return section({
    heading: th("costHeading"),
    body: `<p class="meta">${th("costPeriod", { from: date(c.from), to: date(c.to), currency: c.currency })} ${
      c.scope === "team" ? th("costScopeTeam") : th("costScopeTenant")
    }</p>${form}${list(rows)}${extra}${notice("note", th("costHelp"))}`,
  });
}

export function renderDoctor(ctx: RouteContext): string {
  const accountId = ctx.params["accountId"] ?? "";
  const contactId = ctx.params["contactId"] ?? "";
  const name = ctx.query.get("name") ?? contactId;
  if (view.failed !== null) return state.online ? errorState(escapeHtml(view.failed)) : offlineState();
  const p = view.page;
  if (p === null) return loadingState();
  const account = text(state.accounts.find((a) => a.erp_account_id === accountId)?.name, accountId);

  const head = section({
    heading: th("doctorHeading", { name }),
    body: `<p class="meta">${th("doctorMeta", { contact: contactId, account })}</p><p><a href="${escapeHtml(
      href("/marketing/new", {}, { account: accountId, contact: contactId, name }),
    )}">${th("newRequest")}</a></p>`,
  });

  const current = section({
    heading: th("stagesHeading"),
    body:
      p.current.length === 0
        ? notice("note", th("noStages"))
        : list(
            p.current.map((e) =>
              listItem({
                name: `${th("stageLine", { product: productLabel(e.erpItemId, e.productName), stage: stageName(e.stageCode), date: date(e.effectiveOn) })}${stageFlag(e)}`,
                meta: th("stageBy", { name: e.setByName, reason: e.reason }),
              }),
            ),
          ),
  });

  const setter = section({
    heading: th("setStageHeading"),
    body: `<form id="mkt-stage-form">
      ${field(th("product"), `<select name="mkt-stage-item">${productOptions()}</select>`)}
      ${field(th("stage"), `<select name="mkt-stage-code">${stageOptions()}</select>`)}
      ${field(th("effectiveOn"), `<input type="date" name="mkt-stage-on" value="${escapeHtml(todayIso())}" />`)}
      ${field(th("stageReason"), `<input type="text" name="mkt-stage-reason" maxlength="1000" />`)}
      ${actions(button({ label: th("setStage"), id: "mkt-stage-save", disabled: !state.online }))}
    </form>`,
  });

  const history =
    p.history.length === 0
      ? ""
      : section({
          heading: th("historyHeading"),
          body: list(
            [...p.history].reverse().map((e) =>
              listItem({
                name: `${th("historyLine", { date: date(e.effectiveOn), product: productLabel(e.erpItemId, e.productName), stage: stageName(e.stageCode) })}${stageFlag(e)}`,
                meta: th("stageBy", { name: e.setByName, reason: e.reason }),
              }),
            ),
          ),
        });

  const requests = section({
    heading: th("requestsHeading"),
    body: p.requests.length === 0 ? notice("note", th("noDoctorRequests")) : requestRows(p.requests),
  });

  return `${head}${current}${setter}${renderCost(ctx)}${history}${requests}`;
}

export function wireDoctor(ctx: RouteContext, root: HTMLElement): void {
  const accountId = ctx.params["accountId"] ?? "";
  const contactId = ctx.params["contactId"] ?? "";
  const name = ctx.query.get("name") ?? contactId;
  root.querySelector("#mkt-stage-save")?.addEventListener("click", () => {
    const body = {
      erpAccountId: accountId,
      hcpName: name,
      erpItemId: value(root, "mkt-stage-item"),
      stageCode: value(root, "mkt-stage-code"),
      effectiveOn: value(root, "mkt-stage-on"),
      reason: value(root, "mkt-stage-reason"),
    };
    if (body.erpItemId === "" || body.stageCode === "" || body.effectiveOn === "" || body.reason.length < 3) {
      captureFormDraft();
      say("error", t("fillStage"));
      render();
      return;
    }
    void (async () => {
      const r = await call<StageEvent>("POST", `/v1/hcps/${encodeURIComponent(contactId)}/stages`, body);
      if (!r.ok) {
        captureFormDraft();
        say("error", r.message);
        render();
        return;
      }
      clearFormDraft();
      say("good", t("stageSaved"));
      await loadDoctor(ctx);
    })();
  });
  root.querySelector("#mkt-cost-show")?.addEventListener("click", () => {
    const query: Record<string, string> = { name };
    const from = value(root, "mkt-cost-from");
    const to = value(root, "mkt-cost-to");
    if (from !== "") query["from"] = from;
    if (to !== "") query["to"] = to;
    globalThis.location.hash = href("/doctors/:accountId/:contactId", { accountId, contactId }, query);
  });
}
