import type { Catalog } from "../../i18n/index.js";

export const en = {
  // ---- shared ----
  serverSaid: "The server said: {detail}",
  noNetwork: "No network, so nothing was sent. The licence register is kept on the server.",
  offline: "No network. The licence register is read from the server and is not kept on this device.",
  loadFailed: "This could not be loaded.",
  saved: "Saved.",
  dash: "—",
  yourReason: "Your reason",
  reasonPlaceholder: "Why this change, in a sentence",
  sayWhy: "Say why, in a sentence of at least ten characters: every change to the register is recorded with your name.",

  // ---- menu ----
  menuRegister: "Prescriber licences",
  menuRegisterDescription: "Compliance — the licences doctors hold, renewals coming due, imports from a file, and whether a sample hand-over needs one.",
  menuCheck: "Check a prescriber's licence",
  menuCheckDescription: "Whether a doctor holds a valid licence today, before you hand over samples.",

  // ---- standing ----
  standing_valid: "Licensed",
  standing_not_yet_valid: "Licence not valid yet",
  standing_expired: "Licence ran out",
  standing_revoked: "Licence revoked",
  standing_absent: "No licence on the register",
  required_none: "The company does not require a licence for a hand-over.",
  required_controlled: "A licence is required to hand over controlled samples.",
  required_drug_samples: "A licence is required to hand over any drug sample.",

  // ---- check ----
  checkHeading: "Check a prescriber's licence",
  contactLabel: "The doctor's contact id",
  check: "Check",
  checkNeedsId: "Enter the doctor's contact id.",
  standingLine: "{standing} · {number} ({authority})",
  validRange: "Valid {from} to {to}",
  noEnd: "no end date",

  // ---- register ----
  registerHeading: "Prescriber licences",
  notKeeper: "Only a compliance officer or an administrator keeps the licence register.",
  searchLabel: "Find by name or licence number",
  search: "Find",
  noLicences: "No licences on the register yet.",
  licenceLine: "{name} · {number}",
  licenceMeta: "{authority}, {country}{region} · {from} to {to}",
  revokedMeta: "Revoked: {reason}",
  revoke: "Revoke",
  revokeWhy: "Revoking needs a reason of at least ten characters.",

  // ---- policy ----
  policyHeading: "When a hand-over needs a licence",
  requiredLabel: "Require a valid licence for",
  opt_none: "No hand-over (the register is a record only)",
  opt_controlled: "Controlled samples",
  opt_drug_samples: "Every drug sample",
  warnDays: "Warn this many days before a licence runs out",
  savePolicy: "Save",
  badWarnDays: "Enter whole days between 1 and 365.",

  // ---- record ----
  recordHeading: "Record a licence",
  hcpName: "Doctor's name",
  licenceNumber: "Licence number",
  authority: "Issuing authority",
  country: "Country (two letters, for example AE)",
  region: "Emirate, province or state (optional)",
  specialty: "Specialty (optional)",
  validFrom: "Valid from (YYYY-MM-DD)",
  validTo: "Valid until (YYYY-MM-DD, empty if no end date)",
  documentReference: "Document reference (optional)",
  recordIt: "Record",

  // ---- import ----
  importHeading: "Import from a CSV file",
  importIntro: "One licence per line with a header row: erp_contact_id, hcp_name, licence_number, issuing_authority, country, valid_from, and optionally region, specialty, valid_to, document_reference. A file with a problem on any line imports nothing.",
  csvLabel: "Paste the file's contents",
  dryRun: "Check the file first without saving anything",
  importIt: "Import",
  imported: "{rows} line(s): {created} new, {updated} changed, {unchanged} already as given.",
  checked: "Checked, nothing saved — {rows} line(s): {created} would be new, {updated} changed, {unchanged} already as given.",

  // ---- expiring ----
  expiringHeading: "Running out within {days} day(s)",
  expiringNone: "None.",
  expiringLine: "{name} · {number} · runs out {date} ({days} day(s))",
} satisfies Catalog;
