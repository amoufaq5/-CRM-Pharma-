import type { OutboxEntry } from "@crm/client";

import { formatCurrency, formatDate, formatDecimal } from "../i18n/format.js";
import { t } from "./i18n.js";
import { nameOfAccount, nameOfLot, nameOfPeer, nameOfWarehouse } from "./names.js";

/**
 * What a queued row IS, in a rep's words. Plain text — escape it before it goes into HTML.
 *
 * The type system asked for this: under the entry union, rendering `body.erpAccountId`
 * stopped compiling, and the reason it stopped is the reason the UI was wrong — "ACC-1"
 * tells a rep nothing about which of two refused things it was. A disbursement names the
 * recipient; a signature names the disbursement it belongs to.
 *
 * A new kind of queued row is a compile error here until it is described, which is the point:
 * the outbox shows every row it holds.
 */
export function describeEntry(entry: OutboxEntry): string {
  switch (entry.kind) {
    case "visit":
      return t("entryVisit", { account: entry.body.erpAccountId });
    case "issue_confirmation":
      return t("entryIssueConfirmation", { quantity: formatDecimal(entry.quantity), lot: nameOfLot(entry.lotOf) });
    case "issue_discrepancy":
      return t("entryIssueDiscrepancy", { quantity: formatDecimal(entry.body.receivedQuantity) });
    case "disbursement":
      return t("entryDisbursement", { recipient: entry.body.recipientName, quantity: formatDecimal(entry.body.quantity) });
    case "signature":
      return t("entrySignature", { id: entry.disbursementOf.slice(0, 8) });
    case "transfer":
      return t("entryTransfer", { quantity: formatDecimal(entry.body.quantity), peer: nameOfPeer(entry.body.toRepProfileId) });
    case "acceptance":
      return t("entryAcceptance", { id: entry.transferOf.slice(0, 8) });
    case "recall":
      return t("entryRecall", { id: entry.transferOf.slice(0, 8) });
    case "count":
      return t("entryCount", { date: formatDate(entry.body.countedAt) });
    case "count_line":
      return t("entryCountLine", { quantity: formatDecimal(entry.body.countedQuantity), lot: nameOfLot(entry.body.lotId) });
    case "count_commit":
      return t("entryCountCommit");
    case "count_cancel":
      return t("entryCountCancel", { id: entry.countOf.slice(0, 8) });
    case "write_off":
      return t(entry.body.kind === "destruction" ? "entryDestroyed" : "entryWrittenOff", {
        quantity: formatDecimal(entry.body.quantity),
        lot: nameOfLot(entry.body.lotId),
      });
    case "return_to_warehouse":
      return t("entryReturn", {
        quantity: formatDecimal(entry.body.quantity),
        lot: nameOfLot(entry.body.lotId),
        warehouse: nameOfWarehouse(entry.body.erpWarehouseId),
      });
    case "expense":
      return t("entryExpense", { amount: formatCurrency(entry.body.amount, entry.body.currency) });
    case "expense_receipt":
      return t("entryExpenseReceipt", { id: entry.claimOf.slice(0, 8) });
    case "expense_submit":
      return t("entryExpenseSubmit", { id: entry.claimOf.slice(0, 8) });
    case "presentation":
      return t("entryPresentation", { count: new Set(entry.body.slides.map((s) => s.versionId)).size });
    case "place_pharmacy":
      return t("entryPlacePharmacy", { name: entry.body.name });
    case "place_pin": {
      const target = entry.body.target;
      const place = target.kind === "account" ? nameOfAccount(target.accountId) : target.pharmacyId.slice(0, 8);
      return t(entry.body.seen === null ? "entryPlacePin" : "entryPlaceMove", { place });
    }
    case "place_link":
      return t("entryPlaceLink", { account: nameOfAccount(entry.body.accountId) });
  }
}
