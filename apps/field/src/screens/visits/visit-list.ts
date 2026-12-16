import { authorId } from "../../app/names.js";
import { state } from "../../app/state.js";
import { href } from "../../router.js";
import { actions, emptyState, list, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { t, th } from "./i18n.js";
import { mergeVisits, queuedVisits, type ViewVisit } from "./model.js";
import { loadVisitList, visits } from "./store.js";
import { linkButton, slotView, visitRow } from "./view.js";

/**
 * The rep's own visits — `GET /v1/visits` — with what is still on this device on top of it.
 *
 * Queued visits are merged in and marked, because the list a rep checks after recording a call
 * with no signal must show that call: as WAITING TO SYNC, never as filed. A filter applies to
 * both halves alike.
 */
export const VISIT_FILTERS = ["", "open", "completed", "missed", "cancelled"] as const;
export type VisitFilter = (typeof VISIT_FILTERS)[number];

const FILTER_KEYS: Record<VisitFilter, "filterAll" | "filterOpen" | "filterCompleted" | "filterMissed" | "filterCancelled"> = {
  "": "filterAll",
  open: "filterOpen",
  completed: "filterCompleted",
  missed: "filterMissed",
  cancelled: "filterCancelled",
};

export function filterOf(raw: string | null): VisitFilter {
  return (VISIT_FILTERS as readonly string[]).includes(raw ?? "") ? ((raw ?? "") as VisitFilter) : "";
}

export function matchesFilter(v: ViewVisit, filter: VisitFilter): boolean {
  if (filter === "") return true;
  if (filter === "open") return v.status === "planned" || v.status === "in_progress";
  return v.status === filter;
}

export function renderVisitList(now: number): string {
  const filter = filterOf(visits.listFilter);
  const chips = `<nav class="chips" aria-label="${escapeHtml(t("filterLabel"))}">${VISIT_FILTERS.map((f) => {
    const active = f === filter;
    return `<a class="chip" href="${href("/visits", {}, f === "" ? undefined : { status: f })}"${active ? ` aria-current="true"` : ""}>${th(FILTER_KEYS[f])}</a>`;
  }).join("")}</nav>`;

  const queued = queuedVisits(state.outbox, authorId()).filter((v) => matchesFilter(v, filter));
  const body = slotView(
    visits.list,
    now,
    (rows) => {
      const merged = mergeVisits(rows, queued).filter((v) => matchesFilter(v, filter));
      return merged.length === 0 ? emptyState(th("noVisits")) : list(merged.map((v) => visitRow(v)));
    },
    "retry-visits",
  );
  // Offline with nothing fetched yet: the queued half is still worth showing on its own.
  const offlineQueued =
    visits.list.data === null && queued.length > 0
      ? section({ heading: th("onThisDevice", { count: queued.length }), body: list(queued.map((v) => visitRow(v))) })
      : "";
  return `${actions(linkButton(href("/visits/new"), th("recordAVisit")), linkButton(href("/plans"), th("myPlans"), { secondary: true }))}
    ${chips}${offlineQueued}${section({ heading: th("visitsHeading"), body })}${notice("note", th("visitsNote"))}`;
}

export function wireVisitList(root: HTMLElement): void {
  root.querySelector("#retry-visits")?.addEventListener("click", () => void loadVisitList());
}
