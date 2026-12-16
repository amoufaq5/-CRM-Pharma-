import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { href, navigate } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { Plan, sendJson, type Cycle } from "./api.js";
import { t, th } from "./i18n.js";
import { isLivePlan } from "./model.js";
import { currentCycle, loadCycles, loadMyPlans, loadRoster, loadTeamPlans, managerNow, visits } from "./store.js";
import { cycleStatusLabel, failureText, linkButton, planStatusLabel, slotView } from "./view.js";

/**
 * Call planning, from the rep's side: the cycles, their plan for each, and — for a manager —
 * the way into the team's.
 *
 * A cycle with no live plan offers to create one, and nothing else: targets, products and the
 * submission are all on the plan's own screen, because that is where they can be seen together.
 */
export function cycleLabel(c: Pick<Cycle, "code" | "name">): string {
  return c.name !== "" && c.name !== c.code ? `${c.code} — ${c.name}` : c.code;
}

function cycleById(id: string): Cycle | undefined {
  return (visits.cycles.data ?? []).find((c) => c.id === id);
}

export function cycleName(id: string): string {
  const c = cycleById(id);
  return c !== undefined ? cycleLabel(c) : id.slice(0, 8);
}

export function renderPlans(now: number): string {
  const current = currentCycle(now);
  const mine = (visits.myPlans.data ?? []).filter((p) => p.rep_profile_id === state.me?.repProfileId);
  const liveFor = (cycleId: string) => mine.find((p) => p.cycle_id === cycleId && isLivePlan(p.status));

  const cycles = slotView(
    visits.cycles,
    now,
    (rows) => {
      const open = rows.filter((c) => c.status !== "closed");
      if (open.length === 0) return emptyState(th("noCycles"));
      return list(
        open.map((c) => {
          const plan = liveFor(c.id);
          const isCurrent = current?.id === c.id;
          return listItem({
            // The tag goes on the meta line: a list item's name is one ellipsised line, which
            // clipped "current" to "cu…" at 390px.
            name: escapeHtml(cycleLabel(c)),
            meta: [
              `${isCurrent ? `<span class="tag">${th("currentCycle")}</span> ` : ""}${escapeHtml(formatDate(c.starts_on))} – ${escapeHtml(formatDate(c.ends_on))} · ${escapeHtml(cycleStatusLabel(c.status))}`,
              plan !== undefined ? th("yourPlanIs", { status: planStatusLabel(plan.status) }) : th("noPlanYet"),
            ],
            actions:
              plan !== undefined
                ? linkButton(href("/plans/:id", { id: plan.id }), th("openPlan"))
                : button({ label: th("createPlan"), data: { createPlan: c.id }, disabled: !state.online || visits.busy }),
          });
        }),
      );
    },
    "retry-cycles",
  );

  const history = slotView(
    visits.myPlans,
    now,
    (rows) => {
      const all = rows.filter((p) => p.rep_profile_id === state.me?.repProfileId);
      return all.length === 0
        ? emptyState(th("noPlans"))
        : list(
            all.map((p) =>
              listItem({
                name: `<a class="item-link" href="${href("/plans/:id", { id: p.id })}">${escapeHtml(cycleName(p.cycle_id))}</a>`,
                meta: th("planMeta", { status: planStatusLabel(p.status), revision: p.revision }),
              }),
            ),
          );
    },
    "retry-plans",
  );

  return [
    section({ heading: th("cyclesHeading"), body: `${cycles}${state.online ? "" : notice("note", th("createNeedsNetwork"))}` }),
    section({ heading: th("myPlansHeading"), body: history }),
    renderTeamLinks(),
  ].join("");
}

/** The way into the team screens, and only for somebody who manages anyone. */
export function renderTeamLinks(): string {
  if (!managerNow()) return "";
  const waiting = visits.teamPlanFilter === "submitted" ? (visits.teamPlans.data?.length ?? null) : null;
  return section({
    heading: th("teamHeading"),
    body: `${actions(
      linkButton(href("/team/plans"), waiting !== null && waiting > 0 ? th("approvalQueueCount", { count: waiting }) : th("approvalQueue")),
      linkButton(href("/team/adherence"), th("teamAdherence"), { secondary: true }),
    )}`,
  });
}

export function wirePlans(root: HTMLElement): void {
  root.querySelector("#retry-cycles")?.addEventListener("click", () => void loadCycles());
  root.querySelector("#retry-plans")?.addEventListener("click", () => void loadMyPlans());
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-create-plan]")) {
    b.addEventListener("click", () => void createPlan(b.dataset["createPlan"] ?? ""));
  }
}

async function createPlan(cycleId: string): Promise<void> {
  if (cycleId === "" || visits.busy) return;
  if (!state.online) {
    say("warn", t("createNeedsNetwork"));
    render();
    return;
  }
  visits.busy = true;
  render();
  const result = await sendJson("POST", "/v1/call-plans", { cycleId }, Plan);
  visits.busy = false;
  if (result.ok) {
    say("good", t("planCreated"));
    void loadMyPlans();
    navigate("/plans/:id", { id: result.data.id });
  } else {
    say("error", t("couldNotCreatePlan", { detail: failureText(result) }));
  }
  render();
}

export async function enterPlans(): Promise<void> {
  await Promise.all([loadCycles(), loadMyPlans(), loadRoster()]);
  if (managerNow()) {
    visits.teamPlanFilter = "submitted";
    await loadTeamPlans();
  }
}
