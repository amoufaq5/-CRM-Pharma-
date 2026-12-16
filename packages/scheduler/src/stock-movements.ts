import type { ErpClient } from "@crm/acl";
import type { ErpStockMovementRow, StockMovementReader } from "@crm/sample";

/**
 * The issue poll's view of the ERP's `StockMovement`, over the ACL client (ADR-0005).
 *
 * Two reads, both full: `warehouse_id` is one of the two fields the ERP lets a client
 * filter StockMovement on, and the movement's `reference` — the only thing joining the two
 * halves of an ERP transfer — is reachable only through free-text search (`q`), so the pair
 * read is filtered here to an exact match. ADR-0005's follow-up F3 is a filter on
 * `reference` and an `updated_at` to poll from; until the ERP has them, this is the read.
 */
type ClientLike = Pick<ErpClient, "listAll">;

const FIELDS = ["id", "warehouse_id", "item_id", "movement_type", "quantity", "reference", "reason", "occurred_at"] as const;

function row(r: Record<string, unknown>): ErpStockMovementRow {
  return {
    id: String(r["id"]),
    warehouse_id: String(r["warehouse_id"]),
    item_id: String(r["item_id"]),
    movement_type: String(r["movement_type"]),
    quantity: typeof r["quantity"] === "number" ? r["quantity"] : String(r["quantity"]),
    reference: typeof r["reference"] === "string" ? r["reference"] : null,
    reason: typeof r["reason"] === "string" ? r["reason"] : null,
    occurred_at: String(r["occurred_at"]),
  };
}

export function erpStockMovementReader(client: ClientLike): StockMovementReader {
  return {
    async movementsAt(tenantId, erpWarehouseId) {
      const out: ErpStockMovementRow[] = [];
      for await (const r of client.listAll<Record<string, unknown>>(tenantId, "StockMovement", {
        filters: [{ field: "warehouse_id", op: "eq", value: erpWarehouseId }],
        fields: FIELDS,
        limit: 200,
      })) {
        out.push(row(r));
      }
      return out;
    },
    async movementsByReference(tenantId, reference) {
      const out: ErpStockMovementRow[] = [];
      for await (const r of client.listAll<Record<string, unknown>>(tenantId, "StockMovement", {
        search: reference,
        fields: FIELDS,
        limit: 200,
      })) {
        // Search matches substrings in `reason` too; only an exact reference is a pair.
        if (r["reference"] === reference) out.push(row(r));
      }
      return out;
    },
  };
}
