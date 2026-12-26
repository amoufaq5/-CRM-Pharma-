/**
 * The database refuses these, and the raw message is unhelpful to a caller.
 *
 * Each class corresponds to one rule in 0006. Translating rather than re-checking in
 * TypeScript is the house pattern (`packages/callplan/src/errors.ts`,
 * `packages/role/src/errors.ts`) and the reason holds here too: four-eyes is a CHECK
 * constraint, so it also holds for a psql prompt and for whatever writes this table
 * next, and a second implementation in TypeScript would eventually disagree with the
 * one that actually decides.
 */

export class ExpenseClaimNotFoundError extends Error {
  constructor(id: string) {
    super(`no expense claim ${id}`);
    this.name = "ExpenseClaimNotFoundError";
  }
}

/**
 * Finance has not mapped this CRM category to a Sales & Marketing ledger account.
 *
 * The refusal that makes ADR-0001 item 11's open question safe to leave open:
 * `crm.expense_account_map` is empty until Finance names the codes, and a claim that
 * cannot say which account it belongs to must not become a journal entry. Posting to a
 * guessed account is worse than not posting — an accountant can chase a missing claim,
 * but a claim sitting in the wrong account looks correct.
 */
export class UnmappedCategoryError extends Error {
  constructor(readonly crmCategory: string) {
    super(
      `expense category ${JSON.stringify(crmCategory)} has no active Sales & Marketing ` +
        `ledger-account mapping, so this claim cannot be submitted. Finance must add a row to ` +
        `crm.expense_account_map for ${JSON.stringify(crmCategory)} naming the ` +
        `LedgerAccount.account_code (account_type 'expense') it posts to, and optionally a ` +
        `CostCenter.code. Until then the claim stays in draft: posting it to a guessed account ` +
        `would mis-state the P&L (ADR-0001 item 11).`,
    );
    this.name = "UnmappedCategoryError";
  }
}

/** The approver is the rep whose claim it is. 0006's `expense_claim_four_eyes`. */
export class FourEyesViolationError extends Error {
  constructor(message: string) {
    super(
      `an expense claim cannot be approved by the rep who submitted it (four-eyes). ` +
        `The CRM enforces this because nothing downstream will — the ERP's Expense workflow is ` +
        `a flat role check with no separation of duties (report R7): ${message}`,
    );
    this.name = "FourEyesViolationError";
  }
}

/**
 * The rejecter is the rep whose claim it is. 0030's `expense_claim_reject_four_eyes`.
 *
 * Its own class rather than a reused `FourEyesViolationError`, for the same reason 0030
 * added two columns instead of overloading `approved_by`: a rejection reported as "cannot
 * be approved by the rep who submitted it" sends the reader looking for an approval that
 * was never attempted.
 */
/**
 * A delegate's decision the database refused (0280, docs/ADR-0028): the person it was taken for is
 * not away with the decider named as their expense delegate, or could not have decided the claim
 * themself. The route asks `crm.expense_claim_deciders` first, so this is reached on a race (an
 * absence cancelled between the read and the write) or by a writer that is not the route.
 */
export class ExpenseDelegateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpenseDelegateError";
  }
}

/**
 * A decision the database refused because of who took it, at that moment (0300, docs/ADR-0030): a
 * supervisor who is away while somebody else can decide (`expense-claim-away`), or a delegate who
 * stands in for an absent supervisor without saying for whom (`expense-claim-delegate-unnamed`).
 * The route asks `crm.expense_claim_deciders` first and refuses with a sentence of its own, so this
 * is reached on a race (an absence recorded between the read and the write) or by a writer that is
 * not the route.
 */
export class ExpenseDeciderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpenseDeciderError";
  }
}

export class RejectionFourEyesViolationError extends Error {
  constructor(message: string) {
    super(
      `an expense claim cannot be rejected by the rep who submitted it (four-eyes). ` +
        `Separation of duties applies to the refusal exactly as it does to the approval — a ` +
        `claimant who can reject their own claim decides both outcomes: ${message}`,
    );
    this.name = "RejectionFourEyesViolationError";
  }
}

/**
 * The claim has no snapshotted account code but is leaving `draft`.
 *
 * Reachable only by a writer that bypassed `submitClaim`; the store's own path snapshots
 * first. Kept as a distinct type so that writer gets told which rule it broke rather
 * than a constraint name.
 */
export class MissingAccountSnapshotError extends Error {
  constructor(message: string) {
    super(
      `an expense claim cannot leave draft without a snapshotted ledger account code — ` +
        `submit it through submitClaim, which takes the snapshot: ${message}`,
    );
    this.name = "MissingAccountSnapshotError";
  }
}

/** An approved/posted/reimbursed claim with no approval timestamp, or a rejected one with one. */
export class ApprovalFieldsError extends Error {
  constructor(message: string) {
    super(`approval state and approval timestamp disagree: ${message}`);
    this.name = "ApprovalFieldsError";
  }
}

/**
 * A rejected claim with no rejection timestamp, or an unrejected one carrying one.
 *
 * The counterpart to `ApprovalFieldsError`, over 0030's `expense_claim_rejected_fields`.
 * The two constraints cannot both be violated by one row: `state` is a single value and
 * the state sets are disjoint, so at most one of the timestamps is ever required.
 */
export class RejectionFieldsError extends Error {
  constructor(message: string) {
    super(`rejection state and rejection timestamp disagree: ${message}`);
    this.name = "RejectionFieldsError";
  }
}

/**
 * The amount is not a plain positive decimal.
 *
 * Checked in TypeScript, unusually for this repo, because `CHECK (amount > 0)` does NOT
 * catch it: `'NaN'::numeric > 0` is TRUE in Postgres — verified against the live cluster —
 * since NaN sorts above every non-NaN numeric. A claim for NaN would be accepted by 0006
 * and would then poison every sum over the table.
 */
export class InvalidAmountError extends Error {
  constructor(readonly value: string) {
    super(
      `amount must be a positive decimal with at most 2 places, got ${JSON.stringify(value)} ` +
        `(note: 'NaN' passes 0006's CHECK (amount > 0), which is why this is refused here)`,
    );
    this.name = "InvalidAmountError";
  }
}

/**
 * The currency is not three uppercase letters.
 *
 * Also a TypeScript check, for the same reason: `currency` is `char(3)`, and
 * `'us'::char(3)` is silently padded rather than rejected — verified live. A two-letter
 * currency would reach the ERP as `'us '` and read as a code that does not exist.
 */
export class InvalidCurrencyError extends Error {
  constructor(readonly value: string) {
    super(
      `currency must be a 3-letter uppercase ISO-4217 code, got ${JSON.stringify(value)} ` +
        `(char(3) pads a shorter value rather than refusing it)`,
    );
    this.name = "InvalidCurrencyError";
  }
}

export class InvalidDateError extends Error {
  constructor(
    readonly field: string,
    readonly value: string,
  ) {
    super(`${field} must be YYYY-MM-DD, got ${JSON.stringify(value)}`);
    this.name = "InvalidDateError";
  }
}

/**
 * The rep has no `erp_employee_id`, so there is nothing to hang the ERP `Expense` on.
 *
 * `Expense.employee_id` is a required reference to `Employee`. A null here means the
 * mapping in 0003 was never reconciled, or was reconciled and the Employee could not be
 * found — an orphan. Either way the posting is refused rather than sent with a null
 * reference, which the ERP would reject as `validation_failed` and the relay would
 * dead-letter against the rep.
 */
export class RepNotMappedToEmployeeError extends Error {
  constructor(readonly repProfileId: string) {
    super(
      `rep ${repProfileId} has no erp_employee_id, so an ERP Expense cannot be created for ` +
        `their claim. Reconcile crm.rep_profile against the ERP's Employee records first ` +
        `(0003: employee_number is the join key).`,
    );
    this.name = "RepNotMappedToEmployeeError";
  }
}

/**
 * The claim was posted but carries no ERP record id to address.
 *
 * Only reachable if something set `state = 'posted'` without going through `postClaim`.
 * Refused rather than re-minted: re-minting would be guessing which ERP record this
 * claim became, and the deterministic id is the only thing making redelivery safe.
 */
export class MissingErpExpenseIdError extends Error {
  constructor(readonly claimId: string) {
    super(
      `expense claim ${claimId} is posted but has no erp_expense_id, so there is no ERP record ` +
        `to transition. It was moved to 'posted' by something other than postClaim.`,
    );
    this.name = "MissingErpExpenseIdError";
  }
}

/**
 * The claim is posted, but no person in the ERP has approved the record yet.
 *
 * The ERP's `reimburse` accepts only `approved`, and a posted claim's ERP `Expense` sits in
 * `draft` or `submitted` until somebody in the ERP approves the `submit` and `approve`
 * proposals the `expense_post` sweep files (docs/ADR-0003). Refused rather than queued:
 * a `reimburse` filed early would be one more proposal a person can only see fail.
 * `GET /v1/expenses/{id}/erp` says which step it is waiting on.
 */
export class ErpApprovalPendingError extends Error {
  constructor(readonly claimId: string) {
    super(
      `expense claim ${claimId} is posted but a person in the ERP has not approved its Expense ` +
        `yet, and the ERP reimburses only an approved one. GET /v1/expenses/${claimId}/erp says ` +
        `which step it is waiting for.`,
    );
    this.name = "ErpApprovalPendingError";
  }
}

/**
 * The outbox already holds this write, and the ERP refused it permanently.
 *
 * THE SECOND COLLAPSE IS NOT THE FIRST. `enqueueOutbox` is unique on
 * `(tenant_id, entity, operation, target_record_id)`, so a repeated posting intent
 * collapses onto the row already there — which is the whole point of the key, and
 * harmless while that row is `pending`, `in_flight` or `delivered`. It is not harmless
 * when the row is `dead`: the relay has stopped retrying it, nothing else ever will, and
 * the enqueue that "collapsed" achieved literally nothing. Reading that as the ordinary
 * duplicate would move the claim to `posted` — settled in the CRM, absent from the ERP,
 * and out of `unpostedApprovedClaims`, so no later sweep would look at it again.
 *
 * Refused instead, which leaves the claim `approved`: the sweep retries it every pass,
 * `crm.notification_subject_open` keeps the `expense_post_blocked` signal alive while it
 * stays that way (0031), and a revive of the dead letter (rule 31 — it carries an actor)
 * unblocks it without anyone touching the claim.
 *
 * Carries `reviveCount` because a row that has died twice is different news from one that
 * has died once, and the notification's dedup key says so.
 */
export class ErpWriteDeadLetteredError extends Error {
  constructor(
    readonly claimId: string,
    readonly outboxId: string,
    readonly entity: string,
    readonly operation: string,
    readonly deadReason: string | null,
    readonly reviveCount: number,
  ) {
    super(
      `the ${operation} ${entity} for expense claim ${claimId} is already in crm.outbox as ` +
        `row ${outboxId}, and the ERP refused it permanently` +
        (deadReason !== null ? `: ${deadReason.slice(0, 300)}` : "") +
        `. Enqueuing it again does nothing — a dead row is never retried — so the claim is ` +
        `left approved rather than marked posted against a write the ERP will never have. ` +
        `Fix the cause at the ERP, then retry the write (POST /v1/erp-writes/${outboxId}/retry` +
        `); the next expense_post sweep will post the claim` +
        (reviveCount > 0 ? ` (already retried ${reviveCount}×)` : "") +
        `.`,
    );
    this.name = "ErpWriteDeadLetteredError";
  }
}

/**
 * An account or cost-centre code that could not be an ERP one.
 *
 * `LedgerAccount.account_code` and `CostCenter.code` are both `text` with
 * `maxLength: 32` in `pack-erp-core`, so a longer value is a 422 at posting time —
 * weeks after Finance typed it, against a claim a rep is waiting on. Refused when the
 * mapping is written instead, which is when someone is there to fix it.
 */
export class InvalidAccountCodeError extends Error {
  constructor(
    readonly field: string,
    readonly value: string,
  ) {
    super(
      `${field} must be 1-32 characters with no surrounding whitespace, got ` +
        `${JSON.stringify(value)} (pack-erp-core declares both LedgerAccount.account_code and ` +
        `CostCenter.code as text maxLength 32)`,
    );
    this.name = "InvalidAccountCodeError";
  }
}

/** A CRM category that is blank or only whitespace — it would key a row nothing can find. */
export class InvalidCategoryError extends Error {
  constructor(readonly value: string) {
    super(`crm_category must be 1-120 non-blank characters, got ${JSON.stringify(value)}`);
    this.name = "InvalidCategoryError";
  }
}

/**
 * Who the spend was for, stated incoherently (0079).
 *
 * The three facts go together: an HCP is named by their ERP Contact id AND by a name a reader
 * can recognise (the CRM has no contact mirror to resolve the id), and is reached through an
 * account. The database refuses each half on its own; this says which half, before it gets
 * there.
 */
export class InvalidBeneficiaryError extends Error {
  constructor(readonly detail: string) {
    super(`who this expense was for is incomplete: ${detail}`);
    this.name = "InvalidBeneficiaryError";
  }
}

/**
 * The claim names an account its rep did not cover on the day the money was spent (0079).
 *
 * The territory is the only thing the CRM can check about who the spend was for, and it is
 * dated by `incurred_on`, as a visit's is by the day it happened.
 */
export class ExpenseAccountOutsideTerritoryError extends Error {
  constructor(
    readonly erpAccountId: string,
    readonly incurredOn: string,
  ) {
    super(
      `account ${erpAccountId} was not in your territory on ${incurredOn}, so a claim incurred ` +
        `that day cannot name it — choose an account you covered that day, or leave the account ` +
        `blank if the spend was for no customer`,
    );
    this.name = "ExpenseAccountOutsideTerritoryError";
  }
}

/**
 * A device-minted claim id that already names a DIFFERENT claim.
 *
 * The same id with the same substance is a replay and is answered with the stored claim; this is
 * the other case — two different claims under one id, which only a device bug or a guessed id can
 * produce. Refused rather than overwritten: overwriting would rewrite a claim somebody may already
 * have approved.
 */
export class ClaimIdReusedError extends Error {
  constructor(readonly claimId: string) {
    super(
      `expense claim id ${claimId} is already used by a different claim; mint a new id for a new ` +
        `claim (an identical resend of the same claim is accepted as a replay)`,
    );
    this.name = "ClaimIdReusedError";
  }
}

/**
 * A withdrawal asked of a claim the ERP has not refused (0080, docs/ADR-0004).
 *
 * `posted -> withdrawn` is the CRM closing a claim a person in the ERP declined. A claim still
 * waiting for a person there, or one they approved, is not that — withdrawing it would race their
 * decision or cancel money already agreed — and the message says which it is.
 */
export class NotRefusedInErpError extends Error {
  constructor(
    readonly claimId: string | null,
    readonly why: string,
  ) {
    super(
      `${claimId === null ? "this expense claim" : `expense claim ${claimId}`} cannot be withdrawn: ` +
        `${why}. A claim is withdrawn only after a person in the ERP refused one of its steps` +
        (claimId === null ? "" : `; see GET /v1/expenses/${claimId}/erp`),
    );
    this.name = "NotRefusedInErpError";
  }
}

/** The withdrawer is the claimant. 0080's `expense_claim_withdraw_four_eyes`. */
export class WithdrawalFourEyesViolationError extends Error {
  constructor(message: string) {
    super(
      `an expense claim cannot be withdrawn by the rep who filed it (four-eyes): closing a claim ` +
        `decides that it will not be paid, which is the claimant's own money: ${message}`,
    );
    this.name = "WithdrawalFourEyesViolationError";
  }
}

/** A withdrawal with no sentence, or one too long to be a sentence (0080's reason shape). */
export class InvalidWithdrawalReasonError extends Error {
  constructor(readonly length: number) {
    super(
      `a withdrawal needs a reason of 10 to 1000 characters (got ${length}): it is the record of ` +
        `why a claim two managers approved will not be paid, read by the rep and by an auditor`,
    );
    this.name = "InvalidWithdrawalReasonError";
  }
}

/**
 * A correction of a claim that cannot be corrected (0080).
 *
 * Only a `withdrawn` or `rejected` claim of the same rep, and only once: correcting a live claim
 * would leave two payable claims for one spend.
 */
export class CorrectionNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorrectionNotAllowedError";
  }
}

interface PgErrorShape {
  readonly code?: string;
  readonly constraint?: string;
  readonly message?: string;
}

/** Recognises 0006's and 0030's refusals. Anything unrecognised passes through unchanged. */
export function translateExpenseClaimError(err: unknown): Error {
  const e = err as PgErrorShape;
  const message = e?.message ?? "";
  const constraint = e?.constraint ?? "";

  // The two reject constraints are matched BEFORE their approve counterparts. Neither
  // name is a substring of the other today, but they differ by one infix and the
  // approve branches match on substrings — so a future rename is one letter away from
  // reporting a rejection as a failed approval.
  if (
    constraint === "expense_claim_reject_four_eyes" ||
    message.includes("expense_claim_reject_four_eyes")
  ) {
    return new RejectionFourEyesViolationError(message);
  }
  if (
    constraint === "expense_claim_rejected_fields" ||
    message.includes("expense_claim_rejected_fields")
  ) {
    return new RejectionFieldsError(message);
  }
  if (constraint === "expense_claim_four_eyes" || message.includes("expense_claim_four_eyes")) {
    return new FourEyesViolationError(message);
  }
  if (
    constraint === "expense_claim_snapshot_before_submit" ||
    message.includes("expense_claim_snapshot_before_submit")
  ) {
    return new MissingAccountSnapshotError(message);
  }
  if (
    constraint === "expense_claim_approved_fields" ||
    message.includes("expense_claim_approved_fields")
  ) {
    return new ApprovalFieldsError(message);
  }
  // 0280. A delegate's decision, held by its trigger.
  // 0300. Who decides, held by its trigger. Matched first: `expense-claim-delegate-unnamed:` would
  // otherwise read as 0280's `expense-claim-delegate` prefix family below.
  for (const prefix of ["expense-claim-away:", "expense-claim-delegate-unnamed:"]) {
    if (message.includes(prefix)) return new ExpenseDeciderError(message.slice(message.indexOf(prefix)));
  }
  for (const prefix of ["expense-claim-delegate-standing:", "expense-claim-delegate:", "expense-claim-born-decided:"]) {
    if (message.includes(prefix)) return new ExpenseDelegateError(message.slice(message.indexOf(prefix)));
  }
  // 0079. Who the spend was for. The territory trigger's prefix first, then the three CHECKs.
  if (message.includes("expense-claim-account:")) {
    return new InvalidBeneficiaryError(message.slice(message.indexOf("expense-claim-account:")));
  }
  // 0151 (docs/ADR-0016): the contact named is not one the ERP has published, or is at another account.
  if (message.includes("expense-claim-contact:")) {
    return new InvalidBeneficiaryError(message.slice(message.indexOf("expense-claim-contact:")));
  }
  for (const name of [
    "expense_claim_hcp_is_named",
    "expense_claim_hcp_at_an_account",
    "expense_claim_hcp_name_shape",
  ]) {
    if (constraint === name || message.includes(name)) {
      return new InvalidBeneficiaryError(`the database refused it (${name})`);
    }
  }
  // 0080. The withdrawal's own refusals.
  if (message.includes("expense-claim-withdrawal:")) {
    return new NotRefusedInErpError(null, message.slice(message.indexOf("expense-claim-withdrawal:")));
  }
  if (
    constraint === "expense_claim_withdraw_four_eyes" ||
    message.includes("expense_claim_withdraw_four_eyes")
  ) {
    return new WithdrawalFourEyesViolationError(message);
  }
  if (
    constraint === "expense_claim_withdrawal_reason_shape" ||
    message.includes("expense_claim_withdrawal_reason_shape")
  ) {
    return new InvalidWithdrawalReasonError(-1);
  }
  if (
    message.includes("expense-claim-correction:") ||
    constraint === "expense_claim_one_correction" ||
    message.includes("expense_claim_one_correction") ||
    constraint === "expense_claim_corrects_claim_id_fkey"
  ) {
    return new CorrectionNotAllowedError(
      constraint === "expense_claim_one_correction" || message.includes("expense_claim_one_correction")
        ? "this claim has already been corrected once; the correction is its own claim and is where any further change goes"
        : message.includes("expense-claim-correction:")
          ? message.slice(message.indexOf("expense-claim-correction:"))
          : "the claim to correct does not exist in this tenant",
    );
  }
  // 23514 is a CHECK violation; the only unnamed one on this table is `amount > 0`.
  if (e?.code === "23514" && message.includes("amount")) {
    return new InvalidAmountError("<= 0");
  }

  return err instanceof Error ? err : new Error(String(err));
}
