import type { ErpClient } from "@crm/acl";
import type { ErpStockMovementRow, MovementRead, StockMovementReader } from "@crm/sample";

/**
 * The issue poll's view of the ERP's `StockMovement`, over the ACL client (ADR-0005, ADR-0009).
 *
 * Since the ERP's ADR-0522 a movement's list filters and sorts on `created_at`, which the server
 * stamps and a client cannot set, so a location is read from its watermark on — the rows recorded
 * since the last poll, oldest first, page by page through the cursor — rather than in full every
 * time. Whether the served schema really offers that is asked of the schema, not assumed: an ERP
 * that does not list `created_at` as filterable and sortable is read in full, as before, and the
 * poll's report says which it was.
 *
 * A transfer_in names its transfer_out by id now (`transfer_out_movement_id`), so the depot is one
 * `GET` away. The free-text search on `reference` stays for movements from before the link.
 */
type ClientLike = Pick<ErpClient, "listAll" | "get" | "schema">;

const BASE_FIELDS = ["id", "warehouse_id", "item_id", "movement_type", "quantity", "reference", "reason", "occurred_at"];
/** ADR-0522's fields. Asked for only when the served schema has them, so an older ERP still answers. */
const TRACE_FIELDS = [
  "lot_number",
  "expiry_date",
  "serial_numbers",
  "transfer_out_movement_id",
  "destination_warehouse_id",
  "created_at",
];

function text(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function serials(v: unknown): readonly string[] | null {
  if (Array.isArray(v)) {
    const out = v.filter((x): x is string => typeof x === "string" && x.length > 0);
    return out.length > 0 ? out : null;
  }
  return null;
}

export function erpMovementRow(r: Record<string, unknown>): ErpStockMovementRow {
  return {
    id: String(r["id"]),
    warehouse_id: String(r["warehouse_id"]),
    item_id: String(r["item_id"]),
    movement_type: String(r["movement_type"]),
    quantity: typeof r["quantity"] === "number" ? r["quantity"] : String(r["quantity"]),
    reference: text(r["reference"]),
    reason: text(r["reason"]),
    occurred_at: String(r["occurred_at"]),
    lot_number: text(r["lot_number"]),
    expiry_date: text(r["expiry_date"]),
    serial_numbers: serials(r["serial_numbers"]),
    transfer_out_movement_id: text(r["transfer_out_movement_id"]),
    destination_warehouse_id: text(r["destination_warehouse_id"]),
    created_at: text(r["created_at"]),
  };
}

/**
 * `pageSize` is how many movements one list request asks for. The default is the poll's; a smaller
 * one exists so the live gate can make a location's read cross pages with a handful of movements
 * and show that the watermark and the cursor work together.
 */
export function erpStockMovementReader(
  client: ClientLike,
  { pageSize = 200 }: { readonly pageSize?: number } = {},
): StockMovementReader {
  const shape = async (
    tenantId: string,
  ): Promise<{ readonly fields: readonly string[]; readonly incremental: boolean }> => {
    const ent = (await client.schema(tenantId)).entity("StockMovement");
    // `created_at` is the server's audit stamp: the schema lists it as filterable and sortable but
    // not among the entity's declared fields, so a field a list can filter on counts as known.
    const known = new Set([...ent.fields.map((f) => f.name), ...ent.filterableFields]);
    return {
      fields: [...BASE_FIELDS, ...TRACE_FIELDS.filter((f) => known.has(f))],
      incremental: ent.filterableFields.includes("created_at") && ent.sortableFields.includes("created_at"),
    };
  };
  return {
    async movementsAt(tenantId, erpWarehouseId, createdSince): Promise<MovementRead> {
      const { fields, incremental } = await shape(tenantId);
      const sinceFilter =
        incremental && createdSince !== undefined && createdSince !== null
          ? [{ field: "created_at", op: "gte", value: createdSince.toISOString() }]
          : [];
      const rows: ErpStockMovementRow[] = [];
      for await (const r of client.listAll<Record<string, unknown>>(tenantId, "StockMovement", {
        filters: [{ field: "warehouse_id", op: "eq", value: erpWarehouseId }, ...sinceFilter],
        ...(incremental ? { sort: { field: "created_at", direction: "asc" as const } } : {}),
        fields,
        limit: pageSize,
      })) {
        rows.push(erpMovementRow(r));
      }
      return { rows, incremental: sinceFilter.length > 0 };
    },
    async movement(tenantId, id) {
      const r = await client.get<Record<string, unknown>>(tenantId, "StockMovement", id);
      return r === null ? null : erpMovementRow(r);
    },
    async movementsByReference(tenantId, reference) {
      const { fields } = await shape(tenantId);
      const out: ErpStockMovementRow[] = [];
      for await (const r of client.listAll<Record<string, unknown>>(tenantId, "StockMovement", {
        search: reference,
        fields,
        limit: pageSize,
      })) {
        // Search matches substrings in `reason` too; only an exact reference is a pair.
        if (r["reference"] === reference) out.push(erpMovementRow(r));
      }
      return out;
    },
  };
}
