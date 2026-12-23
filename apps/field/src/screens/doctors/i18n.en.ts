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
} satisfies Catalog;
