import { withTenantContext } from "@crm/db";
import { raiseForSupervisors, raiseNotification } from "@crm/notify";
import { movedStateOf } from "@crm/relay";
import type { PoolClient } from "pg";

import { ErpWriteDeadLetteredError } from "./errors.js";
import {
  ERP_EXPENSE_ENTITY,
  enqueueExpenseTransition,
  type ErpExpenseTransitionName,
} from "./posting.js";
import { CLAIM_COLUMNS, type ExpenseClaim } from "./store.js";
import { blockedDetail } from "./sweeper.js";

/**
 * Takes a posted claim's ERP `Expense` from `draft` to `approved`, one person-approved step at
 * a time (docs/ADR-0003).
 *
 * WHY THIS EXISTS. The ERP refuses a create outside a lifecycle's initial state
 * (`lifecycle_state_not_initial`), so the CRM creates the `Expense` in `draft` and then asks
 * the ERP to `submit` it and to `approve` it. Both are transitions, and the ERP lets an agent
 * fire no transition on its own: each becomes an agent proposal a person in the ERP approves,
 * and an approved proposal runs as that person (CrossEngin ADR-0501/0502). The relay already
 * files and follows those proposals (`@crm/relay`'s `approval.ts`); what nothing did was
 * decide WHEN to ask for the next step.
 *
 * THE ORDER IS THE OUTBOX'S, NOT THE CLOCK'S. A step is enqueued only once the step before it
 * is DELIVERED — for an agent row that means a person approved the proposal and the ERP ran
 * it (`settled_by = 'person_approved'`), or it was already there when the relay looked
 * (`read_back`). Filing `submit` and `approve` together would put an `approve` in front of a
 * person while the record was still in `draft`, where the ERP can only refuse it
 * (`invalid_transition`), and a refused proposal dead-letters. So the steps are strictly
 * sequential and each one waits on a person.
 *
 * WHY THE OUTBOX AND NOT AN ERP READ. The delivered rows are the evidence: a transition row
 * reaches `delivered` only when the ERP executed it. Reading the ERP's own state would add a
 * network call per claim per pass to learn what the outbox already says, and would make this
 * sweep depend on the ERP being reachable to decide anything at all.
 *
 * IDEMPOTENT BY CONSTRUCTION, as the posting sweep is. Every step is one outbox row unique on
 * `(tenant_id, entity, operation, target_record_id)`, so a second pass — or a second
 * scheduler — collapses onto the row the first one wrote; the relay finds an already-filed
 * proposal by its marker rather than filing another; and `erp_approved_at` is set only where
 * it is still null. A retry therefore never creates a second ERP `Expense` or a second
 * proposal for the same step.
 *
 * A REFUSAL STOPS THE CHAIN where it happened. A person who rejects a proposal, or approves
 * one the ERP then refuses, leaves that step's row `dead` with the reason (the person's note,
 * or the ERP's code). The claim stays `posted` and waiting, the rep and their supervisors are
 * told once, and reviving the dead row (`POST /v1/erp-writes/{id}/retry`) files a fresh
 * proposal; the next pass picks the chain up from there with nobody touching the claim.
 *
 * SEGREGATION OF DUTIES. With the ERP's `--segregation-of-duties`, `approve` (and later
 * `reimburse`) is refused `maker_cannot_approve` when the person approving it is the record's
 * creator — which is the person who approved the CRM's create proposal, unless the agent holds
 * an automatic `Expense.create` grant. A second person must then approve. That refusal is
 * named for what it is, so nobody is sent to look for an error in the claim.
 */

/** The steps that take a CRM-created `Expense` to `approved`, in order. */
export const ERP_APPROVAL_STEPS = ["create", "transition:submit", "transition:approve"] as const;
export type ErpApprovalStep = (typeof ERP_APPROVAL_STEPS)[number];

/** The ERP codes that mean "a different person has to approve this", and what to tell people. */
export const SECOND_PERSON_CODES = ["maker_cannot_approve"] as const;

/** One of this claim's ERP write rows, as the progression reads it. */
export interface ApprovalStepRow {
  readonly id: string;
  readonly operation: string;
  readonly state: string;
  readonly dead_reason: string | null;
  readonly revive_count: number;
  /** `payload ->> 'state'` of the create: `approved` on a claim posted before 0078. */
  readonly payload_state: string | null;
}

export type ApprovalDecision =
  /** The ERP record is approved. `legacy` when the evidence is an `approved` create. */
  | { readonly kind: "approved"; readonly legacy: boolean }
  /** The previous step executed and this one has not been asked for yet. */
  | { readonly kind: "enqueue"; readonly step: Exclude<ErpApprovalStep, "create"> }
  /** This step is queued, or in front of a person in the ERP. */
  | { readonly kind: "waiting"; readonly step: ErpApprovalStep; readonly rowState: string }
  /** This step was refused — by a person, or by the ERP after a person approved it. */
  | {
      readonly kind: "refused";
      readonly step: ErpApprovalStep;
      readonly outboxId: string;
      readonly reason: string | null;
      readonly reviveCount: number;
      /** The ERP's segregation of duties: somebody other than the record's creator must approve. */
      readonly secondPersonRequired: boolean;
      /**
       * docs/ADR-0016: the state the relay found the ERP record in when it read it back — somebody
       * moved it in the ERP outside the CRM (most often `rejected`). Null when it was a person's
       * refusal of the CRM's own request with the record where the step starts.
       */
      readonly movedInErpTo: string | null;
    }
  /** A posted claim with no create row at all — set to `posted` by something other than `postClaim`. */
  | { readonly kind: "no_create" };

/** Whether a dead row's reason is the ERP's segregation-of-duties refusal. */
export function requiresSecondPerson(reason: string | null): boolean {
  return reason !== null && SECOND_PERSON_CODES.some((code) => reason.includes(code));
}

/**
 * The next thing to do for one claim, from its ERP write rows alone. Pure, so every branch is
 * tested without a database.
 */
export function decideErpApproval(rows: readonly ApprovalStepRow[]): ApprovalDecision {
  const byStep = new Map<string, ApprovalStepRow>();
  for (const row of rows) byStep.set(row.operation, row);

  const create = byStep.get("create");
  if (create === undefined) return { kind: "no_create" };
  // A claim posted against an ERP that still accepted a create in `approved` (before
  // CrossEngin ADR-0419): that delivered create IS the approval, and there is no `draft` to
  // submit. Asking for `submit` would only put a proposal in front of a person that the ERP
  // refuses (`invalid_transition`).
  if (create.state === "delivered" && create.payload_state === "approved") {
    return { kind: "approved", legacy: true };
  }

  for (const step of ERP_APPROVAL_STEPS) {
    const row = byStep.get(step);
    if (row === undefined) {
      // `create` is handled above, so a missing row here is a transition never asked for —
      // and every step before it is delivered, or the loop would have stopped there.
      return { kind: "enqueue", step: step as Exclude<ErpApprovalStep, "create"> };
    }
    if (row.state === "dead") {
      return {
        kind: "refused",
        step,
        outboxId: row.id,
        reason: row.dead_reason,
        reviveCount: row.revive_count,
        secondPersonRequired: requiresSecondPerson(row.dead_reason),
        movedInErpTo: movedStateOf(row.dead_reason),
      };
    }
    if (row.state !== "delivered") return { kind: "waiting", step, rowState: row.state };
  }
  return { kind: "approved", legacy: false };
}

/**
 * Where a claim stands with the ERP's person, for the API and the rep's app.
 *
 * `waiting_for_erp_approval` is the state the owner asked to be clear: the claim is handed
 * over and nothing is wrong, but a person in the ERP has to approve `step` before it can be
 * reimbursed. `refused_in_erp` names the step, the reason and whether a second person is
 * needed.
 */
export type ErpApprovalStatus =
  | { readonly stage: "not_posted" }
  /**
   * 0080 (docs/ADR-0004): a manager closed the claim after the ERP refused it. Its ERP writes are
   * abandoned and nothing more will be asked of the ERP for it.
   */
  | {
      readonly stage: "withdrawn";
      readonly at: Date | null;
      readonly by: string | null;
      readonly reason: string | null;
    }
  | { readonly stage: "approved_in_erp"; readonly at: Date | null }
  | {
      readonly stage: "waiting_for_erp_approval";
      /** The step in front of a person now (or queued to be filed). */
      readonly step: ErpApprovalStep;
      readonly secondPersonRequired: false;
    }
  | {
      readonly stage: "refused_in_erp";
      readonly step: ErpApprovalStep;
      readonly reason: string | null;
      readonly outboxId: string;
      readonly secondPersonRequired: boolean;
      /**
       * docs/ADR-0016: the state somebody moved the ERP record to outside the CRM, read back by the
       * relay when the step was refused. Null for an ordinary refusal. Not null means retrying cannot
       * help — the record is not where any step of the CRM's starts — and the claim is withdrawn.
       */
      readonly movedInErpTo: string | null;
    };

/** The claim's step rows, read in the caller's tenant transaction. */
export async function approvalStepRows(
  tx: PoolClient,
  tenantId: string,
  erpExpenseId: string,
): Promise<readonly ApprovalStepRow[]> {
  const { rows } = await tx.query<ApprovalStepRow>(
    `SELECT id::text AS id, operation, state, dead_reason, revive_count,
            payload ->> 'state' AS payload_state
       FROM crm.outbox
      WHERE tenant_id = $1 AND entity = $2 AND target_record_id = $3
        AND operation = ANY($4::text[])
      ORDER BY seq`,
    [tenantId, ERP_EXPENSE_ENTITY, erpExpenseId, [...ERP_APPROVAL_STEPS]],
  );
  return rows;
}

export async function erpApprovalStatus(
  tx: PoolClient,
  tenantId: string,
  claim: ExpenseClaim,
): Promise<ErpApprovalStatus> {
  if (claim.state === "withdrawn") {
    return { stage: "withdrawn", at: claim.withdrawn_at, by: claim.withdrawn_by, reason: claim.withdrawal_reason };
  }
  if (claim.state !== "posted" && claim.state !== "reimbursed") return { stage: "not_posted" };
  if (claim.erp_approved_at !== null) return { stage: "approved_in_erp", at: claim.erp_approved_at };
  if (claim.erp_expense_id === null) return { stage: "not_posted" };
  const decision = decideErpApproval(await approvalStepRows(tx, tenantId, claim.erp_expense_id));
  switch (decision.kind) {
    // Seen approved by the rows, and the sweep has not recorded it yet. Said as approved —
    // the record is — with no timestamp, because none has been recorded.
    case "approved":
      return { stage: "approved_in_erp", at: null };
    case "enqueue":
      return { stage: "waiting_for_erp_approval", step: decision.step, secondPersonRequired: false };
    case "waiting":
      return { stage: "waiting_for_erp_approval", step: decision.step, secondPersonRequired: false };
    case "refused":
      return {
        stage: "refused_in_erp",
        step: decision.step,
        reason: decision.reason,
        outboxId: decision.outboxId,
        secondPersonRequired: decision.secondPersonRequired,
        movedInErpTo: decision.movedInErpTo,
      };
    case "no_create":
      return { stage: "not_posted" };
  }
}

/** Posted claims the ERP has not been seen approving. Oldest posting first. */
export async function claimsAwaitingErpApproval(
  tx: PoolClient,
  tenantId: string,
  limit = 100,
): Promise<readonly ExpenseClaim[]> {
  const { rows } = await tx.query<ExpenseClaim>(
    `SELECT ${CLAIM_COLUMNS} FROM crm.expense_claim
      WHERE tenant_id = $1 AND state = 'posted' AND erp_approved_at IS NULL
      ORDER BY posted_at, created_at
      LIMIT $2`,
    [tenantId, Math.max(1, Math.min(limit, 500))],
  );
  return rows;
}

export type ErpApprovalOutcome =
  | { readonly claimId: string; readonly status: "approved"; readonly legacy: boolean }
  | { readonly claimId: string; readonly status: "requested"; readonly step: ErpApprovalStep; readonly enqueued: boolean }
  | { readonly claimId: string; readonly status: "waiting"; readonly step: ErpApprovalStep }
  | {
      readonly claimId: string;
      readonly status: "refused";
      readonly step: ErpApprovalStep;
      readonly outboxId: string;
      readonly secondPersonRequired: boolean;
      readonly movedInErpTo: string | null;
      readonly notified: number;
    }
  | { readonly claimId: string; readonly status: "failed"; readonly reason: string };

export interface ErpApprovalPassResult {
  readonly considered: number;
  readonly approved: number;
  readonly requested: number;
  readonly waiting: number;
  readonly refused: number;
  readonly failed: number;
  readonly notified: number;
  readonly moreRemaining: boolean;
  readonly outcomes: readonly ErpApprovalOutcome[];
}

export interface ErpApprovalPassOptions {
  readonly asOf?: Date;
  readonly limit?: number;
}

/**
 * One pass over the tenant's posted claims, each in its own transaction so one claim's
 * fault never rolls back another's progress. Takes a plain pool client, as the posting sweep
 * does and for the same reason.
 */
export async function advanceErpApprovals(
  client: PoolClient,
  tenantId: string,
  options: ErpApprovalPassOptions = {},
): Promise<ErpApprovalPassResult> {
  const now = options.asOf ?? new Date();
  const limit = options.limit ?? 200;
  const claims = await withTenantContext(client, tenantId, (tx) =>
    claimsAwaitingErpApproval(tx, tenantId, limit),
  );

  const outcomes: ErpApprovalOutcome[] = [];
  for (const claim of claims) outcomes.push(await advanceOne(client, tenantId, claim, now));

  const count = (status: ErpApprovalOutcome["status"]): number =>
    outcomes.filter((o) => o.status === status).length;
  return {
    considered: claims.length,
    approved: count("approved"),
    requested: count("requested"),
    waiting: count("waiting"),
    refused: count("refused"),
    failed: count("failed"),
    notified: outcomes.reduce((n, o) => n + (o.status === "refused" ? o.notified : 0), 0),
    moreRemaining: claims.length >= limit,
    outcomes,
  };
}

async function advanceOne(
  client: PoolClient,
  tenantId: string,
  claim: ExpenseClaim,
  now: Date,
): Promise<ErpApprovalOutcome> {
  const claimId = claim.id;
  try {
    return await withTenantContext(client, tenantId, async (tx) => {
      const erpExpenseId = claim.erp_expense_id;
      if (erpExpenseId === null) {
        return { claimId, status: "failed", reason: "posted with no erp_expense_id" } as const;
      }
      const decision = decideErpApproval(await approvalStepRows(tx, tenantId, erpExpenseId));
      switch (decision.kind) {
        case "approved": {
          // Guarded on both columns, so a concurrent pass that got here first leaves this one
          // a no-op rather than a second write of a write-once column.
          await tx.query(
            `UPDATE crm.expense_claim
                SET erp_approved_at = $3, updated_at = now()
              WHERE tenant_id = $1 AND id = $2 AND state = 'posted' AND erp_approved_at IS NULL`,
            [tenantId, claimId, now],
          );
          return { claimId, status: "approved", legacy: decision.legacy } as const;
        }
        case "enqueue": {
          const name = decision.step.slice("transition:".length) as ErpExpenseTransitionName;
          const enqueued = await enqueueExpenseTransition(tx, tenantId, claimId, erpExpenseId, name);
          return { claimId, status: "requested", step: decision.step, enqueued } as const;
        }
        case "waiting":
          return { claimId, status: "waiting", step: decision.step } as const;
        case "refused": {
          const notified = await raiseErpApprovalRefused(tx, tenantId, claim, decision);
          return {
            claimId,
            status: "refused",
            step: decision.step,
            outboxId: decision.outboxId,
            secondPersonRequired: decision.secondPersonRequired,
            movedInErpTo: decision.movedInErpTo,
            notified,
          } as const;
        }
        case "no_create":
          return {
            claimId,
            status: "failed",
            reason: "posted, but crm.outbox holds no Expense create for it — it was moved to posted by something other than postClaim",
          } as const;
      }
    });
  } catch (err) {
    // An enqueue that collapsed onto a dead row: another pass raced this one between the read
    // and the write. The next pass reads the dead row and reports it as refused.
    if (err instanceof ErpWriteDeadLetteredError) {
      return { claimId, status: "failed", reason: trim(err.message) };
    }
    return { claimId, status: "failed", reason: trim(String(err)) };
  }
}

const STEP_WORDS: Readonly<Record<ErpApprovalStep, string>> = {
  create: "record",
  "transition:submit": "submit",
  "transition:approve": "approve",
};

/**
 * Tells the rep and their supervisors that a person in the ERP refused a step, once per dead
 * row per revive (the key carries both, as the posting sweep's dead-write key does).
 */
async function raiseErpApprovalRefused(
  tx: PoolClient,
  tenantId: string,
  claim: ExpenseClaim,
  decision: Extract<ApprovalDecision, { kind: "refused" }>,
): Promise<number> {
  const money = `${claim.currency} ${claim.amount}`;
  const word = STEP_WORDS[decision.step];
  const why = decision.reason !== null ? ` Reason: ${decision.reason.slice(0, 300)}` : "";
  const retry =
    `Retry the write (POST /v1/erp-writes/${decision.outboxId}/retry) once it can succeed; the ` +
    `ERP then shows a fresh request to approve and the claim continues on its own.`;
  const detail = blockedDetail(
    claim,
    `expense-erp-approval:${claim.id}:${decision.outboxId}:${decision.reviveCount}`,
    {
      outboxId: decision.outboxId,
      erpEntity: ERP_EXPENSE_ENTITY,
      erpOperation: decision.step,
      deadReason: decision.reason,
      reviveCount: decision.reviveCount,
      secondPersonRequired: decision.secondPersonRequired,
    },
  );

  if (decision.movedInErpTo !== null) {
    return raiseMovedInErp(tx, tenantId, claim, decision, detail, money, word, decision.movedInErpTo);
  }

  const supervisorBody = decision.secondPersonRequired
    ? `The ERP refused the "${word}" step of a ${money} expense from ${claim.incurred_on} under its ` +
      `segregation of duties: the person who created the ERP record cannot also approve it. A ` +
      `SECOND person in the ERP, with the approve permission on Expense, must approve it. ${retry}`
    : `A person in the ERP declined the "${word}" step of a ${money} expense from ` +
      `${claim.incurred_on}, so the claim is posted but cannot be reimbursed.${why} If the ` +
      `decision was a mistake, ${retry.charAt(0).toLowerCase()}${retry.slice(1)}`;

  const told = await raiseNotification(tx, tenantId, {
    ...detail,
    recipientRepProfileId: claim.rep_profile_id,
    severity: "warning",
    subject: decision.secondPersonRequired
      ? `Your expense needs a second approver in the ERP: ${money}`
      : `Your expense was not approved in the ERP: ${money}`,
    body: decision.secondPersonRequired
      ? `Your ${money} claim from ${claim.incurred_on} reached the ERP, but its rules need a ` +
        `different person to approve it than the one who created it there. Your manager has ` +
        `been told; nothing is lost.`
      : `Your ${money} claim from ${claim.incurred_on} reached the ERP, but the "${word}" step ` +
        `was declined there.${why} Your manager has been told.`,
  });
  const escalations = await raiseForSupervisors(tx, tenantId, claim.rep_profile_id, {
    ...detail,
    severity: "urgent",
    subject: decision.secondPersonRequired
      ? `Expense needs a second approver in the ERP (${money})`
      : `Expense refused in the ERP (${money})`,
    body: supervisorBody,
  });
  return (told.created ? 1 : 0) + escalations.filter((e) => e.created).length;
}

/**
 * docs/ADR-0016: the record was moved in the ERP by hand, to a state none of the CRM's steps can
 * run from. Said as that — not as "declined" and not with a retry link, because a retry files a
 * request the ERP can only refuse again. The way out is to withdraw the claim (0080), or to put the
 * record right in the ERP and then retry.
 */
async function raiseMovedInErp(
  tx: PoolClient,
  tenantId: string,
  claim: ExpenseClaim,
  decision: Extract<ApprovalDecision, { kind: "refused" }>,
  detail: ReturnType<typeof blockedDetail>,
  money: string,
  word: string,
  state: string,
): Promise<number> {
  const told = await raiseNotification(tx, tenantId, {
    ...detail,
    recipientRepProfileId: claim.rep_profile_id,
    severity: "warning",
    subject: `Your expense was changed in the ERP: ${money}`,
    body:
      `Your ${money} claim from ${claim.incurred_on} reached the ERP, but somebody there set its record to ` +
      `"${state}" by hand before the "${word}" step ran. Your manager has been told.`,
  });
  const escalations = await raiseForSupervisors(tx, tenantId, claim.rep_profile_id, {
    ...detail,
    severity: "urgent",
    subject: `Expense changed by hand in the ERP (${money})`,
    body:
      `The ERP record of a ${money} expense from ${claim.incurred_on} was set to "${state}" by somebody in the ` +
      `ERP, outside the CRM, so the CRM's "${word}" step can never run against it and retrying will not help. ` +
      `If that was the right decision, withdraw the claim in the CRM (POST /v1/expenses/${claim.id}/withdraw). ` +
      `If it was a mistake, put the record right in the ERP first, then retry the write ` +
      `(POST /v1/erp-writes/${decision.outboxId}/retry).`,
  });
  return (told.created ? 1 : 0) + escalations.filter((e) => e.created).length;
}

/** One line for the scheduler's log. */
export function summariseErpApprovalPass(result: ErpApprovalPassResult): string {
  const named = result.outcomes
    .filter((o) => o.status === "refused" || o.status === "failed")
    .slice(0, 5)
    .map((o) =>
      o.status === "refused"
        ? `${o.claimId}:refused(${o.step}${o.secondPersonRequired ? ",second_person" : ""}${o.movedInErpTo != null ? `,moved:${o.movedInErpTo}` : ""})`
        : `${o.claimId}:failed`,
    );
  return (
    `erp_approval considered=${result.considered} approved=${result.approved} ` +
    `requested=${result.requested} waiting=${result.waiting} refused=${result.refused} ` +
    `failed=${result.failed} notified=${result.notified}` +
    (result.moreRemaining ? " more=true" : "") +
    (named.length > 0 ? ` | ${named.join(" ")}` : "")
  );
}

function trim(message: string): string {
  return message.length <= 500 ? message : `${message.slice(0, 499)}…`;
}
