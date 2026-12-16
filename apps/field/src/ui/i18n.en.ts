import type { Catalog } from "../i18n/index.js";

/** The UI kit's own words: the states every screen has. */
export const en = {
  loading: "Loading…",
  empty: "Nothing here yet.",
  errorHeading: "Something went wrong",
  offlineHeading: "You are offline",
  offlineBody: "This needs a network. What this device already has is still shown, and nothing you recorded is lost.",
  retry: "Try again",
  back: "Back",
} satisfies Catalog;
