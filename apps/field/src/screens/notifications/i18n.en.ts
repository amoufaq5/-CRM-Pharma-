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

  inboxMenu: "Inbox",
  inboxMenuDescription: "What this app has told you, newest first.",
  inboxMenuUnread: { one: "{count} unread notice.", other: "{count} unread notices." },
  inboxTitle: "Inbox",
  inboxHeading: "Notices ({count})",
  inboxUnreadHeading: "Unread notices ({count})",
  inboxEmpty: "Nothing here. When something needs you — an approval, a transfer waiting for you, a write the ERP refused — it appears in this list.",
  inboxEmptyUnread: "Nothing unread. Everything in your inbox has been read.",
  showAll: "Show all",
  showUnread: "Unread only",
  markRead: "Mark read",
  markAllRead: "Mark all read",
  markedAll: { one: "Marked {count} notice read.", other: "Marked {count} notices read." },
  markedNone: "Nothing was unread.",
  severity_info: "Information",
  severity_warning: "Warning",
  severity_urgent: "Urgent",
  receivedAgo: "Received {ago}",
  readAgo: "read {ago}",
  inboxNote:
    "Shown in the language you chose on the More screen, or your company's default if you have not chosen. A notice written in another language is shown in yours when the server still has the facts it was written from and they reproduce what it said; otherwise it is shown as it was written. Marking a notice read keeps the first time you read it, on every device you use.",
  needsNetworkToMark: "Marking read needs a network: your inbox is kept on the server, so another device sees the same thing.",
  badgeLabel: { one: "{count} unread notice", other: "{count} unread notices" },
  notFoundNotice: "That notice is no longer in your inbox — it may have been removed by the retention rule.",
  mismatch: "The server's answer was not the shape this app expects. Update the app, or tell an administrator.",
  notAllowed: "This is not yours to see.",
  noNetworkRead: "No network, so the server could not be asked. What was loaded before is still shown.",
  refresh: "Refresh",
  noticeRendered: "Shown in your language. It was written in {language}.",
  language_en: "English",
  language_ar: "Arabic",
} satisfies Catalog;
