import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { href, navigate, type RouteContext } from "../../router.js";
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
  PAID_TO,
  productLabel,
  REQUEST_TYPES,
  TOV_CATEGORIES,
  type MarketingRequest,
  type CapStanding,
  type QueuedRequest,
  type RateLeg,
  type RequestType,
  type TriangulatedShare,
} from "./api.js";
import { t, th } from "./i18n.js";
import { doctorLabel, ensureDoctorNames, knownDoctor } from "../doctors/directory.js";

/**
 * Marketing requests on the phone: the rep's own list, the form, one request with what the reader
 * may do to it, and the approval queue (docs/ADR-0015 §1).
 *
 * The server decides who may approve what; this screen offers a button only where the server
 * would accept it, and shows the server's sentence when it does not.
 */

const view: {
  failed: string | null;
  mine: readonly MarketingRequest[] | null;
  queue: readonly QueuedRequest[] | null;
  one: MarketingRequest | null;
  /** Where the open request leaves its doctor against the annual cap, once asked (docs/ADR-0026). */
  cap: { readonly requestId: string; readonly standing: CapStanding | null } | null;
  capLoading: boolean;
} = { failed: null, mine: null, queue: null, one: null, cap: null, capLoading: false };

export function resetRequestsForTest(): void {
  view.failed = null;
  view.mine = null;
  view.queue = null;
  view.one = null;
  view.cap = null;
  view.capLoading = false;
}

function stateLine(r: MarketingRequest): string {
  if (r.state === "submitted" && r.pendingStep !== null) return th(`waitingFor_${r.pendingStep}`);
  return th(`state_${r.state}`);
}

function row(r: MarketingRequest): string {
  return rowWith(r, []);
}

function rowWith(r: MarketingRequest, more: readonly string[]): string {
  return listItem({
    name: `<a href="${escapeHtml(href("/marketing/requests/:id", { id: r.id }))}">${th("requestLine", {
      type: t(`type_${r.requestType}`),
      hcp: r.hcpName,
    })}</a>`,
    meta: [
      th("requestMeta", {
        amount: money(r.estimatedCost, r.currency),
        date: date(r.plannedOn),
        product: productLabel(r.erpItemId, r.productName),
      }),
      stateLine(r),
      ...more,
    ],
  });
}

function failedOr(): string | null {
  if (view.failed === null) return null;
  return state.online ? errorState(escapeHtml(view.failed)) : offlineState();
}

// ---- my requests ----------------------------------------------------------------------------

export async function loadMine(): Promise<void> {
  const [r] = await Promise.all([call<{ data: MarketingRequest[] }>("GET", "/v1/marketing/requests"), loadMe()]);
  if (r.ok) {
    view.mine = r.body.data;
    view.failed = null;
  } else {
    view.failed = r.message;
  }
  render();
}

export function renderMine(): string {
  const failed = failedOr();
  if (failed !== null) return failed;
  if (view.mine === null) return loadingState();
  const links = `<p><a href="${escapeHtml(href("/doctors"))}">${th("findDoctor")}</a> · <a href="${escapeHtml(
    href("/marketing/approvals"),
  )}">${th("approvalsLink")}</a></p>`;
  return section({
    heading: th("mineHeading"),
    body: `${links}${view.mine.length === 0 ? notice("note", th("noRequests")) : list(view.mine.map(row))}`,
  });
}

// ---- the approval queue -----------------------------------------------------------------------

export async function loadQueue(): Promise<void> {
  const r = await call<{ data: QueuedRequest[] }>("GET", "/v1/marketing/queue");
  if (r.ok) {
    view.queue = r.body.data;
    view.failed = null;
  } else {
    view.failed = r.message;
  }
  render();
}

export function renderQueue(): string {
  const failed = failedOr();
  if (failed !== null) return failed;
  if (view.queue === null) return loadingState();
  return section({
    heading: th("queueHeading"),
    body: view.queue.length === 0 ? notice("good", th("queueEmpty")) : list(view.queue.map(queueRow)),
  });
}

/**
 * A queued request, saying when the caller decides it for somebody away, or is away themself and
 * asked only because everybody else who could decide it is too (docs/ADR-0025).
 */
function queueRow(r: QueuedRequest): string {
  const why =
    r.queueStanding === "delegate"
      ? th("queueForAbsent", { name: r.queueOnBehalfOfName ?? "" })
      : r.queueAway === true
        ? th("queueYouAway")
        : "";
  return rowWith(r, why === "" ? [] : [why]);
}

// ---- the form ---------------------------------------------------------------------------------

export async function loadForm(ctx?: RouteContext): Promise<void> {
  const contact = ctx?.query.get("contact") ?? null;
  await Promise.all([loadMe(), loadProducts(), ensureDoctorNames([contact])]);
  render();
}

function options<V extends string>(values: readonly V[], label: (v: V) => string, selected?: V): string {
  return values
    .map((v) => `<option value="${escapeHtml(v)}"${v === selected ? " selected" : ""}>${escapeHtml(label(v))}</option>`)
    .join("");
}

/**
 * Who the request is for. A link that carries the doctor — from the doctor list, a doctor's page or
 * a visit (docs/ADR-0017) — names them and the account, and the form does not ask again; the ids
 * travel as hidden fields. Opened without one, the form asks as it always did and points to the
 * doctor list.
 */
function doctorControls(q: URLSearchParams, accountSelect: string): string {
  const account = q.get("account") ?? "";
  const contact = q.get("contact") ?? "";
  const known = knownDoctor(contact);
  const carried = account !== "" && contact !== "" && (known !== null || (q.get("name") ?? "") !== "");
  if (carried) {
    const name = doctorLabel(contact, q.get("name"));
    const accountName = text(state.accounts.find((a) => a.erp_account_id === account)?.name ?? known?.accountName ?? null, account);
    return `<p class="lead">${th("doctorCarried", { name, account: accountName })}</p>
      <input type="hidden" name="mkt-account" value="${escapeHtml(account)}" />
      <input type="hidden" name="mkt-contact" value="${escapeHtml(contact)}" />
      <input type="hidden" name="mkt-name" value="${escapeHtml(name)}" />`;
  }
  return `${notice("note", `${th("pickDoctorHint")} <a href="${escapeHtml(href("/doctors"))}">${th("findDoctor")}</a>`)}
    ${field(th("account"), accountSelect)}
    ${field(th("contactId"), `<input type="text" name="mkt-contact" dir="ltr" autocomplete="off" value="${escapeHtml(contact)}" />`)}
    ${field(th("hcpName"), `<input type="text" name="mkt-name" maxlength="200" value="${escapeHtml(q.get("name") ?? "")}" />`)}`;
}

export function renderForm(ctx: RouteContext): string {
  const q = ctx.query;
  const account = q.get("account") ?? "";
  const accountSelect = `<select name="mkt-account"><option value="">${th("chooseAccount")}</option>${state.accounts
    .map(
      (a) =>
        `<option value="${escapeHtml(a.erp_account_id)}"${a.erp_account_id === account ? " selected" : ""}>${escapeHtml(
          text(a.name, a.erp_account_id),
        )}</option>`,
    )
    .join("")}${
    account !== "" && !state.accounts.some((a) => a.erp_account_id === account)
      ? `<option value="${escapeHtml(account)}" selected>${escapeHtml(account)}</option>`
      : ""
  }</select>`;
  const productSelect = `<select name="mkt-item"><option value="">${th("chooseProduct")}</option>${knownProducts()
    .map((p) => `<option value="${escapeHtml(p.erpItemId)}">${escapeHtml(p.name ?? p.erpItemId)}</option>`)
    .join("")}</select>`;
  const currency = currentMe()?.policy.reportingCurrency ?? "";
  const visit = q.get("visit");
  const body = `${notice("note", th("formNote"))}${visit !== null ? notice("note", th("fromVisit")) : ""}<form id="mkt-request-form">
    ${doctorControls(q, accountSelect)}
    ${field(th("product"), productSelect)}
    ${field(th("requestType"), `<select name="mkt-type">${options(REQUEST_TYPES, (v) => t(`type_${v}`))}</select>`)}
    ${field(th("plannedOn"), `<input type="date" name="mkt-planned" />`)}
    ${field(th("estimatedCost"), `<input type="text" inputmode="decimal" name="mkt-cost" dir="ltr" />`)}
    ${field(th("currency"), `<input type="text" name="mkt-currency" maxlength="3" dir="ltr" value="${escapeHtml(currency)}" />`)}
    ${field(th("justification"), `<textarea name="mkt-justification" maxlength="2000" rows="3"></textarea>`)}
    ${field(th("tovCategory"), `<select name="mkt-tov"><option value=""></option>${options(TOV_CATEGORIES, (v) => t(`tov_${v}`))}</select>`)}
    ${field(th("paidTo"), `<select name="mkt-paid">${options(PAID_TO, (v) => t(`paid_${v}`), "third_party")}</select>`)}
    ${field(th("hcpCountry"), `<input type="text" name="mkt-country" maxlength="2" dir="ltr" />`)}
    ${visit !== null ? `<input type="hidden" name="mkt-visit" value="${escapeHtml(visit)}" />` : ""}
    ${actions(button({ label: th("file"), id: "mkt-file", disabled: !state.online }))}
  </form>`;
  return section({ heading: th("formHeading"), body });
}

function value(root: ParentNode, name: string): string {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

/** The form's body, or null when something required is missing. Exported for the tests. */
export function requestBody(read: (name: string) => string, id: string): Record<string, unknown> | null {
  const body: Record<string, unknown> = {
    id,
    erpAccountId: read("mkt-account"),
    erpContactId: read("mkt-contact"),
    hcpName: read("mkt-name"),
    erpItemId: read("mkt-item"),
    requestType: read("mkt-type") as RequestType,
    plannedOn: read("mkt-planned"),
    estimatedCost: read("mkt-cost").replace(",", "."),
    currency: read("mkt-currency").toUpperCase(),
    justification: read("mkt-justification"),
    paidTo: read("mkt-paid") || "third_party",
  };
  for (const k of ["erpAccountId", "erpContactId", "hcpName", "erpItemId", "requestType", "plannedOn", "estimatedCost", "currency"]) {
    if (body[k] === "") return null;
  }
  if (String(body["justification"]).length < 10) return null;
  const tov = read("mkt-tov");
  if (tov !== "") body["tovCategory"] = tov;
  const country = read("mkt-country").toUpperCase();
  if (country !== "") body["hcpCountry"] = country;
  const visit = read("mkt-visit");
  if (visit !== "") body["visitId"] = visit;
  return body;
}

/** One id per form, so pressing File twice on a slow line files once (the server is idempotent by id). */
let formId = crypto.randomUUID();

export function wireForm(root: HTMLElement): void {
  root.querySelector("#mkt-file")?.addEventListener("click", () => {
    const body = requestBody((n) => value(root, n), formId);
    if (body === null) {
      captureFormDraft();
      say("error", t("fillRequest"));
      render();
      return;
    }
    void (async () => {
      const r = await call<MarketingRequest>("POST", "/v1/marketing/requests", body);
      if (!r.ok) {
        captureFormDraft();
        say("error", r.message);
        render();
        return;
      }
      clearFormDraft();
      formId = crypto.randomUUID();
      say("good", t("filed"));
      navigate("/marketing/requests/:id", { id: r.body.id });
    })();
  });
}

// ---- one request ------------------------------------------------------------------------------

export async function loadOne(ctx: RouteContext): Promise<void> {
  view.one = null;
  view.cap = null;
  view.capLoading = false;
  const [r] = await Promise.all([
    call<MarketingRequest>("GET", `/v1/marketing/requests/${encodeURIComponent(ctx.params["id"] ?? "")}`),
    loadMe(),
  ]);
  if (r.ok) {
    view.one = r.body;
    view.failed = null;
  } else {
    view.failed = r.message;
  }
  render();
}

function decisionLine(step: "manager" | "marketing", d: MarketingRequest["manager"]): string {
  if (d === null) return "";
  const line =
    d.forName === null || d.forName === undefined
      ? th("decidedBy", { step: t(`step_${step}`), name: d.byName, date: date(d.at) })
      : th("decidedByFor", { step: t(`step_${step}`), name: d.byName, forName: d.forName, date: date(d.at) });
  return `<span class="meta">${line}${d.note !== null ? ` — ${th("decisionNote", { note: d.note })}` : ""}</span>`;
}

export function renderOne(): string {
  const failed = failedOr();
  if (failed !== null) return failed;
  const r = view.one;
  if (r === null) return loadingState();
  const me = currentMe();
  const mine = me !== null && me.repProfileId === r.repProfileId;
  const facts = [
    `<p><strong>${th("requestLine", { type: t(`type_${r.requestType}`), hcp: r.hcpName })}</strong></p>`,
    `<p class="meta">${stateLine(r)}</p>`,
    `<p class="meta">${th("requester", { name: r.repName })} · ${th("forDoctor", {
      name: r.hcpName,
      account: text(r.accountName, r.erpAccountId),
    })}</p>`,
    `<p class="meta">${th("requestMeta", {
      amount: money(r.estimatedCost, r.currency),
      date: date(r.plannedOn),
      product: productLabel(r.erpItemId, r.productName),
    })}</p>`,
    `<p class="meta">${th("tovLine", { category: t(`tov_${r.tovCategory}`), paidTo: t(`paid_${r.paidTo}`) })}</p>`,
    `<p>${th("justificationLine", { text: r.justification })}</p>`,
    `<p class="meta">${th("steps", { steps: r.requiredSteps.map((s) => t(`step_${s}`)).join(", ") })}</p>`,
    thresholdLine(r),
    decisionLine("manager", r.manager),
    decisionLine("marketing", r.marketing),
    r.refusal !== null
      ? notice(
          "warn",
          th("refusedBy", {
            step: t(`step_${r.refusal.step as "manager" | "marketing"}`),
            name:
              r.refusal.forName === null || r.refusal.forName === undefined
                ? r.refusal.byName
                : t("nameFor", { name: r.refusal.byName, forName: r.refusal.forName }),
            date: date(r.refusal.at),
            reason: r.refusal.reason,
          }),
        )
      : "",
    r.cancellation !== null ? notice("note", th("cancelledOn", { date: date(r.cancellation.at), reason: r.cancellation.reason })) : "",
    r.actual !== null
      ? notice(
          "good",
          `${th("actualLine", { amount: money(r.actual.cost, r.actual.currency), date: date(r.actual.on) })}${
            r.actual.expenseClaimId !== null ? ` ${th("actualClaim", { id: r.actual.expenseClaimId })}` : ""
          }${r.actual.reference !== null ? ` ${th("actualReference", { reference: r.actual.reference })}` : ""}`,
        )
      : "",
  ].join("");

  const parts = [section({ heading: th("detailHeading"), body: facts }), capSection(r)];
  // Offer a decision to anyone but the requester; the server says no to the wrong person, in words.
  if (r.pendingStep !== null && !mine) {
    parts.push(
      section({
        body: `<form id="mkt-decide-form">${field(th("note"), `<input type="text" name="mkt-note" maxlength="1000" />`)}${actions(
          button({ label: th("approve"), id: "mkt-approve", disabled: !state.online }),
        )}${field(th("refusalReason"), `<input type="text" name="mkt-refusal" maxlength="1000" />`)}${actions(
          button({ label: th("refuse"), id: "mkt-refuse", variant: "secondary", disabled: !state.online }),
        )}</form>`,
      }),
    );
  }
  const mayRecord = mine || me?.isMarketingApprover === true || me?.administrator === true;
  if (r.state === "approved" && mayRecord) {
    parts.push(
      section({
        heading: th("actualHeading"),
        body: `${notice("note", th("actualNote"))}<form id="mkt-actual-form">
          ${field(th("actualCost"), `<input type="text" inputmode="decimal" name="mkt-actual-cost" dir="ltr" />`)}
          ${field(th("currency"), `<input type="text" name="mkt-actual-currency" maxlength="3" dir="ltr" value="${escapeHtml(r.currency)}" />`)}
          ${field(th("actualOn"), `<input type="date" name="mkt-actual-on" />`)}
          ${field(th("expenseClaimId"), `<input type="text" name="mkt-actual-claim" dir="ltr" autocomplete="off" />`)}
          ${field(th("reference"), `<input type="text" name="mkt-actual-reference" maxlength="200" />`)}
          ${actions(button({ label: th("record"), id: "mkt-record", disabled: !state.online }))}
        </form>`,
      }),
    );
  }
  if (mine && (r.state === "submitted" || r.state === "approved")) {
    parts.push(
      section({
        body: `<form id="mkt-cancel-form">${field(th("cancelReason"), `<input type="text" name="mkt-cancel" maxlength="1000" />`)}${actions(
          button({ label: th("cancel"), id: "mkt-cancel", variant: "secondary", disabled: !state.online }),
        )}</form>`,
      }),
    );
  }
  return parts.join("");
}

/**
 * The annual cap, on demand (docs/ADR-0026): the total the server would compare with the cap, and
 * the part of it converted through other currencies with every rate used. Asked for by a button,
 * because it is a query over the doctor's whole year and the page should not run it on every open.
 */
function capSection(r: MarketingRequest): string {
  const c = view.cap !== null && view.cap.requestId === r.id ? view.cap : null;
  // A company with no cap has nothing to show; the server would answer null.
  const policy = currentMe()?.policy;
  if (c === null && policy !== undefined && (policy.hcpAnnualCap === null || policy.reportingCurrency === null)) return "";
  if (c === null) {
    return section({
      heading: th("capHeading"),
      body: actions(
        button({ label: view.capLoading ? th("capLoading") : th("capShow"), id: "mkt-cap", variant: "secondary", disabled: !state.online || view.capLoading }),
      ),
    });
  }
  const s = c.standing;
  if (s === null) return section({ heading: th("capHeading"), body: notice("note", th("capNone")) });
  const lines: string[] = [];
  if (s.total === null) {
    lines.push(notice("warn", th("capUnconvertible", { currencies: s.unconvertible.join(", ") })));
  } else {
    lines.push(`<p>${th("capTotal", { year: String(s.year), total: money(s.total, s.currency), cap: money(s.cap, s.currency) })}</p>`);
    if (s.over) lines.push(notice("warn", th("capOver")));
  }
  lines.push(`<p class="meta">${th(s.includesThisRequest ? "capIncludes" : "capExcludes", { lines: s.lines })}</p>`);
  lines.push(triangulatedShareHtml(s.triangulated, s.currency));
  return section({ heading: th("capHeading"), body: lines.join("") });
}

/**
 * Asks where the open request leaves its doctor against the annual cap (docs/ADR-0026). The answer
 * is kept only while the same request is open; a refusal is said and nothing is kept.
 */
export async function loadCap(requestId: string): Promise<void> {
  view.capLoading = true;
  render();
  const got = await call<{ standing: CapStanding | null }>("GET", `/v1/marketing/requests/${encodeURIComponent(requestId)}/cap`);
  view.capLoading = false;
  if (!got.ok) say("error", got.message);
  else if (view.one?.id === requestId) view.cap = { requestId, standing: got.body.standing };
  render();
}

async function act(path: string, body: Record<string, unknown>, done: string): Promise<void> {
  const r = await call<MarketingRequest>("POST", path, body);
  if (!r.ok) {
    captureFormDraft();
    say("error", r.message);
    render();
    return;
  }
  clearFormDraft();
  view.one = r.body;
  view.cap = null;
  say("good", done);
  render();
}

export function wireOne(root: HTMLElement): void {
  const r = view.one;
  if (r === null) return;
  const base = `/v1/marketing/requests/${encodeURIComponent(r.id)}`;
  root.querySelector("#mkt-cap")?.addEventListener("click", () => void loadCap(r.id));
  root.querySelector("#mkt-approve")?.addEventListener("click", () => {
    const note = value(root, "mkt-note");
    void act(`${base}/approve`, note === "" ? {} : { note }, t("approved"));
  });
  root.querySelector("#mkt-refuse")?.addEventListener("click", () => {
    const reason = value(root, "mkt-refusal");
    if (reason.length < 10) {
      captureFormDraft();
      say("error", t("refuseWhy"));
      render();
      return;
    }
    void act(`${base}/refuse`, { reason }, t("refused"));
  });
  root.querySelector("#mkt-cancel")?.addEventListener("click", () => {
    const reason = value(root, "mkt-cancel");
    if (reason.length < 3) {
      captureFormDraft();
      say("error", t("cancelWhy"));
      render();
      return;
    }
    void act(`${base}/cancel`, { reason }, t("cancelled"));
  });
  root.querySelector("#mkt-record")?.addEventListener("click", () => {
    const claim = value(root, "mkt-actual-claim");
    const reference = value(root, "mkt-actual-reference");
    const body: Record<string, unknown> =
      claim !== ""
        ? { expenseClaimId: claim }
        : {
            actualCost: value(root, "mkt-actual-cost").replace(",", "."),
            currency: value(root, "mkt-actual-currency").toUpperCase(),
            actualOn: value(root, "mkt-actual-on"),
          };
    if (claim === "" && (body["actualCost"] === "" || body["currency"] === "" || body["actualOn"] === "")) {
      captureFormDraft();
      say("error", t("fillActual"));
      render();
      return;
    }
    if (reference !== "") body["reference"] = reference;
    void act(`${base}/actual`, body, t("recorded"));
  });
}

/** The rows the doctor page lists, drawn the same way as the rep's own. */
export function requestRows(requests: readonly MarketingRequest[]): string {
  return list(requests.map(row));
}

/**
 * The rate the marketing-approval threshold was judged at (docs/ADR-0019 §2): the planned date's,
 * or the nearest earlier one, from the ERP or from the company's own rates — and, for a date in the
 * future, that the latest rate was used. Empty when the policy had no threshold.
 */
export function thresholdLine(r: MarketingRequest): string {
  const q = r.threshold;
  if (q === undefined || q === null) return "";
  const currency = currentMe()?.policy.reportingCurrency ?? "";
  const when = q.plannedInFuture ? "thresholdLatest" : q.nearestEarlier ? "thresholdEarlier" : "thresholdOnDate";
  return `<p class="meta">${th("thresholdLine", {
    estimate: money(q.estimate, currency),
    rate: q.rate,
    source: t(`rateSource_${q.source}`),
  })} ${th(when, { date: date(q.rateOn) })}${
    q.basis === undefined || q.basis === null ? "" : ` ${rateBasisLine(q.basis)}`
  }</p>`;
}

/**
 * The part of a total that was converted through other currencies (docs/ADR-0026): a sentence with
 * how much, and on demand every conversion it used — the currency, the amount, what it came to and
 * the legs. Empty when nothing in the total was, which is the ordinary case.
 */
export function triangulatedShareHtml(share: TriangulatedShare | null | undefined, currency: string): string {
  if (share === undefined || share === null || share.lines === 0) return "";
  const entries = share.conversions
    .map(
      (c) =>
        `<li>${th("triangulatedEntry", {
          amount: money(c.amount, c.currency),
          converted: money(c.converted, currency),
          lines: c.lines,
          rate: c.rate,
          date: date(c.rateOn),
        })} ${rateBasisLine(c.legs)}</li>`,
    )
    .join("");
  return `<details class="disclose"><summary>${th("triangulatedShare", {
    amount: money(share.converted, currency),
    lines: share.lines,
  })}</summary><ul class="basis">${entries}</ul></details>`;
}

/**
 * The legs of a rate converted through other currencies (docs/ADR-0023, ADR-0026): which rates
 * were multiplied, from where and of which day — so a triangulated figure is never mistaken for a
 * quoted one. Two legs through one currency, three through two.
 */
export function rateBasisLine(legs: readonly RateLeg[]): string {
  // Each leg is already HTML (its own parameters escaped by `th`), so it is put into the outer
  // sentence after that sentence is rendered: passing it as a parameter would escape it twice.
  const html = legs
    .map((l) =>
      th("rateLeg", {
        from: l.from,
        to: l.to,
        rate: l.rate,
        date: date(l.rateOn),
        source: t(l.inverse ? `rateLegSourceInverse_${l.source}` : `rateLegSource_${l.source}`),
      }),
    )
    .join(" × ");
  const slot = "\u0000legs\u0000";
  return th("rateBasis", { legs: slot }).replace(slot, html);
}
