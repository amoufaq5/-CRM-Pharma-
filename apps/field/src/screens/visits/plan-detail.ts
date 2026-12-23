import { z } from "zod";

import { state } from "../../app/state.js";
import { formatDate, formatNumber } from "../../i18n/format.js";
import { href, navigate } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { Plan, PlanProductList, seg, sendJson, Supersession, Target, type Adherence, type Fetched, type PlanDetail, type TargetAdherence } from "./api.js";
import { doctorLabel, ensureDoctorNames } from "../doctors/directory.js";
import { t, th } from "./i18n.js";
import { localDay, planCapabilities, type PlanCapabilities } from "./model.js";
import { cycleName } from "./plans.js";
import { ensureProducts, loadCycles, loadMyPlans, loadPlan, loadRoster, loadTeamPlans, visits } from "./store.js";
import { accountName, failureText, forgetTyping, linkButton, percent, planStatusLabel, productName, repName, slotView } from "./view.js";

/**
 * One call plan: who, which cycle, where it stands, what it asks for, and how far through it the
 * rep is — planned against actual, per target and in total.
 *
 * Both readers use this one screen, and what each can DO differs: the rep edits a draft, submits
 * and withdraws it, and records a visit from any target in one tap; a manager approves or sends
 * back a submitted plan. Either may supersede an approved one, which is the only way to change it.
 * `planCapabilities` decides, from the lifecycle the database enforces (0016).
 */
export function renderPlanDetail(id: string, now: number): string {
  return slotView(visits.plan.get(id), now, (plan) => renderPlan(plan, visits.adherence.get(id).data, now), "retry-plan");
}

function renderPlan(plan: PlanDetail, adherence: Adherence | null, now: number): string {
  const me = state.me?.repProfileId ?? null;
  const mine = plan.rep_profile_id === me;
  const caps = planCapabilities(plan, me);
  const head = section({
    heading: escapeHtml(cycleName(plan.cycle_id)),
    body: `<dl class="facts">
        ${mine ? "" : `<dt>${th("rep")}</dt><dd>${escapeHtml(repName(plan.rep_profile_id))}</dd>`}
        <dt>${th("status")}</dt><dd>${escapeHtml(planStatusLabel(plan.status))}</dd>
        <dt>${th("revision")}</dt><dd>${escapeHtml(formatNumber(plan.revision))}</dd>
        ${plan.submitted_at !== null ? `<dt>${th("submittedOn")}</dt><dd>${escapeHtml(formatDate(plan.submitted_at))}</dd>` : ""}
        ${plan.approved_at !== null ? `<dt>${th("approvedOn")}</dt><dd>${escapeHtml(formatDate(plan.approved_at))}</dd>` : ""}
      </dl>
      ${plan.superseded_by !== null ? actions(linkButton(href("/plans/:id", { id: plan.superseded_by }), th("openReplacement"), { secondary: true })) : ""}`,
  });
  return [head, renderSummary(adherence), renderLifecycle(plan, caps), renderTargets(plan, adherence, caps, mine, now), renderEmphasis(plan, caps.editable && mine)].join("");
}

function renderSummary(adherence: Adherence | null): string {
  if (adherence === null) return "";
  const s = adherence.summary;
  return section({
    heading: th("adherenceHeading"),
    body: `<div class="meters">
        <p class="meter"><span class="big">${escapeHtml(percent(s.coverage_pct))}</span>
          <span class="meta">${th("coverageLine", { touched: s.targets_touched, targets: s.targets })}</span></p>
        <p class="meter"><span class="big">${escapeHtml(percent(s.attainment_pct))}</span>
          <span class="meta">${th("attainmentLine", { actual: s.actual_calls, planned: s.planned_calls })}</span></p>
      </div>
      ${notice("note", th("targetsMetLine", { met: s.targets_met, targets: s.targets }))}`,
  });
}

/** Targets with their adherence, joined by target id — the plan's list is the authority on what exists. */
export function joinTargets(plan: PlanDetail, adherence: Adherence | null): readonly { target: PlanDetail["targets"][number]; adherence: TargetAdherence | null }[] {
  const byId = new Map((adherence?.targets ?? []).map((a) => [a.target_id, a]));
  return plan.targets.map((target) => ({ target, adherence: byId.get(target.id) ?? null }));
}

function renderTargets(plan: PlanDetail, adherence: Adherence | null, caps: PlanCapabilities, mine: boolean, now: number): string {
  const rows = joinTargets(plan, adherence).map(({ target, adherence: a }) => {
    const meta: string[] = [];
    meta.push(a !== null ? th("callsLine", { actual: a.actual_calls, target: target.target_calls }) : th("targetCalls", { count: target.target_calls }));
    if (a?.last_call_at != null) meta.push(th("lastCall", { date: formatDate(a.last_call_at) }));
    if (target.erp_contact_id !== null) meta.push(th("withDoctor", { doctor: doctorLabel(target.erp_contact_id) }));
    if (target.segment !== null) meta.push(th("segmentLine", { segment: target.segment }));
    if (target.notes !== null) meta.push(escapeHtml(target.notes));
    const buttons: string[] = [];
    if (caps.recordFromTargets) {
      // A target naming a doctor carries the doctor into the form, so it does not ask (ADR-0017).
      const carry = { account: target.erp_account_id, ...(target.erp_contact_id !== null ? { contact: target.erp_contact_id } : {}) };
      buttons.push(linkButton(href("/visits/new", {}, carry), th("recordVisit")));
      buttons.push(linkButton(href("/visits/new", {}, { ...carry, mode: "planned", on: localDay(now) }), th("planToday"), { secondary: true }));
    }
    if (caps.editable && mine) {
      buttons.push(button({ label: th("remove"), variant: "secondary", data: { removeTarget: target.id }, disabled: !state.online || visits.busy }));
    }
    return listItem({
      name: `${escapeHtml(accountName(target.erp_account_id))}${a?.met === true ? ` <span class="tag good">${th("met")}</span>` : ""}`,
      meta,
      ...(buttons.length > 0 ? { actions: `<span class="row-actions">${buttons.join("")}</span>` } : {}),
    });
  });
  const already = new Set(plan.targets.map((x) => x.erp_account_id));
  const candidates = state.accounts.filter((a) => !already.has(a.erp_account_id));
  const addForm =
    caps.editable && mine
      ? candidates.length === 0
        ? notice("note", th("everyAccountTargeted"))
        : `<form id="add-target">
            <div class="row">
              <label>${th("account")}
                <select name="erpAccountId">${candidates
                  .map((a) => `<option value="${escapeHtml(a.erp_account_id)}">${escapeHtml(text(a.name, a.erp_account_id))}</option>`)
                  .join("")}</select>
              </label>
              <label>${th("callsPlanned")}
                <input name="targetCalls" type="number" min="1" max="100" inputmode="numeric" value="2" />
              </label>
              <label>${th("segment")}
                <input name="segment" type="text" maxlength="32" autocomplete="off" />
              </label>
            </div>
            ${actions(button({ type: "submit", label: th("addTarget"), disabled: !state.online || visits.busy }))}
          </form>`
      : "";
  return section({
    heading: th("targetsHeading", { count: plan.targets.length }),
    body: `${rows.length === 0 ? emptyState(th("noTargets")) : list(rows)}${addForm}`,
  });
}

function renderEmphasis(plan: PlanDetail, editable: boolean): string {
  const rows = plan.products.map((p) =>
    listItem({
      name: escapeHtml(productName(p.erp_item_id)),
      ...(p.key_message !== null ? { meta: `<bdi>${escapeHtml(p.key_message)}</bdi>` } : {}),
      ...(editable
        ? { actions: button({ label: th("remove"), variant: "secondary", data: { removeProduct: p.erp_item_id }, disabled: !state.online || visits.busy }) }
        : {}),
    }),
  );
  const chosen = new Set(plan.products.map((p) => p.erp_item_id));
  const candidates = (visits.products.data ?? []).filter((p) => !chosen.has(p.erp_item_id) && (p.status === null || p.status === "active"));
  const addForm =
    editable && candidates.length > 0
      ? `<form id="add-emphasis">
          <label>${th("product")}
            <select name="erpItemId">${candidates
              .map((p) => `<option value="${escapeHtml(p.erp_item_id)}">${escapeHtml(text(p.name ?? p.sku, p.erp_item_id))}</option>`)
              .join("")}</select>
          </label>
          <label>${th("keyMessage")}
            <input name="keyMessage" type="text" maxlength="2000" autocomplete="off" />
          </label>
          ${actions(button({ type: "submit", label: th("addEmphasis"), disabled: !state.online || visits.busy }))}
        </form>`
      : "";
  return section({
    heading: th("emphasisHeading"),
    body: `${rows.length === 0 ? emptyState(th("noEmphasis")) : list(rows)}${addForm}${notice("note", th("emphasisNote"))}`,
  });
}

function renderLifecycle(plan: PlanDetail, caps: PlanCapabilities): string {
  const off = !state.online || visits.busy;
  const buttons: string[] = [];
  if (caps.submit) buttons.push(button({ label: th("submitPlan"), data: { planMove: "submit" }, disabled: off || plan.targets.length === 0 }));
  if (caps.approve) buttons.push(button({ label: th("approvePlan"), data: { planMove: "approve" }, disabled: off }));
  if (caps.sendBack) buttons.push(button({ label: th("sendBack"), variant: "secondary", data: { planMove: "return" }, disabled: off }));
  if (caps.supersede) buttons.push(button({ label: th("supersede"), variant: "secondary", data: { planMove: "supersede" }, disabled: off }));
  if (caps.withdraw) buttons.push(button({ label: th("withdrawPlan"), variant: "secondary", data: { planMove: "withdraw" }, disabled: off }));
  if (buttons.length === 0) return "";
  const note = caps.approve
    ? `<form id="plan-decision"><label>${th("approvalNote")}<input name="note" type="text" maxlength="2000" autocomplete="off" /></label></form>`
    : "";
  const hints = [
    caps.submit && plan.targets.length === 0 ? notice("note", th("submitNeedsTargets")) : "",
    caps.supersede ? notice("note", th("supersedeHint")) : "",
    !state.online ? notice("note", th("decisionsNeedNetwork")) : "",
  ].join("");
  return section({ heading: th("whatNext"), body: `${note}${actions(...buttons)}${hints}` });
}

export function wirePlanDetail(id: string, root: HTMLElement): void {
  root.querySelector("#retry-plan")?.addEventListener("click", () => void loadPlan(id));
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-plan-move]")) {
    b.addEventListener("click", () => void planMove(id, b.dataset["planMove"] ?? "", root));
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-remove-target]")) {
    b.addEventListener("click", () => void removeTarget(id, b.dataset["removeTarget"] ?? ""));
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-remove-product]")) {
    b.addEventListener("click", () => void setEmphasis(id, (cur) => cur.filter((p) => p.erpItemId !== b.dataset["removeProduct"])));
  }
  root.querySelector("#add-target")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.target as HTMLFormElement);
    const segment = String(data.get("segment") ?? "").trim();
    void addTarget(id, {
      erpAccountId: String(data.get("erpAccountId") ?? ""),
      targetCalls: Math.trunc(Number(data.get("targetCalls"))),
      ...(segment !== "" ? { segment } : {}),
    });
  });
  root.querySelector("#add-emphasis")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.target as HTMLFormElement);
    const erpItemId = String(data.get("erpItemId") ?? "");
    const keyMessage = String(data.get("keyMessage") ?? "").trim();
    void setEmphasis(id, (cur) => [...cur, { erpItemId, ...(keyMessage !== "" ? { keyMessage } : {}) }]);
  });
}

/** Every plan write: needs a network, disables the buttons while it runs, re-reads the plan. */
async function write<T>(id: string, run: () => Promise<Fetched<T>>, done: string): Promise<T | null> {
  if (!state.online) {
    say("warn", t("decisionsNeedNetwork"));
    render();
    return null;
  }
  visits.busy = true;
  render();
  const result = await run();
  visits.busy = false;
  if (!result.ok) {
    say("error", t("planRefused", { detail: failureText(result) }));
    render();
    return null;
  }
  say("good", done);
  forgetTyping();
  await loadPlan(id);
  return result.data;
}

async function planMove(id: string, move: string, root: HTMLElement): Promise<void> {
  if (move === "supersede") {
    const out = await write(id, () => sendJson("POST", `/v1/call-plans/${seg(id)}/supersede`, { copyTargets: true }, Supersession), t("supersededSaid"));
    if (out !== null) {
      void loadMyPlans();
      navigate("/plans/:id", { id: out.replacement.id });
    }
    return;
  }
  if (move !== "submit" && move !== "approve" && move !== "return" && move !== "withdraw") return;
  const note = root.querySelector<HTMLInputElement>('#plan-decision input[name="note"]')?.value.trim() ?? "";
  const body = move === "approve" && note !== "" ? { note } : {};
  const said = { submit: "submittedSaid", approve: "approvedSaid", return: "returnedSaid", withdraw: "withdrawnSaid" } as const;
  await write(id, () => sendJson("POST", `/v1/call-plans/${seg(id)}/${move}`, body, Plan), t(said[move]));
  void loadMyPlans();
  if (move === "approve" || move === "return") void loadTeamPlans();
}

async function addTarget(id: string, body: { erpAccountId: string; targetCalls: number; segment?: string }): Promise<void> {
  await write(id, () => sendJson("POST", `/v1/call-plans/${seg(id)}/targets`, body, Target), t("targetAdded"));
}

async function removeTarget(id: string, targetId: string): Promise<void> {
  if (targetId === "") return;
  await write(id, () => sendJson("DELETE", `/v1/call-plans/${seg(id)}/targets/${seg(targetId)}`, undefined, z.unknown()), t("targetRemoved"));
}

type EmphasisLine = { erpItemId: string; keyMessage?: string };

/** The emphasis is replaced whole (`PUT`), in the order given — so a change is the current list, edited. */
async function setEmphasis(id: string, edit: (current: readonly EmphasisLine[]) => readonly EmphasisLine[]): Promise<void> {
  const plan = visits.plan.get(id).data;
  if (plan === null) return;
  const current = plan.products.map((p) => ({ erpItemId: p.erp_item_id, ...(p.key_message !== null ? { keyMessage: p.key_message } : {}) }));
  await write(id, () => sendJson("PUT", `/v1/call-plans/${seg(id)}/products`, { products: edit(current) }, PlanProductList), t("emphasisSaved"));
}

export async function enterPlanDetail(id: string): Promise<void> {
  await Promise.all([
    loadPlan(id),
    visits.cycles.data === null ? loadCycles() : Promise.resolve(),
    visits.roster.data === null ? loadRoster() : Promise.resolve(),
    ensureProducts(),
  ]);
  void ensureDoctorNames((visits.plan.get(id).data?.targets ?? []).map((t) => t.erp_contact_id));
}
