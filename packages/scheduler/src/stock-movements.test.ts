import { describe, expect, it } from "vitest";

import { erpStockMovementReader } from "./stock-movements.js";

describe("the issue poll's ERP reader", () => {
  const calls: { entity: string; options: unknown }[] = [];
  const records = [
    { id: "m1", warehouse_id: "LOC", item_id: "I", movement_type: "transfer_in", quantity: 6, reference: "ISS-1", reason: "lot:L exp:2027-01-01", occurred_at: "2026-11-01T08:00:00Z" },
    { id: "m2", warehouse_id: "DEPOT", item_id: "I", movement_type: "transfer_out", quantity: "6.000", reference: "ISS-10", reason: "mentions ISS-1", occurred_at: "2026-11-01T08:00:00Z" },
  ];
  const client = {
    async *listAll<T>(_tenant: string, entity: string, options: unknown): AsyncGenerator<T, void, undefined> {
      calls.push({ entity, options });
      for (const r of records) yield r as unknown as T;
    },
  };

  it("reads a location by the warehouse filter the ERP offers", async () => {
    const reader = erpStockMovementReader(client as never);
    const rows = await reader.movementsAt("t", "LOC");
    expect(calls.at(-1)).toMatchObject({
      entity: "StockMovement",
      options: { filters: [{ field: "warehouse_id", op: "eq", value: "LOC" }] },
    });
    expect(rows[0]).toMatchObject({ id: "m1", quantity: 6, reference: "ISS-1" });
    expect(rows[1]!.quantity).toBe("6.000");
  });

  it("keeps only an exact reference from a free-text search", async () => {
    const reader = erpStockMovementReader(client as never);
    const rows = await reader.movementsByReference("t", "ISS-1");
    expect(calls.at(-1)).toMatchObject({ options: { search: "ISS-1" } });
    expect(rows.map((r) => r.id)).toEqual(["m1"]);
  });
});
