import { captureFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { formatDecimal } from "../../i18n/format.js";
import { locale } from "../../i18n/index.js";
import { href, type RouteContext } from "../../router.js";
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
  stageName,
  type StageEvent,
  type TriangulatedShare,
} from "./api.js";
import { t, th } from "./i18n.js";
import { triangulatedShareHtml } from "./requests.js";

/**
 * Acquisition cost and conversion (docs/ADR-0015 §5), for a manager or for marketing.
 *
 * The figures are the server's; the help text under them is the server's definitions, in the
 * reader's language, so what the screen says a number means is what the arithmetic did.
 */

interface Row {
  readonly key: string;
  readonly label: string;
  readonly targetedPairs: number;
  readonly convertedPairs: number;
  readonly conversionRate: string | null;
  readonly productSpend: string;
  readonly otherSpend: string | null;
  readonly totalSpend: string;
  readonly cac: string | null;
  readonly cacTotal: string | null;
  readonly avgDaysToConversion: string | null;
  readonly conversionsWithoutStart: number;
}

interface Report {
  readonly from: string;
  readonly to: string;
  readonly currency: string;
  readonly scope: "team" | "tenant";
  readonly totals: Row;
  readonly byRep: readonly Row[];
  readonly byTerritory: readonly Row[];
  readonly byProduct: readonly Row[];
  readonly convertedNotTargeted: number;
  readonly unconverted: readonly { readonly source: string; readonly currency: string; readonly amount: string }[];
  readonly uncosted: { readonly lines: number; readonly quantity: number };
  /** Sample lines recorded before the CRM kept a disbursement's cost; absent from older servers. */
  readonly costedAtCurrentCost?: { readonly lines: number; readonly amount: string };
  /** The part of the spend converted through other currencies, and how (ADR-0026); absent from older servers. */
  readonly triangulated?: TriangulatedShare | null;
}

/** The definition keys, in the order the help text lists them. */
const DEFINITIONS = [
  "unit",
  "targeted",
  "converted",
  "conversionRate",
  "productSpend",
  "otherSpend",
  "totalSpend",
  "cac",
  "cacTotal",
  "avgDaysToConversion",
  "byRep",
  "byTerritory",
  "currency",
] as const;

const view: {
  failed: string | null;
  report: Report | null;
  definitions: Readonly<Record<string, string>> | null;
  stages: readonly StageEvent[];
} = { failed: null, report: null, definitions: null, stages: [] };

export function resetReportForTest(): void {
  view.failed = null;
  view.report = null;
  view.definitions = null;
  view.stages = [];
}

/** The query the screen sends: what the URL says, with this quarter as the default period. */
export function reportQuery(q: URLSearchParams, today = new Date()): URLSearchParams {
  const out = new URLSearchParams();
  const y = today.getUTCFullYear();
  const qStart = Math.floor(today.getUTCMonth() / 3) * 3;
  const pad = (n: number): string => String(n).padStart(2, "0");
  const lastDay = new Date(Date.UTC(y, qStart + 3, 0)).getUTCDate();
  out.set("from", q.get("from") ?? `${y}-${pad(qStart + 1)}-01`);
  out.set("to", q.get("to") ?? `${y}-${pad(qStart + 3)}-${pad(lastDay)}`);
  const item = q.get("itemId");
  if (item !== null && item !== "") out.set("itemId", item);
  const scope = q.get("scope");
  if (scope === "tenant" || scope === "team") out.set("scope", scope);
  return out;
}

export async function loadReport(ctx: RouteContext): Promise<void> {
  const q = reportQuery(ctx.query);
  view.report = null;
  const [r, defs, stages] = await Promise.all([
    call<Report>("GET", `/v1/reports/acquisition?${q.toString()}`),
    view.definitions === null ? call<Record<string, string>>("GET", "/v1/reports/acquisition/definitions") : Promise.resolve(null),
    call<{ data: StageEvent[] }>("GET", `/v1/marketing/team/stages?${new URLSearchParams({ from: q.get("from") ?? "", to: q.get("to") ?? "", scope: q.get("scope") ?? "team" }).toString()}`),
    loadMe(),
    loadProducts(),
  ]);
  if (defs !== null && defs.ok) view.definitions = defs.body;
  view.stages = stages.ok ? stages.body.data : [];
  if (r.ok) {
    view.report = r.body;
    view.failed = null;
  } else {
    view.failed = r.message;
  }
  render();
}

function pct(rate: string | null): string {
  return rate === null ? t("dash") : `${formatDecimal((Number(rate) * 100).toFixed(1))}%`;
}

function rowItem(r: Row, currency: string): string {
  return listItem({
    name: th("rowLine", { label: r.label }),
    meta: [
      th("rowMeta", { targeted: r.targetedPairs, converted: r.convertedPairs, rate: pct(r.conversionRate) }),
      th("rowSpend", {
        product: money(r.productSpend, currency),
        other: r.otherSpend === null ? t("dash") : money(r.otherSpend, currency),
        total: money(r.totalSpend, currency),
      }),
      th("rowCac", {
        cac: r.cac === null ? t("dash") : money(r.cac, currency),
        cacTotal: r.cacTotal === null ? t("dash") : money(r.cacTotal, currency),
        days: r.avgDaysToConversion === null ? t("dash") : formatDecimal(r.avgDaysToConversion),
      }),
      ...(r.conversionsWithoutStart > 0 ? [th("rowWithoutStart", { count: r.conversionsWithoutStart })] : []),
    ],
  });
}

function controls(ctx: RouteContext): string {
  const q = reportQuery(ctx.query);
  const products = knownProducts()
    .map(
      (p) =>
        `<option value="${escapeHtml(p.erpItemId)}"${p.erpItemId === q.get("itemId") ? " selected" : ""}>${escapeHtml(p.name ?? p.erpItemId)}</option>`,
    )
    .join("");
  const wide = currentMe()?.tenantScope === true;
  const scope = q.get("scope") ?? "team";
  return `<form id="mkt-report-form">
    ${field(th("from"), `<input type="date" name="mkt-r-from" value="${escapeHtml(q.get("from") ?? "")}" />`)}
    ${field(th("to"), `<input type="date" name="mkt-r-to" value="${escapeHtml(q.get("to") ?? "")}" />`)}
    ${field(th("product"), `<select name="mkt-r-item"><option value="">${th("allProducts")}</option>${products}</select>`)}
    ${
      wide
        ? field(
            th("scope"),
            `<select name="mkt-r-scope"><option value="team"${scope === "team" ? " selected" : ""}>${th("scopeTeam")}</option><option value="tenant"${
              scope === "tenant" ? " selected" : ""
            }>${th("scopeTenant")}</option></select>`,
          )
        : ""
    }
    ${actions(button({ label: th("run"), id: "mkt-r-run" }), button({ label: th("csv"), id: "mkt-r-csv", variant: "secondary", disabled: !state.online }))}
  </form>`;
}

export function renderReport(ctx: RouteContext): string {
  const parts = [section({ heading: th("reportHeading"), body: controls(ctx) })];
  if (view.failed !== null) {
    parts.push(state.online ? errorState(escapeHtml(view.failed)) : offlineState());
    return parts.join("");
  }
  const r = view.report;
  if (r === null) {
    parts.push(loadingState());
    return parts.join("");
  }
  const notes = [
    r.convertedNotTargeted > 0 ? notice("note", th("notTargeted", { count: r.convertedNotTargeted })) : "",
    ...r.unconverted.map((u) => notice("warn", th("unconvertedLine", { source: u.source, amount: u.amount, currency: u.currency }))),
    r.uncosted.lines > 0 ? notice("warn", th("uncostedLine", { count: r.uncosted.lines, quantity: r.uncosted.quantity })) : "",
    r.costedAtCurrentCost !== undefined && r.costedAtCurrentCost.lines > 0
      ? notice("note", th("currentCostLine", { count: r.costedAtCurrentCost.lines, amount: money(r.costedAtCurrentCost.amount, r.currency) }))
      : "",
    triangulatedShareHtml(r.triangulated, r.currency),
  ].join("");
  parts.push(section({ heading: th("totalsHeading"), body: `${list([rowItem({ ...r.totals, label: t("costTotal") }, r.currency)])}${notes}` }));
  for (const [heading, rows] of [
    ["byRepHeading", r.byRep],
    ["byTerritoryHeading", r.byTerritory],
    ["byProductHeading", r.byProduct],
  ] as const) {
    if (rows.length > 0) parts.push(section({ heading: th(heading), body: list(rows.map((x) => rowItem(x, r.currency))) }));
  }
  if (view.definitions !== null) {
    const defs = view.definitions;
    parts.push(
      section({
        heading: th("definitionsHeading"),
        body: `<dl>${DEFINITIONS.filter((k) => defs[k] !== undefined)
          .map((k) => `<dt>${th(`def_${k}`)}</dt><dd>${locale() === "ar" ? th(`defText_${k}`) : escapeHtml(defs[k] ?? "")}</dd>`)
          .join("")}</dl>`,
      }),
    );
  }
  parts.push(
    section({
      heading: th("teamStagesHeading"),
      body:
        view.stages.length === 0
          ? notice("note", th("noTeamStages"))
          : list(
              view.stages.map((e) =>
                listItem({
                  name: `<a href="${escapeHtml(
                    href("/doctors/:accountId/:contactId", { accountId: e.erpAccountId, contactId: e.erpContactId }, { name: e.hcpName }),
                  )}">${th("teamStageLine", {
                    date: date(e.effectiveOn),
                    doctor: e.hcpName,
                    product: productLabel(e.erpItemId, e.productName),
                    stage: stageName(e.stageCode),
                  })}</a>`,
                  meta: th("teamStageMeta", { name: e.setByName }),
                }),
              ),
            ),
    }),
  );
  return parts.join("");
}

function value(root: ParentNode, name: string): string {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el.value.trim() : "";
}

function formQuery(root: ParentNode): Record<string, string> | null {
  const from = value(root, "mkt-r-from");
  const to = value(root, "mkt-r-to");
  if (from === "" || to === "") return null;
  const q: Record<string, string> = { from, to };
  const item = value(root, "mkt-r-item");
  if (item !== "") q["itemId"] = item;
  const scope = value(root, "mkt-r-scope");
  if (scope !== "") q["scope"] = scope;
  return q;
}

export function wireReport(root: HTMLElement): void {
  root.querySelector("#mkt-r-run")?.addEventListener("click", () => {
    const q = formQuery(root);
    if (q === null) {
      captureFormDraft();
      say("error", t("fillPeriod"));
      render();
      return;
    }
    globalThis.location.hash = href("/marketing/report", {}, q);
  });
  root.querySelector("#mkt-r-csv")?.addEventListener("click", () => {
    const q = formQuery(root);
    if (q === null) {
      say("error", t("fillPeriod"));
      render();
      return;
    }
    void (async () => {
      const r = await call<{ filename: string; csv: string }>("GET", `/v1/reports/acquisition?${new URLSearchParams({ ...q, format: "csv" }).toString()}`);
      if (!r.ok) {
        say("error", r.message);
        render();
        return;
      }
      const url = URL.createObjectURL(new Blob([r.body.csv], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = r.body.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    })();
  });
}
