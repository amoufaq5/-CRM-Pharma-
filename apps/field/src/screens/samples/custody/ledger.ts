import type { Count, ExpiringHolding, LedgerEntry } from "@crm/client";

import { nameOfLot, nameOfPeer } from "../../../app/names.js";
import { formatDate, formatDecimal } from "../../../i18n/format.js";
import { href } from "../../../router.js";
import { actions, emptyState, list, listItem, notice, section } from "../../../ui/components.js";
import { escapeHtml } from "../../../ui/html.js";
import { t, th, tk } from "./i18n.js";
import { linkButton, signedQuantity } from "./parts.js";

/**
 * The custody ledger, as a rep reads it: every movement of stock they answer for, newest
 * first. Append-only on the server, so this is a record and never a form — a mistake is put
 * right by a new movement, which is the next row up.
 */

export const TRANSFER_KINDS: ReadonlySet<string> = new Set(["transfer_out", "transfer_in", "transfer_recall"]);

/** What a row says happened, in the rep's words. */
export function ledgerWhat(entry: LedgerEntry, me: string | null): string {
  const own = me === null || entry.rep_profile_id === me;
  // The server's names first; this device's lists only for a server that sent none.
  const counterparty =
    entry.counterparty_name ?? (entry.counterparty_rep_profile_id !== null ? nameOfPeer(entry.counterparty_rep_profile_id) : t("unknown"));
  const holder = entry.rep_name ?? nameOfPeer(entry.rep_profile_id);
  switch (entry.kind) {
    case "receipt":
      return entry.issue_id != null ? t("kindReceiptIssued") : t("kindReceiptDeclared");
    case "disbursement":
      return t("kindDisbursement", { recipient: entry.recipient_name ?? t("unknown") });
    case "transfer_out":
      return own ? t("kindTransferOut", { peer: counterparty }) : t("kindTransferComing", { peer: holder });
    case "transfer_in":
      // A colleague's acceptance of a transfer this rep sent: worded from the sender's side.
      return own ? t("kindTransferIn", { peer: counterparty }) : t("kindTransferAccepted", { peer: holder });
    case "transfer_recall":
      return t("kindTransferRecall");
    case "return_to_warehouse":
      return t("kindReturn", { warehouse: entry.erp_warehouse_id ?? t("unknown") });
    case "destruction":
      return t("kindDestruction");
    case "expiry_writeoff":
      return t("kindExpiryWriteoff");
    case "adjustment_in":
      return t("kindAdjustmentIn");
    case "adjustment_out":
      return t("kindAdjustmentOut");
    default:
      return entry.kind;
  }
}

/** The lot a row moved, by number: the server's, or this device's holdings for an older server. */
export function ledgerLot(entry: LedgerEntry): string {
  return entry.lot_number ?? nameOfLot(entry.lot_id);
}

function ledgerRow(entry: LedgerEntry, me: string | null): string {
  const quantity = signedQuantity(entry.kind, me === null || entry.rep_profile_id === me, formatDecimal(entry.quantity));
  const meta = [
    th("ledgerMeta", { quantity, date: formatDate(entry.occurred_at) }),
    ...(entry.reason !== null ? [escapeHtml(entry.reason)] : []),
  ];
  return listItem({
    name: `<bdi>${escapeHtml(ledgerLot(entry))}</bdi> · ${escapeHtml(ledgerWhat(entry, me))}`,
    meta,
    ...(entry.kind === "disbursement"
      ? { actions: linkButton(href("/samples/disbursements/:id/signatures", { id: entry.id }), th("signatures")) }
      : {}),
  });
}

export function renderLedger(entries: readonly LedgerEntry[], me: string | null): string {
  if (entries.length === 0) return section({ body: emptyState(th("ledgerEmpty")) });
  return section({
    heading: th("ledgerHeading", { count: entries.length }),
    body: `${notice("note", th("ledgerNote"))}${list(entries.map((e) => ledgerRow(e, me)))}`,
  });
}

/** Every transfer this rep sent, received or took back, newest first. */
export function renderTransferHistory(entries: readonly LedgerEntry[], me: string | null): string {
  const transfers = entries.filter((e) => TRANSFER_KINDS.has(e.kind));
  if (transfers.length === 0) return section({ body: emptyState(th("transfersEmpty")) });
  return section({
    heading: th("transfersHeading", { count: transfers.length }),
    body: list(transfers.map((e) => ledgerRow(e, me))),
  });
}

/** Stock about to expire, soonest first, with the one thing worth doing about it. */
export function renderExpiring(rows: readonly ExpiringHolding[], withinDays: number): string {
  if (rows.length === 0) return section({ body: emptyState(th("expiringEmpty", { days: withinDays })) });
  return section({
    heading: th("expiringHeading", { count: rows.length }),
    body: `${notice("note", th("expiringNote", { days: withinDays }))}${list(
      rows.map((row) => {
        const expired = row.days_remaining <= 0;
        return listItem({
          name: `<bdi>${escapeHtml(row.lot_number)}</bdi> · ${escapeHtml(row.erp_item_id)}`,
          meta: th(expired ? "expiredMeta" : "expiringMeta", {
            quantity: formatDecimal(row.quantity_on_hand),
            date: formatDate(row.expiry_date),
            count: Math.max(0, row.days_remaining),
          }),
          ...(expired || row.days_remaining <= 14 ? { metaTone: "error" as const } : {}),
          actions: expired
            ? linkButton(href("/samples/obligations/:lotId", { lotId: row.lot_id }), th("obligationHistory"))
            : linkButton(href("/samples/hand-over/:lotId", { lotId: row.lot_id }), th("handOver"), "primary"),
        });
      }),
    )}`,
  });
}

/** The links from the Samples screen to the custody records, and the last few counts. */
export function renderCustodyLinks(counts: readonly Count[] = []): string {
  const settled = counts.filter((c) => c.status !== "open").slice(0, 3);
  return section({
    id: "custody-links",
    heading: th("recordsHeading"),
    body: `${actions(
      linkButton(href("/samples/ledger"), th("myLedger")),
      linkButton(href("/samples/expiring"), th("expiringLink")),
      linkButton(href("/samples/transfers/history"), th("transferHistoryLink")),
      linkButton(href("/samples/units"), th("unitsLink")),
    )}${
      settled.length === 0
        ? ""
        : `<h3 class="subhead">${th("recentCounts")}</h3>${list(
            settled.map((c) =>
              listItem({
                name: th("recentCountName", { date: formatDate(c.counted_at), status: tk(`countStatus_${c.status}`) }),
                actions: linkButton(href("/samples/counts/:id", { id: c.id }), th("countDetail")),
              }),
            ),
          )}`
    }`,
  });
}
