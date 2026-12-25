import type { Catalog } from "../../i18n/index.js";

/**
 * The doctors area's English strings (docs/ADR-0017). The source of keys: `i18n.ar.ts` is typed
 * against this object, so a key added here and not there fails the typecheck.
 */
export const en = {
  // ---- menu and titles
  menu: "Doctors",
  menuDescription: "Find a doctor by name at the accounts you cover, and open their page.",
  listTitle: "Doctors",
  detailTitle: "Doctor",

  // ---- shared
  serverSaid: "The server said: {detail}",
  noNetwork: "No network. Try again when you are back online.",
  offline: "This needs a connection to the CRM.",
  nameWithheld: "Name withheld by the ERP",
  nameWithheldHelp: "The ERP did not show this contact's name to the CRM, so it is listed by its ERP id.",
  primaryContact: "Primary contact",
  unknownDoctor: "Not among the ERP's contacts",
  unknownDoctorHelp:
    "The CRM's copy of the ERP's contacts does not hold {id} at an account you cover (contacts last synced {when}).",

  // ---- freshness
  neverSynced: "The CRM has not read the ERP's contacts yet, so no doctor can be listed. Ask an administrator to check the ERP connection.",
  syncedFresh: "Contacts as of {when}.",
  syncedWarn: "Contacts last synced {when} — a doctor added in the ERP since then is not listed yet.",
  syncedBlock: "Contacts last synced {when}. The list is out of date; ask an administrator to check the ERP connection.",
  lastError: "The last contact refresh failed: {error}",

  // ---- the list
  searchLabel: "Name, title or ERP id",
  searchPlaceholder: "e.g. Saleh, أحمد",
  territoryLabel: "Territory",
  allTerritories: "All my territories",
  accountLabel: "Account",
  allAccounts: "All my accounts",
  search: "Search",
  clear: "Clear",
  more: "Show more",
  noDoctors: "No doctors at the accounts you cover.",
  noMatches: "No doctor matches “{q}”.",
  resultCount: { one: "{count} doctor", other: "{count} doctors" },

  // ---- one doctor
  account: "Account",
  title: "Title",
  titleNone: "No title recorded in the ERP",
  erpId: "ERP contact id",
  territories: "Territories",
  noTerritories: "Not in a territory you can see today",
  actionsHeading: "With this doctor",
  recordVisit: "Record a visit",
  planVisit: "Plan a visit",
  marketingPage: "Adoption, spend and requests",
  practicePin: "This doctor's practice location",
  accountPin: "The account's location",
  pinHelp: "A doctor who practises somewhere other than the account's address has a location of their own.",
  visitsHeading: "Your recent visits",
  noVisits: "You have not recorded a visit to this doctor yet.",
  visitLine: "{date} · {type} · {status}",
  notFound: "No doctor with that id at an account you cover.",
  back: "All doctors",

  // ---- specialty (docs/ADR-0022)
  specialty: "Specialty",
  specialtyLabel: "Specialty",
  allSpecialties: "All specialties",
  specialtyNoneFiled: "No specialty recorded",
  specialtyNone: "No specialty recorded in the CRM",
  specialtyRetired: "no longer on the company's list",
  specialtySetBy: "Recorded by {name}, {when}",
  specialtyReason: "Reason: {reason}",
  specialtyHeading: "Record a specialty",
  specialtyListEmpty: "The company's specialty list is empty. An administrator adds specialties under More → Doctor specialties.",
  specialtyClear: "— no specialty —",
  specialtyReasonLabel: "Why",
  specialtyReasonPlaceholder: "At least 10 characters, e.g. confirmed with the doctor at the visit",
  specialtySave: "Save specialty",
  specialtySaved: "Specialty saved.",
  specialtyNeedsReason: "Give a reason of at least 10 characters; it is recorded with the specialty.",

  // ---- the specialty list (docs/ADR-0022)
  specialtiesMenu: "Doctor specialties",
  specialtiesMenuDescription: "The company's list of specialties a doctor is recorded under, in English and Arabic.",
  specialtiesTitle: "Doctor specialties",
  specialtiesHeading: "The company's specialties",
  specialtiesNote: "Compliance and administrators record a doctor's specialty from the doctor's page. A specialty taken off the list stays on the doctors already recorded under it.",
  specialtiesEmpty: "No specialties yet.",
  specialtyRetiredTag: "taken off the list",
  specialtyRetire: "Take off the list",
  specialtyRestore: "Put back on the list",
  specialtyAddHeading: "Add a specialty",
  specialtyCode: "Code (capital letters and digits)",
  specialtyNameEn: "Name in English",
  specialtyNameAr: "Name in Arabic",
  specialtyAdd: "Add",
  specialtyStarter: "Load the standard list",
  specialtyAdminReasonNote: "Every change to the list is recorded with who made it and the reason you give here.",
  specialtyAdminReasonPlaceholder: "At least 10 characters, e.g. agreed at the medical team's review",
  specialtyAddIncomplete: "Give a code of capital letters and digits, and the name in both languages.",
  specialtyAdded: "Specialty added.",
  specialtyStarterLoaded: "The standard list was loaded; specialties the company already had were left as they were.",
  specialtyChanged: "Saved.",

  // ---- filing doctors from a file (docs/ADR-0026)
  specialtyImportHeading: "Record specialties from a file",
  specialtyImportNote:
    "A CSV file with the columns erp_contact_id and specialty_code, one doctor per line. Check the file first: nothing is saved, and every line says what it would do. Importing saves the lines that can be saved and lists the ones refused; each is recorded with who imported it and the reason you give.",
  chooseFile: "File",
  specialtyImportFile: "File: {name}",
  specialtyImportReasonPlaceholder: "At least 10 characters, e.g. specialties from the medical affairs master list",
  specialtyImportCheck: "Check the file",
  specialtyImportApply: "Import",
  specialtyImportWould:
    "Checked, nothing saved: of {rows} line(s), {filed} would be recorded, {changed} changed, {unchanged} already as the file says, and {refused} refused.",
  specialtyImportDid: "Imported: of {rows} line(s), {filed} recorded, {changed} changed, {unchanged} already as the file said, and {refused} refused.",
  specialtyImportLine: "Line {line}: {contact} → {code}",
  specialtyImportRefusedBecause: "Refused: {reason}",
  specialtyImportChangedFrom: "Changes the specialty from {from}",
  specialtyImportMore: "{count} more line(s) are not shown.",
  specialtyImportHistory: "Recent imports",
  specialtyImportRecord: "{when}, by {by}: {filed} recorded, {changed} changed, {refused} refused",
  specialtyImportNoFile: "Choose a file first.",
  specialtyImportDone: "Imported.",
  specialtyImportWouldNothing:
    "Checked, nothing saved: this file would change nothing. Of {rows} line(s), {unchanged} already as the file says and {refused} refused.",
  specialtyImportDidNothing:
    "Imported, and nothing changed: of {rows} line(s), {unchanged} already as the file said and {refused} refused. The import is recorded as having changed nothing.",
  specialtyImportDoneNothing: "Recorded. The import changed nothing.",
  specialtyImportRecordNothing: "{when}, by {by}: changed nothing ({unchanged} already as the file said, {refused} refused)",
  specialtyImportHideNoChange: "Hide imports that changed nothing",
  specialtyImportShowAll: "Show every import",
  specialtyImportHidden: "{count} import(s) that changed nothing are hidden.",
} satisfies Catalog;
