import { z } from "zod";

import { ATTACHMENT_CONTENT_TYPES, ErpRecordId, IsoDate, MAX_ATTACHMENT_BASE64_CHARS, Uuid } from "./api.js";

/**
 * The expense claim wire shapes (docs/ADR-0003, docs/ADR-0004).
 *
 * Their own module rather than more of `api.ts`, because they are one area's contract and the
 * field app's expenses screens are their only reader. The response schemas are `.passthrough()`
 * like the rest of this package's: a client that refused a field the server added would break on
 * every deploy for no gain.
 */

/** `EXPENSE_CLAIM_STATES` in @crm/expense, which mirrors 0006's CHECK plus 0080's `withdrawn`. */
export const EXPENSE_STATES = [
  "draft",
  "submitted",
  "approved",
  "rejected",
  "posted",
  "reimbursed",
  "withdrawn",
] as const;
export type ExpenseState = (typeof EXPENSE_STATES)[number];

/**
 * The CRM's standard categories, in the order a form offers them — `STANDARD_EXPENSE_CATEGORIES`
 * in @crm/expense, where each carries the ERP account it is proposed against (docs/ADR-0004).
 * Restated here as names only, because the browser never needs the codes.
 */
export const STANDARD_EXPENSE_CATEGORIES = [
  "travel",
  "accommodation",
  "mileage",
  "hcp_meal",
  "hospitality",
  "congress",
  "event",
  "promotional_material",
  "other",
] as const;

/** The route's own amount rule: a decimal string, two places at most. Never a float (README rule 4). */
export const ExpenseAmount = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "expected an amount like 120.50");

/** `HCP_NAME_MAX` in @crm/expense (0079). */
export const HCP_NAME_MAX = 200;
/** `WITHDRAWAL_REASON_MIN`/`MAX` in @crm/expense (0080). */
export const WITHDRAWAL_REASON_MIN = 10;
export const WITHDRAWAL_REASON_MAX = 1000;

/**
 * `POST /v1/expenses`. `id` is device-minted (README rule 7): a claim written offline keeps its
 * identity, and the server replays a resend of the same claim onto the same row.
 *
 * Who the spend was for travels as three fields that go together — an account in the rep's
 * territory, the professional's ERP contact id, and their name as the rep wrote it — or not at
 * all. The server enforces the pairing; the form does too, so a rep is told at the keyboard.
 */
export const ExpenseBody = z
  .object({
    id: Uuid,
    crmCategory: z.string().min(1).max(100),
    amount: ExpenseAmount,
    currency: z.string().regex(/^[A-Z]{3}$/, "expected a three-letter currency code"),
    incurredOn: IsoDate,
    description: z.string().max(2000).nullish(),
    erpAccountId: ErpRecordId.nullish(),
    erpContactId: ErpRecordId.nullish(),
    hcpName: z.string().min(1).max(HCP_NAME_MAX).nullish(),
    correctsClaimId: Uuid.nullish(),
  })
  .superRefine((b, ctx) => {
    const contact = b.erpContactId ?? null;
    const name = b.hcpName ?? null;
    if ((contact === null) !== (name === null)) {
      ctx.addIssue({ code: "custom", path: ["hcpName"], message: "a professional needs both a contact id and a name" });
    }
    if (contact !== null && (b.erpAccountId ?? null) === null) {
      ctx.addIssue({ code: "custom", path: ["erpAccountId"], message: "a professional is named through their account" });
    }
  });
export type ExpenseBody = z.infer<typeof ExpenseBody>;

/**
 * `POST /v1/expenses/:id/receipt`. A photo the device has already shrunk under the 512 KiB cap.
 *
 * `supersedes` replaces a receipt the server already holds — allowed while the claim is a draft
 * only, with a reason, and the old image stays in the chain.
 */
export const ExpenseReceiptBody = z.object({
  id: Uuid,
  contentType: z.enum(ATTACHMENT_CONTENT_TYPES),
  contentBase64: z.string().min(1).max(MAX_ATTACHMENT_BASE64_CHARS),
  supersedes: z.object({ attachmentId: Uuid, reason: z.string().min(1).max(500) }).optional(),
});
export type ExpenseReceiptBody = z.infer<typeof ExpenseReceiptBody>;

export const ExpenseClaim = z
  .object({
    id: Uuid,
    rep_profile_id: Uuid,
    crm_category: z.string(),
    amount: z.string(),
    currency: z.string(),
    incurred_on: z.string(),
    description: z.string().nullable(),
    state: z.enum(EXPENSE_STATES),
    erp_ledger_account_code: z.string().nullable(),
    erp_expense_id: z.string().nullable(),
    submitted_at: z.string().nullable(),
    approved_at: z.string().nullable(),
    approved_by: z.string().nullable(),
    /** 0280: the absent supervisor a delegate approved for, when one did. */
    approved_for: z.string().nullable().optional(),
    rejected_at: z.string().nullable(),
    rejected_by: z.string().nullable(),
    rejected_for: z.string().nullable().optional(),
    posted_at: z.string().nullable(),
    erp_approved_at: z.string().nullable(),
    erp_account_id: z.string().nullable().catch(null),
    erp_contact_id: z.string().nullable().catch(null),
    hcp_name: z.string().nullable().catch(null),
    withdrawn_at: z.string().nullable().catch(null),
    withdrawn_by: z.string().nullable().catch(null),
    withdrawal_reason: z.string().nullable().catch(null),
    corrects_claim_id: z.string().nullable().catch(null),
    created_at: z.string(),
    updated_at: z.string(),
    /** `GET /v1/expenses/:id` only: the claim that corrects this one. */
    correctedBy: z.string().nullable().optional(),
    /** `GET /v1/team/expenses` only. */
    rep_display_name: z.string().optional(),
  })
  .passthrough();
export type ExpenseClaim = z.infer<typeof ExpenseClaim>;

export const ExpenseClaimList = z.object({ data: z.array(ExpenseClaim) });

/**
 * `GET /v1/team/expenses/queue` (0280, docs/ADR-0028): the submitted claims the caller can decide
 * now, absence applied, each with the standing in which they decide it.
 */
export const ExpenseQueueClaim = ExpenseClaim.extend({
  queue_standing: z.enum(["supervisor", "delegate"]),
  queue_on_behalf_of: z.string().nullable(),
  queue_on_behalf_of_name: z.string().nullable(),
  queue_away: z.boolean(),
});
export type ExpenseQueueClaim = z.infer<typeof ExpenseQueueClaim>;
export const ExpenseQueueList = z.object({ data: z.array(ExpenseQueueClaim) });

/** One receipt in a claim's chain, newest first, superseded images included. */
export const ExpenseReceipt = z
  .object({
    id: Uuid,
    content_type: z.string(),
    byte_size: z.number(),
    uploaded_by: z.string(),
    uploaded_at: z.string(),
    supersedes_attachment_id: z.string().nullable(),
    superseded_by_attachment_id: z.string().nullable(),
    superseded_reason: z.string().nullable(),
  })
  .passthrough();
export type ExpenseReceipt = z.infer<typeof ExpenseReceipt>;
export const ExpenseReceiptList = z.object({ data: z.array(ExpenseReceipt) });

export const ERP_APPROVAL_STEPS = ["create", "transition:submit", "transition:approve"] as const;
export type ErpApprovalStep = (typeof ERP_APPROVAL_STEPS)[number];

/**
 * Where a claim stands with the ERP — `erpApprovalStatus` in @crm/expense (ADR-0003, ADR-0004).
 *
 * The screen says this plainly rather than showing outbox rows: is a person in the ERP still to
 * approve it, did they, did they refuse and why — and whether the refusal was the ERP's
 * segregation of duties, which a second approver there resolves.
 */
export const ErpApproval = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("not_posted") }),
  z.object({ stage: z.literal("approved_in_erp"), at: z.string() }),
  z.object({
    stage: z.literal("waiting_for_erp_approval"),
    step: z.enum(ERP_APPROVAL_STEPS),
    secondPersonRequired: z.boolean(),
  }),
  z.object({
    stage: z.literal("refused_in_erp"),
    step: z.enum(ERP_APPROVAL_STEPS),
    reason: z.string().nullable(),
    outboxId: z.string(),
    secondPersonRequired: z.boolean(),
    /**
     * docs/ADR-0016: the state somebody set the ERP record to by hand, outside the CRM. Null for an
     * ordinary refusal; optional so a client reads a server from before it.
     */
    movedInErpTo: z.string().nullable().optional(),
  }),
  z.object({ stage: z.literal("withdrawn"), at: z.string(), by: z.string(), reason: z.string() }),
]);
export type ErpApproval = z.infer<typeof ErpApproval>;

export const ErpProgress = z.object({
  data: z.array(z.object({ operation: z.string(), state: z.string() }).passthrough()),
  erpApproval: ErpApproval,
});
export type ErpProgress = z.infer<typeof ErpProgress>;

export const ExpenseCategoryList = z.object({ data: z.array(z.string()) });

export const WithdrawBody = z.object({
  reason: z.string().trim().min(WITHDRAWAL_REASON_MIN).max(WITHDRAWAL_REASON_MAX),
});
export type WithdrawBody = z.infer<typeof WithdrawBody>;

export const WithdrawResult = z
  .object({
    claim: ExpenseClaim,
    refusedStep: z.enum(ERP_APPROVAL_STEPS),
    refusedReason: z.string().nullable(),
    abandonedWrites: z.number().int(),
    erpExpenseId: z.string().nullable(),
    erpRecordLeftIn: z.enum(["none", "draft", "submitted", "moved"]),
    /** docs/ADR-0016: the state the record was moved to by hand, when `erpRecordLeftIn` is `moved`. */
    erpRecordState: z.string().nullable().optional(),
  })
  .passthrough();
export type WithdrawResult = z.infer<typeof WithdrawResult>;

/** `POST /v1/expenses/:id/post` and `/reimburse` answer `{ claim, … }`. */
export const ClaimEnvelope = z.object({ claim: ExpenseClaim }).passthrough();

export const ExpenseAccountMapping = z
  .object({
    crm_category: z.string(),
    erp_ledger_account_code: z.string(),
    erp_cost_center_code: z.string().nullable(),
    is_active: z.boolean(),
    updated_at: z.string(),
  })
  .passthrough();
export type ExpenseAccountMapping = z.infer<typeof ExpenseAccountMapping>;

export const ExpenseMappingSuggestion = z.object({
  crm_category: z.string(),
  erp_ledger_account_code: z.string(),
  erp_account_name: z.string(),
  because: z.enum(["standard", "claimed"]),
});
export type ExpenseMappingSuggestion = z.infer<typeof ExpenseMappingSuggestion>;

export const ExpenseAccountMap = z.object({
  data: z.array(ExpenseAccountMapping),
  unmapped: z.array(z.object({ crm_category: z.string(), draft_claims: z.number() })),
  suggestions: z.array(ExpenseMappingSuggestion).catch([]),
});
export type ExpenseAccountMap = z.infer<typeof ExpenseAccountMap>;

/** `PUT /v1/admin/expense-accounts/:category`. A reason is required (0061). */
export const ExpenseMappingBody = z.object({
  erpLedgerAccountCode: z.string().min(1).max(50),
  erpCostCenterCode: z.string().min(1).max(50).nullish(),
  reason: z.string().min(10).max(1000),
});
export type ExpenseMappingBody = z.infer<typeof ExpenseMappingBody>;

export const HcpSpendRow = z.object({
  erp_contact_id: z.string(),
  hcp_name: z.string(),
  names: z.array(z.string()),
  currency: z.string(),
  total: z.string(),
  reimbursed_total: z.string(),
  claims: z.number(),
  accounts: z.array(z.object({ erp_account_id: z.string(), name: z.string().nullable() })),
  first_incurred_on: z.string(),
  last_incurred_on: z.string(),
});
export type HcpSpendRow = z.infer<typeof HcpSpendRow>;

export const HcpSpendReport = z.object({
  from: z.string(),
  to: z.string(),
  states: z.array(z.string()),
  data: z.array(HcpSpendRow),
  unattributed: z.array(z.object({ currency: z.string(), claims: z.number(), total: z.string() })),
});
export type HcpSpendReport = z.infer<typeof HcpSpendReport>;
