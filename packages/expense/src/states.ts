export const EXPENSE_CLAIM_STATES = [
  "draft",
  "submitted",
  "approved",
  "rejected",
  "posted",
  "reimbursed",
  "withdrawn",
] as const;
export type ExpenseClaimState = (typeof EXPENSE_CLAIM_STATES)[number];

/**
 * Which state changes are legitimate.
 *
 * The list mirrors the `state` CHECK exactly — 0006's six values in the same order, plus
 * 0080's `withdrawn` — because a value this map does not know about would be a state the database
 * accepts and nothing here can move, and the index on `(tenant_id, state, incurred_on)`
 * would quietly accumulate it.
 *
 * Three shapes are deliberate:
 *
 * - **`rejected` is reachable only from `submitted`.** Once the CRM has approved a
 *   claim it has snapshotted an account code and handed the posting to the outbox;
 *   un-approving it would need the ERP side reversed, which is a credit note's job and
 *   not a state change. A claim that should not have been approved is corrected by a
 *   reversing entry in the ledger, not by editing history here. (The ERP's own
 *   `Expense.reject` does accept `approved`, which is the looser of the two rules; the
 *   CRM owns the approval graph per ADR-0001 item 11, so the CRM's holds.)
 * - **`posted` sits between `approved` and `reimbursed`.** `approved` is the human
 *   decision; `posted` is "handed to the ERP". 0006's `idx_expense_claim_unsent`
 *   indexes exactly `state = 'approved' AND erp_journal_entry_id IS NULL`, which only
 *   makes sense if approving and posting are separate acts — a late claim waits for an
 *   open period rather than blocking the approver.
 * - **`rejected` and `reimbursed` are terminal.** A correction is a new claim.
 * - **`withdrawn` is the third terminal state, and reachable only from `posted`** (0080,
 *   docs/ADR-0004): a manager closes a claim a person in the ERP refused. The database also
 *   requires the refusal itself — a dead ERP write for the claim, nothing pending — so a
 *   claim still in front of a person in the ERP cannot be withdrawn under them. It is not
 *   `rejected`, because the claim WAS approved and handed over; and it is terminal, because a
 *   correction is a new claim that names this one (`corrects_claim_id`).
 */
export const EXPENSE_CLAIM_TRANSITIONS: Readonly<
  Record<ExpenseClaimState, readonly ExpenseClaimState[]>
> = {
  draft: ["submitted"],
  submitted: ["approved", "rejected"],
  approved: ["posted"],
  rejected: [],
  posted: ["reimbursed", "withdrawn"],
  reimbursed: [],
  withdrawn: [],
};

/**
 * The states `expense_claim_approved_fields` requires `approved_at` for. 0080 added
 * `withdrawn`: a withdrawn claim was approved in the CRM and handed to the ERP, and saying
 * otherwise would erase an approval two people gave.
 */
export const APPROVED_STATES: readonly ExpenseClaimState[] = ["approved", "posted", "reimbursed", "withdrawn"];

/** The states 0080's `expense_claim_withdrawn_fields` CHECK requires `withdrawn_at` for. */
export const WITHDRAWN_STATES: readonly ExpenseClaimState[] = ["withdrawn"];

/**
 * The states a claim can be CORRECTED from (0080): finished, and not going to be paid. A
 * correction of a claim that might still be paid would leave two payable claims for one spend.
 */
export const CORRECTABLE_STATES: readonly ExpenseClaimState[] = ["rejected", "withdrawn"];

/**
 * The states 0030's `expense_claim_rejected_fields` CHECK requires `rejected_at` for.
 *
 * One state, and a list anyway, so the two pairings read as the same kind of rule and a
 * caller can see that they are disjoint — which is why they cannot contradict each other.
 * `rejected` is terminal, so nothing will be added here.
 */
export const REJECTED_STATES: readonly ExpenseClaimState[] = ["rejected"];

/**
 * States that must carry a snapshotted S&M account code.
 *
 * 0006 phrases its CHECK as `state = 'draft' OR erp_ledger_account_code IS NOT NULL`,
 * so this is every state but `draft` — including `rejected`, which is why the snapshot
 * happens at submit and is never cleared on the way out.
 */
export const SNAPSHOT_REQUIRED_STATES: readonly ExpenseClaimState[] = EXPENSE_CLAIM_STATES.filter(
  (s) => s !== "draft",
);

export class InvalidExpenseClaimTransitionError extends Error {
  constructor(
    readonly from: ExpenseClaimState,
    readonly to: ExpenseClaimState,
  ) {
    const allowed = EXPENSE_CLAIM_TRANSITIONS[from];
    super(
      allowed.length === 0
        ? `a ${from} expense claim is final and cannot become ${to}; raise a new claim instead`
        : `cannot move an expense claim from ${from} to ${to} (allowed: ${allowed.join(", ")})`,
    );
    this.name = "InvalidExpenseClaimTransitionError";
  }
}

export function isExpenseClaimState(value: string): value is ExpenseClaimState {
  return (EXPENSE_CLAIM_STATES as readonly string[]).includes(value);
}

export function canTransitionExpenseClaim(from: ExpenseClaimState, to: ExpenseClaimState): boolean {
  return EXPENSE_CLAIM_TRANSITIONS[from].includes(to);
}

export function assertExpenseClaimTransition(
  from: ExpenseClaimState,
  to: ExpenseClaimState,
): void {
  if (!canTransitionExpenseClaim(from, to)) {
    throw new InvalidExpenseClaimTransitionError(from, to);
  }
}

export function isFinalExpenseClaimState(state: ExpenseClaimState): boolean {
  return EXPENSE_CLAIM_TRANSITIONS[state].length === 0;
}

/** Whether `expense_claim_approved_fields` requires `approved_at` in this state. */
export function requiresApproval(state: ExpenseClaimState): boolean {
  return APPROVED_STATES.includes(state);
}

/** Whether `expense_claim_rejected_fields` requires `rejected_at` in this state. */
export function requiresRejection(state: ExpenseClaimState): boolean {
  return REJECTED_STATES.includes(state);
}

/** Whether `expense_claim_snapshot_before_submit` requires an account code in this state. */
export function requiresAccountSnapshot(state: ExpenseClaimState): boolean {
  return state !== "draft";
}
