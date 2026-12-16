import type { Catalog } from "../../i18n/index.js";

export const en = {
  tab: "Sync",
  title: "Waiting to send",
  waitingIdentityHeading: "Waiting to know who is signed in ({count})",
  waitingIdentityNote:
    "This device is holding {count} record(s) and cannot send them yet: every record is filed against whoever is signed in, and this sign-in has not reached the server once. Connect, and they will be sorted by who recorded them.",
  heldHeading: "Held for another sign-in ({count})",
  heldNote:
    "{count} record(s) on this device were recorded under a different sign-in. They are not sent — every record is filed against whoever is signed in, so sending them would put somebody else's name on them — and they are not deleted. That rep can sign in here and send them.",
  deviceHeading: "On this device",
  pending: "{count} record(s) waiting to send",
  allAccepted: "everything recorded here has been accepted",
  oldest: "oldest {ago}",
  backingOff: ", {count} backing off",
  syncing: "Syncing…",
  syncNow: "Sync now",
  refusedHeading: "Refused by the server ({count})",
  refusedNote: "These are kept, not deleted. The server's own words:",
  refused: "refused",
  discard: "Discard",
  queueEmpty: "Nothing is waiting on this device.",
  queueNote: "Every record this device holds, oldest first. A row leaves this list when the server accepts it.",
  statePending: "waiting to send",
  stateRejected: "refused",
  stateBlocked: "held — syncing has stopped",
  attempts: "{count} attempt(s)",
  queuedAt: "recorded {ago}",
  heldForOther: "recorded under another sign-in",
} satisfies Catalog;
