import { createHash } from "node:crypto";

import type { RateLeg } from "./marketing.js";
import { cents, money } from "./marketing-reports.js";
import { writeXlsx, XLSX_NUMBER, type XlsxCell } from "./xlsx.js";

/**
 * The yearly transfers-of-value disclosure, in the EFPIA template (docs/ADR-0021).
 *
 * PURE: everything it reads is handed to it, so the arithmetic, the consent rule and the CSV are
 * tested without a database and a draft can be recomputed at approval and compared byte for byte.
 *
 * THE RULES IT APPLIES, each from the code (EFPIA HCP/HCO Disclosure Code 2014; the same articles
 * are Article 23 and Annex A of the 2019 EFPIA Code):
 *
 *   * Categories (Section 3.01). To an HCO: donations and grants; contribution to the costs of
 *     events — sponsorship agreements, registration fees, travel and accommodation; fees for service
 *     and consultancy — the fee and the related expenses as two amounts. To an HCP: registration
 *     fees, travel and accommodation, fees, related expenses. Donations, grants and sponsorship are
 *     never an individual's.
 *   * Indirect transfers (Section 3.03): a registration fee or travel paid to a hospital or a
 *     congress organiser for a named doctor is disclosed once, against the doctor. A fee paid to the
 *     organisation the doctor works at is the organisation's: it is the party that contracted.
 *   * Exclusions (Section 1.02): medical samples, meals and drinks, items of medical utility. They
 *     are counted in the methodological note so a reader can see what was left out.
 *   * Consent (Section 3.02): a doctor whose consent for the year is not recorded as granted is
 *     disclosed in the aggregate, all of the year's transfers together. An HCO is always named.
 *   * R&D (Section 3.04): in aggregate, entered from the company's R&D systems.
 *   * Currency: each line converted at the rate for its own date and rounded to the cent, then
 *     summed (the methodological note says so, Section 3.05).
 */

export const TOV_COLUMNS = [
  "donation_grant",
  "event_sponsorship",
  "event_registration",
  "event_travel_accommodation",
  "fee_for_service",
  "fee_for_service_expenses",
] as const;
export type TovColumn = (typeof TOV_COLUMNS)[number];

/** Columns only an organisation can receive; "N/A" on a doctor's row, as the template prints it. */
export const HCO_ONLY_COLUMNS: ReadonlySet<TovColumn> = new Set(["donation_grant", "event_sponsorship"]);
/** Columns always disclosed against the doctor the transfer was for (Section 3.03). */
const HCP_ALWAYS: ReadonlySet<TovColumn> = new Set(["event_registration", "event_travel_accommodation"]);

export const EXPENSE_TREATMENTS = [
  "event_registration",
  "event_travel_accommodation",
  "fee_for_service",
  "fee_for_service_expenses",
  "excluded_meal",
  "excluded_other",
] as const;
export type ExpenseTreatment = (typeof EXPENSE_TREATMENTS)[number];

export const LINE_TREATMENTS = ["record", ...TOV_COLUMNS, "excluded"] as const;
export type LineTreatment = (typeof LINE_TREATMENTS)[number];

export type RecipientKind = "hcp" | "hco";
export type ConsentDecision = "granted" | "refused" | "withdrawn";

export interface SourceLine {
  readonly source: "marketing" | "expense";
  readonly id: string;
  readonly on: string;
  readonly erpContactId: string;
  readonly erpAccountId: string;
  readonly hcpName: string;
  readonly amount: string;
  readonly currency: string;
  /** In the export's currency; null when no rate exists for the line's date. */
  readonly converted: string | null;
  /** A marketing request's EFPIA category, whom it was paid to and the doctor's country. */
  readonly tovCategory?: string;
  readonly paidTo?: "hcp" | "hco" | "third_party";
  readonly hcpCountry?: string | null;
  /** An expense claim's company category and its treatment, when the company has mapped it. */
  readonly crmCategory?: string;
  readonly expenseTreatment?: ExpenseTreatment | null;
  /** Compliance's decision for this one line, if any. */
  readonly classification?: { readonly treatment: LineTreatment; readonly recipient: RecipientKind | null } | null;
  /**
   * Set when `converted` was computed through one or two other currencies (0231, 0260): the rate,
   * its date, the intermediate currencies in order and every leg. Absent for a direct rate.
   */
  readonly triangulated?: { readonly rate: string; readonly rateOn: string; readonly via: string; readonly legs: readonly RateLeg[] };
}

/**
 * One transfer whose amount in the export currency was built through other currencies, as the
 * export used it (docs/ADR-0026): stored with the export so a disclosed figure can always be traced
 * to the rates that made it. `use` says whether it is in the disclosed figures or in an exclusion
 * the methodological note counts.
 */
export interface ConvertedTransfer {
  readonly source: "marketing" | "expense";
  readonly id: string;
  readonly on: string;
  readonly use: "disclosed" | "excluded";
  readonly amount: string;
  readonly currency: string;
  readonly converted: string;
  readonly rate: string;
  readonly rateOn: string;
  readonly via: string;
  readonly legs: readonly RateLeg[];
}

export interface RecipientDetail {
  readonly fullName: string | null;
  readonly city: string | null;
  readonly country: string | null;
  readonly address: string | null;
  readonly uniqueIdentifier: string | null;
}

export interface DisclosureInput {
  readonly year: number;
  /** Null: every country (the recipients screen); otherwise the export's country. */
  readonly country: string | null;
  readonly currency: string;
  readonly rd: { readonly amount: string; readonly source: string } | null;
  readonly lines: readonly SourceLine[];
  /** Keyed `hcp:<contact>` and `hco:<account>`. */
  readonly details: ReadonlyMap<string, RecipientDetail>;
  readonly contactNames: ReadonlyMap<string, { readonly name: string | null }>;
  readonly accounts: ReadonlyMap<string, { readonly name: string; readonly legalName: string | null; readonly country: string | null }>;
  readonly consent: ReadonlyMap<string, ConsentDecision>;
  readonly excludedSamples: { readonly lines: number; readonly quantity: string };
}

export type IssueCode =
  | "no_rate"
  | "expense_category_unmapped"
  | "category_other"
  | "hco_category_paid_to_hcp"
  | "no_country"
  | "recipient_details_missing"
  | "rd_not_stated";

export interface Issue {
  readonly code: IssueCode;
  readonly source?: "marketing" | "expense";
  readonly sourceId?: string;
  readonly recipientKind?: RecipientKind;
  readonly erpId?: string;
  readonly name?: string;
  readonly detail: string;
}

export interface IndividualRow {
  readonly recipientKind: RecipientKind;
  readonly erpId: string;
  readonly fullName: string;
  readonly city: string | null;
  readonly country: string;
  readonly address: string | null;
  readonly uniqueIdentifier: string | null;
  /** Per column, in the export currency; null for a column the recipient cannot receive. */
  readonly amounts: Readonly<Record<TovColumn, string | null>>;
  readonly total: string;
  readonly lines: number;
}

export interface AggregateRow {
  readonly recipientKind: RecipientKind;
  readonly amounts: Readonly<Record<TovColumn, string | null>>;
  readonly recipients: Readonly<Record<TovColumn, number | null>>;
  /** Aggregate recipients ÷ all recipients of that kind with an amount in the column, as a percentage. */
  readonly percent: Readonly<Record<TovColumn, string | null>>;
  readonly total: string;
  readonly totalRecipients: number;
  readonly totalPercent: string | null;
}

export interface RecipientSummary {
  readonly recipientKind: RecipientKind;
  readonly erpId: string;
  readonly fullName: string;
  readonly country: string | null;
  readonly consent: ConsentDecision | null;
  readonly disclosedAs: "individual" | "aggregate";
  readonly lines: number;
  readonly total: string;
  readonly detail: RecipientDetail | null;
}

export interface DisclosureResult {
  readonly template: "efpia";
  readonly year: number;
  readonly country: string | null;
  readonly currency: string;
  readonly individual: { readonly hcp: readonly IndividualRow[]; readonly hco: readonly IndividualRow[] };
  readonly aggregate: {
    readonly hcp: AggregateRow;
    readonly hco: AggregateRow;
    readonly rd: { readonly amount: string | null; readonly source: string | null };
  };
  readonly recipients: readonly RecipientSummary[];
  readonly exclusions: {
    readonly samples: { readonly lines: number; readonly quantity: string };
    readonly meals: { readonly lines: number; readonly amount: string };
    readonly other: { readonly lines: number; readonly amount: string };
    readonly classifiedExcluded: { readonly lines: number; readonly amount: string };
  };
  readonly linesIncluded: number;
  readonly linesOtherCountries: number;
  readonly classifiedLines: number;
  readonly issues: readonly Issue[];
  /**
   * Every transfer the export's figures used whose rate was built through other currencies, with its
   * legs (docs/ADR-0026). Empty when every rate was direct. Absent from an export prepared before it.
   */
  readonly conversions: readonly ConvertedTransfer[];
  readonly methodology: readonly string[];
}

interface Resolved {
  readonly line: SourceLine;
  readonly column: TovColumn;
  readonly kind: RecipientKind;
  readonly erpId: string;
  readonly country: string;
  readonly cents: bigint;
}

const zeroAmounts = (): Record<TovColumn, bigint> => ({
  donation_grant: 0n,
  event_sponsorship: 0n,
  event_registration: 0n,
  event_travel_accommodation: 0n,
  fee_for_service: 0n,
  fee_for_service_expenses: 0n,
});

const lineLabel = (l: SourceLine): string =>
  `${l.source === "marketing" ? "marketing request" : "expense claim"} ${l.id} (${l.hcpName}, ${l.on}, ${l.amount} ${l.currency})`;

/**
 * What one line is: its column and whom it is disclosed against, or why it is left out.
 * The first reason a line cannot be placed is its issue; a line raises at most one.
 */
function classify(
  l: SourceLine,
):
  | { readonly kind: "placed"; readonly column: TovColumn; readonly recipient: RecipientKind }
  | { readonly kind: "excluded"; readonly why: "meal" | "other" | "classified" }
  | { readonly kind: "issue"; readonly code: IssueCode; readonly detail: string } {
  const c = l.classification;
  if (c !== null && c !== undefined && c.treatment !== "record") {
    if (c.treatment === "excluded") return { kind: "excluded", why: "classified" };
    const column = c.treatment;
    const recipient: RecipientKind = HCO_ONLY_COLUMNS.has(column) ? "hco" : HCP_ALWAYS.has(column) ? "hcp" : (c.recipient ?? "hcp");
    return { kind: "placed", column, recipient };
  }
  if (l.source === "marketing") {
    const cat = l.tovCategory ?? "other";
    if (cat === "other") {
      return {
        kind: "issue",
        code: "category_other",
        detail: `${lineLabel(l)} was filed as "other", which is not a disclosure category; classify it, or exclude it with a reason`,
      };
    }
    const column = cat as TovColumn;
    if (HCO_ONLY_COLUMNS.has(column)) {
      if (l.paidTo === "hcp") {
        return {
          kind: "issue",
          code: "hco_category_paid_to_hcp",
          detail: `${lineLabel(l)} is a ${column === "donation_grant" ? "donation or grant" : "sponsorship agreement"}, which only an organisation can receive, but was recorded as paid to the doctor; classify it`,
        };
      }
      return { kind: "placed", column, recipient: "hco" };
    }
    if (HCP_ALWAYS.has(column)) return { kind: "placed", column, recipient: "hcp" };
    return { kind: "placed", column, recipient: l.paidTo === "hco" ? "hco" : "hcp" };
  }
  const t = l.expenseTreatment ?? null;
  if (t === null) {
    return {
      kind: "issue",
      code: "expense_category_unmapped",
      detail: `${lineLabel(l)} is in the expense category "${l.crmCategory ?? "?"}", which has no disclosure treatment; set one under Disclosure, or classify this claim`,
    };
  }
  if (t === "excluded_meal") return { kind: "excluded", why: "meal" };
  if (t === "excluded_other") return { kind: "excluded", why: "other" };
  return { kind: "placed", column: t, recipient: "hcp" };
}

/**
 * Whom a placed line is disclosed against and in which country: the country recorded with the
 * transfer, else the recipient's, else the institution's in the ERP (Section 2.05); for an HCO the
 * recipient's own first. One function for the disclosure and for the deadline reminder, so the two
 * cannot disagree about which countries a year's transfers belong to.
 */
function placeRecipient(
  l: SourceLine,
  recipient: RecipientKind,
  input: Pick<DisclosureInput, "details" | "accounts">,
): { readonly erpId: string; readonly country: string | null } {
  const erpId = recipient === "hcp" ? l.erpContactId : l.erpAccountId;
  const detail = input.details.get(`${recipient}:${erpId}`) ?? null;
  const accountCountry = input.accounts.get(l.erpAccountId)?.country ?? null;
  const country =
    recipient === "hcp"
      ? (l.hcpCountry ?? detail?.country ?? accountCountry)
      : (detail?.country ?? accountCountry ?? l.hcpCountry ?? null);
  return { erpId, country: country ?? null };
}

export interface DisclosureCountries {
  /** The countries the year's disclosable transfers belong to, sorted. */
  readonly countries: readonly string[];
  /**
   * Transfers that cannot be placed yet: no category or treatment (an issue the classifier raises)
   * or no country. Each could belong to any country's disclosure, so a year with any of them is
   * not finished whatever exports exist.
   */
  readonly unplaced: number;
}

/**
 * Which countries a year's disclosure is owed in (docs/ADR-0024), from the same classification and
 * placement the disclosure itself uses. No exchange rate is needed: a line with no rate still
 * belongs to its country, and the disclosure for that country cannot be final until the rate is
 * entered, so it must still count.
 */
export function disclosureCountries(input: DisclosureInput): DisclosureCountries {
  const countries = new Set<string>();
  let unplaced = 0;
  for (const l of input.lines) {
    const c = classify(l);
    if (c.kind === "excluded") continue;
    if (c.kind === "issue") {
      unplaced += 1;
      continue;
    }
    const { country } = placeRecipient(l, c.recipient, input);
    if (country === null) unplaced += 1;
    else countries.add(country);
  }
  return { countries: [...countries].sort(), unplaced };
}

const percent = (part: number, whole: number): string | null => {
  if (whole === 0) return null;
  // Two decimals, half away from zero, in integers: part × 10000 / whole.
  const scaled = (BigInt(part) * 20000n + BigInt(whole)) / (2n * BigInt(whole));
  return money(scaled);
};

export function buildDisclosure(input: DisclosureInput): DisclosureResult {
  const issues: Issue[] = [];
  const resolved: Resolved[] = [];
  const conversions: ConvertedTransfer[] = [];
  const traced = (l: SourceLine, use: ConvertedTransfer["use"]): void => {
    if (l.triangulated === undefined || l.converted === null) return;
    conversions.push({
      source: l.source,
      id: l.id,
      on: l.on,
      use,
      amount: l.amount,
      currency: l.currency,
      converted: l.converted,
      rate: l.triangulated.rate,
      rateOn: l.triangulated.rateOn,
      via: l.triangulated.via,
      legs: l.triangulated.legs,
    });
  };
  let otherCountries = 0;
  let classified = 0;
  const excl = { meals: [0, 0n] as [number, bigint], other: [0, 0n] as [number, bigint], classified: [0, 0n] as [number, bigint] };

  for (const l of input.lines) {
    if (l.classification !== null && l.classification !== undefined && l.classification.treatment !== "record") classified += 1;
    const c = classify(l);
    if (c.kind === "issue") {
      issues.push({ code: c.code, source: l.source, sourceId: l.id, name: l.hcpName, detail: c.detail });
      continue;
    }
    if (c.kind === "excluded") {
      const bucket = c.why === "meal" ? excl.meals : c.why === "other" ? excl.other : excl.classified;
      bucket[0] += 1;
      if (l.converted !== null) bucket[1] += cents(l.converted);
      traced(l, "excluded");
      continue;
    }
    const { erpId, country } = placeRecipient(l, c.recipient, input);
    if (country === null) {
      issues.push({
        code: "no_country",
        source: l.source,
        sourceId: l.id,
        recipientKind: c.recipient,
        erpId,
        name: l.hcpName,
        detail: `${lineLabel(l)} cannot be placed in a country: the transfer, the recipient's details and the account carry none; record the recipient's country`,
      });
      continue;
    }
    if (input.country !== null && country !== input.country) {
      otherCountries += 1;
      continue;
    }
    if (l.converted === null) {
      issues.push({
        code: "no_rate",
        source: l.source,
        sourceId: l.id,
        name: l.hcpName,
        detail: `${lineLabel(l)} has no ${l.currency}→${input.currency} rate on or before ${l.on}; enter the rate under Marketing settings`,
      });
      continue;
    }
    resolved.push({ line: l, column: c.column, kind: c.recipient, erpId, country, cents: cents(l.converted) });
    traced(l, "disclosed");
  }

  // Group by recipient.
  const byRecipient = new Map<string, { kind: RecipientKind; erpId: string; country: string; amounts: Record<TovColumn, bigint>; lines: Resolved[] }>();
  for (const r of resolved) {
    // A recipient practising in two countries in a year (rare) is a row per country.
    const key = `${r.kind}:${r.erpId}:${r.country}`;
    const g = byRecipient.get(key) ?? { kind: r.kind, erpId: r.erpId, country: r.country, amounts: zeroAmounts(), lines: [] };
    g.amounts[r.column] += r.cents;
    g.lines.push(r);
    byRecipient.set(key, g);
  }

  const nameOf = (kind: RecipientKind, erpId: string, lines: readonly Resolved[]): string => {
    const d = input.details.get(`${kind}:${erpId}`);
    if (d?.fullName) return d.fullName;
    if (kind === "hcp") {
      const n = input.contactNames.get(erpId)?.name;
      if (n) return n;
      // The name the rep typed on the latest record.
      const latest = [...lines].sort((a, b) => b.line.on.localeCompare(a.line.on) || b.line.id.localeCompare(a.line.id))[0];
      return latest?.line.hcpName ?? erpId;
    }
    const a = input.accounts.get(erpId);
    return a?.legalName ?? a?.name ?? erpId;
  };

  const individualHcp: IndividualRow[] = [];
  const individualHco: IndividualRow[] = [];
  const aggregateHcp = { amounts: zeroAmounts(), recipients: { ...zeroCounts() }, total: 0n, count: 0 };
  const allHcpByColumn = { ...zeroCounts() };
  const allHcoByColumn = { ...zeroCounts() };
  let allHcp = 0;
  let allHco = 0;
  const recipients: RecipientSummary[] = [];

  for (const g of byRecipient.values()) {
    const total = TOV_COLUMNS.reduce((s, c) => s + g.amounts[c], 0n);
    const fullName = nameOf(g.kind, g.erpId, g.lines);
    const detail = input.details.get(`${g.kind}:${g.erpId}`) ?? null;
    const consent = g.kind === "hcp" ? (input.consent.get(g.erpId) ?? null) : null;
    const individual = g.kind === "hco" || consent === "granted";
    const counts = g.kind === "hcp" ? allHcpByColumn : allHcoByColumn;
    for (const c of TOV_COLUMNS) if (g.amounts[c] !== 0n) counts[c] += 1;
    if (g.kind === "hcp") allHcp += 1;
    else allHco += 1;
    recipients.push({
      recipientKind: g.kind,
      erpId: g.erpId,
      fullName,
      country: g.country,
      consent,
      disclosedAs: individual ? "individual" : "aggregate",
      lines: g.lines.length,
      total: money(total),
      detail,
    });
    if (individual) {
      const row: IndividualRow = {
        recipientKind: g.kind,
        erpId: g.erpId,
        fullName,
        city: detail?.city ?? null,
        country: g.country,
        address: detail?.address ?? null,
        uniqueIdentifier: detail?.uniqueIdentifier ?? null,
        amounts: Object.fromEntries(
          TOV_COLUMNS.map((c) => [c, g.kind === "hcp" && HCO_ONLY_COLUMNS.has(c) ? null : money(g.amounts[c])]),
        ) as Record<TovColumn, string | null>,
        total: money(total),
        lines: g.lines.length,
      };
      (g.kind === "hcp" ? individualHcp : individualHco).push(row);
      if (input.country !== null && (row.city === null || row.address === null)) {
        issues.push({
          code: "recipient_details_missing",
          recipientKind: g.kind,
          erpId: g.erpId,
          name: fullName,
          detail: `${g.kind === "hcp" ? "Doctor" : "Organisation"} ${fullName} (${g.erpId}) is disclosed by name but has no ${row.city === null ? "city" : ""}${row.city === null && row.address === null ? " or " : ""}${row.address === null ? "principal practice address" : ""} recorded; record the recipient's details`,
        });
      }
    } else {
      for (const c of TOV_COLUMNS) {
        aggregateHcp.amounts[c] += g.amounts[c];
        if (g.amounts[c] !== 0n) aggregateHcp.recipients[c] += 1;
      }
      aggregateHcp.total += total;
      aggregateHcp.count += 1;
    }
  }

  const byName = (a: IndividualRow, b: IndividualRow): number =>
    a.fullName.localeCompare(b.fullName, "en") || a.erpId.localeCompare(b.erpId) || a.country.localeCompare(b.country);
  individualHcp.sort(byName);
  individualHco.sort(byName);
  recipients.sort((a, b) => a.recipientKind.localeCompare(b.recipientKind) || a.fullName.localeCompare(b.fullName, "en") || a.erpId.localeCompare(b.erpId));

  const aggHcp: AggregateRow = {
    recipientKind: "hcp",
    amounts: Object.fromEntries(
      TOV_COLUMNS.map((c) => [c, HCO_ONLY_COLUMNS.has(c) ? null : money(aggregateHcp.amounts[c])]),
    ) as Record<TovColumn, string | null>,
    recipients: Object.fromEntries(
      TOV_COLUMNS.map((c) => [c, HCO_ONLY_COLUMNS.has(c) ? null : aggregateHcp.recipients[c]]),
    ) as Record<TovColumn, number | null>,
    percent: Object.fromEntries(
      TOV_COLUMNS.map((c) => [c, HCO_ONLY_COLUMNS.has(c) ? null : percent(aggregateHcp.recipients[c], allHcpByColumn[c])]),
    ) as Record<TovColumn, string | null>,
    total: money(aggregateHcp.total),
    totalRecipients: aggregateHcp.count,
    totalPercent: percent(aggregateHcp.count, allHcp),
  };
  // An organisation is always disclosed by name, so its aggregate row is zero — printed, because
  // the template has the row and a blank would read as "not computed".
  const aggHco: AggregateRow = {
    recipientKind: "hco",
    amounts: Object.fromEntries(TOV_COLUMNS.map((c) => [c, "0.00"])) as Record<TovColumn, string | null>,
    recipients: Object.fromEntries(TOV_COLUMNS.map((c) => [c, 0])) as Record<TovColumn, number | null>,
    percent: Object.fromEntries(TOV_COLUMNS.map((c) => [c, percent(0, allHcoByColumn[c])])) as Record<TovColumn, string | null>,
    total: "0.00",
    totalRecipients: 0,
    totalPercent: percent(0, allHco),
  };

  if (input.country !== null && input.rd === null) {
    issues.push({
      code: "rd_not_stated",
      detail:
        "Research and development transfers are disclosed in aggregate and the CRM records none; state the amount from the company's R&D records (0.00 if there were none) and where it came from",
    });
  }

  const result: Omit<DisclosureResult, "methodology"> = {
    template: "efpia",
    year: input.year,
    country: input.country,
    currency: input.currency,
    individual: { hcp: individualHcp, hco: individualHco },
    aggregate: { hcp: aggHcp, hco: aggHco, rd: { amount: input.rd?.amount ?? null, source: input.rd?.source ?? null } },
    recipients,
    exclusions: {
      samples: input.excludedSamples,
      meals: { lines: excl.meals[0], amount: money(excl.meals[1]) },
      other: { lines: excl.other[0], amount: money(excl.other[1]) },
      classifiedExcluded: { lines: excl.classified[0], amount: money(excl.classified[1]) },
    },
    linesIncluded: resolved.length,
    linesOtherCountries: otherCountries,
    classifiedLines: classified,
    issues,
    conversions,
  };
  return { ...result, methodology: methodology(result) };
}

/**
 * The currency paragraph's addition when a rate was built through other currencies (docs/ADR-0026).
 * Empty otherwise, so an export with only direct rates keeps exactly the bytes it always had.
 */
function crossRateNote(r: Omit<DisclosureResult, "methodology">): string {
  const disclosed = r.conversions.filter((c) => c.use === "disclosed");
  if (r.conversions.length === 0) return "";
  const pairs = [...new Set(r.conversions.map((c) => `${c.currency} via ${c.via.replaceAll(",", " and ")}`))].sort();
  return ` Where no rate exists between a transfer's currency and ${r.currency}, it is converted through one or two other currencies, every leg at its rate for one common date (the latest on or before the transfer's date on which all the legs have a rate): ${disclosed.length} disclosed transfer(s) and ${r.conversions.length - disclosed.length} excluded transfer(s) were converted this way (${pairs.join("; ")}), and each such conversion is kept with this export with every rate it was built from.`;
}

function zeroCounts(): Record<TovColumn, number> {
  return {
    donation_grant: 0,
    event_sponsorship: 0,
    event_registration: 0,
    event_travel_accommodation: 0,
    fee_for_service: 0,
    fee_for_service_expenses: 0,
  };
}

/**
 * The methodological note the code asks for (Section 3.05), from the export's own figures. English:
 * the CSV's language. Deterministic, because it is part of the file the digest covers.
 */
function methodology(r: Omit<DisclosureResult, "methodology">): string[] {
  const where = r.country === null ? "every country" : r.country;
  return [
    `Transfers of value to healthcare professionals (HCPs) and healthcare organisations (HCOs), reporting year ${r.year}, country of principal practice ${where}, in ${r.currency}, in the structure of the EFPIA Disclosure Code's standardised template (EFPIA HCP/HCO Disclosure Code 2014, Sections 2.03 and 3.01-3.05; EFPIA Code 2019, Article 23 and Annex A).`,
    `Reporting period: the calendar year ${r.year} (Section 2.01). A transfer belongs to the year in which it was spent: the date its actual cost was recorded as spent for a marketing request, the date it was incurred for an expense claim. A multi-year agreement is disclosed in each year as each payment is made.`,
    "Sources: marketing requests the company completed, at their actual cost, in the disclosure category recorded with each request; and expense claims naming a healthcare professional that the company approved, posted or reimbursed and that are not the payment evidence of a marketing request (counted once, as the request), in the disclosure category the company set for the expense category. Approved requests not yet spent are not transfers and are not disclosed.",
    "Recipients: registration fees and travel and accommodation paid to a hospital, a congress organiser or another third party for a named HCP are disclosed once, against the HCP (Section 3.03). Fees for service and their related expenses are disclosed against the HCO when they were paid to it, otherwise against the HCP. Donations, grants and event sponsorship agreements are disclosed against the HCO the request names.",
    `Country: the country recorded with the transfer, otherwise the country recorded for the recipient, otherwise the country of the institution in the ERP. ${r.linesOtherCountries} transfer(s) in ${r.year} belong to other countries' disclosures.`,
    `Consent: an HCP is disclosed by name only when the HCP's consent to individual disclosure for ${r.year} is recorded as granted, with its evidence; otherwise all of that HCP's transfers for the year are disclosed in the aggregate row, which gives per category the amount, the number of recipients and their share of all recipients (Section 3.02). HCOs are disclosed by name.`,
    `Excluded (Section 1.02): medical samples (${r.exclusions.samples.lines} hand-over(s), ${r.exclusions.samples.quantity} unit(s)); meals and drinks (${r.exclusions.meals.lines} expense claim(s), ${r.exclusions.meals.amount} ${r.currency}); other expenses outside the categories (${r.exclusions.other.lines}, ${r.exclusions.other.amount} ${r.currency}); and transfers the compliance function classified as outside the obligation (${r.exclusions.classifiedExcluded.lines}, ${r.exclusions.classifiedExcluded.amount} ${r.currency}). Promotional and educational materials are not recorded as transfers.`,
    `Currency: amounts are disclosed in ${r.currency}. Each transfer is converted at the exchange rate for its own date (the ERP's rate, or the company's own rate for a pair the ERP has none for; the latest on or before the date), rounded to the cent, and then summed. Amounts are as recorded, including any VAT or other tax the recorded amount contains.${crossRateNote(r)}`,
    r.aggregate.rd.amount === null
      ? "Research and development: not stated."
      : `Research and development transfers (Section 3.04) are disclosed in aggregate: ${r.aggregate.rd.amount} ${r.currency}, from ${r.aggregate.rd.source}. The CRM records no R&D transfers itself.`,
    `Compliance classified ${r.classifiedLines} transfer(s) whose record could not be placed on its own; each decision is recorded with who made it and why.`,
  ];
}

// ---------------------------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------------------------

export const CSV_HEADER = [
  "section",
  "recipient_type",
  "measure",
  "full_name",
  "city_of_principal_practice",
  "country_of_principal_practice",
  "principal_practice_address",
  "unique_country_identifier",
  "donations_and_grants",
  "event_sponsorship_agreements",
  "event_registration_fees",
  "event_travel_accommodation",
  "fee_for_service_fees",
  "fee_for_service_related_expenses",
  "total",
  "currency",
  "erp_id",
  "note",
] as const;

/**
 * Text that a spreadsheet would read as a formula gets a leading apostrophe. One function for the
 * CSV and the `.xlsx` (docs/ADR-0024), so the two files escape the same cells the same way.
 * Idempotent: an escaped cell starts with `'`, which is not a trigger.
 */
export function formulaSafe(s: string): string {
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

/** One cell. Text is formula-escaped; anything with a comma, quote or line break is quoted. */
function cell(v: string | number | null, text: boolean): string {
  const s = v === null ? "" : String(v);
  const safe = text ? formulaSafe(s) : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const TEXT_COLUMNS = new Set([0, 1, 2, 3, 4, 5, 6, 7, 15, 16, 17]);
/** The amount columns: the six categories and the total. */
const NUMBER_COLUMNS: ReadonlySet<number> = new Set([8, 9, 10, 11, 12, 13, 14]);
const line = (values: readonly (string | number | null)[]): string => values.map((v, i) => cell(v, TEXT_COLUMNS.has(i))).join(",");

const amountCells = (a: Readonly<Record<TovColumn, string | number | null>>, kind: RecipientKind): (string | number | null)[] =>
  TOV_COLUMNS.map((c) => (kind === "hcp" && HCO_ONLY_COLUMNS.has(c) ? "N/A" : a[c]));

/**
 * The disclosure as CSV: RFC 4180, UTF-8, CRLF. Individual rows, then the aggregate rows (amount,
 * number of recipients, percentage of recipients — Section 3.02), the R&D aggregate, and the
 * methodological note, one paragraph per row. Deterministic: the digest of these bytes is what is
 * approved.
 */
export function disclosureCsv(r: DisclosureResult): string {
  const out: string[] = [CSV_HEADER.join(",")];
  for (const row of [...r.individual.hcp, ...r.individual.hco]) {
    out.push(
      line([
        "individual", row.recipientKind.toUpperCase(), "amount", row.fullName, row.city, row.country, row.address, row.uniqueIdentifier,
        ...amountCells(row.amounts, row.recipientKind), row.total, r.currency, row.erpId, null,
      ]),
    );
  }
  for (const agg of [r.aggregate.hcp, r.aggregate.hco]) {
    const t = agg.recipientKind.toUpperCase();
    out.push(line(["aggregate", t, "amount", null, null, r.country, null, null, ...amountCells(agg.amounts, agg.recipientKind), agg.total, r.currency, null, null]));
    out.push(line(["aggregate", t, "number_of_recipients", null, null, r.country, null, null, ...amountCells(agg.recipients, agg.recipientKind), agg.totalRecipients, null, null, null]));
    out.push(line(["aggregate", t, "percentage_of_recipients", null, null, r.country, null, null, ...amountCells(agg.percent, agg.recipientKind), agg.totalPercent, null, null, null]));
  }
  out.push(
    line([
      "aggregate", "R&D", "amount", null, null, r.country, null, null, null, null, null, null, null, null,
      r.aggregate.rd.amount, r.currency, null, r.aggregate.rd.source,
    ]),
  );
  for (const p of r.methodology) out.push(line(["note", null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, p]));
  return out.join("\r\n") + "\r\n";
}

/**
 * Reads back a CSV this module wrote: RFC 4180, CRLF or LF, quoted cells with doubled quotes.
 * Refuses an unterminated quote rather than guessing where the cell ended.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\r" || ch === "\n") {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = "";
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
    } else {
      cur += ch;
    }
    i += 1;
  }
  if (quoted) throw new Error("the CSV ends inside a quoted cell");
  if (cur !== "" || row.length > 0) {
    row.push(cur);
    rows.push(row);
  }
  return rows;
}

const MEASURE_FORMAT: Readonly<Record<string, "money" | "integer" | "decimal">> = {
  amount: "money",
  number_of_recipients: "integer",
  percentage_of_recipients: "decimal",
};

/**
 * The disclosure as a native `.xlsx` (docs/ADR-0024), MADE FROM THE APPROVED CSV rather than from
 * the computed content: the bytes that were approved are the CSV's (ADR-0021 §4), so the workbook
 * is a re-encoding of those bytes and cannot say something they do not. Each CSV cell becomes one
 * spreadsheet cell, in the same row and column:
 *
 * - the header row is bold text;
 * - an amount column (the six categories and the total) holds a NUMBER where the CSV holds a plain
 *   decimal, formatted by the row's measure — `amount` to two decimals, `number_of_recipients` as a
 *   whole number, `percentage_of_recipients` to two decimals — and text where it holds `N/A`;
 * - every other cell is text, formula-escaped by `formulaSafe` exactly as the CSV is (a no-op on a
 *   cell the CSV already escaped), and written as an inline string, which a spreadsheet never
 *   evaluates in any case.
 *
 * `draftLine`, for an export that is not final, is the CSV's first line again: row 1 says the file
 * is not approved and must not be published, above the header.
 */
export function disclosureXlsx(csv: string, draftLine: string | null): Buffer {
  const parsed = parseCsv(csv);
  const header = parsed[0];
  if (header === undefined || header.join(",") !== CSV_HEADER.join(",")) {
    throw new Error("the stored CSV does not start with the disclosure header");
  }
  const rows: XlsxCell[][] = [];
  if (draftLine !== null) rows.push([{ kind: "text", value: draftLine, bold: true }]);
  rows.push(header.map((h) => ({ kind: "text", value: h, bold: true })));
  for (const values of parsed.slice(1)) {
    const format = MEASURE_FORMAT[values[2] ?? ""];
    rows.push(
      values.map((v, i): XlsxCell => {
        if (v === "") return null;
        if (NUMBER_COLUMNS.has(i) && format !== undefined && XLSX_NUMBER.test(v)) return { kind: "number", value: v, format };
        return { kind: "text", value: formulaSafe(v) };
      }),
    );
  }
  return writeXlsx({
    name: "Transfers of value",
    rows,
    widths: [11, 10, 24, 28, 18, 10, 32, 18, 14, 14, 14, 14, 14, 14, 14, 9, 14, 80],
  });
}

/** The same bytes with a UTF-8 byte-order mark, which is what makes a spreadsheet read Arabic names. */
export const EXCEL_BOM = "\uFEFF";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Blocking issues: everything listed must be resolved before an export may be final. */
export const blockingIssues = (r: DisclosureResult): number => r.issues.length;
