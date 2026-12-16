import { authorId } from "../../app/names.js";
import { state } from "../../app/state.js";
import { ago, formatDate } from "../../i18n/format.js";
import { href } from "../../router.js";
import { actions, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { t, th } from "./i18n.js";
import { localDay, mergeVisits, queuedVisits, remainingTargets, todayDigest } from "./model.js";
import { currentCycle, managerNow, myLivePlanFor, visits } from "./store.js";
import { accountName, linkButton, visitRow } from "./view.js";

/**
 * The rep's day, at the top of the home screen: what is planned, how much of it is done, what to
 * do next — each one tap from being recorded — and what the cycle still asks for.
 *
 * Built from the server's open visits and today's completed ones, with this device's outbox laid
 * over them, so a call recorded in a basement counts as done the moment it is saved (and says it
 * is waiting to sync). Every read behind it is cached on the device, so with no signal the block
 * still shows the day as it was last seen, and says how old that is.
 */
export const TODAY_TARGET_LIMIT = 3;

export function renderToday(now: number): string {
  if (state.me === null) return "";
  const today = localDay(now);
  const haveData = visits.open.data !== null || visits.doneToday.data !== null;
  const queued = queuedVisits(state.outbox, authorId());
  if (!haveData && queued.length === 0) {
    const waiting = visits.open.loading || visits.doneToday.loading;
    return section({
      id: "today",
      heading: th("todayHeading", { date: formatDate(today) }),
      body: notice("note", waiting ? th("todayLoading") : state.online ? th("todayNotLoaded") : th("todayOffline")),
    });
  }
  const all = mergeVisits([...(visits.open.data ?? []), ...(visits.doneToday.data ?? [])], queued);
  const digest = todayDigest(all, today);

  const lines: string[] = [];
  lines.push(
    digest.planned > 0
      ? th("plannedDone", { done: digest.plannedDone, count: digest.planned })
      : th("nothingPlanned"),
  );
  if (digest.unplannedDone > 0) lines.push(th("unplannedDone", { count: digest.unplannedDone }));
  if (digest.waitingToSync > 0) lines.push(th("waitingToSync", { count: digest.waitingToSync }));
  const meter =
    digest.planned > 0
      ? `<progress class="today-progress" max="${digest.planned}" value="${digest.plannedDone}" aria-label="${escapeHtml(t("plannedDone", { done: digest.plannedDone, count: digest.planned }))}"></progress>`
      : "";
  const stale = visits.open.failure !== null && visits.open.at !== null ? notice("note", th("todayStale", { ago: ago(visits.open.at, now) })) : "";

  const toDo =
    digest.toDo.length === 0
      ? ""
      : list(
          digest.toDo.map((v) =>
            visitRow(v, {
              actions: v.queued
                ? ""
                : linkButton(href("/visits/new", {}, { visit: v.id }), v.status === "in_progress" ? th("finishVisit") : th("recordNow")),
            }),
          ),
        );

  return [
    section({
      id: "today",
      heading: th("todayHeading", { date: formatDate(today) }),
      body: `${meter}${lines.map((l) => `<p class="today-line">${l}</p>`).join("")}${stale}${toDo}${actions(
        linkButton(href("/visits/new"), th("recordAVisit")),
        linkButton(href("/visits"), th("allVisits"), { secondary: true }),
      )}`,
    }),
    renderCycleTargets(now),
    renderApprovals(),
  ].join("");
}

/** What the cycle still asks for — the furthest behind first, each one tap from a visit. */
function renderCycleTargets(now: number): string {
  const cycle = currentCycle(now);
  if (cycle === null) return "";
  const plan = myLivePlanFor(cycle.id);
  if (plan === null) {
    return section({
      id: "today-plan",
      heading: th("cycleHeading", { cycle: cycle.code }),
      body: `${notice("note", th("noPlanThisCycle"))}${actions(linkButton(href("/plans"), th("planThisCycle"), { secondary: true }))}`,
    });
  }
  const adherence = visits.adherence.get(plan.id).data;
  if (adherence === null) return "";
  const left = remainingTargets(adherence.targets);
  const shown = left.slice(0, TODAY_TARGET_LIMIT);
  const summary = th("cycleProgress", { actual: adherence.summary.actual_calls, planned: adherence.summary.planned_calls });
  return section({
    id: "today-plan",
    heading: th("cycleHeading", { cycle: cycle.code }),
    body: `<p class="today-line">${summary}</p>${
      shown.length === 0
        ? notice("good", th("allTargetsMet"))
        : list(
            shown.map((target) =>
              listItem({
                name: escapeHtml(accountName(target.erp_account_id)),
                meta: th("callsLine", { actual: target.actual_calls, target: target.target_calls }),
                actions: linkButton(href("/visits/new", {}, { account: target.erp_account_id }), th("recordVisit")),
              }),
            ),
          )
    }${actions(linkButton(href("/plans/:id", { id: plan.id }), left.length > shown.length ? th("moreTargets", { count: left.length - shown.length }) : th("openPlan"), { secondary: true }))}`,
  });
}

/** A manager's one line: plans waiting for them. Absent for anybody who manages nobody. */
function renderApprovals(): string {
  if (!managerNow() || visits.teamPlanFilter !== "submitted") return "";
  const waiting = visits.teamPlans.data?.length ?? 0;
  if (waiting === 0) return "";
  return section({
    id: "today-team",
    heading: th("teamHeading"),
    body: actions(linkButton(href("/team/plans"), th("approvalQueueCount", { count: waiting }))),
  });
}
