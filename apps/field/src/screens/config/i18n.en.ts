import type { Catalog } from "../../i18n/index.js";

export const en = {
  menu: "Policy and approvals",
  menuDescription: "The disposal policy, changes waiting for a second signature, and who changed what.",
  title: "Policy and approvals",
  serverSaid: "The server said: {detail}",
  cancel: "Cancel",

  // the disposal policy
  policyHeading: "Disposal policy",
  policyNotTold:
    "This device has not been told the tenant's disposal policy yet. Connect once and it will say how long you have to dispose of expired stock.",
  nobodyChanged: "Nobody has changed this: it is the default this system ships with.",
  setBy: "Set by <strong>{name}</strong> on {date}",
  setByReason: " — “{reason}”",
  graceDays: "{count} day(s) to dispose of expired stock",
  graceMeta:
    "from the day the nightly sweep finds it in your bag. A deadline you have already been given never moves when this changes.",
  promoIs: "Promotional material is written off automatically",
  promoIsNot: "Promotional material is not written off automatically",
  promoOnMeta: "a leaflet past its campaign date is written off by the nightly job. Drug samples never are.",
  promoOffMeta: "nothing leaves a balance without a person recording it.",
  cached: "Cached {ago}.",
  changeIt: "Change it",
  changeNeedsNetwork:
    "Changing it needs a network: it is a decision about a tenant-wide rule rather than a record of something that happened, so this device does not queue it. A queued policy change would take effect whenever a phone next found signal, and would overwrite a colleague's.",
  historySummary: "How it got here ({count})",
  historyGrace: "{from} → {to} day(s)",
  historyPromoOn: "promo auto-write-off on",
  historyPromoOff: "promo auto-write-off off",
  historyJoin: ", ",

  // changing it
  policyFormHeading: "Change the disposal policy",
  policyFormIntro:
    "These are the SOP parameters every rep in this tenant is measured against. A deadline already communicated does not move: the grace period is copied onto each obligation when the sweep finds the stock.",
  graceLabel: "Days to dispose of expired stock",
  promoLabel: "Write off expired promotional material automatically",
  promoNo: "No — a person records every write-off",
  promoYes: "Yes — the nightly job writes off expired leaflets",
  whyRequired: "Why — required",
  whyPlaceholder: "What changed, and on whose authority",
  recordChange: "Record the change",
  policyFormNote:
    "Your name and the values now in force are recorded with it, and the record cannot be edited afterwards. Drug samples are never written off by a job whatever this says — only promotional material.",
  graceInvalid: "The grace period is a whole number of days, between 0 and 365.",
  nothingChanged: "Nothing has changed, so there is nothing to record.",
  sayWhyPolicy:
    "Say why, in a sentence: this is the authority a regulated deadline is set under, and the record cannot be edited afterwards.",
  cannotSavePolicy: "This change cannot be saved: {issues}",
  noNetworkPolicy:
    "No network, so the change was not made. It is not saved on this device either — a policy that took effect whenever a phone found signal would be worse than one that waited.",
  askedFor:
    "Asked for, not yet in force. Arming the automatic promotional write-off takes two people: it lets a nightly job remove material from a balance with nobody involved, so another compliance officer has to approve it. It is now in their queue.",
  recorded: "Recorded, with your name and the reason. It applies to stock the sweep finds from now on.",

  // changes that take two people
  approvalsHeading: "Waiting for a second signature ({count})",
  approvalsHeadingLate: "Waiting for a second signature ({count}, {late} overdue)",
  approvalsNote:
    "A handful of settings cannot be changed by one person: arming the nightly promotional write-off, and moving which ERP account a category of spend posts to. Both are irreversible in effect — the stock is gone, the postings are made — so they take two.",
  you: " (you)",
  stuck:
    "Nobody in this tenant can approve this yet: it needs a second holder of the {role} grant, and an administrator has to appoint one.",
  overdue:
    "OVERDUE — it should have been decided by {date}. Everybody who can act on it has been told once, and nobody will be told again.",
  dueBy: "Due by {date}.",
  decidersAway:
    "Everybody who can decide this is recorded as away right now. You may still decide it, and the administrators have been told.",
  driftHeading: "Changed since it was proposed — approving writes the proposed value over it:",
  driftLine: "{column}: {atProposal} when proposed, {now} now, {proposed} if you approve",
  driftLineUnknown: "{column}: {now} now, {proposed} if you approve",
  driftConfirm: "I have seen what changed since and approve the proposed values anyway",
  sayDrift:
    "Something on this setting has changed since it was proposed. Tick the box to say you have seen it, or reject the proposal and ask for a new one.",
  yourReason: "Your reason",
  withdrawPlaceholder: "Why you are taking it back",
  decidePlaceholder: "What you checked, in a sentence",
  withdraw: "Withdraw",
  approve: "Approve",
  reject: "Reject",
  sayWhy:
    "Say why, in a sentence: a change two people agreed to records both of their reasons, and neither can be edited afterwards.",
  noNetworkDecide:
    "No network, so nothing was decided. A decision that took effect whenever a phone found signal could apply a change somebody had withdrawn in the meantime.",
  approved: "Approved, and the change is made — with both of your names and both of your reasons on it.",
  rejected: "Rejected, with your reason. It stays in the record: a refusal is as much a fact as an approval.",
  withdrawn: "Withdrawn. Nothing changed, and the request stays in the record.",

  // configuration history
  historyHeading: "Configuration history",
  historyEmpty:
    "Nothing in this tenant's settings has been changed. Every change to the notification horizons or the expense account map is recorded here with who made it and why — the database refuses one that names nobody.",
  historyNote:
    "The five most recent. Each one names the row it changed, every column that moved, and the sentence its author gave.",
  valueNone: "none",
} satisfies Catalog;
