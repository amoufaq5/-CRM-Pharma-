/**
 * Translations: English and Arabic, from the first screen.
 *
 * THE SHAPE. Every folder that renders words owns two files beside its code, `i18n.en.ts` and
 * `i18n.ar.ts`. The English one is the source of keys; the Arabic one is typed against it
 * (`TranslationOf<typeof en>`), so a key added in English and not in Arabic is a COMPILE error,
 * and an Arabic key English does not have is one too (excess property on the literal). The
 * folder's `i18n.ts` joins the pair with `defineMessages`, which hands back a translator whose
 * key parameter is that folder's keys and nothing else — so two areas written in parallel can
 * both have a key called `title` and never collide.
 *
 * TWO TRANSLATORS, because a catalog string goes to two different places:
 *   - `t(key, params)` returns PLAIN TEXT. Use it for anything that is escaped later — the
 *     flash message, an attribute, a value compared in code.
 *   - `th(key, params)` returns HTML: the catalog string is trusted (we wrote it, and it may
 *     carry `<strong>` or `<code>`), every PARAMETER is escaped. Use it inside a template.
 *
 * PARAMETERS are `{name}` in the string. A number is formatted with `Intl.NumberFormat` for the
 * current locale; a string is inserted as given (quantities arrive from the server as decimal
 * strings and go through `fmt.decimal` first, see `format.ts`). A missing parameter stays
 * visible as `{name}` rather than vanishing — a sentence with a hole in it is easier to notice
 * in review than one that silently says less.
 *
 * PLURALS. A message may be an object of CLDR plural forms instead of a string, selected by the
 * `count` parameter through `Intl.PluralRules`. Arabic has six (zero, one, two, few, many,
 * other) and English two; only `other` is required. English strings that read "record(s)" were
 * kept verbatim on purpose: the browser gate (`scripts/client/drive-app.mjs`) matches on them.
 */

export type LocaleCode = "en" | "ar";

export interface LocaleInfo {
  readonly code: LocaleCode;
  /** The language's own name for itself, which is what a language switch must show. */
  readonly label: string;
  readonly dir: "ltr" | "rtl";
  /** BCP 47 tag for `Intl` numbers and plurals. */
  readonly numberTag: string;
  /**
   * BCP 47 tag for dates. English uses `en-CA` deliberately: it formats a date as
   * YYYY-MM-DD, which is what this app has always shown and what an audit trail should show —
   * 03/04 is a different day in Boston and in Riyadh.
   */
  readonly dateTag: string;
}

/**
 * Arabic with LATIN DIGITS (`nu-latn`), a decision rather than an oversight: quantities sit
 * beside lot numbers, ERP ids and employee numbers that are Latin and must stay Latin, and a
 * line reading "٨٫٠٠٠ من LOT-7781" mixes two digit systems in one breath. Most Gulf and Egyptian
 * business software does the same. Changing it is one tag here.
 */
export const LOCALES: Readonly<Record<LocaleCode, LocaleInfo>> = {
  en: { code: "en", label: "English", dir: "ltr", numberTag: "en-US", dateTag: "en-CA" },
  ar: { code: "ar", label: "العربية", dir: "rtl", numberTag: "ar-u-nu-latn", dateTag: "ar-u-nu-latn" },
};

export const LOCALE_CODES: readonly LocaleCode[] = ["en", "ar"];

export interface PluralForms {
  readonly zero?: string;
  readonly one?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}
export type Message = string | PluralForms;
export type Catalog = { readonly [key: string]: Message };
/** The second language: exactly the first one's keys, each a string or plural forms. */
export type TranslationOf<T extends Catalog> = { readonly [K in keyof T]: Message };
export type Params = Readonly<Record<string, string | number>>;

const STORAGE_KEY = "crm.field.locale";

function readStoredLocale(): LocaleCode | null {
  try {
    const value = globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
    return value === "en" || value === "ar" ? value : null;
  } catch {
    // A private window, or storage blocked: the switch still works for this page.
    return null;
  }
}

/** The device's own language decides only when the rep has never chosen. */
export function initialLocale(stored: string | null, navigatorLanguage: string | undefined): LocaleCode {
  if (stored === "en" || stored === "ar") return stored;
  return (navigatorLanguage ?? "").toLowerCase().startsWith("ar") ? "ar" : "en";
}

let current: LocaleCode = initialLocale(readStoredLocale(), globalThis.navigator?.language);
const listeners = new Set<(code: LocaleCode) => void>();

export function locale(): LocaleCode {
  return current;
}

export function localeInfo(code: LocaleCode = current): LocaleInfo {
  return LOCALES[code];
}

/** Switch, persist on this device, and tell the shell so it re-renders. */
export function setLocale(code: LocaleCode): void {
  if (code === current) return;
  current = code;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, code);
  } catch {
    // Not persisted, still switched.
  }
  applyDocumentLocale();
  for (const listener of listeners) listener(code);
}

export function onLocaleChange(listener: (code: LocaleCode) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** `<html lang dir>`, which is what flips the layout: the CSS is written in logical properties. */
export function applyDocumentLocale(doc: Document | undefined = globalThis.document): void {
  if (doc === undefined) return;
  const info = localeInfo();
  doc.documentElement.lang = info.code;
  doc.documentElement.dir = info.dir;
}

// ---- formatting a message ---------------------------------------------------

const pluralRules = new Map<LocaleCode, Intl.PluralRules>();
const numberFormats = new Map<LocaleCode, Intl.NumberFormat>();

export function formatNumber(value: number, code: LocaleCode = current): string {
  let nf = numberFormats.get(code);
  if (nf === undefined) {
    nf = new Intl.NumberFormat(LOCALES[code].numberTag);
    numberFormats.set(code, nf);
  }
  return nf.format(value);
}

function selectForm(message: Message, params: Params | undefined, code: LocaleCode): string {
  if (typeof message === "string") return message;
  const count = params?.["count"];
  if (typeof count !== "number") return message.other;
  let rules = pluralRules.get(code);
  if (rules === undefined) {
    rules = new Intl.PluralRules(LOCALES[code].numberTag);
    pluralRules.set(code, rules);
  }
  const category = rules.select(count) as keyof PluralForms;
  return message[category] ?? message.other;
}

function interpolate(
  template: string,
  params: Params | undefined,
  code: LocaleCode,
  escape: (value: string) => string,
): string {
  if (params === undefined) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (whole, name: string) => {
    const value = params[name];
    if (value === undefined) return whole;
    return escape(typeof value === "number" ? formatNumber(value, code) : value);
  });
}

function escapeForHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

/** Every catalog pair defined so far, by folder — what the completeness test reads. */
const registry = new Map<string, { readonly en: Catalog; readonly ar: Catalog }>();

export function registeredCatalogs(): ReadonlyMap<string, { readonly en: Catalog; readonly ar: Catalog }> {
  return registry;
}

export interface Translator<T extends Catalog> {
  /** Plain text. Escape it yourself if it goes into HTML. */
  t(key: keyof T & string, params?: Params): string;
  /** HTML: the catalog string as written, every parameter escaped. */
  th(key: keyof T & string, params?: Params): string;
  /** The same lookup in a named locale, for a test or a language menu. */
  in(code: LocaleCode, key: keyof T & string, params?: Params): string;
}

/**
 * Join one folder's two catalogs. `scope` names the folder; a second definition under the
 * same name is a mistake (two areas would share one namespace) and throws at startup.
 */
export function defineMessages<T extends Catalog>(scope: string, en: T, ar: TranslationOf<T>): Translator<T> {
  if (registry.has(scope)) throw new Error(`i18n: the catalog scope "${scope}" is defined twice`);
  registry.set(scope, { en, ar });
  const catalogs: Readonly<Record<LocaleCode, Catalog>> = { en, ar };
  const lookup = (code: LocaleCode, key: string): Message => catalogs[code][key] ?? en[key] ?? key;
  return {
    t: (key, params) => interpolate(selectForm(lookup(current, key), params, current), params, current, (v) => v),
    th: (key, params) => interpolate(selectForm(lookup(current, key), params, current), params, current, escapeForHtml),
    in: (code, key, params) => interpolate(selectForm(lookup(code, key), params, code), params, code, (v) => v),
  };
}

/** The `{name}` placeholders a message uses, across all of its plural forms. */
export function placeholdersOf(message: Message): ReadonlySet<string> {
  const texts = typeof message === "string" ? [message] : Object.values(message).filter((v): v is string => typeof v === "string");
  const names = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) names.add(m[1] ?? "");
  return names;
}
