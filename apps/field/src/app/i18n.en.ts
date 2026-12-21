import type { Catalog } from "../i18n/index.js";

/** Words the app core needs: the sync report, the refresh, and what a queued row IS. */
export const en = {
  // drain
  unknownAuthorNoSend: "This device does not know who is signed in yet, so it will not send anything under the wrong name.",
  sessionRefreshWaiting: "The server asked for a fresh sign-in and there is no network to renew it. Nothing has been lost; the queue is sent once you are back online.",
  sessionExpiredNothingLost: "Your session expired. Sign in again — nothing on this device has been lost.",
  reportSent: "{count} sent",
  reportRefused: "{count} refused",
  reportRetrying: "{count} will retry",
  reportJoin: ", ",
  couldNotReach: "Could not reach the server; {count} record(s) still waiting.",
  nothingToSend: "Nothing to send.",
  billingHeld: "Not sent: your company's CRM subscription is not active. Your records are kept on this phone and sent once it is paid.",
  // refresh
  sessionExpired: "Your session expired. Sign in again.",
  noNetworkShowingCache: "No network — showing what this device has.",
  serverSaid: "The server said: {detail}",
  tenantDeleted: "this tenant has been deleted in the ERP",
  networkWentAway: "The network went away part-way through — showing what this device has.",
  contractMismatch: "The server's reply did not match the contract this app was built against.",
  // boot
  configUnreadable: "Configuration could not be loaded: {detail}",
  noOfflineShell: "This browser would not install the offline shell.",
  syncStoppedDefault: "syncing has been stopped",
  // describing a queued row
  entryVisit: "Visit — {account}",
  entryDisbursement: "Samples to {recipient} — {quantity} unit(s)",
  entrySignature: "Signature for disbursement {id}",
  entryTransfer: "{quantity} unit(s) to {peer}",
  entryAcceptance: "Accepting transfer {id}",
  entryRecall: "Taking back transfer {id}",
  entryCount: "Stock count of {date}",
  entryCountLine: "Counted {quantity} of {lot}",
  entryCountCommit: "Committing the count — one adjustment per difference",
  entryCountCancel: "Abandoning the count of {id}",
  entryDestroyed: "Destroyed {quantity} of {lot}",
  entryWrittenOff: "Written off {quantity} of {lot}",
  entryReturn: "Returned {quantity} of {lot} to {warehouse}",
  entryExpense: "Expense claim of {amount}",
  entryExpenseReceipt: "Receipt photo for expense claim {id}",
  entryExpenseSubmit: "Submitting expense claim {id}",
  entryPresentation: "Materials shown at a visit ({count} item(s))",
  entryIssueConfirmation: "Confirmed receipt of {quantity} of {lot}",
  entryIssueDiscrepancy: "Reported a delivery problem ({quantity} received)",
} satisfies Catalog;
