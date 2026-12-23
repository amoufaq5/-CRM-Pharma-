import type { Catalog } from "../../i18n/index.js";

export const en = {
  // ---- shared ----
  serverSaid: "The server said: {detail}",
  noNetwork: "No network, so nothing was sent. A count's approval is decided on the server and is not queued on this phone.",
  offline: "No network. Count approvals are read from the server and are not kept on this device.",
  loadFailed: "This could not be loaded.",
  saved: "Saved.",
  dash: "—",

  // ---- menu ----
  menuQueue: "Stock counts to approve",
  menuQueueDescription: "Counts that found a difference in a rep's samples, waiting for you to approve or send back.",
  menuPolicy: "Count approval rules",
  menuPolicyDescription: "Administration — when a stock count's difference needs a manager, and how long before it goes up a level.",

  // ---- the queue ----
  queueHeading: "Stock counts to approve",
  queueEmpty: "Nothing is waiting for you.",
  queueIntro: "Each count below found a difference between what the rep's bag holds and what was counted. Nothing is changed until you approve it, and the rep and whoever took the count cannot approve it themselves.",
  requestLine: "Count of {date} · {lots} lot(s)",
  requestMeta: "Asked {ago} · {standing}",
  standing_supervisor: "you are the rep's manager",
  standing_escalated: "passed up to you: the manager before you did not decide in time, or is away",
  standing_administrator: "with you as an administrator: no manager could decide it",
  reason_over_threshold: "the difference is more than the company lets through",
  reason_controlled_lot: "a controlled lot is short",
  lineMeta: "Lot {lot}: counted {counted}, expected {expected}, difference {variance}",
  lineMissing: "Missing units: {serials}",
  controlled: "controlled",
  noteLabel: "Note for the record (optional)",
  notePlaceholder: "For example, matches the van check",
  rejectLabel: "Why you are sending it back",
  rejectPlaceholder: "What the rep should count again",
  approve: "Approve",
  reject: "Send back",
  approved: "Approved: {count} adjustment(s) written and sent to the ERP.",
  rejected: "Sent back to the rep to count again.",
  rejectWhy: "Say why in at least ten characters, so the rep knows what to count again.",

  // ---- the policy ----
  policyHeading: "When a count needs a manager",
  policyIntro: "A stock count whose difference is within the threshold is applied at once. A larger difference, or a missing controlled unit when that is set, waits for the rep's manager — never the rep or whoever counted. If the manager does not decide in time, or is away, it goes up a level, and finally to the administrators.",
  autoApprove: "Let through without approval up to this many units in total (0 = every difference waits)",
  controlledAlways: "A missing controlled unit always needs a manager",
  escalateHours: "Hours before it goes up a level",
  notConfigured: "The company has not set these yet, so the defaults are in force: every difference waits, controlled units always, 48 hours per level.",
  yourReason: "Your reason",
  reasonPlaceholder: "Why this change, in a sentence",
  sayWhy: "Say why, in a sentence of at least ten characters: every change here is recorded with your name.",
  savePolicy: "Save the rules",
  notAdmin: "Only an administrator changes these rules.",
  badNumber: "Enter a number for the threshold and whole hours between 1 and 720.",
} satisfies Catalog;
