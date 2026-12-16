import { defineMessages, formatNumber, locale, LOCALES, type LocaleCode } from "./index.js";
import { ar } from "./i18n.ar.js";
import { en } from "./i18n.en.js";

/**
 * Numbers, decimals, dates, money and "how long ago", in the current locale.
 *
 * Every user-visible number goes through here, so a screen never formats one by hand. The
 * functions take an explicit `code` only so the tests can ask for both languages without
 * switching the app's own locale.
 */
const m = defineMessages("format", en, ar);

export { formatNumber };

/**
 * A decimal the SERVER sent as a string — `"10.000"` — formatted without losing its scale.
 *
 * The scale is the column's (`numeric(16,3)`), and it is meaningful: "10.000" and "10" read as
 * two different units on one screen. So the fraction digits are taken from the string itself
 * and kept: English gives back exactly what the server sent (the browser gate asserts
 * `10.000 on hand`), Arabic the same digits with the locale's decimal separator. A value
 * that is not a plain decimal is shown as given rather than guessed at.
 */
export function formatDecimal(value: string, code: LocaleCode = locale()): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (match === null) return value;
  const [, sign = "", whole = "", fraction] = match;
  // Rebuilt from the string's own digits rather than through `Number`: a numeric(16,3) has
  // sixteen significant digits, one more than a double holds exactly. Both locales write Latin
  // digits (see `LOCALES`), so only the separator is the locale's.
  return fraction === undefined ? `${sign}${whole}` : `${sign}${whole}${decimalSeparator(code)}${fraction}`;
}

const separators = new Map<LocaleCode, string>();
function decimalSeparator(code: LocaleCode): string {
  let sep = separators.get(code);
  if (sep === undefined) {
    sep = new Intl.NumberFormat(LOCALES[code].numberTag).formatToParts(1.5).find((p) => p.type === "decimal")?.value ?? ".";
    separators.set(code, sep);
  }
  return sep;
}

/**
 * A calendar date, from `YYYY-MM-DD` or a full ISO timestamp.
 *
 * In UTC, deliberately: the server's dates are dates (an expiry, a deadline), and a phone in
 * Riyadh rendering `2026-03-01` as the 28th of February because of its offset would be stating a
 * different deadline. English renders YYYY-MM-DD (see `LocaleInfo.dateTag`); Arabic a numeric
 * day/month/year with Arabic separators.
 */
export function formatDate(value: string | number | Date, code: LocaleCode = locale()): string {
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat(LOCALES[code].dateTag, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "UTC",
  }).format(date);
}

/** A date and time in the device's own zone — for "when did this happen", not for a deadline. */
export function formatDateTime(value: string | number | Date, code: LocaleCode = locale()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat(LOCALES[code].dateTag, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

/**
 * Money. The amount is a decimal string, as the server sends it; the currency an ISO 4217 code.
 * Not yet used by a screen (expenses have none) and provided so the first one does not invent
 * its own.
 */
export function formatCurrency(amount: string | number, currency: string, code: LocaleCode = locale()): string {
  const n = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(n)) return `${String(amount)} ${currency}`;
  try {
    return new Intl.NumberFormat(LOCALES[code].numberTag, { style: "currency", currency }).format(n);
  } catch {
    // An unknown currency code: say the amount and the code rather than throwing on a screen.
    return `${formatNumber(n, code)} ${currency}`;
  }
}

/** How long ago, in whole units. `null` is "never", which is a fact, not an empty string. */
export function ago(from: number | null, now: number, code: LocaleCode = locale()): string {
  if (from === null) return m.in(code, "never");
  const seconds = Math.max(0, Math.round((now - from) / 1000));
  if (seconds < 60) return m.in(code, "agoSeconds", { count: seconds });
  if (seconds < 3600) return m.in(code, "agoMinutes", { count: Math.round(seconds / 60) });
  if (seconds < 86_400) return m.in(code, "agoHours", { count: Math.round(seconds / 3600) });
  return m.in(code, "agoDays", { count: Math.round(seconds / 86_400) });
}
