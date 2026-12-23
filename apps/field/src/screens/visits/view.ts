import { doctorLabel } from "../doctors/directory.js";
import { clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { ago, formatDate, formatDateTime, formatDecimal } from "../../i18n/format.js";
import { href } from "../../router.js";
import { errorState, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
import { visits, type Failure, type Slot } from "./store.js";
import { t, th } from "./i18n.js";
import type { ViewVisit } from "./model.js";

/**
 * The pieces every screen in this area draws the same way: a slot's four states, a visit row,
 * and the names a rep recognises in place of ids.
 */

/** An account id as its name, from the device's account list, or the id when it is not there. */
export function accountName(id: string): string {
  return text(state.accounts.find((a) => a.erp_account_id === id)?.name, id);
}

/** A product id as its name (or SKU), from the catalogue, or the id. */
export function productName(id: string): string {
  const p = (visits.products.data ?? []).find((x) => x.erp_item_id === id);
  return text(p?.name ?? p?.sku, id);
}

/** A rep id as a name, from the team roster, or a short id. */
export function repName(id: string): string {
  if (state.me?.repProfileId === id) return state.me.displayName;
  return (visits.roster.data ?? []).find((m) => m.rep_profile_id === id)?.display_name ?? id.slice(0, 8);
}

const STATUS_KEYS = {
  planned: "statusPlanned",
  in_progress: "statusInProgress",
  completed: "statusCompleted",
  cancelled: "statusCancelled",
  missed: "statusMissed",
} as const;

export function visitStatusLabel(status: string): string {
  const key = STATUS_KEYS[status as keyof typeof STATUS_KEYS];
  return key !== undefined ? t(key) : status;
}

const TYPE_KEYS = {
  detailing: "typeDetailing",
  follow_up: "typeFollowUp",
  sample_drop: "typeSampleDrop",
  training: "typeTraining",
  cycle_meeting: "typeCycleMeeting",
  other: "typeOther",
} as const;

export function visitTypeLabel(type: string): string {
  const key = TYPE_KEYS[type as keyof typeof TYPE_KEYS];
  return key !== undefined ? t(key) : type;
}

export const VISIT_TYPE_VALUES = Object.keys(TYPE_KEYS) as (keyof typeof TYPE_KEYS)[];

const OUTCOME_KEYS = {
  successful: "outcomeSuccessful",
  no_access: "outcomeNoAccess",
  rescheduled: "outcomeRescheduled",
  declined: "outcomeDeclined",
} as const;

export function outcomeLabel(outcome: string): string {
  const key = OUTCOME_KEYS[outcome as keyof typeof OUTCOME_KEYS];
  return key !== undefined ? t(key) : outcome;
}

export const OUTCOME_VALUES = Object.keys(OUTCOME_KEYS) as (keyof typeof OUTCOME_KEYS)[];

const REACTION_KEYS = {
  positive: "reactionPositive",
  neutral: "reactionNeutral",
  negative: "reactionNegative",
  not_discussed: "reactionNotDiscussed",
} as const;

export function reactionLabel(reaction: string): string {
  const key = REACTION_KEYS[reaction as keyof typeof REACTION_KEYS];
  return key !== undefined ? t(key) : reaction;
}

export const REACTION_VALUES = Object.keys(REACTION_KEYS) as (keyof typeof REACTION_KEYS)[];

const PLAN_STATUS_KEYS = {
  draft: "planDraft",
  submitted: "planSubmitted",
  approved: "planApproved",
  superseded: "planSuperseded",
  withdrawn: "planWithdrawn",
} as const;

export function planStatusLabel(status: string): string {
  const key = PLAN_STATUS_KEYS[status as keyof typeof PLAN_STATUS_KEYS];
  return key !== undefined ? t(key) : status;
}

const CYCLE_STATUS_KEYS = { planning: "cyclePlanning", active: "cycleActive", closed: "cycleClosed" } as const;

export function cycleStatusLabel(status: string): string {
  const key = CYCLE_STATUS_KEYS[status as keyof typeof CYCLE_STATUS_KEYS];
  return key !== undefined ? t(key) : status;
}

/** "When" for a visit: when it happened, else the day it is planned for, else nothing known. */
export function visitWhen(v: ViewVisit): string {
  if (v.occurredAt !== null) return formatDateTime(v.occurredAt);
  if (v.plannedFor !== null) return t("plannedFor", { date: formatDate(v.plannedFor) });
  return t("noDate");
}

/** One visit in a list: the account, then status · type · when, linking to its own screen. */
export function visitRow(v: ViewVisit, opts: { readonly actions?: string; readonly link?: boolean } = {}): string {
  const meta = [`${escapeHtml(visitStatusLabel(v.status))} · ${escapeHtml(visitTypeLabel(v.type))} · ${escapeHtml(visitWhen(v))}`];
  if (v.outcome !== null) meta.push(escapeHtml(outcomeLabel(v.outcome)));
  if (v.queued) meta.push(v.queuedReason !== null ? th("queuedWithReason", { reason: v.queuedReason }) : th("queued"));
  // The doctor by name from the contact mirror (docs/ADR-0017); a screen listing visits asks
  // `ensureDoctorNames` for the ids it shows, and until the answer arrives the id stands in.
  if (v.contactId !== null) meta.unshift(th("withDoctor", { doctor: doctorLabel(v.contactId) }));
  const name = escapeHtml(accountName(v.accountId));
  return listItem({
    name: opts.link === false ? name : `<a class="item-link" href="${href("/visits/:id", { id: v.id })}">${name}</a>`,
    meta,
    ...(v.queued && v.queuedReason !== null ? { metaTone: "error" as const } : {}),
    ...(opts.actions !== undefined ? { actions: opts.actions } : {}),
  });
}

/**
 * A slot, in whichever of its states it is in.
 *
 * With data, the data — plus a line saying how old it is when the latest read failed, because
 * "this is what the device had" and "this is live" must never look the same. Without data:
 * loading, offline, or the server's own refusal with a retry button.
 */
export function slotView<T>(slot: Slot<T>, now: number, body: (data: T) => string, retryId?: string): string {
  if (slot.data !== null) {
    const stale = slot.failure !== null ? staleNote(slot.failure, slot.at, now) : "";
    return `${stale}${body(slot.data)}`;
  }
  if (slot.loading || slot.failure === null) return loadingState();
  if (slot.failure.kind === "offline") return offlineState();
  return errorState(failureText(slot.failure), retryId);
}

export function staleNote(failure: Failure, at: number | null, now: number): string {
  return notice(
    failure.kind === "offline" ? "note" : "warn",
    failure.kind === "offline"
      ? th("staleOffline", { ago: ago(at, now) })
      : th("staleRefused", { ago: ago(at, now), detail: failureText(failure) }),
  );
}

/** A failed read or write as one sentence: the server's own words, or why there are none. */
export function failureText(failure: Failure): string {
  if (failure.kind === "offline") return t("needsNetwork");
  if (failure.kind === "unreadable") return t("unreadable", { detail: failure.detail });
  return failure.detail;
}

/** A block shown in place of a team screen to somebody who manages nobody. */
export function notAManager(): string {
  return section({ heading: th("teamOnlyHeading"), body: notice("note", th("teamOnlyBody")) });
}

/** A link styled as a button — for navigation, which a `<button>` is not. */
export function linkButton(path: string, label: string, opts: { readonly secondary?: boolean; readonly id?: string } = {}): string {
  return `<a class="button${opts.secondary === true ? " secondary" : ""}"${opts.id !== undefined ? ` id="${escapeHtml(opts.id)}"` : ""} href="${escapeHtml(path)}">${label}</a>`;
}

/** Percent, from the server's decimal string, or a dash when there was nothing to divide. */
export function percent(value: string | null): string {
  return value === null ? "—" : `${formatDecimal(value)}%`;
}

/**
 * A write landed: forget what was typed, on screen as well as in the draft.
 *
 * `clearFormDraft()` alone is not enough. `render()` captures every form on screen before it
 * rewrites the DOM, so the next render read the just-sent note (or the account just added as a
 * target) straight back out of the old DOM and restored it — the note stayed in the box after
 * "Note added", and the add-target select was set to an account no longer offered, which shows
 * as an empty select. Resetting the forms first is what makes the capture see a blank form.
 */
export function forgetTyping(): void {
  if (typeof document !== "undefined") {
    for (const f of document.querySelectorAll("form[id]")) if (f instanceof HTMLFormElement) f.reset();
  }
  clearFormDraft();
}
