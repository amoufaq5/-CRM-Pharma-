import type { PoolClient } from "pg";

import { notifyPendingCountApprovals } from "./count-approval.js";
import { RepAbsenceError, translateSampleError } from "./errors.js";

/**
 * The absence calendar (0230, docs/ADR-0023 §1).
 *
 * A person, their manager or an administrator records the days somebody is away, and optionally
 * who takes their approvals meanwhile. While an approver is away, `crm.count_adjustment_approvers`
 * passes their stock-count requests to that delegate, or straight to the next level up — at once,
 * not after the escalation period. The rules (who may record one, no overlaps, an active
 * delegate, never edited, only cancelled) are a trigger's, so this module and the API cannot
 * apply different ones; it only writes, reads and tells the people a change now reaches.
 *
 * The row is the audit: who recorded it, when, why, and who cancelled it, when and why. It is
 * never edited and never deleted.
 */

export interface RepAbsence {
  readonly id: string;
  readonly rep_profile_id: string;
  readonly rep_name: string;
  /** Inclusive dates, `YYYY-MM-DD`. */
  readonly starts_on: string;
  readonly ends_on: string;
  readonly delegate_rep_profile_id: string | null;
  readonly delegate_name: string | null;
  readonly reason: string;
  readonly recorded_by: string;
  readonly recorded_by_name: string;
  readonly recorded_at: string;
  readonly cancelled_by: string | null;
  readonly cancelled_at: string | null;
  readonly cancel_reason: string | null;
  /** True when today falls inside it and it is not cancelled. */
  readonly current: boolean;
}

export interface RecordAbsenceInput {
  readonly repProfileId: string;
  readonly startsOn: string;
  readonly endsOn: string;
  readonly delegateRepProfileId?: string | null;
  readonly reason: string;
  /** From the authenticated principal, never from a request body. */
  readonly recordedBy: string;
}

export const ABSENCE_LIST_LIMIT = 200;

const COLUMNS = `
  a.id::text AS id, a.rep_profile_id::text AS rep_profile_id, rp.display_name AS rep_name,
  a.starts_on::text AS starts_on, a.ends_on::text AS ends_on,
  a.delegate_rep_profile_id::text AS delegate_rep_profile_id, dp.display_name AS delegate_name,
  a.reason, a.recorded_by::text AS recorded_by, rb.display_name AS recorded_by_name,
  a.recorded_at::text AS recorded_at, a.cancelled_by::text AS cancelled_by,
  a.cancelled_at::text AS cancelled_at, a.cancel_reason,
  (a.cancelled_at IS NULL AND a.starts_on <= CURRENT_DATE AND a.ends_on >= CURRENT_DATE) AS current`;

const FROM = `
  FROM crm.rep_absence a
  JOIN crm.rep_profile rp ON rp.id = a.rep_profile_id
  JOIN crm.rep_profile rb ON rb.id = a.recorded_by
  LEFT JOIN crm.rep_profile dp ON dp.id = a.delegate_rep_profile_id`;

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
      WHERE a.rep_profile_id = $1 AND ($2::boolean IS NOT TRUE OR a.ends_on >= CURRENT_DATE)
      ORDER BY a.starts_on DESC, a.recorded_at DESC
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
 * Records an absence and re-asks the chain for every waiting stock count, so a request now
 * passed to a delegate or the next level reaches them in this transaction rather than at the
 * scheduler's next tick.
 */
export async function recordAbsence(
  tx: PoolClient,
  tenantId: string,
  input: RecordAbsenceInput,
): Promise<{ readonly absence: RepAbsence; readonly told: number }> {
  let id: string;
  try {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.rep_absence
         (tenant_id, rep_profile_id, starts_on, ends_on, delegate_rep_profile_id, reason, recorded_by)
       VALUES ($1, $2, $3::date, $4::date, $5, $6, $7)
       RETURNING id::text AS id`,
      [
        tenantId,
        input.repProfileId,
        input.startsOn,
        input.endsOn,
        input.delegateRepProfileId ?? null,
        input.reason.trim(),
        input.recordedBy,
      ],
    );
    id = rows[0]!.id;
  } catch (err) {
    throw translateSampleError(err);
  }
  const { told } = await notifyPendingCountApprovals(tx, tenantId);
  return { absence: (await getAbsence(tx, id))!, told };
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
  const { told } = await notifyPendingCountApprovals(tx, tenantId);
  return { absence: (await getAbsence(tx, id))!, told };
}

/** A person somebody may name to take over, or record an absence for: names only, never contact details. */
export interface AbsencePerson {
  readonly rep_profile_id: string;
  readonly display_name: string;
  /** Whether `actor` may record this person's absence (themself, somebody they supervise, or anybody for an administrator). */
  readonly may_record: boolean;
}

/** Every active person in the company, by name: who a delegate can be, and whose absence `actor` may record. */
export async function absencePeople(tx: PoolClient, actor: string): Promise<readonly AbsencePerson[]> {
  const { rows } = await tx.query<AbsencePerson>(
    `SELECT id::text AS rep_profile_id, display_name, crm.may_record_absence_for($1, id) AS may_record
       FROM crm.rep_profile WHERE status = 'active' ORDER BY display_name, id`,
    [actor],
  );
  return rows;
}
