import type { ExpenseClaim, ExpenseQueueClaim } from "@crm/client";

import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { list, listItem, notice, section } from "../../ui/components.js";
import { th } from "./i18n.js";
import { expenses, loadQueue, loadTeam, type ExpensesState } from "./state.js";
import { categoryName, dayText, empty, money, stateBadge, whileLoading } from "./view.js";

/**
 * The claims of the reps this person supervises — the manager's queue.
 *
 * Filtered by what the manager has to DO: approve the submitted ones, send the approved ones to
 * Finance, follow the ones with Finance. Scoped on the server to the people they supervise, so a
 * rep who opens it sees an empty list rather than anybody else's spend.
 */
const FILTERS: readonly { readonly value: ExpensesState["teamFilter"]; readonly key: Parameters<typeof th>[0] }[] = [
  { value: "submitted", key: "filterSubmitted" },
  { value: "approved", key: "filterApproved" },
  { value: "posted", key: "filterPosted" },
  { value: "all", key: "filterAll" },
];

export function renderTeam(): string {
  const tabs = `<div class="actions" role="group">${FILTERS.map(
    (f) =>
      `<button type="button" class="${f.value === expenses.teamFilter ? "" : "secondary"}" data-team-filter="${f.value}" aria-pressed="${f.value === expenses.teamFilter}">${th(f.key)}</button>`,
  ).join("")}</div>`;
  const queue = section({
    heading: th("queueHeading"),
    id: "expense-queue",
    body: `${whileLoading(
      expenses.queue,
      (claims) => (claims.length === 0 ? empty(th("queueEmpty")) : list(claims.map(queueRow))),
      "queue-retry",
    )}${notice("note", th("queueNote"))}`,
  });
  return queue + section({
    heading: th("teamHeading"),
    body: `${tabs}${whileLoading(
      expenses.team,
      (claims) => (claims.length === 0 ? empty(th("teamEmpty")) : list(claims.map(teamRow))),
      "team-retry",
    )}${notice("note", th("teamNote"))}`,
  });
}

function teamRow(c: ExpenseClaim): string {
  return listItem({
    name: `<a href="${href("/expenses/:id", { id: c.id })}">${money(c.amount, c.currency)}</a>`,
    meta: [
      th("byRep", { rep: c.rep_display_name ?? "", category: categoryName(c.crm_category), date: dayText(c.incurred_on) }),
      stateBadge(c.state),
      ...(c.hcp_name !== null ? [th("forHcp", { name: c.hcp_name })] : []),
    ],
  });
}

/** A claim this person can decide now, and in what standing (0280). */
function queueRow(c: ExpenseQueueClaim): string {
  return listItem({
    name: `<a href="${href("/expenses/:id", { id: c.id })}">${money(c.amount, c.currency)}</a>`,
    meta: [
      th("byRep", { rep: c.rep_display_name ?? "", category: categoryName(c.crm_category), date: dayText(c.incurred_on) }),
      ...(c.queue_standing === "delegate" ? [th("queueDelegate", { name: c.queue_on_behalf_of_name ?? "" })] : []),
      ...(c.queue_away ? [th("queueAway")] : []),
      ...(c.hcp_name !== null ? [th("forHcp", { name: c.hcp_name })] : []),
    ],
  });
}

export function wireTeam(root: HTMLElement): void {
  root.querySelector("#queue-retry")?.addEventListener("click", () => void loadQueue().then(render));
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-team-filter]")) {
    b.addEventListener("click", () => {
      expenses.teamFilter = (b.dataset["teamFilter"] ?? "submitted") as ExpensesState["teamFilter"];
      expenses.team = { status: "loading" };
      render();
      void loadTeam().then(render);
    });
  }
  root.querySelector("#team-retry")?.addEventListener("click", () => void loadTeam().then(render));
}
