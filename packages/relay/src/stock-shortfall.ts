/**
 * The ERP's account of a stock refusal, as the CRM keeps it (0105, ADR-0009).
 *
 * The ERP's `stock_insufficient` (its ADR-0522) carries a `shortfall` object beside the sentence:
 * which item, in which warehouse, how much was there and how much the write took, and the lot when
 * the movement named one. A manager screen and the reconciliation read it from here, so neither
 * parses the sentence and both say the same thing.
 */
export interface StockShortfall {
  readonly itemId: string;
  readonly sku: string | null;
  readonly warehouseId: string;
  readonly warehouseCode: string | null;
  /** Decimal text, as the ERP renders it. */
  readonly available: string;
  readonly requested: string;
  readonly lotNumber: string | null;
}

function text(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : typeof v === "number" ? String(v) : null;
}

/**
 * Reads a shortfall out of stored refusal facts, or null when there is none or it is malformed.
 *
 * Lenient on the optional fields and strict on the four a sentence cannot do without: an object
 * missing the item, the warehouse or either quantity is not shown as a shortfall at all, because a
 * half-read one would tell a manager a number that is not the ERP's.
 */
export function shortfallOf(facts: unknown): StockShortfall | null {
  if (typeof facts !== "object" || facts === null) return null;
  const raw = (facts as Record<string, unknown>)["shortfall"];
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const itemId = text(r["itemId"]);
  const warehouseId = text(r["warehouseId"]);
  const available = text(r["available"]);
  const requested = text(r["requested"]);
  if (itemId === null || warehouseId === null || available === null || requested === null) return null;
  return {
    itemId,
    sku: text(r["sku"]),
    warehouseId,
    warehouseCode: text(r["warehouseCode"]),
    available,
    requested,
    lotNumber: text(r["lotNumber"]),
  };
}
