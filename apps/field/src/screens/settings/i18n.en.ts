import type { Catalog } from "../../i18n/index.js";

export const en = {
  tab: "More",
  title: "More",
  sectionsHeading: "Other screens",
  languageHeading: "Language",
  languageNote:
    "Saved on this device and, when you are signed in, sent to the server, which writes the notices it sends you in this language. Names and lot numbers are shown as they are recorded.",
  languageNotSent: "Language changed on this device. The server could not be told, so its notices stay in the language it had.",
  current: "in use",
  signedInHeading: "Signed in",
  territoryCount: "{count} territory(ies)",
  accountCount: "{count} account(s)",
  notKnown: "This device has not been told who is signed in yet.",
  serverHeading: "Server",
  sameOrigin: "this app's own address",
} satisfies Catalog;
