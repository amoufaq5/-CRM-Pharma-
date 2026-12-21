import { describe, expect, it } from "vitest";

import { MAX_ATTACHMENT_BYTES, STANDARD_EXPENSE_CATEGORIES, expenseSubmitKey, type OutboxEntry } from "@crm/client";

import {
  base64Bytes,
  claimBodyFromForm,
  claimFromEntry,
  downscaleFactor,
  erpLines,
  fitsAttachmentCap,
  isMapped,
  managerActions,
  offeredCategories,
  queuedFor,
  readableSize,
  repActions,
  stepKey,
  unsentClaims,
  validPeriod,
  type ClaimFormInput,
} from "./model.js";

const CLAIM = "11111111-1111-4111-8111-111111111111";
const REP = "rep-1";
const MANAGER = "rep-2";

const form = (over: Partial<ClaimFormInput> = {}): ClaimFormInput => ({
  id: CLAIM,
  crmCategory: "travel",
  amount: "120.50",
  currency: "aed",
  incurredOn: "2026-12-01",
  description: "",
  erpAccountId: "",
  erpContactId: "",
  hcpName: "",
  correctsClaimId: null,
  ...over,
});

const base = { state: "pending" as const, attempts: 0, nextAttemptAt: 0, createdBy: REP };

function claimEntry(id: string, queuedAt: number, createdBy: string = REP): OutboxEntry {
  return {
    ...base,
    createdBy,
    id,
    queuedAt,
    kind: "expense",
    body: { id, crmCategory: "meals", amount: "40", currency: "AED", incurredOn: "2026-12-02" },
  } as OutboxEntry;
}

describe("offeredCategories", () => {
  it("offers the standard categories first, then mapped extras sorted, without duplicates", () => {
    const offered = offeredCategories(["zzz", "travel", "aaa"]);
    expect(offered.slice(0, STANDARD_EXPENSE_CATEGORIES.length)).toEqual([...STANDARD_EXPENSE_CATEGORIES]);
    expect(offered.slice(STANDARD_EXPENSE_CATEGORIES.length)).toEqual(["aaa", "zzz"]);
  });

  it("says nothing about mapping until the list is read", () => {
    expect(isMapped("travel", null)).toBeNull();
    expect(isMapped("travel", ["travel"])).toBe(true);
    expect(isMapped("travel", [])).toBe(false);
  });
});

describe("claimBodyFromForm", () => {
  it("normalises amount and currency and omits blank optional fields", () => {
    const r = claimBodyFromForm(form({ amount: " 120,50 " }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body).toEqual({ id: CLAIM, crmCategory: "travel", amount: "120.50", currency: "AED", incurredOn: "2026-12-01" });
  });

  it("refuses a zero, negative-looking or over-precise amount", () => {
    for (const amount of ["0", "-5", "1.234", "abc", ""]) {
      const r = claimBodyFromForm(form({ amount }));
      expect(r.ok, amount).toBe(false);
      if (!r.ok) expect(r.problems).toContain("amount");
    }
  });

  it("refuses a currency that is not three letters and a date that is not a day", () => {
    const r = claimBodyFromForm(form({ currency: "dirham", incurredOn: "1/12/2026" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect([...r.problems].sort()).toEqual(["currency", "date"]);
  });

  it("refuses an HCP named without a contact, or a contact without a name", () => {
    for (const over of [{ hcpName: "Dr. Amal" }, { erpContactId: "contact_1" }]) {
      const r = claimBodyFromForm(form({ ...over, erpAccountId: "acct_1" }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problems).toEqual(["hcpPairing"]);
    }
  });

  it("refuses an HCP with no account, because the server vets the contact against the account", () => {
    const r = claimBodyFromForm(form({ erpContactId: "contact_1", hcpName: "Dr. Amal" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems).toEqual(["hcpNeedsAccount"]);
  });

  it("carries the HCP, the account, the description and the corrected claim", () => {
    const original = "22222222-2222-4222-8222-222222222222";
    const r = claimBodyFromForm(
      form({ description: " lunch ", erpAccountId: "acct_1", erpContactId: "contact_1", hcpName: " Dr. Amal ", correctsClaimId: original }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body).toMatchObject({ description: "lunch", erpAccountId: "acct_1", erpContactId: "contact_1", hcpName: "Dr. Amal", correctsClaimId: original });
  });

  it("reports what the contract refuses that the form did not catch", () => {
    const r = claimBodyFromForm(form({ id: "not-a-uuid" }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.problems).toEqual(["other"]);
      expect(r.detail).toContain("id");
    }
  });
});

describe("unsentClaims and queuedFor", () => {
  const older = claimEntry("33333333-3333-4333-8333-333333333333", 1);
  const newer = claimEntry(CLAIM, 2);
  const someoneElses = claimEntry("44444444-4444-4444-8444-444444444444", 3, "rep-9");
  const receipt = { ...base, id: "r1", queuedAt: 5, kind: "expense_receipt", claimOf: CLAIM, body: {} } as unknown as OutboxEntry;
  const submit = { ...base, id: expenseSubmitKey(CLAIM), queuedAt: 6, kind: "expense_submit", claimOf: CLAIM, body: {} } as OutboxEntry;
  const outbox = [older, newer, someoneElses, receipt, submit];

  it("lists only this rep's claims, newest first, with what is queued for each", () => {
    const list = unsentClaims(outbox, REP);
    expect(list.map((c) => c.entry.id)).toEqual([CLAIM, older.id]);
    expect(list[0]).toMatchObject({ receiptQueued: true, submitQueued: true });
    expect(list[1]).toMatchObject({ receiptQueued: false, submitQueued: false });
  });

  it("shows nobody's claims when nobody is signed in", () => {
    expect(unsentClaims(outbox, null)).toEqual([]);
  });

  it("counts only pending rows as still queued for a held claim", () => {
    expect(queuedFor(outbox, CLAIM)).toEqual({ receipt: true, submit: true });
    const refused = outbox.map((e) => (e.id === "r1" ? ({ ...e, state: "rejected" } as OutboxEntry) : e));
    expect(queuedFor(refused, CLAIM)).toEqual({ receipt: false, submit: true });
  });

  it("renders a queued claim in the list's shape", () => {
    expect(claimFromEntry(newer as Extract<OutboxEntry, { kind: "expense" }>)).toEqual({
      id: CLAIM,
      crm_category: "meals",
      amount: "40",
      currency: "AED",
      incurred_on: "2026-12-02",
      hcp_name: null,
    });
  });
});

describe("managerActions", () => {
  const claim = (state: string) => ({ state, rep_profile_id: REP }) as never;

  it("offers the claimant nothing, and an unknown viewer nothing", () => {
    expect(managerActions(claim("submitted"), REP, null)).toEqual([]);
    expect(managerActions(claim("submitted"), null, null)).toEqual([]);
  });

  it("follows the claim's state", () => {
    expect(managerActions(claim("submitted"), MANAGER, null)).toEqual(["approve", "reject"]);
    expect(managerActions(claim("approved"), MANAGER, null)).toEqual(["post"]);
    expect(managerActions(claim("draft"), MANAGER, null)).toEqual([]);
    expect(managerActions(claim("reimbursed"), MANAGER, null)).toEqual([]);
    expect(managerActions(claim("withdrawn"), MANAGER, null)).toEqual([]);
  });

  it("offers reimbursement only once the ERP approved, and withdrawal only once it refused", () => {
    expect(managerActions(claim("posted"), MANAGER, { stage: "waiting_for_erp_approval", step: "create", secondPersonRequired: false })).toEqual([]);
    expect(managerActions(claim("posted"), MANAGER, { stage: "approved_in_erp", at: "2026-12-03T00:00:00Z" })).toEqual(["reimburse"]);
    expect(
      managerActions(claim("posted"), MANAGER, { stage: "refused_in_erp", step: "transition:approve", reason: "x", outboxId: "o", secondPersonRequired: true }),
    ).toEqual(["retry", "withdraw"]);
  });
});

describe("repActions", () => {
  const none = { receipt: false, submit: false };

  it("lets the claimant add a receipt in draft and submitted, replace one only in draft", () => {
    expect(repActions({ state: "draft", rep_profile_id: REP }, REP, none)).toMatchObject({ addReceipt: true, replaceReceipt: true, submit: true });
    expect(repActions({ state: "submitted", rep_profile_id: REP }, REP, none)).toMatchObject({ addReceipt: true, replaceReceipt: false, submit: false });
  });

  it("does not offer submit twice", () => {
    expect(repActions({ state: "draft", rep_profile_id: REP }, REP, { receipt: false, submit: true }).submit).toBe(false);
  });

  it("offers a correction of a withdrawn or rejected claim once, and only to the claimant", () => {
    expect(repActions({ state: "withdrawn", rep_profile_id: REP }, REP, none).correct).toBe(true);
    expect(repActions({ state: "rejected", rep_profile_id: REP }, REP, none).correct).toBe(true);
    expect(repActions({ state: "rejected", rep_profile_id: REP, correctedBy: CLAIM }, REP, none).correct).toBe(false);
    expect(repActions({ state: "rejected", rep_profile_id: REP }, MANAGER, none).correct).toBe(false);
  });
});

describe("erpLines", () => {
  it("says a second person is needed, distinct from an ordinary wait", () => {
    expect(erpLines({ stage: "waiting_for_erp_approval", step: "transition:approve", secondPersonRequired: true })).toEqual({
      tone: "warn",
      lines: [{ key: "erp_waiting_second", step: "transition:approve" }],
    });
    expect(erpLines({ stage: "waiting_for_erp_approval", step: "create", secondPersonRequired: false }).lines[0]?.key).toBe("erp_waiting");
  });

  it("gives a refusal its reason and the next step", () => {
    const r = erpLines({ stage: "refused_in_erp", step: "transition:submit", reason: "Over limit", outboxId: "o", secondPersonRequired: false });
    expect(r.tone).toBe("error");
    expect(r.lines.map((l) => l.key)).toEqual(["erp_refused", "erp_refused_reason", "erp_refused_next"]);
  });

  it("says a record moved by hand in the ERP instead of quoting the raw reason (docs/ADR-0016)", () => {
    const r = erpLines({
      stage: "refused_in_erp",
      step: "transition:approve",
      reason: 'x [erp-state:rejected]',
      outboxId: "o",
      secondPersonRequired: false,
      movedInErpTo: "rejected",
    });
    expect(r.lines).toEqual([
      { key: "erp_refused", step: "transition:approve" },
      { key: "erp_moved_by_hand", state: "rejected" },
      { key: "erp_refused_next" },
    ]);
  });

  it("omits a reason the ERP did not give", () => {
    const r = erpLines({ stage: "refused_in_erp", step: "create", reason: null, outboxId: "o", secondPersonRequired: true });
    expect(r.lines.map((l) => l.key)).toEqual(["erp_refused", "erp_refused_second"]);
  });

  it("dates an approval and a withdrawal by day", () => {
    expect(erpLines({ stage: "approved_in_erp", at: "2026-12-03T09:00:00Z" }).lines).toEqual([{ key: "erp_approved_in_erp", date: "2026-12-03" }]);
    expect(erpLines({ stage: "withdrawn", at: "2026-12-04T09:00:00Z", by: MANAGER, reason: "Duplicate claim" })).toEqual({
      tone: "note",
      lines: [{ key: "erp_withdrawn", date: "2026-12-04", reason: "Duplicate claim" }],
    });
    expect(erpLines({ stage: "not_posted" }).lines).toEqual([{ key: "erp_not_posted" }]);
  });

  it("names each step's catalog key", () => {
    expect(stepKey("create")).toBe("step_create");
    expect(stepKey("transition:submit")).toBe("step_submit");
    expect(stepKey("transition:approve")).toBe("step_approve");
  });
});

describe("receipt size", () => {
  it("counts decoded bytes from base64 without decoding", () => {
    for (const n of [0, 1, 2, 3, 4, 1000]) {
      const b64 = Buffer.alloc(n, 7).toString("base64");
      expect(base64Bytes(b64), String(n)).toBe(n);
    }
  });

  it("fits a photo at exactly the cap and refuses one byte over", () => {
    expect(fitsAttachmentCap(Buffer.alloc(MAX_ATTACHMENT_BYTES).toString("base64"))).toBe(true);
    expect(fitsAttachmentCap(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString("base64"))).toBe(false);
  });

  it("reads a size", () => {
    expect(readableSize(500)).toBe("500 B");
    expect(readableSize(2048)).toBe("2 KB");
  });

  it("scales the long side down and never up", () => {
    expect(downscaleFactor(4000, 3000, 1600)).toBe(0.4);
    expect(downscaleFactor(1000, 3200, 1600)).toBe(0.5);
    expect(downscaleFactor(800, 600, 1600)).toBe(1);
    expect(downscaleFactor(0, 0, 1600)).toBe(1);
  });
});

describe("validPeriod", () => {
  it("accepts an ordered range of at most 400 days", () => {
    expect(validPeriod("2026-01-01", "2026-12-31")).toBe(true);
    expect(validPeriod("2026-01-01", "2026-01-01")).toBe(true);
  });

  it("refuses a reversed, over-long or malformed range", () => {
    expect(validPeriod("2026-12-31", "2026-01-01")).toBe(false);
    expect(validPeriod("2025-01-01", "2026-12-31")).toBe(false);
    expect(validPeriod("2026-1-1", "2026-12-31")).toBe(false);
    expect(validPeriod("", "")).toBe(false);
  });
});
