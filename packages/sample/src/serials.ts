/**
 * How the CRM reads a serial a person typed (docs/ADR-0016, closing ADR-0009's "serial formats").
 *
 * CASE IS KEPT. A GS1 serial (Application Identifier 21) is case-sensitive: `a-1001` and `A-1001`
 * are two different units under the standard, and the ERP stores whatever text it was given. So
 * uppercasing — the obvious "fix" — would make the CRM name a unit the warehouse never issued.
 *
 * WHITESPACE IS NOT PART OF A SERIAL. GS1's AI 21 character set has no space at all, nor does a
 * unit's serial here (0083: `^[A-Za-z0-9._/-]{1,64}$`), and what a person adds by pasting is a
 * trailing newline, a non-breaking space or a zero-width joiner. Those are removed at the ends, so
 * two typings of the same label compare equal; whitespace INSIDE a serial is refused by name
 * (`serialSpaceProblem`) rather than removed, because joining `A 1001` into `A1001` would be a
 * guess about which label was meant. The text is NFC-normalised.
 *
 * A CASE-ONLY DIFFERENCE IS NAMED, NOT GUESSED. Two serials that differ only in case are refused
 * within one movement — two labels a rep scanned that differ only in case are far more often one
 * label misread than two units — and a serial that matches a known unit only when case is
 * ignored is named in the refusal, so the rep re-reads the label rather than being told the unit
 * does not exist. Within a lot the database refuses to register a second unit whose serial differs
 * from an existing one only in case (0152).
 *
 * Serials that came FROM the ERP are not rewritten: they are its records, and the mirror must send
 * back exactly the text it stored.
 */

const EDGE = /^[\s\u200B-\u200D\u2060\uFEFF]+|[\s\u200B-\u200D\u2060\uFEFF]+$/gu;
const INNER = /[\s\u200B-\u200D\u2060\uFEFF]/u;

/** A typed serial as the CRM stores and compares it. Case is never changed. */
export function normaliseSerial(raw: string): string {
  return raw.normalize("NFC").replace(EDGE, "");
}

/** The first normalised serial still holding whitespace inside it, or null. */
export function serialSpaceProblem(serials: readonly string[]): string | null {
  return serials.find((s) => INNER.test(s)) ?? null;
}

function fold(s: string): string {
  return s.toLowerCase();
}

/** Pairs in `serials` that are different strings and equal ignoring case, first occurrence first. */
export function caseOnlyCollisions(serials: readonly string[]): readonly (readonly [string, string])[] {
  const seen = new Map<string, string>();
  const out: (readonly [string, string])[] = [];
  for (const s of serials) {
    const f = fold(s);
    const prior = seen.get(f);
    if (prior === undefined) seen.set(f, s);
    else if (prior !== s) out.push([prior, s]);
  }
  return out;
}

/** The known serial `typed` matches only when case is ignored, or null. */
export function caseOnlyMatch(typed: string, known: Iterable<string>): string | null {
  const f = fold(typed);
  for (const k of known) if (k !== typed && fold(k) === f) return k;
  return null;
}

/** "serial X" with, when one exists, the known serial it differs from only in case. */
export function describeUnknownSerials(unknown: readonly string[], known: Iterable<string>): string {
  const pool = [...known];
  return unknown
    .map((s) => {
      const near = caseOnlyMatch(s, pool);
      return near === null ? s : `${s} (the lot has ${near}, which differs only in case; serials are case-sensitive)`;
    })
    .join(", ");
}
