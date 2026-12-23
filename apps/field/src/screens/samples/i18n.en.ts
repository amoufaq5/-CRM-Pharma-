import type { Catalog } from "../../i18n/index.js";

export const en = {
  tab: "Samples",
  title: "My samples",
  cancel: "Cancel",
  back: "Back",
  quantityOf: "Quantity (of {quantity})",
  howMuch: "how much",
  expired: " — EXPIRED",
  expires: " · expires {date}",
  noBalanceCached: "This device has no balance cached for that lot. Refresh while there is a network.",

  // holdings
  holdingsHeading: "My samples",
  holdingsHeadingCount: "My samples ({count} lot(s))",
  holdingsNone: "No stock is cached on this device",
  holdingsNoneOffline: ", and there is no network to fetch it",
  holdingsNoneNote: "A rep holds material only after confirming receipt from a warehouse.",
  onHand: "{quantity} on hand",
  inTransit: " · {quantity} in transit",
  disburse: "Disburse",
  transfer: "Transfer",
  writeOff: "Write off",
  sendBack: "Send back",
  countMySamples: "Count my samples",
  countBlockedQueued:
    "A count recorded on this device is still waiting to send. Sync it, or discard it below, before counting again.",
  countBlockedOpen: "A count of your bag is still open. Settle it below before starting another.",
  countBlockedAwaiting: "A count of your bag found a difference and is waiting for your manager. Another can be started once it is approved or sent back.",
  awaitingCountHeading: "Waiting for your manager ({count})",
  awaitingCountMeta: "Count of {date}. Nothing in your bag changes until your manager approves the difference; if they send it back, count again.",

  // obligations
  obligationsHeading: "To dispose of ({count})",
  obligationsNote: "Expired stock in a bag is the most common sample-audit finding there is. Cached {ago}.",
  obligationDealtWith: "dealt with — the nightly sweep will close this",
  obligationQueued: "recorded on this device, waiting to send",
  obligationOverdue: "{count} day(s) OVERDUE",
  obligationDue: "due {date} ({count} day(s) left)",
  obligationMeta: "{quantity} on hand · expired {date} · {state}",
  disposeOfIt: "Dispose of it",

  // disbursement
  disburseHeading: "Disburse — {lot}",
  toAccount: "To account",
  receivedBy: "Received by",
  receivedByPlaceholder: "Name of the person signing",
  signature: "Signature",
  clearSignature: "Clear signature",
  recordDisbursement: "Record disbursement",
  disburseNote:
    "The ledger commits to a hash of this signature; the image follows once the disbursement itself has been accepted. Both are saved on this device first.",
  signatureRequired: "A signature is required: the ledger row commits to it.",
  cannotSaveDisbursement: "This disbursement cannot be saved: {issues}",
  unknownAuthorDisburse:
    "This device does not know who is signed in yet, so it cannot record who handed this over. Connect once and try again.",
  savedDisbursement: "Saved on this device: the disbursement, then its signature. Both sync when there is a network.",

  // transfer form
  transferHeading: "Transfer — {lot}",
  noPeers:
    "This device has no colleague list cached, so there is nobody to address a transfer to. Connect once and refresh.",
  toColleague: "To colleague",
  transferExpired:
    "This lot has expired. It can still be handed over — for return or destruction — and the ledger records who had it.",
  sendToColleague: "Send to colleague",
  transferNote: "The quantity leaves your balance and sits in transit until they accept it. Until then you can take it back.",
  unknownAuthorTransfer:
    "This device does not know who is signed in yet, so it cannot record who sent this. Connect once and try again.",
  cannotSaveTransfer: "This transfer cannot be saved: {issues}",
  carryingCannotSend: "You are carrying {held} of {lot}, so {quantity} cannot be sent.",
  savedTransfer: "Saved on this device: {quantity} of {lot} to {peer}. It syncs when there is a network.",

  // the two open halves of a transfer
  incomingHeading: "Sent to me ({count})",
  incomingNote: "Cached {ago}. Accepting adds it to your own balance.",
  incomingName: "{quantity} × {lot} from {sender}",
  inTransitDays: " · {count} day(s) in transit",
  acceptanceQueued: " · acceptance queued on this device",
  accept: "Accept",
  outgoingHeading: "Sent by me, not yet accepted ({count})",
  notSentYet: "not sent yet — this device still has it",
  outgoingName: "{quantity} × {lot} to {recipient}",
  daysInTransit: "{count} day(s) in transit",
  recallQueued: " · recall queued on this device",
  recall: "Recall",
  recallNote:
    "A recall is a new ledger movement, never an edit: the material went out and came back, and both halves stay in the log.",
  savedAccept: "Saved on this device: accepting {quantity} of {lot} from {sender}.",
  savedRecall: "Saved on this device: taking back {quantity} of {lot} from {recipient}.",
  otherSignIn: "That transfer was recorded under a different sign-in on this device.",
  unsent: "That transfer was never sent, so nothing was recorded anywhere.",

  // counts
  countHeading: "Count my samples",
  countNothing: "There is no stock on this device to count.",
  countIntro:
    "Counting {count} lot(s). Leave a lot blank if you did not count it — only the ones you fill in are recorded. The balances shown are what this device last heard, {ago}.",
  deviceShows: "device shows {quantity}",
  counted: "counted",
  countNoteLabel: "Note",
  countNotePlaceholder: "Where and why, for whoever reviews it",
  recordCount: "Record this count",
  countFormNote:
    "Each difference becomes an adjustment in the ledger, never an edit to a balance — so the count and what it corrected both stay in the log. The figures this device showed you are sent as well, beside the server's own, because for a count taken offline the two can honestly differ.",
  queuedCountHeading: "A count on this device",
  queuedCountMeta: "{count} lot(s) counted · waiting to send",
  discard: "Discard",
  queuedCountNote: "Discarding it here writes nothing anywhere: the server has never seen it.",
  openCountHeading: "A count left open ({count})",
  openCountWarn: "One count can be open at a time, so another cannot be started until this one is settled.",
  openCountName: "Count of {date}",
  openCountNoNote: "no note",
  openCountMeta: "{note} · still open on the server, cached {ago}",
  abandonIt: "Abandon it",
  openCountNote: "Abandoning a count discards its findings and writes no adjustments. Counting again is how a balance gets corrected.",
  unknownAuthorCount:
    "This device does not know who is signed in yet, so it cannot record who counted. Connect once and try again.",
  notNumbers: "These counts are not numbers the ledger can hold: {list}.",
  nothingCounted: "Nothing was counted, so there is nothing to record. Fill in at least one lot.",
  cannotSaveCount: "This count cannot be saved: {issues}",
  savedCount: "Saved on this device: a count of {count} lot(s). It syncs as one document — the count, each line, then the commit.",
  discardedCount: "That count was never sent, so nothing was recorded anywhere. {count} queued row(s) discarded.",
  savedAbandon: "Saved on this device: that count will be abandoned, and no adjustments written.",

  // write-off
  writeOffHeading: "Out of custody — {lot}",
  obligationExpired: "This lot expired {expired} and must be disposed of by {due}",
  obligationOverdueSuffix: " — {count} day(s) OVERDUE",
  whatHappened: "What happened",
  kindDestroyed: "Destroyed",
  kindExpired: "Expired — written off",
  reasonRequiredLabel: "Reason — required",
  writeOffReasonPlaceholder: "Where, how, and who witnessed it",
  recordIt: "Record it",
  writeOffNote:
    "This is the only record of why this material no longer exists, so the reason is what an inspector reads. Destroyed and written off are kept apart on purpose. If a depot would take this material back, send it back instead — a write-off destroys stock somebody could still use.",
  unknownAuthorWriteOff:
    "This device does not know who is signed in yet, so it cannot record who disposed of this. Connect once and try again.",
  reasonRequired: "A reason is required: it is the only record of why this material no longer exists.",
  cannotRecord: "This cannot be recorded: {issues}",
  nothingDisposed: "Nothing was disposed of, so there is nothing to record.",
  carryingCannotWriteOff: "You are carrying {held} of {lot}, so {quantity} cannot be written off.",
  savedDestroyed: "Saved on this device: {quantity} of {lot} destroyed. It syncs when there is a network.",
  savedWrittenOff: "Saved on this device: {quantity} of {lot} written off. It syncs when there is a network.",

  // return to a depot
  returnHeading: "Back to a depot — {lot}",
  noDepotsFromColleague:
    "This device has no list of depots yet — and this material reached you from a colleague rather than from a depot, so there is no warehouse to send it back to. Connect once to fetch the list, or write it off.",
  noDepotsOrigin: "This device has no list of depots yet, so the only destination it can name is where this lot came from.",
  goingBackTo: "Going back to <strong>{depot}</strong> — the depot this lot came from.",
  chooseDepot: "Choose a depot…",
  depotOption: "{code} — {name}",
  depotCity: " ({city})",
  depotOrigin: " · where this lot came from",
  depot: "Depot",
  originClosed:
    "This lot came from {depot}, which is not in the list of open depots — it may have closed, or the list may be older than it is. Pick where the stock is actually going.",
  originColleague: "This material reached you from a colleague, so there is no depot it came from. Pick the one taking it back.",
  reason: "Reason",
  returnReasonPlaceholder: "Why it is going back — optional, and read by whoever receives it",
  recordReturn: "Record the return",
  depotsCount:
    "{count} depot(s), as the ERP had them {ago}. A depot that has closed since is refused when this sends, with the reason attached.",
  mirrorNote:
    "This is the one thing you record that the ERP has to be told about: the stock re-enters the depot's own books. If that message fails, it shows up below as something the ERP has not been told — the return itself is still recorded here either way.",
  unknownAuthorReturn:
    "This device does not know who is signed in yet, so it cannot record who returned this. Connect once and try again.",
  noOrigin: "This device does not know which depot this material came from, so it cannot address a return.",
  pickDepot: "Pick the depot this material is going back to.",
  unknownDepot: "{depot} is not one of the depots this device knows about, so a return cannot be addressed to it.",
  cannotSaveReturn: "This return cannot be saved: {issues}",
  nothingReturned: "Nothing was sent back, so there is nothing to record.",
  carryingCannotReturn: "You are carrying {held} of {lot}, so {quantity} cannot be sent back.",
  savedReturn: "Saved on this device: {quantity} of {lot} going back to {depot}. The ERP is told when this syncs.",
} satisfies Catalog;
