import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatNumber } from "../../i18n/index.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { t, th } from "./i18n.js";

/**
 * Material usage (docs/ADR-0014 §7): which items were shown, which pages held a doctor's
 * attention, by product and by territory. A rep sees their own; a manager their team; marketing
 * and compliance the whole tenant. The server decides the scope a caller may have — this screen
 * only offers the ones that will be answered.
 */
interface UsageRow {
  readonly [key: string]: unknown;
}

export const usage: {
  from: string;
  to: string;
  scope: "own" | "team" | "all";
  data: { byItem: UsageRow[]; byPage: UsageRow[]; byProduct: UsageRow[]; byTerritory: UsageRow[]; totals: UsageRow } | null;
  failed: string | null;
} = {
  from: new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10),
  to: new Date().toISOString().slice(0, 10),
  scope: "own",
  data: null,
  failed: null,
};

const mayAll = (): boolean => state.roles.includes("marketing") || state.roles.includes("compliance");

export async function loadUsage(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  if (usage.scope === "all" && !mayAll()) usage.scope = "own";
  const result = await transport.request(
    "GET",
    `/v1/reports/content-usage?from=${encodeURIComponent(usage.from)}&to=${encodeURIComponent(usage.to)}&scope=${usage.scope}`,
  );
  if (result.kind === "ok") {
    usage.data = result.body as NonNullable<typeof usage.data>;
    usage.failed = null;
  } else {
    usage.failed = result.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status) });
  }
  render();
}

const n = (v: unknown): string => formatNumber(typeof v === "number" ? v : Number(v ?? 0));
const secs = (v: unknown): string => t("shownFor", { s: Math.round(Number(v ?? 0) / 1000) });
const s = (v: unknown): string => escapeHtml(typeof v === "string" ? v : v === null || v === undefined ? "—" : String(v));

export function renderUsage(): string {
  if (!state.online) return offlineState();
  const scopes = (["own", "team", ...(mayAll() ? ["all"] : [])] as const)
    .map((sc) => `<option value="${sc}" ${usage.scope === sc ? "selected" : ""}>${th(`scope_${sc}` as "scope_own")}</option>`)
    .join("");
  const form = section({
    body: `<form id="content-usage-form"><div class="row">${field(th("from"), `<input type="date" name="usage-from" value="${escapeHtml(usage.from)}" />`)}${field(
      th("to"),
      `<input type="date" name="usage-to" value="${escapeHtml(usage.to)}" />`,
    )}${field(th("scope"), `<select name="usage-scope">${scopes}</select>`)}</div>${actions(button({ label: th("show"), id: "content-usage-show" }))}</form>`,
  });
  if (usage.failed !== null) return form + errorState(escapeHtml(usage.failed), "content-usage-retry");
  const d = usage.data;
  if (d === null) return form + loadingState();
  const totals = `<div class="meters">${[
    ["presentations", d.totals["presentations"]],
    ["visits", d.totals["visits"]],
    ["reps", d.totals["reps"]],
  ]
    .map(([k, v]) => `<p class="meter"><span class="big">${n(v)}</span><span class="meta">${th(`total_${String(k)}` as "total_visits")}</span></p>`)
    .join("")}</div>${Number(d.totals["flagged"] ?? 0) > 0 ? notice("warn", th("flaggedTotal", { count: Number(d.totals["flagged"]) })) : ""}`;
  const block = (heading: string, rows: UsageRow[], name: (r: UsageRow) => string, meta: (r: UsageRow) => string[]): string =>
    section({ heading, body: rows.length === 0 ? emptyState(th("noUsage")) : list(rows.map((r) => listItem({ name: name(r), meta: meta(r) }))) });
  return [
    form,
    section({ heading: th("totalsHeading"), body: totals }),
    block(
      th("byItemHeading"),
      d.byItem,
      (r) => `<span dir="auto">${s(r["title"])}</span> · <bdi>${s(r["code"])}</bdi>`,
      (r) => [
        th("usageLine", { presentations: n(r["presentations"]), visits: n(r["visits"]), reps: n(r["reps"]) }),
        `${secs(r["shownMs"])} · ${th("avgPer", { time: secs(r["avgMsPerPresentation"]) })}`,
        ...(Number(r["flagged"] ?? 0) > 0 ? [`<span class="error">${th("flaggedTotal", { count: Number(r["flagged"]) })}</span>`] : []),
      ],
    ),
    block(
      th("byPageHeading"),
      d.byPage,
      (r) => `<bdi>${s(r["code"])}</bdi> · ${th("versionShort", { n: Number(r["versionNo"]) })} · ${th("pageN", { n: Number(r["page"]) })}`,
      (r) => [`${th("views", { count: Number(r["views"]) })} · ${secs(r["shownMs"])}`],
    ),
    block(th("byProductHeading"), d.byProduct, (r) => s(r["name"] ?? r["erpItemId"]), (r) => [`${th("presentationsN", { count: Number(r["presentations"]) })} · ${secs(r["shownMs"])}`]),
    block(th("byTerritoryHeading"), d.byTerritory, (r) => `<bdi>${s(r["code"])}</bdi> — ${s(r["name"])}`, (r) => [
      `${th("presentationsN", { count: Number(r["presentations"]) })} · ${secs(r["shownMs"])}`,
    ]),
  ].join("");
}

export function wireUsage(root: HTMLElement): void {
  root.querySelector("#content-usage-retry")?.addEventListener("click", () => void loadUsage());
  root.querySelector("#content-usage-form")?.addEventListener("submit", (e) => e.preventDefault());
  root.querySelector("#content-usage-show")?.addEventListener("click", () => {
    const get = (name: string): string => root.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)?.value ?? "";
    usage.from = get("usage-from") || usage.from;
    usage.to = get("usage-to") || usage.to;
    const scope = get("usage-scope");
    usage.scope = scope === "team" || scope === "all" ? scope : "own";
    usage.data = null;
    render();
    void loadUsage();
  });
}
