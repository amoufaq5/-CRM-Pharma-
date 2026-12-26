import type { PoolClient } from "pg";
import { notifyPendingApprovals, notifyPendingExpenseApprovals, notifyPendingMarketingApprovals } from "@crm/notify";

import { notifyPendingCountApprovals } from "./count-approval.js";
import { RepAbsenceError, translateSampleError } from "./errors.js";

/**
 * The absence calendar (0230, docs/ADR-0023 §1).
 *
 * A person, their manager or an administrator records when somebody is away — whole days, or part
 * of a day with times read in the company's time zone (0250, docs/ADR-0025) — and optionally who
 * takes their approvals meanwhile: one default delegate, and somebody else — or nobody — per kind
 * of approval (stock counts, marketing requests, four-eyes proposals, expense claims; 0280,
 * docs/ADR-0028). While an approver is away, `crm.count_adjustment_approvers`,
 * `crm.marketing_request_deciders`, `crm.config_proposal_deciders` and
 * `crm.expense_claim_deciders` pass their requests to that delegate, or on to whoever else can
 * decide — at once, not after the escalation period. The rules (who may record one, no overlaps, an active
 * delegate, never edited, only cancelled) are a trigger's, so this module and the API cannot
 * apply different ones; it only writes, reads and tells the people a change now reaches.
 *
 * The row is the audit: who recorded it, when, why, and who cancelled it, when and why. It is
 * never edited and never deleted.
 *
 * A part-day absence's times are read in the absent person's own time zone, else the company's
 * (0280, `crm.rep_time_zone`).
 */

/** The kinds of approval an absence can name a delegate for, or leave with nobody (`crm.approval_kinds()`). */
export const APPROVAL_KINDS = ["stock_count", "marketing", "four_eyes", "expense"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export interface RepAbsence {
  readonly id: string;
  readonly rep_profile_id: string;
  readonly rep_name: string;
  /** Inclusive dates, `YYYY-MM-DD`: the local days the absence touches. */
  readonly starts_on: string;
  readonly ends_on: string;
  /** The instants it covers, from `starts_at` (inclusive) to `ends_at` (exclusive), ISO 8601. */
  readonly starts_at: string;
  readonly ends_at: string;
  /** The same two instants as wall-clock times in `time_zone`, `YYYY-MM-DDTHH:MM`. */
  readonly starts_local: string;
  readonly ends_local: string;
  /** Recorded as whole days (true) or with times (false). */
  readonly all_day: boolean;
  /** The company's zone when it was recorded, which the dates and times were read in. */
  readonly time_zone: string;
  /** The default delegate: takes every kind not named below. */
  readonly delegate_rep_profile_id: string | null;
  readonly delegate_name: string | null;
  readonly delegate_stock_count_rep_profile_id: string | null;
  readonly delegate_stock_count_name: string | null;
  readonly delegate_marketing_rep_profile_id: string | null;
  readonly delegate_marketing_name: string | null;
  readonly delegate_four_eyes_rep_profile_id: string | null;
  readonly delegate_four_eyes_name: string | null;
  readonly delegate_expense_rep_profile_id: string | null;
  readonly delegate_expense_name: string | null;
  /** The kinds this absence deliberately hands to nobody, not even the default delegate (0280). */
  readonly no_delegate_kinds: readonly ApprovalKind[];
  readonly reason: string;
  readonly recorded_by: string;
  readonly recorded_by_name: string;
  readonly recorded_at: string;
  readonly cancelled_by: string | null;
  readonly cancelled_at: string | null;
  readonly cancel_reason: string | null;
  /** True when this moment falls inside it and it is not cancelled. */
  readonly current: boolean;
}

export interface RecordAbsenceInput {
  readonly repProfileId: string;
  /** Whole days, `YYYY-MM-DD`, both inclusive. Given together, and instead of the times. */
  readonly startsOn?: string;
  readonly endsOn?: string;
  /**
   * Part of a day: wall-clock times `YYYY-MM-DDTHH:MM`, read in the absent person's time zone (else
   * the company's) by the database, `startsAt` inclusive and `endsAt` exclusive. Given together, and instead of the days.
   */
  readonly startsAt?: string;
  readonly endsAt?: string;
  /** The default delegate: takes every kind of approval not named below. */
  readonly delegateRepProfileId?: string | null;
  readonly stockCountDelegateRepProfileId?: string | null;
  readonly marketingDelegateRepProfileId?: string | null;
  readonly fourEyesDelegateRepProfileId?: string | null;
  readonly expenseDelegateRepProfileId?: string | null;
  /** Kinds left with nobody: their requests go to whoever else can decide (0280). */
  readonly noDelegateFor?: readonly ApprovalKind[];
  readonly reason: string;
  /** From the authenticated principal, never from a request body. */
  readonly recordedBy: string;
}

export const ABSENCE_LIST_LIMIT = 200;

const COLUMNS = `
  a.id::text AS id, a.rep_profile_id::text AS rep_profile_id, rp.display_name AS rep_name,
  a.starts_on::text AS starts_on, a.ends_on::text AS ends_on,
  to_char(a.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS starts_at,
  to_char(a.ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ends_at,
  to_char(a.starts_at AT TIME ZONE a.time_zone, 'YYYY-MM-DD"T"HH24:MI') AS starts_local,
  to_char(a.ends_at AT TIME ZONE a.time_zone, 'YYYY-MM-DD"T"HH24:MI') AS ends_local,
  a.all_day, a.time_zone,
  a.delegate_rep_profile_id::text AS delegate_rep_profile_id, dp.display_name AS delegate_name,
  a.delegate_stock_count_rep_profile_id::text AS delegate_stock_count_rep_profile_id, dsc.display_name AS delegate_stock_count_name,
  a.delegate_marketing_rep_profile_id::text AS delegate_marketing_rep_profile_id, dmk.display_name AS delegate_marketing_name,
  a.delegate_four_eyes_rep_profile_id::text AS delegate_four_eyes_rep_profile_id, dfe.display_name AS delegate_four_eyes_name,
  a.delegate_expense_rep_profile_id::text AS delegate_expense_rep_profile_id, dex.display_name AS delegate_expense_name,
  a.no_delegate_kinds,
  a.reason, a.recorded_by::text AS recorded_by, rb.display_name AS recorded_by_name,
  a.recorded_at::text AS recorded_at, a.cancelled_by::text AS cancelled_by,
  a.cancelled_at::text AS cancelled_at, a.cancel_reason,
  (a.cancelled_at IS NULL AND a.starts_at <= now() AND a.ends_at > now()) AS current`;

const FROM = `
  FROM crm.rep_absence a
  JOIN crm.rep_profile rp ON rp.id = a.rep_profile_id
  JOIN crm.rep_profile rb ON rb.id = a.recorded_by
  LEFT JOIN crm.rep_profile dp ON dp.id = a.delegate_rep_profile_id
  LEFT JOIN crm.rep_profile dsc ON dsc.id = a.delegate_stock_count_rep_profile_id
  LEFT JOIN crm.rep_profile dmk ON dmk.id = a.delegate_marketing_rep_profile_id
  LEFT JOIN crm.rep_profile dfe ON dfe.id = a.delegate_four_eyes_rep_profile_id
  LEFT JOIN crm.rep_profile dex ON dex.id = a.delegate_expense_rep_profile_id`;

export async function getAbsence(tx: PoolClient, id: string): Promise<RepAbsence | null> {
  const { rows } = await tx.query<RepAbsence>(`SELECT ${COLUMNS} ${FROM} WHERE a.id = $1`, [id]);
  return rows[0] ?? null;
}

/**
 * One person's absences, newest first, cancelled ones included — "she was down as away and it
 * was cancelled" is part of the record. `upcomingOnly` drops those that have ended.
 */
export async function absencesFor(
  tx: PoolClient,
  repProfileId: string,
  opts: { readonly upcomingOnly?: boolean; readonly limit?: number } = {},
): Promise<readonly RepAbsence[]> {
  const limit = Math.max(1, Math.min(ABSENCE_LIST_LIMIT, opts.limit ?? 50));
  const { rows } = await tx.query<RepAbsence>(
    `SELECT ${COLUMNS} ${FROM}
      WHERE a.rep_profile_id = $1 AND ($2::boolean IS NOT TRUE OR a.ends_at > now())
      ORDER BY a.starts_at DESC, a.recorded_at DESC
      LIMIT $3`,
    [repProfileId, opts.upcomingOnly ?? false, limit],
  );
  return rows;
}

/** May `actor` record or cancel `repProfileId`'s absence: the same function the trigger asks. */
export async function mayRecordAbsenceFor(tx: PoolClient, actor: string, repProfileId: string): Promise<boolean> {
  const { rows } = await tx.query<{ ok: boolean }>("SELECT crm.may_record_absence_for($1, $2) AS ok", [
    actor,
    repProfileId,
  ]);
  return rows[0]?.ok === true;
}

/**
 * Records an absence and re-asks who may decide every waiting stock count, marketing request and
 * four-eyes proposal, so a request now passed to a delegate or on to somebody else reaches them in
 * this transaction rather than at the scheduler's next tick. A part-day absence that starts later
 * today reaches its delegate at the first tick after it starts.
 */
export async function recordAbsence(
  tx: PoolClient,
  tenantId: string,
  input: RecordAbsenceInput,
): Promise<{ readonly absence: RepAbsence; readonly told: number }> {
  let id: string;
  try {
    // Days or times, never both and never half of either: the trigger works out the instants.
    const byDays = input.startsOn !== undefined || input.endsOn !== undefined;
    const byTimes = input.startsAt !== undefined || input.endsAt !== undefined;
    if (byDays === byTimes) {
      throw new RepAbsenceError("dates", "an absence gives either its first and last day, or the time it starts and the time it ends");
    }
    const kinds = input.noDelegateFor ?? [];
    for (const k of kinds) {
      if (!(APPROVAL_KINDS as readonly string[]).includes(k)) {
        throw new RepAbsenceError("kind", `${k} is not a kind of approval; one of ${APPROVAL_KINDS.join(", ")}`);
      }
    }
    // The person's own zone, else the company's: the one the trigger stamps (0280).
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.rep_absence
         (tenant_id, rep_profile_id, starts_on, ends_on, starts_at, ends_at, delegate_rep_profile_id,
          delegate_stock_count_rep_profile_id, delegate_marketing_rep_profile_id, delegate_four_eyes_rep_profile_id,
          reason, recorded_by, delegate_expense_rep_profile_id, no_delegate_kinds)
       VALUES ($1, $2, $3::date, $4::date,
               $5::timestamp AT TIME ZONE crm.rep_time_zone($2),
               $6::timestamp AT TIME ZONE crm.rep_time_zone($2),
               $7, $8, $9, $10, $11, $12, $13, $14::text[])
       RETURNING id::text AS id`,
      [
        tenantId,
        input.repProfileId,
        input.startsOn ?? null,
        input.endsOn ?? null,
        input.startsAt ?? null,
        input.endsAt ?? null,
        input.delegateRepProfileId ?? null,
        input.stockCountDelegateRepProfileId ?? null,
        input.marketingDelegateRepProfileId ?? null,
        input.fourEyesDelegateRepProfileId ?? null,
        input.reason.trim(),
        input.recordedBy,
        input.expenseDelegateRepProfileId ?? null,
        [...kinds],
      ],
    );
    id = rows[0]!.id;
  } catch (err) {
    throw err instanceof RepAbsenceError ? err : translateSampleError(err);
  }
  const told = await reaskApprovers(tx, tenantId);
  return { absence: (await getAbsence(tx, id))!, told };
}

/**
 * Re-asks who may decide every waiting request of the four kinds an absence routes, and tells
 * whoever is newly named. The number is the notices raised.
 */
export async function reaskApprovers(tx: PoolClient, tenantId: string): Promise<number> {
  const counts = await notifyPendingCountApprovals(tx, tenantId);
  const marketing = await notifyPendingMarketingApprovals(tx, tenantId);
  const fourEyes = await notifyPendingApprovals(tx, tenantId);
  const expenses = await notifyPendingExpenseApprovals(tx, tenantId);
  return counts.told + marketing.told + marketing.adminsTold + fourEyes.notified + expenses.told;
}

/** Cancels an absence, once, with a reason. Whoever recorded it may cancel it, as may anybody who could have. */
export async function cancelAbsence(
  tx: PoolClient,
  tenantId: string,
  id: string,
  cancelledBy: string,
  reason: string,
): Promise<{ readonly absence: RepAbsence; readonly told: number }> {
  try {
    const { rowCount } = await tx.query(
      `UPDATE crm.rep_absence
          SET cancelled_by = $2, cancelled_at = clock_timestamp(), cancel_reason = $3
        WHERE id = $1`,
      [id, cancelledBy, reason.trim()],
    );
    if (rowCount === 0) throw new RepAbsenceError("not_found", `no absence ${id}`);
  } catch (err) {
    throw err instanceof RepAbsenceError ? err : translateSampleError(err);
  }
  const told = await reaskApprovers(tx, tenantId);
  return { absence: (await getAbsence(tx, id))!, told };
}

/** A person somebody may name to take over, or record an absence for: names only, never contact details. */
export interface AbsencePerson {
  readonly rep_profile_id: string;
  readonly display_name: string;
  /** Whether `actor` may record this person's absence (themself, somebody they supervise, or anybody for an administrator). */
  readonly may_record: boolean;
  /**
   * The zone a part-day absence of theirs is read in (0280): their own when they keep one, else the
   * company's. Given only for the people `actor` may record for, which is who the form needs it for.
   */
  readonly time_zone: string | null;
  /** True when that zone is their own rather than the company's. */
  readonly own_time_zone: boolean;
}

/** Every active person in the company, by name: who a delegate can be, and whose absence `actor` may record. */
export async function absencePeople(tx: PoolClient, actor: string): Promise<readonly AbsencePerson[]> {
  const { rows } = await tx.query<AbsencePerson>(
    `SELECT x.rep_profile_id, x.display_name, x.may_record,
            CASE WHEN x.may_record THEN crm.rep_time_zone(x.id) END AS time_zone,
            (x.may_record AND EXISTS (SELECT 1 FROM crm.rep_calendar c
                                       WHERE c.rep_profile_id = x.id AND c.time_zone IS NOT NULL)) AS own_time_zone
       FROM (SELECT id, id::text AS rep_profile_id, display_name, crm.may_record_absence_for($1, id) AS may_record
               FROM crm.rep_profile WHERE status = 'active') x
      ORDER BY x.display_name, x.id`,
    [actor],
  );
  return rows;
}

// ---- a person's own time zone (0280, docs/ADR-0028) ---------------------------------------------

/**
 * One change of a person's own zone (0300, docs/ADR-0030), written by the database whenever the
 * zone changes. A null zone is the company's. `previous_known` is false only for the first row of a
 * zone set before the history existed, whose previous zone was never recorded.
 */
export interface TimeZoneChange {
  readonly id: string;
  readonly previous_time_zone: string | null;
  readonly new_time_zone: string | null;
  readonly previous_known: boolean;
  readonly changed_by: string;
  readonly changed_by_name: string;
  readonly changed_at: string;
}

/** How many changes the history answers: newest first. A person's zone changes rarely. */
export const TIME_ZONE_HISTORY_LIMIT = 50;

export interface PersonCalendar {
  readonly rep_profile_id: string;
  /** The zone their part-day absences are read in: their own, else the company's. */
  readonly time_zone: string;
  /** True when they keep their own; false when it is the company's. */
  readonly own: boolean;
  readonly company_time_zone: string;
  /** Who changed it, when, from what to what — newest first, at most `TIME_ZONE_HISTORY_LIMIT` (0300). */
  readonly history: readonly TimeZoneChange[];
}

export async function personCalendar(tx: PoolClient, repProfileId: string): Promise<PersonCalendar> {
  const { rows } = await tx.query<Omit<PersonCalendar, "history">>(
    `SELECT $1::text AS rep_profile_id, crm.rep_time_zone($1::uuid) AS time_zone,
            EXISTS (SELECT 1 FROM crm.rep_calendar c WHERE c.rep_profile_id = $1::uuid AND c.time_zone IS NOT NULL) AS own,
            crm.company_time_zone((SELECT tenant_id FROM crm.rep_profile WHERE id = $1::uuid)) AS company_time_zone`,
    [repProfileId],
  );
  const history = await tx.query<TimeZoneChange>(
    `SELECT h.id::text, h.previous_time_zone, h.new_time_zone, h.previous_known, h.changed_by::text,
            r.display_name AS changed_by_name, to_char(h.changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS changed_at
       FROM crm.rep_calendar_change h
       JOIN crm.rep_profile r ON r.id = h.changed_by
      WHERE h.rep_profile_id = $1::uuid
      ORDER BY h.changed_at DESC, h.id DESC
      LIMIT $2`,
    [repProfileId, TIME_ZONE_HISTORY_LIMIT],
  );
  return { ...rows[0]!, history: history.rows };
}

/**
 * Sets a person's own zone, or clears it (`null`) so their absences are read in the company's again.
 * Who may: the person, a manager over them, an administrator — the trigger's rule, which is the
 * absence rule. An absence already recorded keeps the zone it was read in.
 */
export async function setPersonTimeZone(
  tx: PoolClient,
  tenantId: string,
  repProfileId: string,
  timeZone: string | null,
  setBy: string,
): Promise<PersonCalendar> {
  try {
    if (timeZone === null) {
      if (!(await mayRecordAbsenceFor(tx, setBy, repProfileId))) {
        throw new RepAbsenceError("not_allowed", "only the person, a manager over them or an administrator sets their time zone");
      }
      // An UPDATE to a null zone, not a DELETE (0300): going back to the company's zone is a change
      // with an author, and the database records it in the person's zone history.
      await tx.query("UPDATE crm.rep_calendar SET time_zone = NULL, set_by = $2 WHERE rep_profile_id = $1 AND time_zone IS NOT NULL", [
        repProfileId,
        setBy,
      ]);
    } else {
      await tx.query(
        `INSERT INTO crm.rep_calendar (tenant_id, rep_profile_id, time_zone, set_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, rep_profile_id) DO UPDATE SET time_zone = EXCLUDED.time_zone, set_by = EXCLUDED.set_by`,
        [tenantId, repProfileId, timeZone.trim(), setBy],
      );
    }
  } catch (err) {
    throw err instanceof RepAbsenceError ? err : translateSampleError(err);
  }
  return personCalendar(tx, repProfileId);
}

// ---- the company's time zone (0250, docs/ADR-0025) ----------------------------------------------

export interface CompanyCalendar {
  /** An IANA zone name. `UTC` when the company has never set one. */
  readonly time_zone: string;
  readonly configured: boolean;
}

export async function companyCalendar(tx: PoolClient): Promise<CompanyCalendar> {
  const { rows } = await tx.query<{ time_zone: string }>("SELECT time_zone FROM crm.company_calendar");
  return rows[0] === undefined ? { time_zone: "UTC", configured: false } : { time_zone: rows[0].time_zone, configured: true };
}

/**
 * Sets the zone a part-day absence's times are read in. Must run inside `withAttribution`: the
 * table carries the config-attribution trigger. An absence already recorded keeps the zone it was
 * read in, so this moves none of them.
 */
export async function setCompanyTimeZone(tx: PoolClient, tenantId: string, timeZone: string): Promise<CompanyCalendar> {
  try {
    await tx.query(
      `INSERT INTO crm.company_calendar (tenant_id, time_zone) VALUES ($1, $2)
       ON CONFLICT (tenant_id) DO UPDATE SET time_zone = EXCLUDED.time_zone`,
      [tenantId, timeZone.trim()],
    );
  } catch (err) {
    throw translateSampleError(err);
  }
  return companyCalendar(tx);
}
