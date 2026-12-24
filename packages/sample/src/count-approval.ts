/**
 * A count with a difference waits for a manager (0180, docs/ADR-0018).
 *
 * The rule lives in the database: `crm.submit_sample_count` decides whether a count may
 * be applied at once or must wait, `crm.decide_count_adjustment` holds the four-eyes and
 * approver rules, and a status guard on `crm.sample_count` refuses every other road to
 * `committed`. This module is the TypeScript face of those functions, plus the two things
 * the database cannot do on its own: tell people, and hand the written adjustments to the
 * ERP outbox in the same transaction.
 */
import type { PoolClient } from "pg";

import { raiseNotification } from "@crm/notify";

import { enqueueErpMirror, type ErpMirrorResult } from "./erp-mirror.js";
import { CountAdjustmentError, translateSampleError } from "./errors.js";
import { TX_COLUMNS, getCount, getLot, type SampleTransaction } from "./store.js";

export type AdjustmentStatus = "pending" | "approved" | "rejected" | "withdrawn";
export type ApprovalReason = "over_threshold" | "controlled_lot";
/**
 * Why an approver is asked: the rep's supervisor; a level further up, by escalation or because
 * the level below is away (0230); an administrator; or a `delegate`, named by an approver who is
 * absent to decide in their place (0230, docs/ADR-0023).
 */
export type ApproverStanding = "supervisor" | "escalated" | "administrator" | "delegate";

export interface CountAdjustmentLine {
  readonly lotId: string;
  readonly lotNumber: string;
  readonly controlled: boolean;
  /** Decimal strings, as every quantity in the ledger is. */
  readonly counted: string;
  readonly expected: string;
  readonly variance: string;
  readonly missingSerials: readonly string[];
}

export interface CountAdjustment {
  readonly id: string;
  readonly count_id: string;
  readonly rep_profile_id: string;
  readonly requested_by: string;
  readonly requested_at: string;
  readonly reasons: readonly ApprovalReason[];
  readonly lines: readonly CountAdjustmentLine[];
  readonly auto_approve_units: string;
  readonly escalate_after_hours: number;
  readonly status: AdjustmentStatus;
  readonly decided_by: string | null;
  readonly decided_at: string | null;
  readonly decided_as: ApproverStanding | null;
  readonly decision_note: string | null;
  readonly rejection_reason: string | null;
  readonly adjustments_written: number | null;
  readonly withdrawn_at: string | null;
}

export interface CountApprover {
  readonly rep_profile_id: string;
  readonly level: number;
  readonly standing: ApproverStanding;
}

export interface CountApprovalPolicy {
  /** A count whose summed difference (in units) is at most this is applied without approval. 0 = every difference waits. */
  readonly auto_approve_units: string;
  /** A missing controlled unit always waits, whatever the threshold. */
  readonly controlled_always: boolean;
  /** How long a level has before the next one up is asked as well. */
  readonly escalate_after_hours: number;
  /** False when the company has never set one, and the defaults below are in force. */
  readonly configured: boolean;
}

export const DEFAULT_COUNT_APPROVAL_POLICY: CountApprovalPolicy = {
  auto_approve_units: "0",
  controlled_always: true,
  escalate_after_hours: 48,
  configured: false,
};

const ADJ_COLUMNS = `id, count_id, rep_profile_id, requested_by, requested_at, reasons, lines,
  auto_approve_units::text AS auto_approve_units, escalate_after_hours, status, decided_by, decided_at,
  decided_as, decision_note, rejection_reason, adjustments_written, withdrawn_at`;

export async function countApprovalPolicy(tx: PoolClient): Promise<CountApprovalPolicy> {
  const { rows } = await tx.query<Omit<CountApprovalPolicy, "configured">>(
    `SELECT auto_approve_units::text AS auto_approve_units, controlled_always, escalate_after_hours
       FROM crm.count_approval_policy`,
  );
  return rows[0] === undefined ? DEFAULT_COUNT_APPROVAL_POLICY : { ...rows[0], configured: true };
}

/**
 * Sets the policy. Must run inside `withAttribution`: the table carries the
 * config-attribution trigger, so the change is recorded with who made it and why.
 */
export async function setCountApprovalPolicy(
  tx: PoolClient,
  tenantId: string,
  policy: Omit<CountApprovalPolicy, "configured">,
): Promise<CountApprovalPolicy> {
  try {
    await tx.query(
      `INSERT INTO crm.count_approval_policy (tenant_id, auto_approve_units, controlled_always, escalate_after_hours)
       VALUES ($1, $2::numeric, $3, $4)
       ON CONFLICT (tenant_id) DO UPDATE
         SET auto_approve_units = EXCLUDED.auto_approve_units,
             controlled_always = EXCLUDED.controlled_always,
             escalate_after_hours = EXCLUDED.escalate_after_hours`,
      [tenantId, policy.auto_approve_units, policy.controlled_always, policy.escalate_after_hours],
    );
  } catch (err) {
    throw translateSampleError(err);
  }
  return countApprovalPolicy(tx);
}

export interface SubmitCountResult {
  readonly status: "committed" | "awaiting_approval";
  readonly adjustments: number;
  readonly adjustmentId: string | null;
  /** One per adjustment written now. Empty when the count is waiting. */
  readonly mirrors: readonly ErpMirrorResult[];
}

/**
 * Commits a count, or files it for approval.
 *
 * A count within the policy is applied now and its adjustments are queued for the ERP in
 * this transaction. A count outside it becomes a pending request, and every approver the
 * chain currently names is told. Idempotent: submitting a count already waiting returns
 * the same request without telling anyone twice.
 */
export async function submitCount(
  tx: PoolClient,
  tenantId: string,
  countId: string,
  requestedBy: string,
): Promise<SubmitCountResult> {
  let row: { outcome: "committed" | "awaiting_approval"; adjustments: number; adjustment_id: string | null };
  try {
    const { rows } = await tx.query<typeof row>(
      `SELECT outcome, adjustments, adjustment_id FROM crm.submit_sample_count($1, $2)`,
      [countId, requestedBy],
    );
    row = rows[0]!;
  } catch (err) {
    throw translateSampleError(err);
  }
  if (row.outcome === "committed") {
    const mirrors = await mirrorCountAdjustments(tx, tenantId, countId);
    return { status: "committed", adjustments: row.adjustments, adjustmentId: null, mirrors };
  }
  await notifyApprovers(tx, tenantId, row.adjustment_id!);
  return { status: "awaiting_approval", adjustments: 0, adjustmentId: row.adjustment_id, mirrors: [] };
}

/**
 * Hands every adjustment a count wrote to the ERP outbox.
 *
 * Called after an automatic commit and after an approval. Safe to call twice: the mirror
 * id is derived from the ledger row, so the outbox refuses a duplicate.
 */
export async function mirrorCountAdjustments(
  tx: PoolClient,
  tenantId: string,
  countId: string,
): Promise<readonly ErpMirrorResult[]> {
  const { rows } = await tx.query<SampleTransaction>(
    `SELECT ${TX_COLUMNS} FROM crm.sample_transaction
      WHERE count_id = $1 AND kind IN ('adjustment_in', 'adjustment_out')
      ORDER BY recorded_at, id`,
    [countId],
  );
  const out: ErpMirrorResult[] = [];
  for (const transaction of rows) {
    const lot = await getLot(tx, transaction.lot_id);
    if (lot === null) continue;
    out.push(await enqueueErpMirror(tx, tenantId, transaction, lot));
  }
  return out;
}

export async function getCountAdjustment(tx: PoolClient, id: string): Promise<CountAdjustment | null> {
  const { rows } = await tx.query<CountAdjustment>(
    `SELECT ${ADJ_COLUMNS} FROM crm.sample_count_adjustment WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function adjustmentsForCount(tx: PoolClient, countId: string): Promise<readonly CountAdjustment[]> {
  const { rows } = await tx.query<CountAdjustment>(
    `SELECT ${ADJ_COLUMNS} FROM crm.sample_count_adjustment WHERE count_id = $1 ORDER BY requested_at DESC, id`,
    [countId],
  );
  return rows;
}

export async function adjustmentsForRep(
  tx: PoolClient,
  repProfileId: string,
  opts: { readonly status?: AdjustmentStatus | undefined; readonly limit?: number | undefined } = {},
): Promise<readonly CountAdjustment[]> {
  const { rows } = await tx.query<CountAdjustment>(
    `SELECT ${ADJ_COLUMNS} FROM crm.sample_count_adjustment
      WHERE rep_profile_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY requested_at DESC, id LIMIT $3`,
    [repProfileId, opts.status ?? null, Math.min(opts.limit ?? 50, 200)],
  );
  return rows;
}

export async function approversFor(
  tx: PoolClient,
  adjustmentId: string,
  at?: Date,
): Promise<readonly CountApprover[]> {
  const { rows } = await tx.query<CountApprover>(
    `SELECT rep_profile_id, level, standing FROM crm.count_adjustment_approvers($1, COALESCE($2::timestamptz, now()))
      ORDER BY level, rep_profile_id`,
    [adjustmentId, at?.toISOString() ?? null],
  );
  return rows;
}

export interface QueuedAdjustment extends CountAdjustment {
  readonly standing: ApproverStanding;
}

/** The pending requests this person may decide right now, oldest first. */
export async function approvalQueue(tx: PoolClient, approverRepProfileId: string): Promise<readonly QueuedAdjustment[]> {
  const { rows } = await tx.query<QueuedAdjustment>(
    `SELECT a.id, a.count_id, a.rep_profile_id, a.requested_by, a.requested_at, a.reasons, a.lines,
            a.auto_approve_units::text AS auto_approve_units, a.escalate_after_hours, a.status, a.decided_by,
            a.decided_at, a.decided_as, a.decision_note, a.rejection_reason, a.adjustments_written,
            a.withdrawn_at, ap.standing
       FROM crm.sample_count_adjustment a
       CROSS JOIN LATERAL crm.count_adjustment_approvers(a.id) ap
      WHERE a.status = 'pending' AND ap.rep_profile_id = $1
      ORDER BY a.requested_at, a.id
      LIMIT 200`,
    [approverRepProfileId],
  );
  return rows;
}

export interface CountDecision {
  readonly adjustment: CountAdjustment;
  readonly adjustments: number;
  readonly mirrors: readonly ErpMirrorResult[];
}

/**
 * Approves or rejects a pending request as `actor`.
 *
 * An approval applies the snapshotted differences and queues them for the ERP; a rejection
 * returns the count to `open` so the rep can recount. Either way the rep is told.
 */
export async function decideCountAdjustment(
  tx: PoolClient,
  tenantId: string,
  adjustmentId: string,
  actor: string,
  decision: "approve" | "reject",
  note: string | null,
): Promise<CountDecision> {
  let written: number;
  try {
    const { rows } = await tx.query<{ written: number }>(
      `SELECT crm.decide_count_adjustment($1, $2, $3, $4) AS written`,
      [adjustmentId, actor, decision, note],
    );
    written = rows[0]!.written;
  } catch (err) {
    throw translateSampleError(err);
  }
  const adjustment = (await getCountAdjustment(tx, adjustmentId))!;
  const mirrors = decision === "approve" ? await mirrorCountAdjustments(tx, tenantId, adjustment.count_id) : [];
  const approved = decision === "approve";
  await raiseNotification(tx, tenantId, {
    recipientRepProfileId: adjustment.rep_profile_id,
    kind: "sample_count_adjustment_decided",
    severity: approved ? "info" : "warning",
    subject: approved ? "Your stock count was approved" : "Your stock count was sent back",
    body: approved
      ? `The difference on your stock count was approved and ${written} adjustment(s) were applied.`
      : `The difference on your stock count was rejected: ${adjustment.rejection_reason ?? ""}. Recount and submit it again.`,
    dedupKey: `sample_count_adjustment:${adjustmentId}:${adjustment.status}`,
    // The request is the subject (0232): an approval settles it, a rejection stays open until
    // the rep recounts — which is what retention asks before pruning the notice.
    subjectTable: "crm.sample_count_adjustment",
    subjectId: adjustmentId,
    payload: { countId: adjustment.count_id, adjustmentId, status: adjustment.status },
  });
  return { adjustment, adjustments: written, mirrors };
}

/**
 * Tells everyone the chain names for a request, once each.
 *
 * The dedup key carries the approver's level, so when escalation adds the next level up
 * only the newcomers are told; the people already asked are not asked again.
 */
export async function notifyApprovers(tx: PoolClient, tenantId: string, adjustmentId: string): Promise<number> {
  const adjustment = await getCountAdjustment(tx, adjustmentId);
  if (adjustment === null || adjustment.status !== "pending") return 0;
  const approvers = await approversFor(tx, adjustmentId);
  const count = await getCount(tx, adjustment.count_id);
  let told = 0;
  for (const approver of approvers) {
    const result = await raiseNotification(tx, tenantId, {
      recipientRepProfileId: approver.rep_profile_id,
      kind: "sample_count_awaiting_approval",
      severity: approver.standing === "supervisor" ? "info" : "warning",
      subject: "A stock count is waiting for your approval",
      body:
        approver.standing === "supervisor"
          ? `A stock count found a difference on ${adjustment.lines.length} lot(s) and needs your approval before it is applied.`
          : approver.standing === "delegate"
            ? `A stock count found a difference on ${adjustment.lines.length} lot(s). The approver is away and named you to decide in their place.`
            : `A stock count is waiting for approval and is now with you (${approver.standing}): it waited past the company's limit, or the approver before you is away.`,
      dedupKey: `sample_count_adjustment:${adjustmentId}:approver:${approver.rep_profile_id}`,
      subjectTable: "crm.sample_count_adjustment",
      subjectId: adjustmentId,
      payload: { countId: adjustment.count_id, adjustmentId, standing: approver.standing, countedAt: count?.counted_at ?? null },
    });
    if (result.created) told += 1;
  }
  return told;
}

/** The scheduler's tick: re-asks the chain for every pending request, so escalation reaches people. */
export async function notifyPendingCountApprovals(tx: PoolClient, tenantId: string): Promise<{ readonly pending: number; readonly told: number }> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM crm.sample_count_adjustment WHERE status = 'pending' ORDER BY requested_at LIMIT 500`,
  );
  let told = 0;
  for (const { id } of rows) told += await notifyApprovers(tx, tenantId, id);
  return { pending: rows.length, told };
}

/** Re-exported so callers that only import this module can name the refusal. */
export { CountAdjustmentError };
