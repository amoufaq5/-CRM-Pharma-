import type { Catalog } from "../../i18n/index.js";

export const en = {
  menu: "Notification email",
  menuDescription: "Where your notifications are emailed, and — for an administrator — who has no address yet.",
  title: "Notification email",
  serverSaid: "The server said: {detail}",

  myHeading: "Where your notifications are emailed",
  nowhere:
    "Nowhere. Everything this app tells you is in the list above and nothing is emailed to you — including an overdue approval, which is the one signal meant to reach you when you have not opened this app in a week. An administrator sets a destination; you cannot set your own, because what goes out carries account names and lot numbers.",
  setOn: " — set {date}",
  myAddressNote:
    ". Only signals your tenant has configured to go out by email are sent there; the rest are in this app. An administrator changes it, with a reason that is recorded.",
  unknown: "This device has not been told where your notifications go yet. Connect once and it will say.",

  coverageHeading: "Notification addresses ({addressed}/{reps})",
  // Used only outside English: in English the server's own sentence (`summary`) is shown as it
  // wrote it. These say the same four things from the same structured fields.
  coverageNoReps: "this tenant has no reps to address",
  coverageAllAddressedNoEndpoint: "all {reps} rep(s) have a notification address, and no enabled endpoint uses one yet",
  coverageAllAddressed: "all {reps} rep(s) have a notification address",
  coverageGapNoEndpoint:
    "{missing} of {reps} rep(s) have no notification address; no enabled endpoint is on the email_recipient channel, so nothing is unreachable yet — enabling one would make it so",
  coverageGap:
    "{missing} of {reps} rep(s) have no notification address and {endpoints} enabled endpoint(s) would have mailed them, so their signals go nowhere",
  coverageNote:
    "The address the ERP has for someone is a guess — it changes on marriage, rebrand and domain migration — so nothing is sent to it until you confirm it here. Your reason is recorded with your name against the change.",
  noSuggestion: "The ERP has no email for this person either, so there is nothing to confirm — ask them.",
  suggestion: "The ERP has {address}. Confirm it or replace it.",
  address: "Address",
  yourReason: "Your reason",
  reasonPlaceholder: "How you confirmed this is their mailbox",
  set: "Set",
  typeAddressFirst: "Type the address first. The one the ERP has is a guess, and nothing is sent to a guess.",
  sayHow:
    "Say how you confirmed it, in a sentence: where a person's notifications go is recorded with your name against it.",
  noNetwork:
    "No network, so nothing was set. An address that took effect whenever a phone found signal could overwrite a correction somebody else had already made.",
  setDone: "Set. Signals your tenant sends by email now reach that person, and the change is recorded with your reason.",
} satisfies Catalog;
