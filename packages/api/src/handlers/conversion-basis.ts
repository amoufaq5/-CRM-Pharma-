import type { RateLeg } from "./marketing.js";

/**
 * How much of a total was converted through another currency, and through which rates
 * (docs/ADR-0026, closing ADR-0023's open item "aggregates show no basis").
 *
 * A total adds up lines that each carry their own conversion. A line converted through one or two
 * intermediate currencies (0231, 0260) says so on its own; once it is summed, it does not. So every
 * total that can include such a line answers this beside itself: the triangulated part of the total,
 * and one entry per distinct conversion — the currency it came from, the rate and its date, the
 * intermediate currencies and every leg — with how many lines used it and what they came to. The
 * screens show the share in a sentence and the entries on demand.
 *
 * Null when nothing in the total was triangulated, which is the ordinary case and must not draw a
 * sentence on the screen.
 */
export interface ConvertedThrough {
  /** The currency the lines were in. */
  readonly currency: string;
  readonly rate: string;
  readonly rateOn: string;
  /** The intermediate currencies in order, comma-separated (`EUR` or `EUR,USD`). */
  readonly via: string;
  readonly legs: readonly RateLeg[];
  readonly lines: number;
  /** What the lines came to in `currency`. */
  readonly amount: string;
  /** What they came to in the total's currency, rounded per line as the total is. */
  readonly converted: string;
}

export interface TriangulatedShare {
  readonly lines: number;
  /** The part of the total, in the total's currency. */
  readonly converted: string;
  readonly conversions: readonly ConvertedThrough[];
}

/** One summed line, as much of it as the breakdown needs. */
export interface ConvertedLine {
  readonly currency: string | null;
  readonly amount: string | null;
  readonly converted: string | null;
  readonly rateSource: string | null;
  readonly rate: string | null;
  readonly rateOn: string | null;
  readonly via: string | null;
  readonly legs: readonly RateLeg[] | null;
}

/** Decimal string to hundredths, exactly — never through a float. Amounts here are money. */
function cents(v: string): bigint {
  const neg = v.startsWith("-");
  const [whole = "0", frac = ""] = (neg ? v.slice(1) : v).split(".");
  const c = BigInt(whole) * 100n + BigInt((frac + "00").slice(0, 2));
  return neg ? -c : c;
}

function money(c: bigint): string {
  const neg = c < 0n;
  const a = neg ? -c : c;
  return `${neg ? "-" : ""}${a / 100n}.${String(a % 100n).padStart(2, "0")}`;
}

/** The triangulated part of a set of lines, grouped by conversion. Null when there is none. */
export function triangulatedShare(lines: readonly ConvertedLine[]): TriangulatedShare | null {
  const groups = new Map<string, { head: ConvertedThrough; lines: number; amount: bigint; converted: bigint }>();
  let total = 0n;
  let count = 0;
  for (const l of lines) {
    if (l.rateSource !== "triangulated" || l.converted === null || l.amount === null || l.currency === null) continue;
    if (l.rate === null || l.rateOn === null || l.via === null || l.legs === null) continue;
    const key = [l.currency, l.rateOn, l.rate, l.via].join("\u0000");
    const g = groups.get(key) ?? {
      head: { currency: l.currency, rate: l.rate, rateOn: l.rateOn, via: l.via, legs: l.legs, lines: 0, amount: "0.00", converted: "0.00" },
      lines: 0,
      amount: 0n,
      converted: 0n,
    };
    g.lines += 1;
    g.amount += cents(l.amount);
    g.converted += cents(l.converted);
    groups.set(key, g);
    total += cents(l.converted);
    count += 1;
  }
  if (count === 0) return null;
  const conversions = [...groups.values()]
    .map((g) => ({ ...g.head, lines: g.lines, amount: money(g.amount), converted: money(g.converted) }))
    .sort((a, b) => a.currency.localeCompare(b.currency) || b.rateOn.localeCompare(a.rateOn) || a.via.localeCompare(b.via));
  return { lines: count, converted: money(total), conversions };
}
