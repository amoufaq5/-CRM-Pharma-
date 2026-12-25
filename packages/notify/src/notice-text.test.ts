import { describe, expect, it } from "vitest";
import type { PoolClient } from "pg";

import { NOTIFICATION_KINDS, type NotificationKind } from "./kinds.js";
import { NOTICE_LOCALES, NOTICE_TEXT, noticeText, renderStoredNotice, showNotice, type NoticeParams } from "./notice-text.js";
import { raiseNotification } from "./raise.js";

/**
 * The fence over what the server says (docs/ADR-0027): every notification kind has its text in
 * every language the app is in, and each language says the same facts.
 *
 * `SAMPLES` is typed as a map over every `NotificationKind`, so a kind added without a sample here
 * is a compile error in this test as well as a missing entry in `NOTICE_TEXT`. Each kind lists one
 * sample per variant its text branches on, so a branch written in English and forgotten in Arabic
 * is rendered here.
 */
const SAMPLES: { readonly [K in NotificationKind]: readonly NoticeParams[K][] } = {
  disposal_obligation_raised: [
    { continuation: false, lotNumber: "LOT-A7", quantity: "12", expiryDate: "2026-03-31", dueBy: "2026-04-30" },
    { continuation: true, lotNumber: "LOT-A7", quantity: "5", discoveredOn: "2026-04-01", dueBy: "2026-04-30" },
  ],
  disposal_obligation_overdue: [
    { audience: "holder", lotNumber: "LOT-B2", dueBy: "2026-05-15" },
    { audience: "supervisor", lotNumber: "LOT-B2", dueBy: "2026-05-15" },
  ],
  call_plan_submitted: [{ repName: "Omar Saleh", cycleCode: "C-2026-03" }],
  call_plan_approved: [
    { cycleCode: "C-2026-03", note: null },
    { cycleCode: "C-2026-03", note: "Add Dr Nour" },
  ],
  call_plan_returned: [
    { cycleCode: "C-2026-03", note: null },
    { cycleCode: "C-2026-03", note: "Too many calls on Thursday" },
  ],
  sample_transfer_awaiting_acceptance: [{ sender: "Lina Aziz", quantity: "7", lotNumber: "LOT-C9" }],
  sample_transfer_recalled: [{ sender: "Lina Aziz", quantity: "7", lotNumber: "LOT-C9" }],
  erp_write_failed: [
    { audience: "rep", operation: "create", entity: "StockMovement", reason: "stock_insufficient: warehouse WH-2" },
    { audience: "supervisor", operation: "create", entity: "StockMovement", reason: "stock_insufficient: warehouse WH-2" },
  ],
  expense_post_blocked: [
    { case: "dead_write", audience: "rep", money: "AED 420.00", incurredOn: "2026-02-10", operation: "create", entity: "Expense", outboxId: "9a1b", reason: "ledger account locked" },
    { case: "dead_write", audience: "supervisor", money: "AED 420.00", incurredOn: "2026-02-10", operation: "create", entity: "Expense", outboxId: "9a1b", reason: null },
    { case: "unmapped_rep", audience: "rep", money: "AED 420.00", incurredOn: "2026-02-10" },
    { case: "unmapped_rep", audience: "supervisor", money: "AED 420.00", incurredOn: "2026-02-10" },
    { case: "erp_refused", audience: "rep", money: "SAR 90.50", incurredOn: "2026-03-01", step: "approve", secondPersonRequired: false, outboxId: "7f2c", reason: "over the policy limit" },
    { case: "erp_refused", audience: "rep", money: "SAR 90.50", incurredOn: "2026-03-01", step: "approve", secondPersonRequired: true, outboxId: "7f2c", reason: null },
    { case: "erp_refused", audience: "supervisor", money: "SAR 90.50", incurredOn: "2026-03-01", step: "submit", secondPersonRequired: false, outboxId: "7f2c", reason: "over the policy limit" },
    { case: "erp_refused", audience: "supervisor", money: "SAR 90.50", incurredOn: "2026-03-01", step: "approve", secondPersonRequired: true, outboxId: "7f2c", reason: null },
    { case: "moved_in_erp", audience: "rep", money: "EGP 1500.00", incurredOn: "2026-01-20", step: "record", state: "voided", claimId: "c-42", outboxId: "3d4e" },
    { case: "moved_in_erp", audience: "supervisor", money: "EGP 1500.00", incurredOn: "2026-01-20", step: "record", state: "voided", claimId: "c-42", outboxId: "3d4e" },
  ],
  config_change_awaiting_approval: (["can_decide", "delegate", "away", "all_away", "blocked"] as const).flatMap((why) => [
    {
      why,
      proposedBy: "Sara Haddad",
      columns: ["enabled", "grace_days"],
      table: "crm.write_off_policy",
      reason: "turn the job on for the audit",
      role: "compliance",
      onBehalfOf: "Karim Nasser",
      backAt: "2026-06-02 09:00",
    },
    {
      why,
      proposedBy: "Sara Haddad",
      columns: ["enabled"],
      table: "crm.write_off_policy",
      reason: "turn the job on for the audit",
      role: "compliance",
      onBehalfOf: null,
      backAt: null,
    },
  ]),
  config_change_approval_overdue: [
    { proposedBy: "Sara Haddad", columns: ["enabled"], table: "crm.write_off_policy", reason: "turn the job on", role: "compliance", waitingDays: 9 },
  ],
  referential_orphans_found: [
    { orphanCount: 3, checkedCount: 410, sourceTable: "visit", sourceColumn: "erp_account_id", snapshotTable: "account_snapshot", erpEntity: "Account", snapshotAgeMinutes: 42, examples: ["acc_1", "acc_2"] },
    { orphanCount: 1, checkedCount: 9, sourceTable: "visit", sourceColumn: "erp_contact_id", snapshotTable: "contact_snapshot", erpEntity: "Contact", snapshotAgeMinutes: null, examples: ["con_9"] },
  ],
  sample_issue_awaiting_receipt: [{ quantity: "24", lotNumber: "LOT-D4" }],
  sample_issue_disputed: (["short", "damaged", "wrong_lot", "wrong_expiry", "wrong_serials"] as const).map((dispute) => ({
    repName: "Omar Saleh",
    dispute,
    quantity: "24",
    lotNumber: dispute === "wrong_lot" ? null : "LOT-D4",
    receivedQuantity: "20",
  })),
  sample_reconciliation_difference: [
    {
      repName: "Omar Saleh",
      findings: [
        { kind: "balance_differs", detail: "the ERP put 10 of item itm_5 at the location; the CRM received 8", itemId: "itm_5" },
        { kind: "location_disagrees", detail: "an administrator set this rep's stock location", itemId: null },
      ],
    },
  ],
  erp_tenant_standing_changed: [
    { case: "queued_for_deletion", erpStatus: "pending_deletion" },
    { case: "suspended", erpStatus: "suspended" },
    { case: "archived", erpStatus: "archived" },
    { case: "deleted", erpStatus: null },
    { case: "presumed_erased", erpStatus: null },
    { case: "key_refused", erpStatus: null },
    { case: "released", erpStatus: null },
  ],
  billing_band_changed: [
    { event: "moved_up", users: 11, fromMaxUsers: 10, toMaxUsers: 25, freeUntil: null },
    { event: "moved_up_in_free_month", users: 11, fromMaxUsers: 10, toMaxUsers: 25, freeUntil: "2027-01-15T09:00:00.000Z" },
    { event: "over_trial_cap", users: 12, fromMaxUsers: 10, toMaxUsers: 25, freeUntil: null },
    { event: "needs_quote", users: 230, fromMaxUsers: 200, toMaxUsers: null, freeUntil: null },
    { event: "move_up_not_configured", users: 30, fromMaxUsers: 25, toMaxUsers: 50, freeUntil: null },
  ],
  expense_withdrawn: [{ currency: "AED", amount: "120.00", incurredOn: "2026-02-03", reason: "Duplicate of an earlier claim." }],
  billing_trial_stuck: [{ attempts: 5, reason: "No such price: price_123" }],
  marketing_request_awaiting_decision: (["decider", "delegate", "away"] as const).flatMap((standing) =>
    (["manager", "marketing"] as const).map((step) => ({
      step,
      standing,
      repName: "Omar Saleh",
      estimatedCost: "2500.00",
      currency: "AED",
      requestType: "cme_meeting" as const,
      hcpName: "Dr Nour Khalil",
      plannedOn: "2026-09-14",
      onBehalfOf: standing === "delegate" ? "Karim Nasser" : null,
    })),
  ),
  marketing_request_decided: [
    { event: "approved", hcpName: "Dr Nour Khalil", estimatedCost: "2500.00", currency: "AED" },
    { event: "refused", hcpName: "Dr Nour Khalil", step: "marketing", reason: "Over the doctor's cap." },
    { event: "refused", hcpName: "Dr Nour Khalil", step: null, reason: "Over the doctor's cap." },
  ],
  sample_count_awaiting_approval: (["supervisor", "escalated", "administrator", "delegate"] as const).map((standing) => ({ standing, lots: 3 })),
  sample_count_adjustment_decided: [
    { approved: true, adjustments: 2 },
    { approved: false, reason: "Count the fridge too" },
  ],
  hcp_licence_expiring: [
    { hcpName: "Dr Nour Khalil", licenceNumber: "DHA-55120", issuingAuthority: "DHA", validTo: "2026-07-01", daysLeft: 6 },
  ],
  disclosure_deadline_approaching: [
    { year: 2026, deadline: "2027-06-30", daysLeft: 29, outstanding: ["SA"], unplaced: 2, finalCountries: ["AE"], nationalFor: [] },
    { year: 2026, deadline: "2027-03-31", daysLeft: 12, outstanding: ["EG"], unplaced: 0, finalCountries: [], nationalFor: ["EG"] },
  ],
  disclosure_deadline_passed: [
    { year: 2025, deadline: "2026-06-30", daysLeft: -40, outstanding: ["SA", "KW"], unplaced: 0, finalCountries: ["AE"], nationalFor: [] },
    { year: 2024, deadline: "2025-06-30", daysLeft: -500, outstanding: [], unplaced: 4, finalCountries: [], nationalFor: [] },
  ],
  place_link_redirected: [
    { doctor: "Dr Nour Khalil", queuedPharmacyName: "Al Noor Pharmacy", pharmacyName: "Al-Noor Pharmacy (Deira)", reason: "a pharmacy with this licence is already registered" },
  ],
  expense_claim_awaiting_decision: [
    { standing: "decider", repName: "Ada Lovelace", amount: "120.50", currency: "SAR", category: "meals", incurredOn: "2026-12-01", onBehalfOf: null },
    { standing: "delegate", repName: "Ada Lovelace", amount: "120.50", currency: "SAR", category: "meals", incurredOn: "2026-12-01", onBehalfOf: "Grace Hopper" },
    { standing: "away", repName: "Ada Lovelace", amount: "120.50", currency: "SAR", category: "meals", incurredOn: "2026-12-01", onBehalfOf: null },
  ],
  marketing_deciders_all_away: [
    { step: "marketing", repName: "Ada Lovelace", estimatedCost: "900.00", currency: "AED", requestType: "cme_meeting", hcpName: "Dr Nour Khalil", plannedOn: "2027-01-10", deciders: 2, backAt: "2026-12-30 18:00 (Asia/Dubai)" },
    { step: "manager", repName: "Ada Lovelace", estimatedCost: "900.00", currency: "AED", requestType: "materials", hcpName: "Dr Nour Khalil", plannedOn: "2027-01-10", deciders: 1, backAt: null },
    { step: "manager", repName: "Ada Lovelace", estimatedCost: "900.00", currency: "AED", requestType: "materials", hcpName: "Dr Nour Khalil", plannedOn: "2027-01-10", deciders: 1, backAt: "2026-12-30 18:00 (Asia/Dubai)" },
  ],
};

const ARABIC = /[\u0600-\u06FF]/;

/**
 * Keys whose value the Arabic text TRANSLATES rather than quotes (a step, a status, a case), so the
 * value's English spelling is not expected in it; and the reconciliation's `detail`, an English
 * sentence the Arabic replaces with the finding's name.
 */
const TRANSLATED_KEYS = new Set([
  "case",
  "event",
  "why",
  "audience",
  "standing",
  "step",
  "requestType",
  "dispute",
  "kind",
  "detail",
  "continuation",
  "approved",
  "erpStatus",
]);

/** Every quoted fact in a sample: the leaf strings and numbers, except translated ones. */
function facts(value: unknown, key = ""): string[] {
  if (TRANSLATED_KEYS.has(key)) return [];
  if (typeof value === "string") return value.length >= 2 ? [value] : [];
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap((v) => facts(v, key));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => facts(v, k));
  return [];
}

describe("notice texts (docs/ADR-0027)", () => {
  it("cover every notification kind, with a sample for each", () => {
    expect(Object.keys(NOTICE_TEXT).sort()).toEqual([...NOTIFICATION_KINDS].sort());
    expect(Object.keys(SAMPLES).sort()).toEqual([...NOTIFICATION_KINDS].sort());
    for (const kind of NOTIFICATION_KINDS) {
      expect(SAMPLES[kind].length, kind).toBeGreaterThan(0);
      for (const locale of NOTICE_LOCALES) expect(typeof NOTICE_TEXT[kind][locale], `${kind}.${locale}`).toBe("function");
    }
  });

  for (const kind of NOTIFICATION_KINDS) {
    it(`${kind}: written in English and in Arabic, saying the same facts`, () => {
      for (const sample of SAMPLES[kind] as readonly NoticeParams[typeof kind][]) {
        const t = noticeText(kind, sample as never);
        expect(t.kind).toBe(kind);
        const { en, ar } = t.copies;
        for (const copy of [en, ar]) {
          // The column's CHECKs (0021): a text that does not fit is refused by the database.
          expect(copy.subject.length).toBeGreaterThan(0);
          expect(copy.subject.length).toBeLessThanOrEqual(200);
          expect(copy.body.length).toBeGreaterThan(0);
          expect(copy.body.length).toBeLessThanOrEqual(2000);
        }
        // Arabic is Arabic, in both parts; English carries no Arabic of its own.
        expect(ar.subject, `${kind} ar subject`).toMatch(ARABIC);
        expect(ar.body, `${kind} ar body`).toMatch(ARABIC);
        expect(en.subject + en.body, `${kind} en`).not.toMatch(ARABIC);
        // Whatever fact the English quotes, the Arabic quotes too.
        const enText = `${en.subject}\n${en.body}`;
        const arText = `${ar.subject}\n${ar.body}`;
        for (const fact of facts(sample)) {
          if (enText.includes(fact)) expect(arText, `${kind}: "${fact}" is in the English and missing from the Arabic`).toContain(fact);
        }
      }
    });
  }

  it("refuses a text rendered for another kind before writing anything", async () => {
    const tx = {
      query: () => {
        throw new Error("no query expected");
      },
    } as unknown as PoolClient;
    await expect(
      raiseNotification(tx, "t", {
        recipientRepProfileId: "r",
        kind: "call_plan_approved",
        severity: "info",
        text: noticeText("call_plan_returned", { cycleCode: "C1", note: null }),
        dedupKey: "k",
      }),
    ).rejects.toThrow(/call_plan_returned raised as call_plan_approved/);
  });
});

/**
 * A stored notice shown in its reader's language (docs/ADR-0029): only when its facts reproduce the
 * stored words, so a translation always says what the original said.
 */
describe("a stored notice in the reader's language", () => {
  it("keeps every sample's facts, through JSON, and renders them back to the same words in every language", () => {
    for (const kind of NOTIFICATION_KINDS) {
      for (const params of SAMPLES[kind] as readonly unknown[]) {
        const text = noticeText(kind, params as never);
        const stored = JSON.parse(JSON.stringify(text.params)) as unknown;
        for (const locale of NOTICE_LOCALES) {
          expect(renderStoredNotice(kind, stored, locale), `${kind} ${locale}`).toEqual(text.copies[locale]);
        }
      }
    }
  });

  const text = noticeText("call_plan_submitted", { repName: "Omar Saleh", cycleCode: "C-2026-03" });
  const stored = { kind: text.kind, ...text.copies.en, locale: "en", text_params: text.params };

  it("renders an English notice in Arabic for a reader who reads Arabic, and says so", () => {
    const shown = showNotice(stored, "ar");
    expect(shown).toEqual({ ...text.copies.ar, locale: "ar", text: "rendered" });
  });

  it("shows the words as written to a reader of the language they were written in", () => {
    expect(showNotice(stored, "en")).toEqual({ ...text.copies.en, locale: "en", text: "stored" });
  });

  it("shows a notice with no facts as written", () => {
    expect(showNotice({ ...stored, text_params: null }, "ar")).toEqual({ ...text.copies.en, locale: "en", text: "stored" });
  });

  it("shows it as written when the facts do not reproduce the stored words (a name changed since)", () => {
    const renamed = { ...stored, text_params: { repName: "Omar S.", cycleCode: "C-2026-03" } };
    expect(showNotice(renamed, "ar").text).toBe("stored");
    expect(showNotice(renamed, "ar").subject).toBe(text.copies.en.subject);
  });

  it("shows it as written when the wording it was stored with is not today's", () => {
    expect(showNotice({ ...stored, body: "An older wording of the same notice." }, "ar").text).toBe("stored");
  });

  it("refuses facts it cannot trust: an unknown kind, a non-object, a missing fact", () => {
    expect(renderStoredNotice("a_kind_from_the_future", { a: 1 }, "en")).toBeNull();
    expect(renderStoredNotice("call_plan_submitted", ["x"], "en")).toBeNull();
    expect(renderStoredNotice("call_plan_submitted", "x", "en")).toBeNull();
    expect(renderStoredNotice("call_plan_submitted", { cycleCode: "C1" }, "en")).toBeNull();
    expect(renderStoredNotice("disclosure_deadline_passed", { year: 2025 }, "ar")).toBeNull();
  });

  it("treats a stored language it does not know as English, which every notice before 0270 was", () => {
    expect(showNotice({ ...stored, locale: "fr" }, "ar")).toEqual({ ...text.copies.ar, locale: "ar", text: "rendered" });
  });
});
