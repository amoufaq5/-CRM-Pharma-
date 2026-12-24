import type { ConfigChange, ConfigProposal } from "@crm/client";

import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { refreshReference } from "../../app/sync.js";
import { formatDate } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * Changes waiting for a second signature (0062).
 *
 * ABSENT RATHER THAN EMPTY for a rep with neither grant, and for one who holds a grant with
 * nothing waiting — a section headed "waiting for a second signature" with nothing under it
 * reads as an invitation to go looking for something that is not there. The queue is short by
 * construction: two columns in the whole schema need two people.
 *
 * ONE FORM FOR THE WHOLE LIST, with a reason field per proposal: the draft keeper restores
 * every form by id, and one form per list keeps the ids few and stable.
 *
 * WHOEVER ASKED SEES SOMETHING DIFFERENT: no approve button, because the server refuses it and
 * a button that produces a 409 is a button that teaches the reader to distrust the screen.
 * They get withdraw, which is theirs alone — rejecting is somebody else saying no.
 */
export function renderPendingApprovals(): string {
  const mine = state.proposals;
  if (mine.length === 0) return "";
  // OVERDUE FIRST, and the count in the heading, because the thing a reader has to notice is
  // that something has been waiting too long — not that there is a queue. The order is the
  // server's `overdue` flag rather than a date comparison here: see `decide_by`'s comment.
  const late = mine.filter((p) => p.overdue).length;
  const ordered = [...mine].sort((a, b) => Number(b.overdue) - Number(a.overdue));
  return section({
    heading: late > 0 ? th("approvalsHeadingLate", { count: mine.length, late }) : th("approvalsHeading", { count: mine.length }),
    body: `<form id="approvals-form">${list(ordered.map(renderProposal))}</form>${notice("note", th("approvalsNote"))}`,
  });
}

/** One proposal: what it would change, who asked, why, and what this reader may do about it. */
function renderProposal(p: ConfigProposal): string {
  const mine = state.me !== null && p.proposed_by === state.me.repProfileId;
  const moved = Object.entries(p.changes)
    .map(([column, value]) => {
      // The four-eyed column is marked, because the rest of the change rides along with it
      // and an approver should be able to see which part is the reason they were asked.
      const needsTwo = p.four_eyes_columns.includes(column);
      return `${column}: ${renderConfigValue(value)}${needsTwo ? " ←" : ""}`;
    })
    .join(" · ");
  const stuck = p.eligible_deciders === 0 ? `<span class="meta">${th("stuck", { role: p.role })}</span>` : "";
  // Everybody who could decide is away (0250): said, because the reader may be one of them and
  // wonder why a proposal they "cannot" decide is in front of them — they can.
  const away = p.deciders_away === true ? `<span class="meta">${th("decidersAway")}</span>` : "";
  const drift = mine ? "" : renderDrift(p);
  // THE AGE AND THE DEADLINE, which is the half of 0063's open note that belonged on a screen
  // rather than in a log line: "an age in the queue read on a screen rather than pushed".
  // Overdue is said in words as well as sorted, because a reader scanning a list of three
  // things does not notice an order.
  const due = p.overdue
    ? `<span class="meta">${th("overdue", { date: formatDate(p.decide_by) })}</span>`
    : `<span class="meta">${th("dueBy", { date: formatDate(p.decide_by) })}</span>`;
  // `type="button"` ON EVERY ONE OF THEM, and it is load-bearing rather than tidy. These sit
  // inside `#approvals-form`, and a `<button>` in a form with no type defaults to `submit` —
  // so the first version of this navigated the page on every click and the decision never
  // left the device. The kit's `button` makes `button` the default for exactly this reason.
  const buttons = mine
    ? button({ label: th("withdraw"), variant: "secondary", data: { withdraw: p.id }, disabled: !state.online })
    : `${button({ label: th("approve"), data: { approve: p.id }, disabled: !state.online })}${button({
        label: th("reject"),
        variant: "secondary",
        data: { reject: p.id },
        disabled: !state.online,
      })}`;
  return listItem({
    name: `${escapeHtml(p.table_name)} — ${escapeHtml(moved)}`,
    meta: `${escapeHtml(p.proposed_by_name)}${mine ? th("you") : ""} · ${escapeHtml(formatDate(p.proposed_at))} · ${escapeHtml(p.proposed_reason)}`,
    extra: `${due}${stuck}${away}${drift}
    <label>${th("yourReason")}
      <input type="text" name="reason-${escapeHtml(p.id)}" maxlength="1000"
             placeholder="${escapeHtml(mine ? t("withdrawPlaceholder") : t("decidePlaceholder"))}" />
    </label>
    <span class="actions">${buttons}</span>`,
  });
}

/**
 * What moved on the proposal's row after it was made (0250, docs/ADR-0025).
 *
 * The proposal carries the whole row as asked, so approving it writes back any figure somebody
 * changed meanwhile. The approver is shown each such figure — as it was, as it is, and what
 * approving makes it — and must tick to say they saw it; the server refuses an approval that
 * does not confirm the values in force now.
 */
function renderDrift(p: ConfigProposal): string {
  const entries = Object.entries(p.drift ?? {});
  if (entries.length === 0) return "";
  const lines = entries.map(([column, d]) =>
    d.atProposal === null || d.atProposal === undefined
      ? t("driftLineUnknown", { column, now: renderConfigValue(d.now), proposed: renderConfigValue(d.proposed) })
      : t("driftLine", {
          column,
          atProposal: renderConfigValue(d.atProposal),
          now: renderConfigValue(d.now),
          proposed: renderConfigValue(d.proposed),
        }),
  );
  return `<span class="meta warn">${th("driftHeading")}</span>
    <ul class="drift">${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
    <label><input type="checkbox" name="confirm-drift-${escapeHtml(p.id)}" /> ${th("driftConfirm")}</label>`;
}

/**
 * Who changed this tenant's settings, and why (0061).
 *
 * ADMINISTRATOR ONLY, and absent rather than empty for everyone else: a section headed
 * "configuration history" with nothing under it reads as "nobody has ever changed anything",
 * which is a claim this device has not been told and has no way to check.
 *
 * GENERIC ON PURPOSE, and this is where 0061's jsonb pays for itself and also shows its cost.
 * It renders whichever tables are under attribution, so it can only say "`retain_read_days`:
 * 30 → 7" — the column name as the database spells it. That is honest for an administrator
 * reading their own settings and it is NOT what you would put in front of a rep. Column names
 * are therefore NOT translated: they are the database's words, and an administrator
 * cross-referencing a support ticket needs them verbatim.
 *
 * Both values are read THROUGH `changed_columns` rather than by walking the documents: the
 * records carry the whole row before and after, and a client that iterated them would print
 * every column the table has, including the dozen nobody touched.
 */
export function renderConfigHistory(): string {
  if (!state.roles.includes("administrator")) return "";
  if (state.configChanges.length === 0) {
    return section({ heading: th("historyHeading"), body: notice("note", th("historyEmpty")) });
  }
  return section({
    heading: th("historyHeading"),
    body: `${list(state.configChanges.map(renderConfigChange))}${notice("note", th("historyNote"))}`,
  });
}

/** One record: what moved, from what to what, by whom, and why. */
function renderConfigChange(change: ConfigChange): string {
  const moved = change.changed_columns
    .map((column) => {
      const after = renderConfigValue(change.after[column]);
      // A creation has no `before`, which `action` also says. Printing "null → 6200" there
      // would invent a previous value for a row that had none.
      if (change.before === null || change.before === undefined) return `${column}: ${after}`;
      return `${column}: ${renderConfigValue(change.before[column])} → ${after}`;
    })
    .join(" · ");
  const key = Object.entries(change.row_key)
    // The tenant is every row's key here and saying so on every line tells an administrator
    // nothing they do not already know about the tenant they are signed into.
    .filter(([column]) => column !== "tenant_id")
    .map(([column, value]) => `${column} ${renderConfigValue(value)}`)
    .join(", ");
  const subject = key === "" ? change.table_name : `${change.table_name} (${key})`;
  return listItem({
    name: escapeHtml(subject),
    meta: [
      escapeHtml(moved),
      `${escapeHtml(change.changed_by_name)} · ${escapeHtml(formatDate(change.changed_at))} · ${escapeHtml(change.reason)}`,
    ],
  });
}

/**
 * One jsonb value, as a person reads it.
 *
 * `JSON.stringify` for anything that is not a string, number or boolean, because the
 * alternative is `[object Object]` on screen. `null` is printed as a word rather than as a
 * blank: in a before/after pair a blank would read as "and then nothing", when the fact being
 * recorded is that the column held no value. Plain text — escape it.
 */
function renderConfigValue(value: unknown): string {
  if (value === null || value === undefined) return t("valueNone");
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function wireApprovals(root: HTMLElement): void {
  // The three decisions on a change that takes two people (0062). One listener shape per
  // verb rather than one with a parameter, because the verbs are not interchangeable:
  // approving WRITES the change, rejecting is somebody else saying no, and withdrawing is
  // only ever the proposer's.
  for (const [attribute, decision] of [
    ["data-approve", "approve"],
    ["data-reject", "reject"],
    ["data-withdraw", "withdraw"],
  ] as const) {
    for (const b of root.querySelectorAll<HTMLButtonElement>(`button[${attribute}]`)) {
      b.addEventListener("click", () => {
        const id = b.dataset[decision];
        if (id !== undefined) void decideProposal(id, decision);
      });
    }
  }
}

/**
 * Approve, reject or withdraw a change that takes two people (0062).
 *
 * THE REASON IS READ OFF THE SCREEN, from the field belonging to this proposal, because the
 * list is one form with one input per row. Refused at the keyboard when it is too short, with
 * the typed value still there, which is the rule every attributed write in this app follows.
 *
 * SENT, NOT QUEUED. The reasoning is on `decideProposal` in the transport, and the sharper
 * half of it is this: a queued approval could surface hours later and apply a change the
 * proposal's author had withdrawn in the meantime.
 *
 * Re-read afterwards rather than patched from the reply. An approval APPLIES the change, so
 * the policy, its history, the configuration log and the queue all moved — and a device that
 * patched four pieces of state from one response would be assembling the record rather than
 * reading it.
 */
async function decideProposal(id: string, decision: "approve" | "reject" | "withdraw"): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const field = document.querySelector(`[name="reason-${CSS.escape(id)}"]`);
  const reason = field instanceof HTMLInputElement ? field.value.trim() : "";
  if (reason.length < 10) {
    captureFormDraft();
    say("error", t("sayWhy"));
    render();
    return;
  }

  // An approval of a proposal whose row moved since (0250) confirms the values in force it showed.
  let confirmChangedSince: Record<string, unknown> | undefined;
  const drift = state.proposals.find((p) => p.id === id)?.drift ?? {};
  if (decision === "approve" && Object.keys(drift).length > 0) {
    const box = document.querySelector(`[name="confirm-drift-${CSS.escape(id)}"]`);
    if (!(box instanceof HTMLInputElement) || !box.checked) {
      captureFormDraft();
      say("error", t("sayDrift"));
      render();
      return;
    }
    confirmChangedSince = Object.fromEntries(Object.entries(drift).map(([column, d]) => [column, d.now]));
  }

  const result = await transport.decideProposal(id, decision, {
    reason,
    ...(confirmChangedSince === undefined ? {} : { confirmChangedSince }),
  });
  if (result.kind !== "ok") {
    captureFormDraft();
    say(
      result.kind === "network" ? "warn" : "error",
      result.kind === "network" ? t("noNetworkDecide") : t("serverSaid", { detail: result.detail ?? String(result.status) }),
    );
    render();
    return;
  }

  clearFormDraft();
  say("good", t(decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "withdrawn"));
  render();
  await refreshReference();
  render();
}
