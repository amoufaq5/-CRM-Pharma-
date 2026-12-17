import { describe, expect, it } from "vitest";

import type { MovementRead } from "@crm/sample";

import { erpStockMovementReader } from "./stock-movements.js";

/** A served schema for StockMovement: the ERP at ADR-0522 lists and sorts on `created_at`. */
function schemaWith(opts: { createdAt: boolean }) {
  const fields = [
    "id",
    "warehouse_id",
    "item_id",
    "movement_type",
    "quantity",
    "reference",
    "reason",
    "occurred_at",
    // As the ERP serves it (ADR-0522): `created_at` is the audit stamp, filterable and sortable but
    // not one of the entity's declared fields.
    ...(opts.createdAt ? ["lot_number", "expiry_date", "serial_numbers", "transfer_out_movement_id"] : []),
  ].map((name) => ({ name }));
  return {
    entity: () => ({
      fields,
      filterableFields: opts.createdAt ? ["warehouse_id", "item_id", "created_at"] : ["warehouse_id", "item_id"],
      sortableFields: opts.createdAt ? ["created_at"] : [],
    }),
  };
}

describe("the issue poll's ERP reader", () => {
  const records = [
    {
      id: "m1",
      warehouse_id: "LOC",
      item_id: "I",
      movement_type: "transfer_in",
      quantity: 6,
      reference: "ISS-1",
      reason: "lot:L exp:2027-01-01",
      occurred_at: "2026-11-01T08:00:00Z",
      lot_number: "L-1",
      expiry_date: "2027-01-01",
      serial_numbers: ["S1", "S2", "S3", "S4", "S5", "S6"],
      transfer_out_movement_id: "m2",
      created_at: "2026-11-01T08:00:01.123Z",
    },
    { id: "m2", warehouse_id: "DEPOT", item_id: "I", movement_type: "transfer_out", quantity: "6.000", reference: "ISS-10", reason: "mentions ISS-1", occurred_at: "2026-11-01T08:00:00Z" },
  ];
  const make = (createdAt: boolean) => {
    const calls: { entity: string; options: unknown }[] = [];
    const client = {
      async *listAll<T>(_tenant: string, entity: string, options: unknown): AsyncGenerator<T, void, undefined> {
        calls.push({ entity, options });
        for (const r of records) yield r as unknown as T;
      },
      async get<T>(_tenant: string, _entity: string, id: string): Promise<T | null> {
        return (records.find((r) => r.id === id) ?? null) as T | null;
      },
      async schema() {
        return schemaWith({ createdAt });
      },
    };
    return { calls, reader: erpStockMovementReader(client as never) };
  };

  it("reads only what is new once the ERP can say when a movement was recorded", async () => {
    const { calls, reader } = make(true);
    const since = new Date("2026-11-01T07:50:00Z");
    const read = (await reader.movementsAt("t", "LOC", since)) as MovementRead;
    expect(read.incremental).toBe(true);
    expect(calls.at(-1)).toMatchObject({
      entity: "StockMovement",
      options: {
        filters: [
          { field: "warehouse_id", op: "eq", value: "LOC" },
          { field: "created_at", op: "gte", value: since.toISOString() },
        ],
        sort: { field: "created_at", direction: "asc" },
      },
    });
    expect(read.rows[0]).toMatchObject({
      id: "m1",
      quantity: 6,
      lot_number: "L-1",
      expiry_date: "2027-01-01",
      serial_numbers: ["S1", "S2", "S3", "S4", "S5", "S6"],
      transfer_out_movement_id: "m2",
      created_at: "2026-11-01T08:00:01.123Z",
    });
    expect(read.rows[1]!.quantity).toBe("6.000");
  });

  it("reads a location in full on its first poll, sorted so the watermark can be set", async () => {
    const { calls, reader } = make(true);
    const read = (await reader.movementsAt("t", "LOC", null)) as MovementRead;
    expect(read.incremental).toBe(false);
    expect(calls.at(-1)).toMatchObject({
      options: { filters: [{ field: "warehouse_id", op: "eq", value: "LOC" }], sort: { field: "created_at" } },
    });
  });

  it("reads in full, asking for no field it does not serve, when the ERP cannot filter on created_at", async () => {
    const { calls, reader } = make(false);
    const read = (await reader.movementsAt("t", "LOC", new Date())) as MovementRead;
    expect(read.incremental).toBe(false);
    const options = calls.at(-1)!.options as { filters: unknown[]; fields: string[]; sort?: unknown };
    expect(options.filters).toEqual([{ field: "warehouse_id", op: "eq", value: "LOC" }]);
    expect(options.sort).toBeUndefined();
    expect(options.fields).not.toContain("created_at");
    expect(options.fields).not.toContain("lot_number");
  });

  it("asks for created_at though the schema lists it only as filterable, so the watermark can advance", async () => {
    const { calls, reader } = make(true);
    await reader.movementsAt("t", "LOC", null);
    expect((calls.at(-1)!.options as { fields: string[] }).fields).toContain("created_at");
  });

  it("reads in pages of the size it is given", async () => {
    const calls: { options: unknown }[] = [];
    const client = {
      schema: async () => schemaWith({ createdAt: true }),
      async *listAll(_t: string, _e: string, options: unknown) {
        calls.push({ options });
      },
      get: async () => null,
    };
    await erpStockMovementReader(client as never, { pageSize: 2 }).movementsAt("t", "LOC", null);
    expect(calls[0]).toMatchObject({ options: { limit: 2 } });
  });

  it("reads the transfer_out an arrival names by its id", async () => {
    const { reader } = make(true);
    expect(await reader.movement!("t", "m2")).toMatchObject({ id: "m2", warehouse_id: "DEPOT", movement_type: "transfer_out" });
    expect(await reader.movement!("t", "nope")).toBeNull();
  });

  it("keeps only an exact reference from a free-text search", async () => {
    const { calls, reader } = make(true);
    const rows = await reader.movementsByReference("t", "ISS-1");
    expect(calls.at(-1)).toMatchObject({ options: { search: "ISS-1" } });
    expect(rows.map((r) => r.id)).toEqual(["m1"]);
  });
});
