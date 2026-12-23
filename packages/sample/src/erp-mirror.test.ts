import { describe, expect, it } from "vitest";

import {
  erpCountAdjustmentMirror,
  erpDestructionMirror,
  erpDisbursementMirror,
  erpMirrorFor,
  erpPromoWriteOffMirror,
  erpReturnMirrorsAtLocation,
  erpTransferMirrors,
  mirrorRecordId,
  traceFieldsFor,
} from "./erp-mirror.js";
import type { SampleLot, SampleTransaction, TransactionKind } from "./store.js";

/**
 * The mapping from CRM custody to ERP inventory.
 *
 * Pure, so it is asserted here without a database — and the mapping is the part worth
 * asserting, because getting the direction backwards would overstate or understate the
 * ERP's warehouse balance forever and nothing downstream would notice.
 */

const LOT: SampleLot = {
  id: "11111111-1111-4111-8111-111111111111",
  erp_item_id: "ITEM-7",
  lot_number: "LOT-X",
  expiry_date: "2027-03-31",
  material_kind: "drug_sample",
  controlled: false,
  status: "active",
  status_reason: null,
};

function tx(kind: TransactionKind, overrides: Partial<SampleTransaction> = {}): SampleTransaction {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    lot_id: LOT.id,
    rep_profile_id: "33333333-3333-4333-8333-333333333333",
    kind,
    quantity: "25.000",
    erp_account_id: null,
    erp_contact_id: null,
    visit_id: null,
    recipient_name: null,
    signature_sha256: null,
    erp_warehouse_id: "WH-1",
    counterparty_rep_profile_id: null,
    transfer_of: null,
    reason: null,
    issue_id: null,
    declared_by: null,
    witness_rep_profile_id: null,
    count_id: null,
    occurred_at: new Date("2026-10-05T09:00:00.000Z"),
    recorded_at: new Date("2026-10-05T11:00:00.000Z"),
    ...overrides,
  };
}

describe("erpMirrorFor", () => {
  /**
   * The inversion, pinned. The CRM's `receipt` — material arriving in a rep's bag — is
   * the ERP's `issue`, because it has just left the warehouse. They are the same event
   * seen from opposite sides of one door, and writing it backwards once would be
   * permanent.
   */
  it("maps a CRM receipt to an ERP issue", () => {
    const mirror = erpMirrorFor(tx("receipt"), LOT)!;
    expect(mirror.payload["movement_type"]).toBe("issue");
    expect(mirror.entity).toBe("StockMovement");
    expect(mirror.operation).toBe("create");
  });

  it("maps a return to the warehouse to an ERP receipt", () => {
    expect(erpMirrorFor(tx("return_to_warehouse"), LOT)!.payload["movement_type"]).toBe("receipt");
  });

  /**
   * Seven of the nine kinds happen entirely inside the rep's custody, after the
   * material already left ERP stock. Mirroring any of them would double-count the
   * warehouse.
   */
  it("mirrors nothing for a movement that stays inside custody", () => {
    for (const kind of [
      "disbursement",
      "transfer_out",
      "transfer_in",
      "destruction",
      "expiry_writeoff",
      "adjustment_in",
      "adjustment_out",
    ] as const) {
      expect(erpMirrorFor(tx(kind), LOT), `${kind} must not mirror`).toBeNull();
    }
  });

  it("carries the item, warehouse, quantity and time the ERP needs", () => {
    const mirror = erpMirrorFor(tx("receipt"), LOT)!;
    expect(mirror.payload["item_id"]).toBe("ITEM-7");
    expect(mirror.payload["warehouse_id"]).toBe("WH-1");
    expect(mirror.payload["quantity"]).toBe(25);
    expect(mirror.payload["occurred_at"]).toBe("2026-10-05T09:00:00.000Z");
    expect(mirror.payload["reference"]).toBe(tx("receipt").id);
  });

  /**
   * A NUMBER, and the test this replaces kept it a string on two claims, both wrong.
   *
   * "`StockMovement.quantity` is a decimal(16,3) at the far end too" — the captured schema
   * says `{"name":"quantity","input":"number","required":true}` and nothing about precision,
   * because the deployed ERP runs `--store pg`: one JSONB table, no typed column at the far
   * end at all. And "a float64 round trip is how a quantity arrives as 24.999999999999996"
   * confuses a round trip with arithmetic — `JSON.stringify(Number("25.000"))` is `"25"`, and
   * for any value within 15 significant digits the JSON that crosses names the same decimal
   * the database holds.
   *
   * What a string actually bought was a decimal field holding text, which the ERP's validator
   * accepts and stores uncoerced. Correct only while it stays lenient.
   */
  it("sends the quantity as a NUMBER, down to the column's smallest step", () => {
    const small = erpMirrorFor(tx("receipt", { quantity: "0.001" }), LOT)!;
    expect(small.payload["quantity"]).toBe(0.001);
    expect(typeof small.payload["quantity"]).toBe("number");
    // The crossing, not the value in memory: `0.001` is not representable in binary, and the
    // JSON still says what the column says.
    expect(JSON.stringify(small.payload["quantity"])).toBe("0.001");
  });

  /**
   * AND THE BAND THIS COLUMN HAS THAT A JSON NUMBER DOES NOT.
   *
   * `crm.sample_transaction.quantity` is `numeric(16,3)` — 16 significant digits — where a
   * double names 15 unambiguously. So the top of that column is refused rather than sent
   * approximately. Reachable from our own schema, not hypothetical, and a data-entry error
   * long before it is a shipment: the point is that it fails where somebody sees it.
   */
  it("refuses a quantity past what a JSON number can name, rather than rounding it", () => {
    expect(() => erpMirrorFor(tx("receipt", { quantity: "1234567890123.456" }), LOT)).toThrow(
      /quantity has 16 significant digits/,
    );
  });

  /**
   * The lot and expiry have nowhere structured to go — StockMovement has item_id,
   * warehouse_id, movement_type, quantity, reference, reason and occurred_at, and that
   * is all. Putting them in `reason` leaves a readable trace without pretending the
   * ERP can answer a lot-level question.
   */
  it("writes the lot and expiry into reason, the only field that can hold them", () => {
    const reason = erpMirrorFor(tx("receipt"), LOT)!.payload["reason"] as string;
    expect(reason).toContain("LOT-X");
    expect(reason).toContain("2027-03-31");
    expect(reason).toContain("drug_sample");
  });

  it("truncates reason to the 200 characters the ERP field accepts", () => {
    const longLot: SampleLot = { ...LOT, lot_number: "L".repeat(300) };
    const reason = erpMirrorFor(tx("receipt"), longLot)!.payload["reason"] as string;
    expect(reason.length).toBeLessThanOrEqual(200);
    expect(reason.endsWith("…")).toBe(true);
  });

  it("omits the expiry from reason for material that has none", () => {
    const promo: SampleLot = { ...LOT, material_kind: "promo_material", expiry_date: null };
    expect(erpMirrorFor(tx("receipt"), promo)!.payload["reason"]).not.toContain("exp");
  });

  /** A movement with no warehouse has nothing to post against; refusing beats guessing. */
  it("mirrors nothing when the warehouse is missing", () => {
    expect(erpMirrorFor(tx("receipt", { erp_warehouse_id: null }), LOT)).toBeNull();
  });
});

describe("ADR-0005: the ERP issued it, so the ERP already knows", () => {
  it("mirrors nothing for a receipt that confirms an ERP issue — the ERP moved that stock itself", () => {
    expect(erpMirrorFor(tx("receipt", { issue_id: "44444444-4444-4444-8444-444444444444" }), LOT)).toBeNull();
  });

  it("still mirrors a declared receipt, which the ERP never issued", () => {
    const mirror = erpMirrorFor(tx("receipt", { declared_by: "55555555-5555-4555-8555-555555555555", reason: "found" }), LOT);
    expect(mirror?.payload["movement_type"]).toBe("issue");
  });

  it("mirrors a return from a rep's location as the ERP's own pair of transfers, one reference", () => {
    const halves = erpReturnMirrorsAtLocation(tx("return_to_warehouse"), LOT, "REP-LOC-1");
    expect(halves.map((h) => [h.payload["warehouse_id"], h.payload["movement_type"]])).toEqual([
      ["REP-LOC-1", "transfer_out"],
      ["WH-1", "transfer_in"],
    ]);
    expect(new Set(halves.map((h) => h.payload["reference"]))).toEqual(new Set([tx("return_to_warehouse").id]));
    expect(halves.map((h) => h.targetRecordId)).toEqual([
      `crm-sm-${tx("return_to_warehouse").id}-out`,
      `crm-sm-${tx("return_to_warehouse").id}-in`,
    ]);
    // Written in the reason convention the issue poll reads, so a return is legible as a lot.
    expect(String(halves[0]!.payload["reason"])).toMatch(/lot:\S+ exp:\d{4}-\d{2}-\d{2}/);
  });

  it("links the two halves the ERP's way: the -out names where it goes, the -in names the -out (ADR-0522)", () => {
    const halves = erpReturnMirrorsAtLocation(tx("return_to_warehouse"), LOT, "REP-LOC-1");
    expect(halves[0]!.payload["destination_warehouse_id"]).toBe("WH-1");
    expect(halves[0]!.payload["transfer_out_movement_id"]).toBeUndefined();
    expect(halves[1]!.payload["transfer_out_movement_id"]).toBe(halves[0]!.targetRecordId);
    expect(halves[1]!.payload["destination_warehouse_id"]).toBeUndefined();
  });

  it("has nothing to mirror at a location for any kind but a return", () => {
    expect(erpReturnMirrorsAtLocation(tx("disbursement"), LOT, "REP-LOC-1")).toEqual([]);
    expect(erpReturnMirrorsAtLocation(tx("receipt"), LOT, "REP-LOC-1")).toEqual([]);
  });
});

describe("ADR-0009: what moved, in the ERP's own fields", () => {
  const serialLot: SampleLot = { ...LOT, controlled: true };

  it("names nothing when the item's ERP tracking is not known — the ERP refuses a lot on an untracked item", () => {
    expect(traceFieldsFor(LOT, { tracking: null, expiryTracked: null, serials: null })).toEqual({});
    expect(traceFieldsFor(LOT, { tracking: "none", expiryTracked: true, serials: null })).toEqual({});
  });

  it("names the lot for a lot-tracked item, and the expiry only when the ERP tracks it", () => {
    expect(traceFieldsFor(LOT, { tracking: "lot", expiryTracked: false, serials: null })).toEqual({ lot_number: "LOT-X" });
    expect(traceFieldsFor(LOT, { tracking: "lot", expiryTracked: true, serials: null })).toEqual({
      lot_number: "LOT-X",
      expiry_date: "2027-03-31",
    });
  });

  it("names the serials of a serial-tracked item, sorted, when the CRM counted the units", () => {
    expect(traceFieldsFor(serialLot, { tracking: "serial", expiryTracked: true, serials: ["S-2", "S-1"] })).toEqual({
      lot_number: "LOT-X",
      expiry_date: "2027-03-31",
      serial_numbers: ["S-1", "S-2"],
    });
    // A quantity-counted lot cannot say which units moved; the ERP refuses, which is honest.
    expect(traceFieldsFor(LOT, { tracking: "serial", expiryTracked: false, serials: null })).toEqual({ lot_number: "LOT-X" });
  });

  it("carries the trace fields on both halves of a transfer, so the ERP finds them equal", () => {
    const trace = { tracking: "serial", expiryTracked: true, serials: ["S-1"] };
    const [out, inbound] = erpTransferMirrors(tx("transfer_in", { quantity: "1.000" }), serialLot, "LOC-A", "LOC-B", trace);
    for (const k of ["lot_number", "expiry_date", "serial_numbers", "item_id", "quantity"]) {
      expect(inbound!.payload[k]).toEqual(out!.payload[k]);
    }
    expect([out!.payload["warehouse_id"], inbound!.payload["warehouse_id"]]).toEqual(["LOC-A", "LOC-B"]);
  });

  it("mirrors a disbursement at the rep's location under the CRM's pseudonym, never a name", () => {
    const mirror = erpDisbursementMirror(
      tx("disbursement", { erp_account_id: "ACC-1", recipient_name: "Dr Example" }),
      LOT,
      "REP-LOC-1",
      "crm:hcp:6f0c1f4e-0000-4000-8000-000000000001",
      "EMP-1",
    );
    expect(mirror.payload).toMatchObject({
      movement_type: "sample_disbursement",
      warehouse_id: "REP-LOC-1",
      recipient_reference: "crm:hcp:6f0c1f4e-0000-4000-8000-000000000001",
      responsible_employee_id: "EMP-1",
    });
    expect(JSON.stringify(mirror.payload)).not.toContain("Dr Example");
    expect(JSON.stringify(mirror.payload)).not.toContain("ACC-1");
  });

  it("omits the responsible employee when the rep is not linked to one", () => {
    const mirror = erpDisbursementMirror(tx("disbursement"), LOT, "REP-LOC-1", "crm:hcp:x", null);
    expect(mirror.payload["responsible_employee_id"]).toBeUndefined();
  });

  it("mirrors a destruction with the responsible and witnessing employees", () => {
    const mirror = erpDestructionMirror(tx("destruction", { reason: "crushed" }), LOT, "REP-LOC-1", "EMP-1", "EMP-2");
    expect(mirror.payload).toMatchObject({
      movement_type: "destruction",
      warehouse_id: "REP-LOC-1",
      responsible_employee_id: "EMP-1",
      witness_employee_id: "EMP-2",
    });
    expect(String(mirror.payload["reason"])).toContain("crushed");
  });
});

describe("mirrorRecordId", () => {
  /**
   * Deterministic from the CRM transaction's id, so a redelivery addresses the SAME ERP
   * record and collapses into a unique violation on (tenant_id, entity, record_id) —
   * the durable guarantee, not the gateway's in-memory idempotency store.
   */
  it("is derived from the transaction id and stable", () => {
    expect(mirrorRecordId("abc")).toBe("crm-sm-abc");
    expect(mirrorRecordId("abc")).toBe(mirrorRecordId("abc"));
    expect(mirrorRecordId("abd")).not.toBe(mirrorRecordId("abc"));
  });

  it("matches the id pattern the ERP accepts", () => {
    // resolveRecordId accepts ^[A-Za-z0-9_-]{1,200}$; a uuid plus the prefix fits.
    const id = mirrorRecordId("2b1f1c22-5e2a-4a5f-9f4a-0c1d2e3f4a5b");
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
  });
});

describe("erpCountAdjustmentMirror (docs/ADR-0018)", () => {
  /**
   * The direction is the sign: a count that found less sends a negative `adjustment`, one that
   * found more a positive one — at the rep's custody location, never the source warehouse.
   */
  it("signs the quantity by direction at the rep's location", () => {
    const down = erpCountAdjustmentMirror(tx("adjustment_out", { quantity: "3.000", count_id: "c1", reason: "count" }), LOT, "REP-LOC-1");
    expect(down.payload["movement_type"]).toBe("adjustment");
    expect(down.payload["quantity"]).toBe(-3);
    expect(down.payload["warehouse_id"]).toBe("REP-LOC-1");
    const up = erpCountAdjustmentMirror(tx("adjustment_in", { quantity: "2.000", count_id: "c1" }), LOT, "REP-LOC-1");
    expect(up.payload["quantity"]).toBe(2);
    expect(String(up.payload["reason"])).toContain("count adjustment");
  });
});

describe("erpPromoWriteOffMirror (docs/ADR-0019 §4)", () => {
  /**
   * The ERP's tracking rules apply to an `adjustment` like any other movement: a lot-tracked item
   * needs its lot. An untracked item sends none, so a leaflet with no tracking is unchanged.
   */
  it("carries the lot for a lot-tracked item and nothing for an untracked one", () => {
    const writeOff = tx("expiry_writeoff", { quantity: "20.000" });
    const tracked = erpPromoWriteOffMirror(writeOff, LOT, "REP-LOC-1", { tracking: "lot", expiryTracked: false, serials: null });
    expect(tracked.payload["movement_type"]).toBe("adjustment");
    expect(tracked.payload["quantity"]).toBe(-20);
    expect(tracked.payload["lot_number"]).toBe("LOT-X");
    const untracked = erpPromoWriteOffMirror(writeOff, LOT, "REP-LOC-1");
    expect(untracked.payload["lot_number"]).toBeUndefined();
  });
});
