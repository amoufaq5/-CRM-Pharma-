import type { Catalog } from "../../i18n/index.js";

export const en = {
  menu: "Not yet in the ERP",
  menuDescription: "Records the ERP refused, and trying them again.",
  title: "Not yet in the ERP",
  heading: "The ERP has not been told ({count})",
  warn: "These were recorded here and the ERP never accepted them. The records are safe; the ERP's own stock figures are not up to date until these go through.",
  noReason: "no reason recorded",
  attempts: " · {count} attempt(s)",
  retried: " · retried {count}×",
  tryAgain: "Try again",
  note: "Cached {ago}. Trying again re-sends the same message, which helps when the ERP side has changed and not when the message itself is wrong — it is not an edit.",
  needsNetwork: " Needs a network.",
  nothingFailed: "Everything this device recorded has reached the ERP (checked {ago}).",
  queuedAgain: "Queued again. If it fails once more it comes back to this list with the reason.",
  noNetwork: "No network, so the server could not be asked. Try again when there is one.",
  serverSaid: "The server said: {detail}",
} satisfies Catalog;
