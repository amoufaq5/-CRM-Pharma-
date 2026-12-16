import type { Catalog } from "../../i18n/index.js";

export const en = {
  menu: "Product taxonomy",
  menuDescription: "Administration — therapeutic areas and classes, and which product belongs to which.",
  title: "Product taxonomy",
  serverSaid: "The server said: {detail}",
  loadFailed: "The taxonomy could not be loaded.",
  offline: "No network. The taxonomy is read from the server and is not kept on this device.",

  areasHeading: "Therapeutic areas",
  noAreas: "No therapeutic areas yet. Until an administrator adds them, call plans and reports cannot group products by area.",
  productCount: "{count} product(s)",
  classLine: "{code} — {name} · {products}",
  noClasses: "No classes yet.",
  retired: "retired",
  retire: "Retire",
  reinstate: "Reinstate",

  addAreaHeading: "Add a therapeutic area",
  addClassHeading: "Add a class",
  code: "Code",
  codeHint: "Capital letters, digits, '-' or '_', for example CARDIO or C10-STATIN.",
  nameEn: "Name in English",
  nameAr: "Name in Arabic",
  area: "Area",
  yourReason: "Your reason",
  reasonPlaceholder: "Why this change, in a sentence",
  add: "Add",
  file: "File",

  unfiledHeading: "Products not yet filed ({count})",
  unfiledNone: "Every product in the ERP mirror is filed under a class.",
  unfiledNote:
    "A product filed under no class is counted on its own line in reports and call-plan emphasis, so nothing is lost — but it is not grouped. Choose a class and press File; your reason is recorded with your name.",
  chooseClass: "Choose a class",
  unfiledMore: "Showing the first {shown}.",
  readOnly: "Only an administrator can change the taxonomy. Every change is recorded with its author and a reason.",

  sayWhy: "Say why, in a sentence of at least ten characters: every change to the taxonomy is recorded with your name.",
  fillAll: "Fill in the code and both names.",
  pickClass: "Choose a class first.",
  noNetwork: "No network, so nothing was changed.",
  saved: "Saved. The change is recorded with your reason.",
} satisfies Catalog;
