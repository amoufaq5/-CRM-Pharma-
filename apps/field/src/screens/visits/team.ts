import { formatDate } from "../../i18n/format.js";
import { href } from "../../router.js";
import { actions, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { t, th } from "./i18n.js";
import { cycleOn, fromServer, localDay, pct } from "./model.js";
import { cycleLabel, cycleName } from "./plans.js";
import { loadCycles, loadRepVisits, loadRoster, loadTeamAdherence, loadTeamPlans, managerNow, visits } from "./store.js";
import { linkButton, notAManager, percent, planStatusLabel, repName, slotView, visitRow } from "./view.js";

/**
 * The manager's side of call planning: the approval queue, the territory review, and one rep's
 * activity.
 *
 * Shown only to somebody who manages anyone (`managerNow`). The routes themselves are the real
 * gate — every one is scoped in SQL to `crm.managed_rep_ids` — so a rep who reaches one of these
 * screens by URL sees a sentence saying it is for managers, not a 403 and not an empty table that
 * reads as "your team has nothing to approve".
 */

export const TEAM_PLAN_FILTERS = ["submitted", "approved", "draft", ""] as const;
const TEAM_FILTER_KEYS = {
  submitted: "teamFilterQueue",
  approved: "teamFilterApproved",
  draft: "teamFilterDraft",
  "": "teamFilterAll",
} as const;

export function teamFilterOf(raw: string | null): (typeof TEAM_PLAN_FILTERS)[number] {
  return (TEAM_PLAN_FILTERS as readonly string[]).includes(raw ?? "submitted") ? ((raw ?? "submitted") as (typeof TEAM_PLAN_FILTERS)[number]) : "submitted";
}

export function renderTeamPlans(now: number): string {
  if (!managerNow()) return visits.roster.data === null ? slotView(visits.roster, now, () => "") : notAManager();
  const filter = teamFilterOf(visits.teamPlanFilter);
  const chips = `<nav class="chips" aria-label="${escapeHtml(t("filterLabel"))}">${TEAM_PLAN_FILTERS.map(
    (f) =>
      `<a class="chip" href="${href("/team/plans", {}, { status: f })}"${f === filter ? ` aria-current="true"` : ""}>${th(TEAM_FILTER_KEYS[f])}</a>`,
  ).join("")}</nav>`;
  const body = slotView(
    visits.teamPlans,
    now,
    (rows) =>
      rows.length === 0
        ? emptyState(filter === "submitted" ? th("queueEmpty") : th("noTeamPlans"))
        : list(
            rows.map((p) =>
              listItem({
                name: `<a class="item-link" href="${href("/plans/:id", { id: p.id })}">${escapeHtml(p.display_name)}</a>`,
                meta: [
                  `${escapeHtml(cycleName(p.cycle_id))} · ${th("planMeta", { status: planStatusLabel(p.status), revision: p.revision })}`,
                  ...(p.submitted_at !== null ? [th("submittedOnLine", { date: formatDate(p.submitted_at) })] : []),
                ],
                actions: linkButton(href("/plans/:id", { id: p.id }), p.status === "submitted" ? th("review") : th("open"), {
                  secondary: p.status !== "submitted",
                }),
              }),
            ),
          ),
    "retry-team-plans",
  );
  return `${chips}${section({ heading: filter === "submitted" ? th("queueHeading") : th("teamPlansHeading"), body })}${notice(
    "note",
    th("queueNote"),
  )}${actions(linkButton(href("/team/adherence"), th("teamAdherence"), { secondary: true }))}`;
}

export function renderTeamAdherence(cycleId: string | null, now: number): string {
  if (!managerNow()) return visits.roster.data === null ? slotView(visits.roster, now, () => "") : notAManager();
  const cycles = (visits.cycles.data ?? []).filter((c) => c.status !== "closed" || c.id === cycleId);
  const chosen = cycleId ?? cycleOn(visits.cycles.data ?? [], localDay(now))?.id ?? null;
  const picker =
    cycles.length === 0
      ? ""
      : `<form id="team-cycle"><label>${th("cycle")}
          <select name="cycle">${cycles
            .map((c) => `<option value="${escapeHtml(c.id)}"${c.id === chosen ? " selected" : ""}>${escapeHtml(cycleLabel(c))}</option>`)
            .join("")}</select></label></form>`;
  if (chosen === null) {
    return `${picker}${slotView(visits.cycles, now, () => emptyState(th("noCycles")))}`;
  }
  const body = slotView(
    visits.teamAdherence.get(chosen),
    now,
    (rows) => {
      if (rows.length === 0) return emptyState(th("teamEmpty"));
      const withoutPlan = rows.filter((r) => r.call_plan_id === null).length;
      const items = [...rows]
        // Who has NO plan first — it is the question this screen is opened to answer — then the
        // furthest behind.
        .sort((a, b) => Number(a.call_plan_id !== null) - Number(b.call_plan_id !== null) || (pct(a.attainment_pct) ?? -1) - (pct(b.attainment_pct) ?? -1))
        .map((r) =>
          listItem({
            name: escapeHtml(r.display_name),
            meta:
              r.call_plan_id === null
                ? th("noPlanForCycle")
                : [
                    th("teamRowStatus", { status: planStatusLabel(r.plan_status ?? ""), coverage: percent(r.coverage_pct), attainment: percent(r.attainment_pct) }),
                    th("teamRowCalls", { actual: r.actual_calls ?? 0, planned: r.planned_calls ?? 0, met: r.targets_met ?? 0, targets: r.targets ?? 0 }),
                  ],
            ...(r.call_plan_id === null ? { metaTone: "error" as const } : {}),
            actions: `<span class="row-actions">${r.call_plan_id !== null ? linkButton(href("/plans/:id", { id: r.call_plan_id }), th("open"), { secondary: true }) : ""}${linkButton(
              href("/team/reps/:id/visits", { id: r.rep_profile_id }),
              th("visitsOf"),
              { secondary: true },
            )}</span>`,
          }),
        );
      return `${withoutPlan > 0 ? notice("warn", th("repsWithoutPlan", { count: withoutPlan })) : ""}${list(items)}`;
    },
    "retry-team-adherence",
  );
  return `${picker}${section({ heading: th("teamAdherenceHeading"), body })}${notice("note", th("teamAdherenceNote"))}`;
}

export function renderRepVisits(repId: string, now: number): string {
  if (!managerNow()) return visits.roster.data === null ? slotView(visits.roster, now, () => "") : notAManager();
  const body = slotView(
    visits.repVisits.get(repId),
    now,
    // Not links: a visit's own screen is its rep's (the route answers 404 to anybody else).
    (rows) => (rows.length === 0 ? emptyState(th("noVisits")) : list(rows.map((v) => visitRow(fromServer(v), { link: false })))),
    "retry-rep-visits",
  );
  return section({ heading: th("visitsOfHeading", { name: repName(repId) }), body });
}

export function wireTeam(root: HTMLElement, ctx: { readonly path: string; readonly params: Readonly<Record<string, string>> }): void {
  root.querySelector("#retry-team-plans")?.addEventListener("click", () => void loadTeamPlans());
  root.querySelector("#team-cycle select")?.addEventListener("change", (event) => {
    globalThis.location.hash = href("/team/adherence", {}, { cycle: (event.target as HTMLSelectElement).value });
  });
  const repId = ctx.params["id"];
  if (repId !== undefined) root.querySelector("#retry-rep-visits")?.addEventListener("click", () => void loadRepVisits(repId));
}

export async function enterTeamPlans(filter: string): Promise<void> {
  visits.teamPlanFilter = filter;
  await Promise.all([loadRoster(), visits.cycles.data === null ? loadCycles() : Promise.resolve(), loadTeamPlans()]);
}

export async function enterTeamAdherence(cycleId: string | null, now: number): Promise<void> {
  await Promise.all([loadRoster(), visits.cycles.data === null ? loadCycles() : Promise.resolve()]);
  const chosen = cycleId ?? cycleOn(visits.cycles.data ?? [], localDay(now))?.id ?? null;
  if (chosen !== null) await loadTeamAdherence(chosen);
}

export async function enterRepVisits(repId: string): Promise<void> {
  await Promise.all([visits.roster.data === null ? loadRoster() : Promise.resolve(), loadRepVisits(repId)]);
}
