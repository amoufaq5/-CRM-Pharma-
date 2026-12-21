import {
  ExpenseBody,
  MAX_ATTACHMENT_BYTES,
  STANDARD_EXPENSE_CATEGORIES,
  expenseSubmitKey,
  type ErpApproval,
  type ErpApprovalStep,
  type ExpenseClaim,
  type ExpenseEntry,
  type ExpenseState,
  type OutboxEntry,
} from "@crm/client";

/**
 * The expenses area's decisions, as pure functions — what a screen offers, what a form produces,
 * what the ERP's state means in a sentence. No DOM and no network, so they are tested directly.
 */

/** The categories the form offers: the standard ones, then any Finance mapped beyond them. */
export function offeredCategories(mapped: readonly string[]): readonly string[] {
  const standard: readonly string[] = STANDARD_EXPENSE_CATEGORIES;
  return [...standard, ...mapped.filter((c) => !standard.includes(c)).sort()];
}

/** Whether Finance has mapped a category — known only once the list has been read. */
export function isMapped(category: string, mapped: readonly string[] | null): boolean | null {
  return mapped === null ? null : mapped.includes(category);
}

export interface ClaimFormInput {
  readonly id: string;
  readonly crmCategory: string;
  readonly amount: string;
  readonly currency: string;
  readonly incurredOn: string;
  readonly description: string;
  readonly erpAccountId: string;
  readonly erpContactId: string;
  readonly hcpName: string;
  readonly correctsClaimId: string | null;
}

export type ClaimFormProblem = "amount" | "currency" | "date" | "hcpPairing" | "hcpNeedsAccount" | "other";

/**
 * The form's fields as the body the API takes, or what is wrong with them.
 *
 * Everything the server would refuse is refused here, because a claim refused from inside the
 * queue hours later is a claim the rep has to remember and re-type. Blank optional fields are
 * omitted rather than sent empty: an empty contact id is not a contact.
 */
export function claimBodyFromForm(
  input: ClaimFormInput,
): { readonly ok: true; readonly body: ExpenseBody } | { readonly ok: false; readonly problems: readonly ClaimFormProblem[]; readonly detail: string } {
  const amount = input.amount.trim().replace(",", ".");
  const currency = input.currency.trim().toUpperCase();
  const problems: ClaimFormProblem[] = [];
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) problems.push("amount");
  if (!/^[A-Z]{3}$/.test(currency)) problems.push("currency");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.incurredOn.trim())) problems.push("date");
  const contact = input.erpContactId.trim();
  const name = input.hcpName.trim();
  const account = input.erpAccountId.trim();
  if ((contact === "") !== (name === "")) problems.push("hcpPairing");
  else if (contact !== "" && account === "") problems.push("hcpNeedsAccount");
  if (problems.length > 0) return { ok: false, problems, detail: "" };

  const description = input.description.trim();
  const parsed = ExpenseBody.safeParse({
    id: input.id,
    crmCategory: input.crmCategory,
    amount,
    currency,
    incurredOn: input.incurredOn.trim(),
    ...(description !== "" ? { description } : {}),
    ...(account !== "" ? { erpAccountId: account } : {}),
    ...(contact !== "" ? { erpContactId: contact, hcpName: name } : {}),
    ...(input.correctsClaimId !== null ? { correctsClaimId: input.correctsClaimId } : {}),
  });
  return parsed.success
    ? { ok: true, body: parsed.data }
    : { ok: false, problems: ["other"], detail: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") };
}

/** A claim the server has not seen yet, with what else is queued for it. */
export interface UnsentClaim {
  readonly entry: ExpenseEntry;
  readonly receiptQueued: boolean;
  readonly submitQueued: boolean;
}

/** This rep's claims still on the phone, newest first. Another rep's rows are not theirs to see. */
export function unsentClaims(outbox: readonly OutboxEntry[], author: string | null): readonly UnsentClaim[] {
  return outbox
    .filter((e): e is ExpenseEntry => e.kind === "expense" && e.createdBy === author)
    .map((entry) => ({
      entry,
      receiptQueued: outbox.some((e) => e.kind === "expense_receipt" && e.claimOf === entry.id),
      submitQueued: outbox.some((e) => e.id === expenseSubmitKey(entry.id)),
    }))
    .sort((a, b) => b.entry.queuedAt - a.entry.queuedAt);
}

/** Whether this phone still holds a receipt or a submit for a claim the server has. */
export function queuedFor(outbox: readonly OutboxEntry[], claimId: string): { readonly receipt: boolean; readonly submit: boolean } {
  return {
    receipt: outbox.some((e) => e.kind === "expense_receipt" && e.claimOf === claimId && e.state === "pending"),
    submit: outbox.some((e) => e.id === expenseSubmitKey(claimId) && e.state === "pending"),
  };
}

/** A queued claim as the shape the list renders, so sent and unsent claims sit in one list. */
export function claimFromEntry(entry: ExpenseEntry): Pick<ExpenseClaim, "id" | "crm_category" | "amount" | "currency" | "incurred_on" | "hcp_name"> {
  return {
    id: entry.body.id,
    crm_category: entry.body.crmCategory,
    amount: entry.body.amount,
    currency: entry.body.currency,
    incurred_on: entry.body.incurredOn,
    hcp_name: entry.body.hcpName ?? null,
  };
}

export type ManagerAction = "approve" | "reject" | "post" | "reimburse" | "retry" | "withdraw";

/**
 * What a person who is NOT the claimant may do to a claim, given where it is.
 *
 * Supervision is the server's to decide — this offers the buttons the claim's state allows, and a
 * refusal from a person who does not supervise the rep is shown as the server worded it. The
 * claimant is offered none: every one of these is a four-eyes act.
 */
export function managerActions(claim: Pick<ExpenseClaim, "state" | "rep_profile_id">, viewer: string | null, erp: ErpApproval | null): readonly ManagerAction[] {
  if (viewer === null || claim.rep_profile_id === viewer) return [];
  switch (claim.state) {
    case "submitted":
      return ["approve", "reject"];
    case "approved":
      return ["post"];
    case "posted":
      if (erp?.stage === "approved_in_erp") return ["reimburse"];
      if (erp?.stage === "refused_in_erp") return ["retry", "withdraw"];
      return [];
    default:
      return [];
  }
}

/** The claimant's own next steps on a claim the server holds. */
export function repActions(
  claim: Pick<ExpenseClaim, "state" | "rep_profile_id" | "correctedBy">,
  viewer: string | null,
  queued: { readonly receipt: boolean; readonly submit: boolean },
): { readonly addReceipt: boolean; readonly replaceReceipt: boolean; readonly submit: boolean; readonly correct: boolean } {
  const own = viewer !== null && claim.rep_profile_id === viewer;
  const corrected = claim.correctedBy !== undefined && claim.correctedBy !== null;
  return {
    addReceipt: own && (claim.state === "draft" || claim.state === "submitted"),
    replaceReceipt: own && claim.state === "draft",
    submit: own && claim.state === "draft" && !queued.submit,
    correct: own && (claim.state === "withdrawn" || claim.state === "rejected") && !corrected,
  };
}

/** The catalog key for a state's plain-language name. */
export function stateKey(state: ExpenseState): `state_${ExpenseState}` {
  return `state_${state}`;
}

export function stepKey(step: ErpApprovalStep): "step_create" | "step_submit" | "step_approve" {
  return step === "create" ? "step_create" : step === "transition:submit" ? "step_submit" : "step_approve";
}

/**
 * Where a claim stands with the ERP, as catalog keys and parameters — never as raw outbox rows.
 *
 * The tone matters as much as the words: a refusal is the one state that needs somebody to act,
 * and a second-approver refusal needs a DIFFERENT somebody, which is the sentence that saves a
 * manager retrying the same thing three times.
 */
export type ErpLine =
  | { readonly key: "erp_not_posted" | "erp_refused_next" | "erp_refused_second" }
  | { readonly key: "erp_approved_in_erp"; readonly date: string }
  | { readonly key: "erp_waiting" | "erp_waiting_second" | "erp_refused"; readonly step: ErpApprovalStep }
  | { readonly key: "erp_refused_reason"; readonly reason: string }
  /** docs/ADR-0016: the ERP record was set to `state` by hand; retrying cannot help. */
  | { readonly key: "erp_moved_by_hand"; readonly state: string }
  | { readonly key: "erp_withdrawn"; readonly date: string; readonly reason: string };

export function erpLines(erp: ErpApproval): { readonly tone: "note" | "good" | "warn" | "error"; readonly lines: readonly ErpLine[] } {
  switch (erp.stage) {
    case "not_posted":
      return { tone: "note", lines: [{ key: "erp_not_posted" }] };
    case "approved_in_erp":
      return { tone: "good", lines: [{ key: "erp_approved_in_erp", date: erp.at.slice(0, 10) }] };
    case "waiting_for_erp_approval":
      return {
        tone: "warn",
        lines: [{ key: erp.secondPersonRequired ? "erp_waiting_second" : "erp_waiting", step: erp.step }],
      };
    case "refused_in_erp":
      return {
        tone: "error",
        lines: [
          { key: "erp_refused", step: erp.step },
          // A record moved by hand is said as that, and its raw reason (which quotes the ERP's code
          // and the relay's marker) is not shown: the sentence is the whole of what a reader needs.
          ...(erp.movedInErpTo != null
            ? [{ key: "erp_moved_by_hand" as const, state: erp.movedInErpTo }]
            : erp.reason !== null
              ? [{ key: "erp_refused_reason" as const, reason: erp.reason }]
              : []),
          { key: erp.secondPersonRequired ? ("erp_refused_second" as const) : ("erp_refused_next" as const) },
        ],
      };
    case "withdrawn":
      return { tone: "note", lines: [{ key: "erp_withdrawn", date: erp.at.slice(0, 10), reason: erp.reason }] };
  }
}

/** How many bytes a base64 string decodes to, without decoding it. */
export function base64Bytes(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

/** Whether a photo fits the server's attachment cap. */
export function fitsAttachmentCap(b64: string): boolean {
  return base64Bytes(b64) <= MAX_ATTACHMENT_BYTES;
}

/** A size a rep reads: "212 KB". */
export function readableSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`;
}

/** The scale that brings the long side of an image within `maxSide`, never enlarging it. */
export function downscaleFactor(width: number, height: number, maxSide: number): number {
  const long = Math.max(width, height);
  return long <= maxSide || long === 0 ? 1 : maxSide / long;
}

/**
 * Whether a ledger date range is one the report route will answer: both real dates, in order,
 * and no more than the server's 400 days apart (`HCP_SPEND_MAX_DAYS`).
 */
export function validPeriod(from: string, to: string): boolean {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(from) || !re.test(to)) return false;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  const days = (b - a) / 86_400_000;
  return days >= 0 && days <= 400;
}
