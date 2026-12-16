import type { Holding, OutboxEntry } from "@crm/client";
import { describe, expect, it } from "vitest";

import { checkHandOut, fromThousandths, queuedIn, queuedOut, toThousandths } from "./holdings.js";

const LOT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

function holding(lot: string, qty: string): Holding {
  return {
    rep_profile_id: "33333333-3333-4333-8333-333333333333",
    lot_id: lot,
    erp_item_id: "ITEM",
    lot_number: "L-1",
    expiry_date: null,
    material_kind: "sample",
    quantity_on_hand: qty,
    quantity_in_transit: "0.000",
  } as unknown as Holding;
}

function entry(kind: OutboxEntry["kind"], lotId: string, quantity: string, state: OutboxEntry["state"] = "pending"): OutboxEntry {
  return { id: `${kind}-${lotId}-${quantity}-${state}`, kind, state, body: { id: "x", lotId, quantity }, attempts: 0, queuedAt: 0 } as unknown as OutboxEntry;
}

describe("thousandths", () => {
  it("reads the column's decimal text exactly", () => {
    expect(toThousandths("10.000")).toBe(10_000);
    expect(toThousandths("0.3")).toBe(300);
    expect(toThousandths("7")).toBe(7_000);
    expect(toThousandths("1.25")).toBe(1_250);
  });
  it("refuses anything that is not a non-negative decimal with three places at most", () => {
    for (const bad of ["", "-1", "1.2345", "abc", "1e3", "1,5"]) expect(toThousandths(bad)).toBeNull();
  });
  it("writes back in the column's spelling", () => {
    expect(fromThousandths(300)).toBe("0.300");
    expect(fromThousandths(12_005)).toBe("12.005");
  });
});

describe("queuedOut", () => {
  it("counts every movement that takes stock out of the bag, for that lot only", () => {
    const outbox = [
      entry("disbursement", LOT, "2"),
      entry("transfer", LOT, "1.5"),
      entry("write_off", LOT, "0.5"),
      entry("return_to_warehouse", LOT, "1"),
      entry("disbursement", OTHER, "9"),
    ];
    expect(queuedOut(outbox, LOT)).toBe(5_000);
  });
  it("leaves out a refused movement, which will never land, but keeps a blocked one, which may", () => {
    expect(queuedOut([entry("disbursement", LOT, "2", "rejected"), entry("disbursement", LOT, "1", "blocked")], LOT)).toBe(1_000);
  });
});

describe("checkHandOut", () => {
  const confirmed = [holding(LOT, "10.000")];

  it("allows a hand-out within the confirmed stock", () => {
    expect(checkHandOut({ confirmed, onScreen: confirmed, outbox: [], lotId: LOT, quantity: "10" })).toEqual({ ok: true, available: 10_000 });
  });

  it("never allows one above it", () => {
    const r = checkHandOut({ confirmed, onScreen: confirmed, outbox: [], lotId: LOT, quantity: "10.001" });
    expect(r).toEqual({ ok: false, reason: "above_holding", available: 10_000 });
  });

  it("subtracts what is already queued, so two offline hand-outs cannot spend the same stock", () => {
    const r = checkHandOut({ confirmed, onScreen: confirmed, outbox: [entry("disbursement", LOT, "7")], lotId: LOT, quantity: "4" });
    expect(r).toEqual({ ok: false, reason: "above_holding", available: 3_000 });
  });

  it("takes the screen's lower figure once an accepted movement has left the queue", () => {
    const r = checkHandOut({ confirmed, onScreen: [holding(LOT, "6.000")], outbox: [], lotId: LOT, quantity: "7" });
    expect(r).toEqual({ ok: false, reason: "above_holding", available: 6_000 });
  });

  it("refuses a lot that is not in the confirmed stock at all", () => {
    const r = checkHandOut({ confirmed, onScreen: [holding(OTHER, "5.000")], outbox: [], lotId: OTHER, quantity: "1" });
    expect(r).toEqual({ ok: false, reason: "not_confirmed", available: 0 });
  });

  // ADR-0005 meets ADR-0006: stock confirmed on THIS device and still queued is confirmed stock.
  function confirmation(lotId: string, quantity: string, state: OutboxEntry["state"] = "pending"): OutboxEntry {
    return {
      id: `confirm-${lotId}-${quantity}-${state}`,
      kind: "issue_confirmation",
      state,
      body: { id: "c", occurredAt: "2026-10-08T08:00:00.000Z" },
      issueOf: "44444444-4444-4444-8444-444444444444",
      lotOf: lotId,
      quantity,
      attempts: 0,
      queuedAt: 0,
    } as unknown as OutboxEntry;
  }

  it("allows a hand-out of stock confirmed offline, before the server has heard of it", () => {
    const arrived = [holding(OTHER, "4.000")]; // the screen, after holdingsAfterConfirmation
    const r = checkHandOut({ confirmed: [], onScreen: arrived, outbox: [confirmation(OTHER, "4.000")], lotId: OTHER, quantity: "3" });
    expect(r).toEqual({ ok: true, available: 4_000 });
  });

  it("adds a queued confirmation to the server's figure for a lot already held", () => {
    const r = checkHandOut({ confirmed, onScreen: [holding(LOT, "12.000")], outbox: [confirmation(LOT, "2")], lotId: LOT, quantity: "12" });
    expect(r).toEqual({ ok: true, available: 12_000 });
  });

  it("does not count a REFUSED confirmation, whose stock never arrived", () => {
    const r = checkHandOut({ confirmed: [], onScreen: [holding(OTHER, "4.000")], outbox: [confirmation(OTHER, "4", "rejected")], lotId: OTHER, quantity: "1" });
    expect(r).toEqual({ ok: false, reason: "not_confirmed", available: 0 });
  });

  it("queuedIn counts confirmations for that lot only", () => {
    expect(queuedIn([confirmation(LOT, "2"), confirmation(OTHER, "9"), entry("disbursement", LOT, "1")], LOT)).toBe(2_000);
  });

  it("leaves an unreadable quantity to the body schema", () => {
    expect(checkHandOut({ confirmed, onScreen: confirmed, outbox: [], lotId: LOT, quantity: "lots" }).ok).toBe(false);
  });
});
