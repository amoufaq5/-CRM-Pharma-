import { PolicyBody } from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { refreshReference } from "../../app/sync.js";
import { ago, formatDate } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { clearMessage, say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * The rule this rep is held to, and who decided it.
 *
 * READ-ONLY FOR ALMOST EVERYONE, and that is the point rather than a limitation. The grace
 * period and the promo auto-write-off switch are the SOP parameters every rep in the tenant
 * is measured against; `GET /v1/samples/disposal-policy` is open to all of them for exactly
 * that reason, and the write needs the `compliance` grant. So this section shows the policy
 * to anybody and the form to the two or three people who may change it.
 *
 * THE PROVENANCE IS NOT DECORATION. "Thirty days" is not an answer to "what am I held to"
 * without who set it, when, and why — and before 0059 there was nothing to show, because the
 * write was an `UPDATE … SET grace_days = 7` that moved a timestamp. "Nobody has changed
 * this" is printed as itself rather than as a blank: a device that said "set by —" would
 * imply somebody had.
 */
export function renderPolicy(now: number): string {
  const policy = state.policy;
  if (policy === null) {
    // Said rather than guessed. A device that printed the shipped default before it had
    // asked would be stating a tenant-wide rule it has never been told.
    return section({ heading: th("policyHeading"), body: notice("note", th("policyNotTold")) });
  }
  const mayChange = state.roles.includes("compliance");
  const provenance =
    policy.changed_by_name === null || policy.changed_by_name === undefined
      ? notice("note", th("nobodyChanged"))
      : notice(
          "note",
          `${th("setBy", { name: policy.changed_by_name, date: formatDate(String(policy.changed_at ?? "").slice(0, 10)) })}${
            policy.reason === null || policy.reason === undefined ? "" : th("setByReason", { reason: policy.reason })
          }`,
        );
  return section({
    heading: th("policyHeading"),
    body: `${list([
      listItem({ name: th("graceDays", { count: policy.grace_days }), meta: th("graceMeta") }),
      listItem({
        name: policy.auto_writeoff_promo ? th("promoIs") : th("promoIsNot"),
        meta: policy.auto_writeoff_promo ? th("promoOnMeta") : th("promoOffMeta"),
      }),
    ])}${provenance}${notice("note", th("cached", { ago: ago(state.cachedAt, now) }))}${renderPolicyHistory()}${
      mayChange
        ? `${actions(button({ id: "edit-policy", label: th("changeIt"), disabled: !state.online }))}${
            state.online ? "" : notice("note", th("changeNeedsNetwork"))
          }`
        : ""
    }`,
  });
}

/** The last few changes, which is how a rep knows what they were held to in March. */
function renderPolicyHistory(): string {
  if (state.policyChanges.length === 0) return "";
  return `<details>
    <summary>${th("historySummary", { count: state.policyChanges.length })}</summary>
    ${list(
      state.policyChanges.map((c) => {
        const parts: string[] = [];
        if (c.grace_days_from !== c.grace_days_to) parts.push(t("historyGrace", { from: c.grace_days_from, to: c.grace_days_to }));
        if (c.auto_writeoff_promo_from !== c.auto_writeoff_promo_to) {
          parts.push(c.auto_writeoff_promo_to ? t("historyPromoOn") : t("historyPromoOff"));
        }
        return listItem({
          name: escapeHtml(parts.join(t("historyJoin"))),
          meta: `${escapeHtml(c.changed_by_name)} · ${escapeHtml(formatDate(c.changed_at.slice(0, 10)))} · ${escapeHtml(c.reason)}`,
        });
      }),
    )}
  </details>`;
}

/**
 * Change the policy — which means stating why.
 *
 * THE REASON FIELD IS THE INCREMENT. The role model (0023) answered who may change these
 * parameters and left the record of what happened where it found it: an UPDATE that moved
 * `updated_at`. So the form cannot be submitted without a reason, the server refuses one
 * shorter than ten characters, and the change lands as a row in an append-only log that the
 * policy itself is a projection of.
 *
 * Both fields are pre-filled with what is in force, so a change to one knob does not silently
 * restate the other — and the form shows the current values rather than empty boxes, because
 * "what is it now" is the first thing somebody about to change it needs.
 */
export function renderPolicyForm(): string {
  const policy = state.policy;
  if (policy === null) return "";
  return section({
    heading: th("policyFormHeading"),
    body: `${notice("note", th("policyFormIntro"))}
    <form id="policy-form">
      <label>${th("graceLabel")}
        <input name="graceDays" type="text" inputmode="numeric" autocomplete="off" value="${policy.grace_days}" dir="ltr" />
      </label>
      <label>${th("promoLabel")}
        <select name="autoWriteoffPromo">
          <option value="no" ${policy.auto_writeoff_promo ? "" : "selected"}>${th("promoNo")}</option>
          <option value="yes" ${policy.auto_writeoff_promo ? "selected" : ""}>${th("promoYes")}</option>
        </select>
      </label>
      <label>${th("whyRequired")}
        <input name="reason" type="text" maxlength="1000" autocomplete="off" placeholder="${escapeHtml(t("whyPlaceholder"))}" />
      </label>
      ${actions(
        button({ id: "save-policy", type: "submit", label: th("recordChange") }),
        button({ id: "cancel-policy", label: th("cancel"), variant: "secondary" }),
      )}
      ${notice("note", th("policyFormNote"))}
    </form>`,
  });
}

export function wirePolicy(root: HTMLElement): void {
  root.querySelector("#edit-policy")?.addEventListener("click", () => void openPolicyForm());
  root.querySelector("#cancel-policy")?.addEventListener("click", () => {
    clearFormDraft();
    state.editingPolicy = false;
    render();
  });
  root.querySelector("#policy-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void savePolicy(event.target as HTMLFormElement);
  });
}

/**
 * Open the policy form on the LIVE values, not on the cached ones.
 *
 * The read happens before the form exists, deliberately. Refreshing after it was open would
 * re-render it, and `restoreFormDraft` would put the pre-filled stale values straight back
 * over the fresh ones — the draft cannot tell a value the rep typed from one the renderer
 * supplied. So the order is: read, then render the form, then let the rep type.
 *
 * It matters because the officer is deciding from what the screen says. A device showing
 * thirty days while a colleague moved it to seven an hour ago would have them reason about a
 * rule that is no longer in force. The record itself is safe either way — the server applies
 * the value it is given and stamps the real previous one — but the decision would not be.
 */
async function openPolicyForm(): Promise<void> {
  clearMessage();
  // STRICTLY BEFORE the form exists. Opening it optimistically and refreshing behind it was
  // the first version of this function and it is wrong in a way the rest of this app has a
  // name for: the refresh re-renders, and an officer who started typing in the beat before
  // it landed would have had their input discarded — the exact defect `formDraft` exists to
  // prevent, reintroduced by the thing meant to make the form accurate. The cost is a beat
  // where the button has been pressed and nothing has appeared; the button is only enabled
  // with a network, so it is a beat and not a wait.
  await refreshReference();
  clearFormDraft();
  state.editingPolicy = true;
  render();
}

/**
 * Change the tenant's disposal SOP parameters.
 *
 * SENT, NOT QUEUED, and the reasoning is on `putDisposalPolicy`: this is a decision about a
 * tenant-wide rule taken at a desk, not a record of something that happened in a car park. A
 * queued one would take effect whenever a phone next found signal and would overwrite a
 * colleague's in the meantime.
 *
 * THE DEVICE SENDS ONLY WHAT MOVED. Both inputs are pre-filled with what is in force, so
 * submitting the form unchanged would otherwise restate both values — and the server, quite
 * rightly, refuses a change that changes nothing. Comparing against the policy on screen
 * means the rep gets "nothing has changed" from their own device instead of a 409.
 */
async function savePolicy(form: HTMLFormElement): Promise<void> {
  const current = state.policy;
  const { transport, store } = runtime;
  if (transport === null || store === null || current === null) return;

  const data = new FormData(form);
  const graceRaw = String(data.get("graceDays") ?? "").trim();
  const promo = String(data.get("autoWriteoffPromo") ?? "") === "yes";
  const reason = String(data.get("reason") ?? "").trim();

  // Parsed here rather than left to the server, because `Number("")` is 0 and a blank box
  // must not read as same-day disposal.
  if (!/^\d{1,3}$/.test(graceRaw)) {
    say("error", t("graceInvalid"));
    render();
    return;
  }
  const graceDays = Number(graceRaw);

  const body: Record<string, unknown> = { reason };
  if (graceDays !== current.grace_days) body["graceDays"] = graceDays;
  if (promo !== current.auto_writeoff_promo) body["autoWriteoffPromo"] = promo;
  if (body["graceDays"] === undefined && body["autoWriteoffPromo"] === undefined) {
    say("warn", t("nothingChanged"));
    render();
    return;
  }

  const parsed = PolicyBody.safeParse(body);
  if (!parsed.success) {
    say(
      "error",
      reason.length < 10
        ? t("sayWhyPolicy")
        : t("cannotSavePolicy", { issues: parsed.error.issues.map((i) => i.message).join("; ") }),
    );
    render();
    return;
  }

  const result = await transport.putDisposalPolicy(parsed.data);
  if (result.kind !== "ok") {
    say(
      result.kind === "network" ? "warn" : "error",
      result.kind === "network" ? t("noNetworkPolicy") : t("serverSaid", { detail: result.detail ?? String(result.status) }),
    );
    render();
    return;
  }

  state.editingPolicy = false;
  clearFormDraft();
  // 202 MEANS IT HAS NOT HAPPENED YET, and saying "recorded" here would be the screen's one
  // piece of evidence disagreeing with the database. Arming the promotional write-off takes a
  // second compliance officer; everything else on this form is applied as it always was.
  if (result.status === 202) say("warn", t("askedFor"));
  else say("good", t("recorded"));
  render();
  // Re-read rather than patch the state from the reply: the provenance and the history come
  // from the server, and a device that assembled them locally would be inventing the one
  // thing this record exists to be.
  await refreshReference();
}
