import { shortfallOf, type FailedErpWrite, type StockShortfall } from "@crm/client";

import { formatDecimal } from "../../i18n/format.js";
import { t, th } from "./i18n.js";

/**
 * The ERP's stock refusals, in the reader's language (docs/ADR-0009).
 *
 * The relay keeps the ERP's code at the front of a dead write's reason, and for
 * `stock_insufficient` the ERP's `shortfall` in fields beside it. A screen reads those rather than
 * showing the English sentence: which SKU, in which warehouse, how much it held and how much the
 * movement took, and the lot when one was named. A code this build has no words for falls back to
 * the reason the server stored, so nothing is hidden.
 */
export function shortfallLine(s: StockShortfall): string {
  return th(s.lotNumber !== null ? "shortfallLot" : "shortfall", {
    sku: s.sku ?? s.itemId,
    warehouse: s.warehouseCode ?? s.warehouseId,
    available: formatDecimal(s.available),
    requested: formatDecimal(s.requested),
    lot: s.lotNumber ?? "",
  });
}

const STOCK_CODES = [
  "stock_insufficient",
  "stock_tracking_not_declared",
  "stock_lot_required",
  "stock_expiry_required",
  "stock_serials_required",
  "stock_serials_too_many",
  "stock_serials_count_mismatch",
  "stock_serials_duplicated",
  "stock_lot_expiry_conflict",
  "stock_movement_field_not_applicable",
  "stock_movement_field_required",
  "stock_destruction_witness_is_responsible",
  "stock_movement_person_not_active",
  "stock_transfer_pair_mismatch",
  "stock_transfer_already_received",
] as const;
type StockCode = (typeof STOCK_CODES)[number];

function isStockCode(code: string): code is StockCode {
  return (STOCK_CODES as readonly string[]).includes(code);
}

/** The refusal code at the front of a stored reason (`stock_insufficient: …`), or null. */
export function refusalCodeOf(reason: string | null): string | null {
  if (reason === null) return null;
  const m = /^([a-z_]+):/.exec(reason);
  return m === null ? null : m[1]!;
}

/** A stock refusal code in words, or null for a code this build has none for. */
export function stockRefusalText(code: string): string | null {
  return isStockCode(code) ? t(`refusal_${code}`) : null;
}

/**
 * What to show for a dead write's reason: the shortfall, a stock refusal in words, or the stored
 * reason as it is. Returns HTML (escaped).
 */
export function failedWriteReason(write: Pick<FailedErpWrite, "dead_reason" | "dead_facts">): string {
  const shortfall = shortfallOf(write.dead_facts ?? null);
  if (shortfall !== null) return `${th("refusedShortfall")} ${shortfallLine(shortfall)}`;
  const code = refusalCodeOf(write.dead_reason);
  const words = code === null ? null : stockRefusalText(code);
  if (words !== null) return th("refusedStock", { reason: words });
  return th("plainReason", { reason: write.dead_reason ?? t("noReason") });
}
