import type { Catalog } from "../i18n/index.js";

/** The frame around every screen: the header, the tab bar, and the states before sign-in. */
export const en = {
  appName: "Field",
  online: "online",
  offline: "offline",
  stopped: "stopped",
  starting: "Starting…",
  fatalHeading: "This device cannot run the app",
  fatalUnknown: "unknown",
  fatalNote: "Nothing has been lost: no visit is recorded until this is working.",
  blockedHeading: "Syncing has stopped",
  blockedNote:
    "{count} record(s) are held on this device and will not be sent. Nothing is deleted. Speak to your administrator.",
  switchLanguageTo: "Switch the app to {language}",
  navLabel: "Sections",
  notFoundHeading: "Nothing here",
  notFoundBody: "This app has no screen at {path}.",
  goHome: "Go to the start screen",
} satisfies Catalog;
