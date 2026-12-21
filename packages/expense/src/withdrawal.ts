import { raiseNotification } from "@crm/notify";
import type { PoolClient } from "pg";

import {
  ExpenseClaimNotFoundError,
  InvalidWithdrawalReasonError,
  NotRefusedInErpError,
  translateExpenseClaimError,
} from "./errors.js";
import { erpApprovalStatus, type ErpApprovalStep } from "./erp-approval.js";
import { EXPENSE_SOURCE_TABLE } from "./posting.js";
import { assertExpenseClaimTransition } from "./states.js";
import { CLAIM_COLUMNS, requireClaim, type ExpenseClaim } from "./store.js";

/**
 * Closing a claim a person in the ERP refused (0080, docs/ADR-0004).
 *
 * The CRM's half of ADR-0003's open end: a claim whose create, submit or approve was declined in the
 * ERP stayed `posted` for ever, with its dead ERP write in every failed-writes list and the warning
 * about it unprunable. A manager now has two ways out, and this module is the second:
 *
 *   1. ASK AGAIN — revive the dead write (`POST /v1/erp-writes/{id}/retry`). Right when the refusal
 *      was a mistake, or when the ERP's segregation of duties needs a second person.
 *   2. WITHDRAW — this. Right when the refusal was correct. The claim becomes `withdrawn`, terminal,
 *      with who, when and why; its dead ERP writes become `abandoned` in the same transaction so no
 *      stale retry can file a step for a claim the CRM has closed. The rep then corrects it, if
 *      there is anything to correct, with a NEW claim naming this one (`corrects_claim_id`).
 *
 * The rule that it may happen only after a refusal is the database's (0080's trigger); this checks it
 * first so the refusal can say what the claim is actually waiting for.
 */

/** 0080's `expense_claim_withdrawal_reason_shape`. */
export const WITHDRAWAL_REASON_MIN = 10;
export const WITHDRAWAL_REASON_MAX = 1000;

/**
 * Where the ERP `Expense` was left, so a finance user can tidy it up there.
 *
 * Derived from WHICH step was refused: the steps run in order and each waits for the previous one,
 * so a refused `submit` means the create landed (the record is in `draft`), a refused `approve`
 * means the submit landed (`submitted`), and a refused create means there is no ERP record at all.
 * The CRM files nothing further against it — see the ADR for why the ERP's own `reject` is not
 * asked for.
 */
export type ErpRecordLeftIn = "none" | "draft" | "submitted" | "moved";

/**
 * docs/ADR-0016: when the relay read the record back and found it moved by hand, that state is the
 * truth and the step arithmetic is not — the answer is `moved`, and `erpRecordState` names it.
 */
export function erpRecordLeftIn(refusedStep: ErpApprovalStep, movedInErpTo: string | null = null): ErpRecordLeftIn {
  if (movedInErpTo !== null) return "moved";
  switch (refusedStep) {
    case "create":
      return "none";
    case "transition:submit":
      return "draft";
    case "transition:approve":
      return "submitted";
  }
}

export interface WithdrawalResult {
  readonly claim: ExpenseClaim;
  /** The step a person in the ERP refused, which is what made this withdrawable. */
  readonly refusedStep: ErpApprovalStep;
  /** The ERP's (or the person's) reason, as the dead row recorded it. */
  readonly refusedReason: string | null;
  /** How many of the claim's ERP writes were settled as abandoned. */
  readonly abandonedWrites: number;
  /** The deterministic ERP record id, and where it was left. */
  readonly erpExpenseId: string | null;
  readonly erpRecordLeftIn: ErpRecordLeftIn;
  /** The ERP record's state as the relay last read it, when it was moved by hand; else null. */
  readonly erpRecordState: string | null;
}

/**
 * Withdraws a posted claim the ERP refused.
 *
 * Takes a `PoolClient` already inside `withTenantContext`. Four eyes against the claimant is a CHECK
 * (`expense_claim_withdraw_four_eyes`), translated rather than restated, as `approveClaim` does; the
 * route checks it first so it can also check supervision.
 */
export async function withdrawClaim(
  tx: PoolClient,
  tenantId: string,
  claimId: string,
  withdrawnBy: string,
  reason: string,
  now: Date,
): Promise<WithdrawalResult> {
  const trimmed = reason.trim();
  if (trimmed.length < WITHDRAWAL_REASON_MIN || trimmed.length > WITHDRAWAL_REASON_MAX) {
    throw new InvalidWithdrawalReasonError(trimmed.length);
  }

  // FOR UPDATE: two managers withdrawing at once, or a withdrawal racing the sweep that would
  // otherwise read this claim as refused and notify about it again.
  const { rows: locked } = await tx.query<{ id: string }>(
    `SELECT id FROM crm.expense_claim WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [tenantId, claimId],
  );
  if (locked[0] === undefined) throw new ExpenseClaimNotFoundError(claimId);
  const claim = await requireClaim(tx, tenantId, claimId);
  assertExpenseClaimTransition(claim.state, "withdrawn");

  const status = await erpApprovalStatus(tx, tenantId, claim);
  if (status.stage !== "refused_in_erp") {
    throw new NotRefusedInErpError(
      claimId,
      status.stage === "approved_in_erp"
        ? "it was approved in the ERP, so it is money the company has agreed to pay — reverse it in the ERP instead"
        : status.stage === "waiting_for_erp_approval"
          ? `it is waiting for a person in the ERP to approve its "${status.step}" step, and that decision has not been made yet`
          : "it has not been handed to the ERP",
    );
  }

  try {
    const { rows } = await tx.query<ExpenseClaim>(
      `UPDATE crm.expense_claim
          SET state = 'withdrawn', withdrawn_at = $3, withdrawn_by = $4, withdrawal_reason = $5,
              updated_at = now()
        WHERE tenant_id = $1 AND id = $2 AND state = 'posted'
        RETURNING ${CLAIM_COLUMNS}`,
      [tenantId, claimId, now, withdrawnBy, trimmed],
    );
    const withdrawn = rows[0];
    if (withdrawn === undefined) throw new NotRefusedInErpError(claimId, "it moved while this was being decided");

    // The claim's ERP writes that will now never be sent. `dead` only: a delivered row is history
    // and stays as it is, and the trigger has just proved nothing is pending or in flight. The
    // sentence quotes who closed it and why, which is what 0069's terminal refusal reads back to
    // anybody who tries to revive one.
    const why =
      `expense-claim-withdrawn: expense claim ${claimId} was withdrawn in the CRM after the ERP ` +
      `refused it, so this write will never be sent. Reason given: ${trimmed}`;
    const { rowCount } = await tx.query(
      `UPDATE crm.outbox
          SET state = 'abandoned', abandoned_at = $4, abandoned_reason = $5
        WHERE tenant_id = $1 AND source_table = $2 AND source_id = $3 AND state = 'dead'`,
      [tenantId, EXPENSE_SOURCE_TABLE, claimId, now, why.slice(0, 1000)],
    );

    // 0150 (docs/ADR-0016): the claimant is told, in the same transaction as the decision, so a
    // withdrawal that commits is a withdrawal somebody heard about. Once per claim — a claim is
    // withdrawn once, and the key says so.
    await raiseNotification(tx, tenantId, {
      recipientRepProfileId: withdrawn.rep_profile_id,
      kind: "expense_withdrawn",
      severity: "warning",
      subject: `Your expense claim was closed: ${withdrawn.currency} ${withdrawn.amount}`,
      body:
        `Your ${withdrawn.currency} ${withdrawn.amount} claim from ${withdrawn.incurred_on} was refused in the ERP, ` +
        `and your manager has closed it, so it will not be paid. Their reason: ${trimmed.slice(0, 500)} ` +
        `If something can be corrected, file a new claim that corrects this one.`,
      subjectTable: "crm.expense_claim",
      subjectId: withdrawn.id,
      dedupKey: `expense-withdrawn:${withdrawn.id}`,
      payload: {
        amount: withdrawn.amount,
        currency: withdrawn.currency,
        incurredOn: withdrawn.incurred_on,
        refusedStep: status.step,
        withdrawnBy: withdrawnBy,
        ...(status.movedInErpTo !== null ? { erpRecordState: status.movedInErpTo } : {}),
      },
    });

    return {
      claim: withdrawn,
      refusedStep: status.step,
      refusedReason: status.reason,
      abandonedWrites: rowCount ?? 0,
      erpExpenseId: withdrawn.erp_expense_id,
      erpRecordLeftIn: erpRecordLeftIn(status.step, status.movedInErpTo),
      erpRecordState: status.movedInErpTo,
    };
  } catch (err) {
    throw translateExpenseClaimError(err);
  }
}

/** The claims that correct this one (at most one, by 0080's unique constraint). */
export async function correctionOf(
  tx: PoolClient,
  tenantId: string,
  claimId: string,
): Promise<ExpenseClaim | null> {
  const { rows } = await tx.query<ExpenseClaim>(
    `SELECT ${CLAIM_COLUMNS} FROM crm.expense_claim WHERE tenant_id = $1 AND corrects_claim_id = $2`,
    [tenantId, claimId],
  );
  return rows[0] ?? null;
}
