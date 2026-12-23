import type { OutboxEntry, VisitBody, VisitStatus } from "@crm/client";

import type { Plan, PlanStatus, TargetAdherence, VisitRow } from "./api.js";

/**
 * The visit and call-plan area's decisions, with no DOM, no clock and no network.
 *
 * Everything a screen in this area decides — which buttons a plan shows, what counts as
 * today, what is still to call this cycle — is a function here, so it is tested in plain
 * Node and two screens cannot reach two different answers to one question.
 */

// ---- time -----------------------------------------------------------------------

/**
 * A timestamp the store cast to text — `2026-06-15 09:00:00+00` — as ISO 8601.
 *
 * Postgres's own spelling is not one every engine's `Date` reads (a bare `+00` offset is
 * refused by some), so it is rewritten here once rather than trusted in each screen. Anything
 * already ISO, or that does not look like a timestamp, is returned unchanged.
 */
export function isoFromPg(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(value.trim());
  if (m === null) return value;
  const [, date, time, zone] = m;
  let offset = zone ?? "Z";
  if (/^[+-]\d{2}$/.test(offset)) offset = `${offset}:00`;
  else if (/^[+-]\d{4}$/.test(offset)) offset = `${offset.slice(0, 3)}:${offset.slice(3)}`;
  return `${date}T${time}${offset}`;
}

/**
 * The calendar day a moment falls on, on THIS DEVICE — `YYYY-MM-DD`.
 *
 * Local, unlike `formatDate`'s UTC: "today" for a rep in Riyadh at 01:00 is their today, and a
 * visit made then belongs to it. A planned visit's `planned_for` is a date already and is
 * compared as one.
 */
export function localDay(at: number | string | Date): string {
  const d = new Date(typeof at === "string" ? (isoFromPg(at) ?? at) : at);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** `YYYY-MM-DD` plus `days`, as a calendar date (no clock, no zone). */
export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---- one shape for a visit, wherever it is --------------------------------------

/**
 * A visit as a screen shows it, whether the server has it or it is still on this device.
 *
 * `queued` is the whole reason this exists: the list must never present a visit that is
 * waiting in the outbox as filed, and a queued copy of a visit the server already has (a
 * planned call recorded offline) is NEWER than the server's, so it wins.
 */
export interface ViewVisit {
  readonly id: string;
  readonly accountId: string;
  /** The doctor the visit was with, an ERP contact id, when one was named (docs/ADR-0017). */
  readonly contactId: string | null;
  readonly status: VisitStatus;
  readonly type: string;
  readonly plannedFor: string | null;
  /** ISO 8601, or null. */
  readonly occurredAt: string | null;
  readonly outcome: string | null;
  readonly durationMinutes: number | null;
  readonly notes: string | null;
  readonly queued: boolean;
  /** The outbox's reason for a queued row it could not send, if any. */
  readonly queuedReason: string | null;
}

export function fromServer(v: VisitRow): ViewVisit {
  return {
    id: v.id,
    accountId: v.erp_account_id,
    contactId: v.erp_contact_id,
    status: v.status,
    type: v.visit_type,
    plannedFor: v.planned_for,
    occurredAt: isoFromPg(v.occurred_at),
    outcome: v.outcome,
    durationMinutes: v.duration_minutes,
    notes: v.notes,
    queued: false,
    queuedReason: null,
  };
}

export function fromQueued(body: VisitBody, reason: string | null = null): ViewVisit {
  return {
    id: body.id,
    accountId: body.erpAccountId,
    contactId: body.erpContactId ?? null,
    status: body.status ?? "planned",
    type: body.visitType ?? "detailing",
    plannedFor: body.plannedFor ?? null,
    occurredAt: body.occurredAt ?? null,
    outcome: body.outcome ?? null,
    durationMinutes: body.durationMinutes ?? null,
    notes: body.notes ?? null,
    queued: true,
    queuedReason: reason,
  };
}

/** The visits still in this device's outbox, by the signed-in rep. */
export function queuedVisits(outbox: readonly OutboxEntry[], author: string | null): readonly ViewVisit[] {
  const out: ViewVisit[] = [];
  for (const e of outbox) {
    if (e.kind !== "visit") continue;
    if (author !== null && e.createdBy !== undefined && e.createdBy !== author) continue;
    out.push(fromQueued(e.body, e.lastReason ?? null));
  }
  return out;
}

/** Server rows and queued rows as one list: a queued copy replaces the server's. */
export function mergeVisits(server: readonly VisitRow[], queued: readonly ViewVisit[]): readonly ViewVisit[] {
  const byId = new Map<string, ViewVisit>();
  for (const v of server) byId.set(v.id, fromServer(v));
  for (const q of queued) byId.set(q.id, q);
  return [...byId.values()].sort(byMostRecent);
}

/** When the visit is, for sorting: when it happened, else the day it is planned for. */
export function sortKey(v: ViewVisit): string {
  return v.occurredAt ?? (v.plannedFor !== null ? `${v.plannedFor}T00:00:00Z` : "");
}

export function byMostRecent(a: ViewVisit, b: ViewVisit): number {
  return sortKey(b).localeCompare(sortKey(a)) || a.id.localeCompare(b.id);
}

// ---- today ----------------------------------------------------------------------

export interface TodayDigest {
  /** Visits planned for today, still to do — the list a rep works down. Open ones first. */
  readonly toDo: readonly ViewVisit[];
  /** How many visits were planned for today (cancelled ones do not count). */
  readonly planned: number;
  /** Of those, how many are completed. */
  readonly plannedDone: number;
  /** Visits completed today that were NOT planned for today — walk-ins, or yesterday's. */
  readonly unplannedDone: number;
  /** Of today's completed visits, how many are still on this device. */
  readonly waitingToSync: number;
  /** Visits started and not finished, whatever day they were planned for. */
  readonly inProgress: number;
}

/**
 * Today, as a rep reads it: what is planned, how much of it is done, and what else was done.
 *
 * `planned` counts what was MEANT for today, so a visit marked missed still counts against it
 * (missed is a fact about the plan, not a way to shrink it) while a cancelled one does not.
 */
export function todayDigest(visits: readonly ViewVisit[], today: string): TodayDigest {
  const plannedToday = visits.filter((v) => v.plannedFor === today && v.status !== "cancelled");
  const doneToday = visits.filter((v) => v.status === "completed" && v.occurredAt !== null && localDay(v.occurredAt) === today);
  const plannedDone = plannedToday.filter((v) => v.status === "completed").length;
  const toDo = visits
    .filter((v) => v.status === "in_progress" || (v.status === "planned" && v.plannedFor === today))
    .sort((a, b) => Number(b.status === "in_progress") - Number(a.status === "in_progress") || a.accountId.localeCompare(b.accountId));
  return {
    toDo,
    planned: plannedToday.length,
    plannedDone,
    unplannedDone: doneToday.filter((v) => v.plannedFor !== today).length,
    waitingToSync: doneToday.filter((v) => v.queued).length,
    inProgress: visits.filter((v) => v.status === "in_progress").length,
  };
}

// ---- what a visit can do next -----------------------------------------------------

export type VisitAction = "record" | "start" | "missed" | "cancel";

/**
 * The buttons a visit shows, from its status — the server's lifecycle (`packages/visit`'s
 * `VISIT_TRANSITIONS`), not a second opinion of it.
 *
 * `record` is not a transition: it is "fill in what happened", which completes the visit with
 * its outcome and the products detailed in one write (the transition route takes no products).
 * A finished visit offers none of these — only a note, which is the one edit it allows.
 */
export function visitActions(status: VisitStatus): readonly VisitAction[] {
  switch (status) {
    case "planned":
      return ["record", "start", "missed", "cancel"];
    case "in_progress":
      return ["record", "cancel"];
    default:
      return [];
  }
}

export function isFinalVisit(status: VisitStatus): boolean {
  return status === "completed" || status === "cancelled" || status === "missed";
}

// ---- call plans -----------------------------------------------------------------

export interface PlanCapabilities {
  /** Targets and product emphasis can be changed. */
  readonly editable: boolean;
  readonly submit: boolean;
  readonly withdraw: boolean;
  readonly approve: boolean;
  readonly sendBack: boolean;
  readonly supersede: boolean;
  /** One-tap recording from a target: only on the rep's own plan, for their own accounts. */
  readonly recordFromTargets: boolean;
}

/**
 * Which buttons a plan shows to this reader.
 *
 * Mirrors 0016's lifecycle (draft → submitted | withdrawn; submitted → approved | draft |
 * withdrawn; approved → superseded) and its four-eyes rule: the rep never sees Approve on their
 * own plan, and nobody sees it on a plan they submitted themselves, because the database refuses
 * both and a button that can only produce a refusal teaches a reader to distrust the screen.
 */
export function planCapabilities(plan: Pick<Plan, "status" | "rep_profile_id" | "submitted_by">, me: string | null): PlanCapabilities {
  const mine = me !== null && plan.rep_profile_id === me;
  const status: PlanStatus = plan.status;
  return {
    editable: status === "draft",
    submit: status === "draft",
    // The rep's to give up, not the reviewer's: a manager who disagrees sends it back. The server
    // lets anyone who can see the plan withdraw it; Withdraw beside Approve was one mis-tap from
    // discarding a rep's month.
    withdraw: mine && (status === "draft" || status === "submitted"),
    approve: status === "submitted" && !mine && plan.submitted_by !== me,
    sendBack: status === "submitted" && !mine,
    supersede: status === "approved",
    recordFromTargets: mine && (status === "approved" || status === "submitted" || status === "draft"),
  };
}

/** A plan that is still the plan of record for its cycle (0015's `uq_call_plan_live`). */
export function isLivePlan(status: PlanStatus): boolean {
  return status === "draft" || status === "submitted" || status === "approved";
}

/**
 * What is still to call this cycle: targets not yet met, the furthest behind first, then the
 * ones longest since a call (never called sorts first).
 */
export function remainingTargets(targets: readonly TargetAdherence[]): readonly TargetAdherence[] {
  return targets
    .filter((t) => !t.met)
    .sort(
      (a, b) =>
        b.target_calls - b.actual_calls - (a.target_calls - a.actual_calls) ||
        (a.last_call_at ?? "").localeCompare(b.last_call_at ?? "") ||
        a.erp_account_id.localeCompare(b.erp_account_id),
    );
}

/** The cycle covering `day`, preferring an active one over one still in planning. */
export function cycleOn<C extends { starts_on: string; ends_on: string; status: string }>(cycles: readonly C[], day: string): C | null {
  const covering = cycles.filter((c) => c.starts_on <= day && day <= c.ends_on && c.status !== "closed");
  return covering.find((c) => c.status === "active") ?? covering[0] ?? null;
}

/**
 * Whether this reader manages anyone, which is what decides if the team screens appear.
 *
 * Two sources, either sufficient. A `manager` grant in `GET /v1/me/roles` is honoured if the
 * tenant ever issues one; today that endpoint carries only the administrative roles
 * (`administrator`, `compliance`), and what makes someone a manager in this CRM is the
 * territory hierarchy — a roster from `GET /v1/team` that is not empty, which is also the only
 * thing the team routes themselves check. A reader with neither sees no team screens.
 */
export function isManager(roles: readonly string[], rosterSize: number): boolean {
  return roles.includes("manager") || rosterSize > 0;
}

/** A server percentage (`"66.7"`, or null when there is nothing to divide by) as a number. */
export function pct(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// ---- the record form ------------------------------------------------------------

export interface ProductLineInput {
  readonly erpItemId: string;
  readonly reaction?: string;
}

/**
 * The detailing lines from the form's fields: every `p:<itemId>` that is ticked, in the order
 * offered (plan emphasis first — the order a cycle prescribes), with its `r:<itemId>` reaction.
 */
export function productLinesFrom(fields: ReadonlyMap<string, string>, offered: readonly string[]): readonly ProductLineInput[] {
  const lines: ProductLineInput[] = [];
  for (const id of offered) {
    if (fields.get(`p:${id}`) !== "on") continue;
    const reaction = fields.get(`r:${id}`) ?? "";
    lines.push(reaction === "" ? { erpItemId: id } : { erpItemId: id, reaction });
  }
  return lines;
}

export interface RecordFormInput {
  readonly id: string;
  readonly accountId: string;
  /** The doctor, when the link carried one or the rep picked one; empty for none. */
  readonly contactId?: string;
  /** `completed` records what happened; `planned` puts it in the diary for `plannedFor`. */
  readonly mode: "completed" | "planned";
  readonly plannedFor: string | null;
  readonly visitType: string;
  readonly outcome: string;
  readonly minutes: string;
  readonly notes: string;
  readonly products: readonly ProductLineInput[];
  readonly occurredAt: string;
  readonly checkin: { latitude: number; longitude: number; accuracyM?: number } | null;
}

/**
 * The request body the form describes, before it is validated against `VisitBody`.
 *
 * A planned visit carries no time, outcome or duration (0012 refuses an outcome on anything but
 * a completed visit), and keeps its products as the plan for the call. A completed one keeps the
 * planned date it had, so recording a planned call does not erase that it was planned.
 */
export function visitBodyFrom(input: RecordFormInput): Record<string, unknown> {
  const minutes = Number(input.minutes);
  const notes = input.notes.trim() === "" ? null : input.notes;
  const products = input.products.map((p) => ({ erpItemId: p.erpItemId, ...(p.reaction !== undefined ? { reaction: p.reaction } : {}) }));
  const contact = input.contactId !== undefined && input.contactId !== "" ? { erpContactId: input.contactId } : {};
  if (input.mode === "planned") {
    return {
      id: input.id,
      erpAccountId: input.accountId,
      ...contact,
      visitType: input.visitType,
      status: "planned",
      plannedFor: input.plannedFor,
      notes,
      products,
    };
  }
  return {
    id: input.id,
    erpAccountId: input.accountId,
    ...contact,
    visitType: input.visitType,
    status: "completed",
    plannedFor: input.plannedFor,
    occurredAt: input.occurredAt,
    outcome: input.outcome,
    durationMinutes: input.minutes.trim() !== "" && Number.isFinite(minutes) ? Math.trunc(minutes) : null,
    notes,
    products,
    ...(input.checkin !== null ? { checkin: input.checkin } : {}),
  };
}

/**
 * The form's starting duration: the time since a started visit began, whole minutes, or a
 * quarter of an hour for a call recorded after the fact. Capped at the server's 1440.
 */
export function defaultMinutes(startedAt: string | null, now: number): number {
  if (startedAt === null) return 15;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started) || started > now) return 15;
  return Math.min(1440, Math.max(1, Math.round((now - started) / 60_000)));
}
