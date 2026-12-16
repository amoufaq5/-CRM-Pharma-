import { describe, expect, it } from "vitest";

import { IssueConfirmBody, IssueDiscrepancyBody, SampleIssue } from "./api.js";
import { checkHandOut, confirmationsForLot, dependentsOfIssue, queuedForIssue, thousandths } from "./custody.js";
import {
  enqueueDisbursement,
  enqueueIssueConfirmation,
  enqueueIssueDiscrepancy,
  type OutboxEntry,
} from "./outbox.js";

const REP = "11111111-1111-4111-8111-111111111111";
const MINE = { createdBy: REP } as const;
const LOT = "01995b2a-9c40-7c3a-b7e1-2f4d6a8b0c1e";
const ISSUE = "01995b2a-9c40-7c3a-b7e1-2f4d6a8b0c99";
const confirm = { id: "01995b2a-9c40-7c3a-b7e1-2f4d6a8b0c10", occurredAt: "2026-10-08T08:00:00.000Z" };

function confirmed(): readonly OutboxEntry[] {
  return enqueueIssueConfirmation([], confirm, 1000, { ...MINE, issueOf: ISSUE, lotOf: LOT, quantity: "10.000" });
}

describe("thousandths", () => {
  it("reads a decimal quantity as an integer number of thousandths", () => {
    expect(thousandths("10")).toBe(10_000);
    expect(thousandths("0.1")).toBe(100);
    expect(thousandths("2.125")).toBe(2_125);
  });
  it("refuses anything the column could not hold", () => {
    expect(thousandths("1.2345")).toBeNull();
    expect(thousandths("-1")).toBeNull();
    expect(thousandths("abc")).toBeNull();
  });
});

describe("checkHandOut — the offline rule", () => {
  it("allows a hand-over of stock held, up to what is held", () => {
    expect(checkHandOut({ quantity: "10", held: "10.000", controlled: false })).toBeNull();
    expect(checkHandOut({ quantity: "0.5", held: "10.000", controlled: false })).toBeNull();
  });
  it("never allows more than is held", () => {
    expect(checkHandOut({ quantity: "10.001", held: "10.000", controlled: false })).toBe("more_than_held");
  });
  it("refuses a lot that is not held at all — an unconfirmed issue is not stock", () => {
    expect(checkHandOut({ quantity: "1", held: null, controlled: false })).toBe("not_held");
    expect(checkHandOut({ quantity: "1", held: "0.000", controlled: false })).toBe("not_held");
  });
  it("refuses zero and malformed quantities", () => {
    expect(checkHandOut({ quantity: "0", held: "5", controlled: false })).toBe("bad_quantity");
    expect(checkHandOut({ quantity: "1.0001", held: "5", controlled: false })).toBe("bad_quantity");
  });
  it("demands one held serial per unit of a controlled lot", () => {
    const heldSerials = ["S1", "S2", "S3"];
    expect(checkHandOut({ quantity: "2", held: "3", controlled: true, serials: ["S1", "S2"], heldSerials })).toBeNull();
    expect(checkHandOut({ quantity: "2", held: "3", controlled: true, serials: ["S1"], heldSerials })).toBe("serials_mismatch");
    expect(checkHandOut({ quantity: "2", held: "3", controlled: true, serials: ["S1", "S1"], heldSerials })).toBe("serials_mismatch");
    expect(checkHandOut({ quantity: "1.5", held: "3", controlled: true, serials: ["S1"], heldSerials })).toBe("serials_mismatch");
    expect(checkHandOut({ quantity: "1", held: "3", controlled: true, serials: ["S9"], heldSerials })).toBe("serial_not_held");
  });
});

describe("queued confirmations", () => {
  it("names the confirmations a hand-over of the lot has to wait for", () => {
    expect(confirmationsForLot(confirmed(), LOT)).toEqual([confirm.id]);
    expect(confirmationsForLot(confirmed(), "another-lot")).toEqual([]);
  });

  it("does not offer a REFUSED confirmation as something to wait for", () => {
    const refused = confirmed().map((e) => ({ ...e, state: "rejected" as const }));
    expect(confirmationsForLot(refused, LOT)).toEqual([]);
  });

  it("says what is queued for an issue", () => {
    expect(queuedForIssue(confirmed(), ISSUE)).toBe("confirmation");
    const reported = enqueueIssueDiscrepancy(
      confirmed(),
      { id: "r1", kind: "short", receivedQuantity: "8", note: "two missing", occurredAt: confirm.occurredAt },
      2000,
      { ...MINE, issueOf: ISSUE },
    );
    expect(queuedForIssue(reported, ISSUE)).toBe("discrepancy");
    // The report REPLACED the confirmation: sending both would have the second refused.
    expect(reported.map((e) => e.kind)).toEqual(["issue_discrepancy"]);
    expect(queuedForIssue([], ISSUE)).toBeNull();
  });

  it("confirming the same issue twice keeps one row", () => {
    const again = enqueueIssueConfirmation(confirmed(), { ...confirm, id: "other" }, 2000, {
      ...MINE,
      issueOf: ISSUE,
      lotOf: LOT,
      quantity: "10.000",
    });
    expect(again.map((e) => e.id)).toEqual(["other"]);
  });

  it("names the hand-overs that depend on a confirmation, so a dispute cannot orphan them", () => {
    const withHandOver = enqueueDisbursement(
      confirmed(),
      {
        id: "d1",
        lotId: LOT,
        quantity: "2",
        occurredAt: confirm.occurredAt,
        erpAccountId: "ACC-1",
        recipientName: "Dr Ada",
        signatureSha256: "b".repeat(64),
      },
      2000,
      { ...MINE, dependsOn: [confirm.id] },
    );
    expect(dependentsOfIssue(withHandOver, ISSUE)).toEqual(["d1"]);
    expect(dependentsOfIssue(confirmed(), ISSUE)).toEqual([]);
  });
});

describe("issue schemas", () => {
  it("accepts a confirmation with or without serials", () => {
    expect(IssueConfirmBody.safeParse(confirm).success).toBe(true);
    expect(IssueConfirmBody.safeParse({ ...confirm, serials: ["SN-1"] }).success).toBe(true);
    expect(IssueConfirmBody.safeParse({ ...confirm, serials: [] }).success).toBe(false);
  });

  it("requires the lot that arrived for a wrong-lot report, and the expiry for a wrong-expiry one", () => {
    const base = { id: confirm.id, receivedQuantity: "10", note: "label differs", occurredAt: confirm.occurredAt };
    expect(IssueDiscrepancyBody.safeParse({ ...base, kind: "wrong_lot" }).success).toBe(false);
    expect(IssueDiscrepancyBody.safeParse({ ...base, kind: "wrong_lot", observedLotNumber: "L-9" }).success).toBe(true);
    expect(IssueDiscrepancyBody.safeParse({ ...base, kind: "wrong_expiry" }).success).toBe(false);
    expect(IssueDiscrepancyBody.safeParse({ ...base, kind: "wrong_expiry", observedExpiryDate: "2027-01-31" }).success).toBe(true);
    expect(IssueDiscrepancyBody.safeParse({ ...base, kind: "short", note: "  " }).success).toBe(false);
  });

  it("reads an issue the server sends", () => {
    const row = {
      id: ISSUE,
      erp_movement_id: "m",
      rep_profile_id: REP,
      rep_name: "Rana",
      erp_location_id: "W-REP",
      erp_item_id: "ITEM-1",
      quantity: "10.000",
      issued_at: "2026-10-08T07:00:00.000Z",
      source_erp_warehouse_id: "W-1",
      erp_reference: "ISS-1",
      lot_number: "L-1",
      expiry_date: "2027-03-31",
      lot_id: LOT,
      controlled: false,
      lot_note: null,
      status: "awaiting_receipt",
      confirmed_at: null,
      discrepancy_kind: null,
      discrepancy_received_quantity: null,
      observed_lot_number: null,
      observed_expiry_date: null,
      discrepancy_note: null,
      disputed_at: null,
      resolution: null,
      resolved_quantity: null,
      resolution_note: null,
      resolved_by: null,
      resolved_at: null,
      discovered_at: "2026-10-08T07:05:00.000Z",
    };
    expect(SampleIssue.safeParse(row).success).toBe(true);
  });
});
