import type { PoolClient } from "pg";

import { triangulatedShare, type TriangulatedShare } from "./conversion-basis.js";
import { REPORTABLE_CLAIM_STATES, type RateLeg, type RateSource } from "./marketing.js";

/**
 * What the company spends on a doctor, and what it costs to convert one (docs/ADR-0015 §4–§5).
 *
 * ONE SOURCE OF SPEND LINES for both reads. The cost card is the lines for one doctor; the
 * acquisition report is the lines for the doctors a period's approved call plans targeted. A
 * figure on the card therefore always agrees with the same doctor's share of the report.
 *
 * THREE KINDS OF SPEND, each read where it already lives and none of it copied:
 *
 *   sample     a disbursement naming the doctor (0017), at quantity × the unit cost the database
 *              copied onto the ledger row when the disbursement was recorded (0190, ADR-0019): the
 *              item's standard cost as the ERP mirror held it then, in its currency. A row recorded
 *              before 0190 has no copy and is costed at the mirror's CURRENT standard cost, as
 *              every row used to be — and each such line says so (`costBasis: "current"`) and is
 *              counted separately beside the total, never silently mixed in.
 *   expense    an expense claim naming the doctor (0079) that the company agreed to bear (approved,
 *              posted, reimbursed), unless it is the evidence of a marketing request — then it is
 *              counted once, as the request.
 *   marketing  a completed marketing request (0146) at its actual cost, on the day it was spent.
 *              Approved requests not yet spent are shown beside the total as `committed`, at their
 *              estimates, and never added into it.
 *
 * CURRENCY. Every line keeps its own amount and currency and is converted into the reporting
 * currency at the rate for the line's date (`crm.marketing_fx`, which since 0191 answers from the
 * ERP's mirrored rates and then the company's own entered ones — the latest on or before the date),
 * rounded to the cent. A line with no rate is UNCONVERTED: listed per currency and left out of every total, never
 * converted at a guess. A sample whose item has no standard cost is UNCOSTED and left out likewise.
 */

export type SpendSource = "sample" | "expense" | "marketing";

export interface SpendLine {
  readonly source: SpendSource;
  readonly id: string;
  readonly repProfileId: string;
  readonly erpContactId: string;
  /** The product the spend promoted. Null for an expense claim, which names none. */
  readonly erpItemId: string | null;
  readonly on: string;
  /** In `currency`. Null for an uncosted sample. */
  readonly amount: string | null;
  readonly currency: string | null;
  /** In the reporting currency; null when unconverted or uncosted. */
  readonly converted: string | null;
  readonly quantity: string | null;
  readonly label: string;
  /**
   * How a sample line was costed: `at_disbursement` at the unit cost recorded with the hand-over
   * (0190), `current` at today's standard cost because the row has none. Null for an expense or a
   * marketing line, and for an uncosted sample.
   */
  readonly costBasis: SampleCostBasis | null;
  /**
   * Where `converted`'s rate came from (0191, 0231), null when unconverted or uncosted. For a
   * `triangulated` line, `rateVia` names the currency or currencies converted through (comma
   * separated) and `rateLegs` every leg, two or three (ADR-0026).
   */
  readonly rateSource: RateSource | null;
  readonly rateVia: string | null;
  readonly rateLegs: readonly RateLeg[] | null;
  /** The rate `converted` was computed at and the date it was quoted for; null when unconverted. */
  readonly rate: string | null;
  readonly rateOn: string | null;
}

export type SampleCostBasis = "at_disbursement" | "current";

export interface SpendQuery {
  readonly reportingCurrency: string;
  readonly from: string;
  readonly to: string;
  /** Null: every rep in the tenant. */
  readonly reps: readonly string[] | null;
  /** Null: every doctor. */
  readonly contacts: readonly string[] | null;
}

export async function spendLines(tx: PoolClient, q: SpendQuery): Promise<readonly SpendLine[]> {
  const { rows } = await tx.query<{
    source: SpendSource;
    id: string;
    rep_profile_id: string;
    erp_contact_id: string;
    erp_item_id: string | null;
    on_date: string;
    amount: string | null;
    currency: string | null;
    converted: string | null;
    quantity: string | null;
    label: string;
    cost_basis: SampleCostBasis | null;
    rate_source: RateSource | null;
    rate_via: string | null;
    rate_legs: RateLeg[] | null;
    rate: string | null;
    rate_on: string | null;
  }>(
    // Each line's rate is asked once, in the outer query, so its basis travels with it: a line
    // converted through a third currency says so and names both legs (0231, docs/ADR-0023).
    `SELECT x.source, x.id, x.rep_profile_id, x.erp_contact_id, x.erp_item_id, x.on_date::text AS on_date,
            x.amount, x.currency, (x.exact * fx.rate)::numeric(14,2)::text AS converted,
            x.quantity, x.label, x.cost_basis,
            fx.source AS rate_source, fx.via AS rate_via, fx.legs AS rate_legs,
            fx.rate::text AS rate, fx.rate_on::text AS rate_on
       FROM (
     SELECT 'sample' AS source, st.id::text AS id, st.rep_profile_id, st.erp_contact_id::text AS erp_contact_id,
            l.erp_item_id::text AS erp_item_id,
            (st.occurred_at AT TIME ZONE 'UTC')::date AS on_date,
            (st.quantity * c.unit_cost)::numeric(14,2)::text AS amount,
            c.currency,
            st.quantity * c.unit_cost AS exact,
            st.quantity::text AS quantity,
            COALESCE(ps.name, l.erp_item_id::text) || ' · ' || l.lot_number AS label,
            c.cost_basis
       FROM crm.sample_transaction st
       JOIN crm.sample_lot l ON l.tenant_id = st.tenant_id AND l.id = st.lot_id
       LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = st.tenant_id AND ps.erp_item_id = l.erp_item_id
       -- The cost recorded with the hand-over (0190) when there is one, today's otherwise — and which.
       CROSS JOIN LATERAL (
         SELECT CASE WHEN st.unit_cost IS NOT NULL THEN st.unit_cost ELSE ps.standard_cost END AS unit_cost,
                CASE WHEN st.unit_cost IS NOT NULL THEN st.unit_cost_currency::text ELSE ps.currency::text END AS currency,
                CASE WHEN st.unit_cost IS NOT NULL THEN 'at_disbursement'
                     WHEN ps.standard_cost IS NOT NULL THEN 'current' END AS cost_basis) c
      WHERE st.kind = 'disbursement' AND st.erp_contact_id IS NOT NULL
        AND (st.occurred_at AT TIME ZONE 'UTC')::date BETWEEN $2::date AND $3::date
        AND ($4::uuid[] IS NULL OR st.rep_profile_id = ANY ($4::uuid[]))
        AND ($5::text[] IS NULL OR st.erp_contact_id::text = ANY ($5::text[]))
     UNION ALL
     SELECT 'expense', c.id::text, c.rep_profile_id, c.erp_contact_id::text, NULL,
            c.incurred_on, c.amount::text, c.currency::text, c.amount,
            NULL, c.crm_category, NULL
       FROM crm.expense_claim c
      WHERE c.erp_contact_id IS NOT NULL AND c.state = ANY ($6::text[])
        AND c.incurred_on BETWEEN $2::date AND $3::date
        AND ($4::uuid[] IS NULL OR c.rep_profile_id = ANY ($4::uuid[]))
        AND ($5::text[] IS NULL OR c.erp_contact_id::text = ANY ($5::text[]))
        AND NOT EXISTS (SELECT 1 FROM crm.marketing_request x WHERE x.tenant_id = c.tenant_id AND x.expense_claim_id = c.id)
     UNION ALL
     SELECT 'marketing', r.id::text, r.rep_profile_id, r.erp_contact_id::text, r.erp_item_id::text,
            r.actual_on, r.actual_cost::text, r.actual_currency::text, r.actual_cost,
            NULL, r.request_type, NULL
       FROM crm.marketing_request r
      WHERE r.state = 'completed' AND r.actual_on BETWEEN $2::date AND $3::date
        AND ($4::uuid[] IS NULL OR r.rep_profile_id = ANY ($4::uuid[]))
        AND ($5::text[] IS NULL OR r.erp_contact_id::text = ANY ($5::text[]))
       ) x
       LEFT JOIN LATERAL crm.fx_quote(x.currency, $1, x.on_date) fx ON true
      ORDER BY x.on_date, x.source, x.id`,
    [q.reportingCurrency, q.from, q.to, q.reps, q.contacts, REPORTABLE_CLAIM_STATES],
  );
  return rows.map((r) => ({
    source: r.source,
    id: r.id,
    repProfileId: r.rep_profile_id,
    erpContactId: r.erp_contact_id,
    erpItemId: r.erp_item_id,
    on: r.on_date,
    amount: r.amount,
    currency: r.currency,
    converted: r.converted,
    quantity: r.quantity,
    label: r.label,
    costBasis: r.cost_basis,
    rateSource: r.amount === null ? null : r.rate_source,
    rateVia: r.rate_via,
    rateLegs: r.rate_legs,
    rate: r.amount === null ? null : r.rate,
    rateOn: r.amount === null ? null : r.rate_on,
  }));
}

/** The triangulated part of a set of spend lines (docs/ADR-0026). Lines with no conversion are skipped. */
export function spendTriangulated(lines: readonly SpendLine[]): TriangulatedShare | null {
  return triangulatedShare(
    lines.map((l) => ({
      currency: l.currency,
      amount: l.amount,
      converted: l.converted,
      rateSource: l.rateSource,
      rate: l.rate,
      rateOn: l.rateOn,
      via: l.rateVia,
      legs: l.rateLegs,
    })),
  );
}

// ---------------------------------------------------------------------------------------------
// Money, exactly
// ---------------------------------------------------------------------------------------------

/** Decimal string to cents, exactly — never through a float. */
export function cents(v: string): bigint {
  const neg = v.startsWith("-");
  const [whole = "0", frac = ""] = (neg ? v.slice(1) : v).split(".");
  const c = BigInt(whole) * 100n + BigInt((frac + "00").slice(0, 2));
  return neg ? -c : c;
}

export function money(c: bigint): string {
  const neg = c < 0n;
  const a = neg ? -c : c;
  return `${neg ? "-" : ""}${a / 100n}.${String(a % 100n).padStart(2, "0")}`;
}

/** `total / count` to the cent, rounded half away from zero; null when nothing to divide by. */
export function perUnit(total: bigint, count: number): string | null {
  if (count === 0) return null;
  const n = BigInt(count);
  const q = (total * 2n + n) / (2n * n);
  return money(total >= 0n ? q : -((-total * 2n + n) / (2n * n)));
}

interface Tally {
  converted: bigint;
  bySource: Record<SpendSource, bigint>;
  unconverted: Map<string, bigint>;
  uncostedQuantity: number;
  uncostedLines: number;
  /** Sample lines costed at today's standard cost because they carry no recorded cost (pre-0190). */
  currentCostLines: number;
  /** Their converted part, already inside `converted` and `bySource.sample`. */
  currentCostConverted: bigint;
}

function tally(lines: readonly SpendLine[]): Tally {
  const t: Tally = {
    converted: 0n,
    bySource: { sample: 0n, expense: 0n, marketing: 0n },
    unconverted: new Map(),
    uncostedQuantity: 0,
    uncostedLines: 0,
    currentCostLines: 0,
    currentCostConverted: 0n,
  };
  for (const l of lines) {
    if (l.amount === null) {
      t.uncostedLines += 1;
      t.uncostedQuantity += Number(l.quantity ?? 0);
      continue;
    }
    if (l.converted === null) {
      const key = `${l.source}:${l.currency ?? "???"}`;
      t.unconverted.set(key, (t.unconverted.get(key) ?? 0n) + cents(l.amount));
      continue;
    }
    const c = cents(l.converted);
    t.converted += c;
    t.bySource[l.source] += c;
    if (l.costBasis === "current") t.currentCostConverted += c;
  }
  // Counted whether or not the line converted: a line at today's cost is that whatever the rate.
  t.currentCostLines = lines.filter((l) => l.costBasis === "current").length;
  return t;
}

function unconvertedList(t: Tally): readonly { readonly source: string; readonly currency: string; readonly amount: string }[] {
  return [...t.unconverted.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => {
      const [source = "", currency = ""] = k.split(":");
      return { source, currency, amount: money(v) };
    });
}

// ---------------------------------------------------------------------------------------------
// The doctor's cost card
// ---------------------------------------------------------------------------------------------

export interface CostCard {
  readonly erpContactId: string;
  readonly from: string;
  readonly to: string;
  readonly currency: string;
  readonly scope: "team" | "tenant";
  readonly totals: {
    readonly samples: string;
    readonly expenses: string;
    readonly marketing: string;
    readonly total: string;
  };
  /**
   * Approved requests not yet spent, at their estimates, converted — beside the total, never in it.
   * `triangulated` is the part of the estimate converted through another currency (ADR-0026).
   */
  readonly committed: {
    readonly requests: number;
    readonly estimate: string;
    readonly unconverted: readonly { currency: string; amount: string }[];
    readonly triangulated: TriangulatedShare | null;
  };
  /** The part of `totals.total` converted through another currency, and through which rates (ADR-0026). */
  readonly triangulated: TriangulatedShare | null;
  readonly unconverted: readonly { readonly source: string; readonly currency: string; readonly amount: string }[];
  readonly uncosted: { readonly lines: number; readonly quantity: number };
  /**
   * Sample lines recorded before the CRM kept a disbursement's cost (0190), costed at today's
   * standard cost instead. Inside `totals.samples` and `totals.total`, and named here so a reader
   * knows how much of the figure is today's price rather than the price on the day (ADR-0019).
   */
  readonly costedAtCurrentCost: CurrentCostShare;
  readonly lines: readonly SpendLine[];
}

export interface CurrentCostShare {
  readonly lines: number;
  /** Their converted amount, in the reporting currency. */
  readonly amount: string;
}

export async function costCard(
  tx: PoolClient,
  q: { readonly contactId: string; readonly from: string; readonly to: string; readonly currency: string; readonly reps: readonly string[] | null },
): Promise<CostCard> {
  const lines = await spendLines(tx, {
    reportingCurrency: q.currency,
    from: q.from,
    to: q.to,
    reps: q.reps,
    contacts: [q.contactId],
  });
  const t = tally(lines);
  // One row per approved request, with its rate's basis, so the estimate's triangulated part can be
  // shown (ADR-0026); summed here exactly as the database summed it before: per request to the cent.
  const { rows: pending } = await tx.query<{
    currency: string;
    estimated_cost: string;
    v: string | null;
    rate: string | null;
    rate_on: string | null;
    rate_source: RateSource | null;
    rate_via: string | null;
    rate_legs: RateLeg[] | null;
  }>(
    `SELECT r.currency::text AS currency, r.estimated_cost::text AS estimated_cost,
            (r.estimated_cost * fx.rate)::numeric(14,2)::text AS v,
            fx.rate::text AS rate, fx.rate_on::text AS rate_on, fx.source AS rate_source, fx.via AS rate_via, fx.legs AS rate_legs
       FROM crm.marketing_request r
       LEFT JOIN LATERAL crm.fx_quote(r.currency::text, $1, r.planned_on) fx ON true
      WHERE r.state = 'approved' AND r.erp_contact_id = $2
        AND r.planned_on BETWEEN $3::date AND $4::date
        AND ($5::uuid[] IS NULL OR r.rep_profile_id = ANY ($5::uuid[]))`,
    [q.currency, q.contactId, q.from, q.to, q.reps],
  );
  const unconvertedPending = new Map<string, bigint>();
  let estimate = 0n;
  for (const r of pending) {
    if (r.v === null) unconvertedPending.set(r.currency, (unconvertedPending.get(r.currency) ?? 0n) + cents(r.estimated_cost));
    else estimate += cents(r.v);
  }
  return {
    erpContactId: q.contactId,
    from: q.from,
    to: q.to,
    currency: q.currency,
    scope: q.reps === null ? "tenant" : "team",
    totals: {
      samples: money(t.bySource.sample),
      expenses: money(t.bySource.expense),
      marketing: money(t.bySource.marketing),
      total: money(t.converted),
    },
    committed: {
      requests: pending.length,
      estimate: money(estimate),
      unconverted: [...unconvertedPending.entries()].map(([currency, amount]) => ({ currency, amount: money(amount) })),
      triangulated: triangulatedShare(
        pending.map((r) => ({
          currency: r.currency,
          amount: r.estimated_cost,
          converted: r.v,
          rateSource: r.rate_source,
          rate: r.rate,
          rateOn: r.rate_on,
          via: r.rate_via,
          legs: r.rate_legs,
        })),
      ),
    },
    triangulated: spendTriangulated(lines),
    unconverted: unconvertedList(t),
    uncosted: { lines: t.uncostedLines, quantity: t.uncostedQuantity },
    costedAtCurrentCost: { lines: t.currentCostLines, amount: money(t.currentCostConverted) },
    lines,
  };
}

// ---------------------------------------------------------------------------------------------
// Acquisition cost and conversion
// ---------------------------------------------------------------------------------------------

/**
 * The definitions, as the API returns them and the screen prints them. Stated once, here, so the
 * help text and the arithmetic cannot drift apart (ADR-0015 §5 repeats them).
 */
export const ACQUISITION_DEFINITIONS = {
  unit: "A doctor–product pair: one healthcare professional (ERP Contact) and one product.",
  targeted:
    "Pairs where an approved call plan (approved, or approved and later superseded) whose cycle overlaps the period names the doctor as a target and lists the product.",
  converted:
    "Targeted pairs whose adoption stage moved INTO the company's converted stage on a date inside the period (from any other stage, or as the first stage recorded). A pair converted twice in the period counts once.",
  conversionRate: "Converted pairs ÷ targeted pairs.",
  productSpend:
    "Samples of the product given to the doctor (quantity × the unit cost recorded when the sample was handed over) plus completed marketing requests for the product for the doctor (actual cost), dated inside the period, converted to the reporting currency. A sample recorded before the CRM kept that cost is priced at today's standard cost, and how much of the figure that is is shown beside it.",
  otherSpend:
    "Expense claims naming a targeted doctor in the period, which name no product. Counted per doctor in the totals and the rep and territory rows; not per product.",
  totalSpend: "Product spend + other spend.",
  cac: "Product spend ÷ converted pairs. Blank when nothing converted.",
  cacTotal: "Total spend ÷ converted pairs. Blank when nothing converted.",
  avgDaysToConversion:
    "For each converted pair, the days from the first stage recorded after its previous conversion (or ever) to the conversion; averaged. A pair whose first record is already the converted stage has no start and is left out of the average.",
  byRep:
    "A rep's row covers the pairs that rep's own approved plans targeted, and only the spend that rep recorded on them. A pair targeted by two reps appears in both rows; the total counts it once.",
  byTerritory: "A territory's row covers the pairs whose target account belonged to it at the end of the cycle (or of the period, if earlier).",
  currency:
    "Each line is converted at the rate for its own date: the ERP's exchange rate, or the company's own rate from Marketing settings for a pair the ERP has none for — the latest on or before the date. A line with no rate is left out of every figure and listed under 'unconverted'; a sample with no cost recorded and none in the ERP is listed under 'uncosted'.",
} as const;

interface TargetRow {
  rep_profile_id: string;
  rep_name: string;
  erp_contact_id: string;
  erp_item_id: string;
  product_name: string | null;
  territory_id: string | null;
  territory_name: string | null;
}

interface ConversionRow {
  erp_contact_id: string;
  erp_item_id: string;
  converted_on: string;
  set_by: string;
  days: number | null;
}

export interface AcquisitionRow {
  readonly key: string;
  readonly label: string;
  readonly targetedPairs: number;
  readonly targetedDoctors: number;
  readonly convertedPairs: number;
  readonly convertedDoctors: number;
  /** 0..1, four decimal places; null when nothing was targeted. */
  readonly conversionRate: string | null;
  readonly productSpend: string;
  /** Null on a product row, where spend that names no product cannot be placed. */
  readonly otherSpend: string | null;
  readonly totalSpend: string;
  readonly cac: string | null;
  readonly cacTotal: string | null;
  readonly avgDaysToConversion: string | null;
  readonly conversionsWithoutStart: number;
}

export interface AcquisitionReport {
  readonly from: string;
  readonly to: string;
  readonly erpItemId: string | null;
  readonly currency: string;
  readonly scope: "team" | "tenant";
  readonly definitions: typeof ACQUISITION_DEFINITIONS;
  readonly totals: AcquisitionRow;
  readonly byRep: readonly AcquisitionRow[];
  readonly byTerritory: readonly AcquisitionRow[];
  readonly byProduct: readonly AcquisitionRow[];
  /** Conversions inside the period of pairs no approved plan targeted — reported, not counted. */
  readonly convertedNotTargeted: number;
  readonly unconverted: readonly { readonly source: string; readonly currency: string; readonly amount: string }[];
  readonly uncosted: { readonly lines: number; readonly quantity: number };
  /** As on the cost card: sample lines with no recorded cost, priced at today's standard cost. */
  readonly costedAtCurrentCost: CurrentCostShare;
  /** The part of the report's spend converted through another currency, and how (ADR-0026). */
  readonly triangulated: TriangulatedShare | null;
}

const pair = (contact: string, item: string): string => `${contact}\u0000${item}`;

export async function acquisitionReport(
  tx: PoolClient,
  q: {
    readonly from: string;
    readonly to: string;
    readonly erpItemId: string | null;
    readonly currency: string;
    readonly reps: readonly string[] | null;
  },
): Promise<AcquisitionReport> {
  const { rows: targets } = await tx.query<TargetRow>(
    `SELECT DISTINCT cp.rep_profile_id, rp.display_name AS rep_name, t.erp_contact_id::text, pp.erp_item_id::text,
            ps.name AS product_name, aa.territory_id, ter.name AS territory_name
       FROM crm.call_plan cp
       JOIN crm.cycle c ON c.tenant_id = cp.tenant_id AND c.id = cp.cycle_id
       JOIN crm.call_plan_target t ON t.tenant_id = cp.tenant_id AND t.call_plan_id = cp.id AND t.erp_contact_id IS NOT NULL
       JOIN crm.call_plan_product pp ON pp.tenant_id = cp.tenant_id AND pp.call_plan_id = cp.id
       JOIN crm.rep_profile rp ON rp.tenant_id = cp.tenant_id AND rp.id = cp.rep_profile_id
       LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = cp.tenant_id AND ps.erp_item_id = pp.erp_item_id
       LEFT JOIN LATERAL (
         SELECT a.territory_id FROM crm.account_assignment a
          WHERE a.tenant_id = cp.tenant_id AND a.erp_account_id = t.erp_account_id
            AND a.valid_from <= LEAST(c.ends_on, $2::date)
            AND (a.valid_to IS NULL OR a.valid_to > LEAST(c.ends_on, $2::date))
          LIMIT 1) aa ON true
       LEFT JOIN crm.territory ter ON ter.tenant_id = cp.tenant_id AND ter.id = aa.territory_id
      WHERE cp.approved_at IS NOT NULL AND cp.status IN ('approved', 'superseded')
        AND c.starts_on <= $2::date AND c.ends_on >= $1::date
        AND ($3::text IS NULL OR pp.erp_item_id::text = $3)
        AND ($4::uuid[] IS NULL OR cp.rep_profile_id = ANY ($4::uuid[]))`,
    [q.from, q.to, q.erpItemId, q.reps],
  );

  const { rows: conversions } = await tx.query<ConversionRow>(
    `WITH ev AS (
       SELECT e.erp_contact_id::text AS erp_contact_id, e.erp_item_id::text AS erp_item_id, e.effective_on,
              e.converted, e.recorded_at, e.id, e.set_by,
              lag(e.converted) OVER w AS prev_converted
         FROM crm.hcp_adoption_event e
        WHERE ($3::text IS NULL OR e.erp_item_id::text = $3)
       WINDOW w AS (PARTITION BY e.erp_contact_id, e.erp_item_id ORDER BY e.effective_on, e.recorded_at, e.id)
     ), tr AS (
       SELECT ev.*, (converted AND NOT COALESCE(prev_converted, false)) AS is_transition FROM ev
     ), ep AS (
       SELECT tr.*,
              COALESCE(sum(CASE WHEN is_transition THEN 1 ELSE 0 END)
                OVER (PARTITION BY erp_contact_id, erp_item_id ORDER BY effective_on, recorded_at, id
                      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS episode
         FROM tr
     )
     SELECT DISTINCT ON (c.erp_contact_id, c.erp_item_id)
            c.erp_contact_id, c.erp_item_id, c.effective_on::text AS converted_on, c.set_by,
            (c.effective_on - (SELECT min(x.effective_on) FROM ep x
                                WHERE x.erp_contact_id = c.erp_contact_id AND x.erp_item_id = c.erp_item_id
                                  AND x.episode = c.episode AND NOT x.converted))::int AS days
       FROM ep c
      WHERE c.is_transition AND c.effective_on BETWEEN $1::date AND $2::date
      ORDER BY c.erp_contact_id, c.erp_item_id, c.effective_on`,
    [q.from, q.to, q.erpItemId],
  );

  const contacts = [...new Set(targets.map((t) => t.erp_contact_id))];
  const lines =
    contacts.length === 0
      ? []
      : await spendLines(tx, { reportingCurrency: q.currency, from: q.from, to: q.to, reps: q.reps, contacts });

  const converted = new Map(conversions.map((c) => [pair(c.erp_contact_id, c.erp_item_id), c]));
  const targetedAll = new Set(targets.map((t) => pair(t.erp_contact_id, t.erp_item_id)));

  /**
   * One row of the report: the pairs in it, and the spend lines that count toward it. A line counts
   * when it is product spend on one of the row's pairs, or — unless the row is a product row — other
   * spend on one of the row's doctors. `rep` narrows the lines to that rep's own.
   */
  const row = (key: string, label: string, pairs: ReadonlySet<string>, opts: { rep?: string; productRow?: boolean }): AcquisitionRow => {
    const doctors = new Set([...pairs].map((p) => p.split("\u0000")[0]!));
    const counted = lines.filter((l) => {
      if (opts.rep !== undefined && l.repProfileId !== opts.rep) return false;
      if (l.erpItemId !== null) return pairs.has(pair(l.erpContactId, l.erpItemId));
      return opts.productRow !== true && doctors.has(l.erpContactId);
    });
    const t = tally(counted);
    const product = t.bySource.sample + t.bySource.marketing;
    const other = t.bySource.expense;
    const convPairs = [...pairs].filter((p) => converted.has(p));
    const convDoctors = new Set(convPairs.map((p) => p.split("\u0000")[0]!));
    const days = convPairs.map((p) => converted.get(p)!.days).filter((d): d is number => d !== null);
    const rate = pairs.size === 0 ? null : (convPairs.length / pairs.size).toFixed(4);
    const total = product + (opts.productRow === true ? 0n : other);
    return {
      key,
      label,
      targetedPairs: pairs.size,
      targetedDoctors: doctors.size,
      convertedPairs: convPairs.length,
      convertedDoctors: convDoctors.size,
      conversionRate: rate,
      productSpend: money(product),
      otherSpend: opts.productRow === true ? null : money(other),
      totalSpend: money(total),
      cac: perUnit(product, convPairs.length),
      cacTotal: opts.productRow === true ? null : perUnit(total, convPairs.length),
      avgDaysToConversion: days.length === 0 ? null : (days.reduce((a, b) => a + b, 0) / days.length).toFixed(1),
      conversionsWithoutStart: convPairs.length - days.length,
    };
  };

  const group = <K extends string>(keyOf: (t: TargetRow) => K | null, labelOf: (t: TargetRow) => string) => {
    const m = new Map<K, { label: string; pairs: Set<string> }>();
    for (const t of targets) {
      const k = keyOf(t);
      if (k === null) continue;
      const g = m.get(k) ?? { label: labelOf(t), pairs: new Set<string>() };
      g.pairs.add(pair(t.erp_contact_id, t.erp_item_id));
      m.set(k, g);
    }
    return [...m.entries()].sort(([, a], [, b]) => a.label.localeCompare(b.label));
  };

  const byRep = group((t) => t.rep_profile_id, (t) => t.rep_name).map(([k, g]) => row(k, g.label, g.pairs, { rep: k }));
  const byTerritory = group((t) => t.territory_id ?? "none", (t) => t.territory_name ?? "—").map(([k, g]) =>
    row(k, g.label, g.pairs, {}),
  );
  const byProduct = group((t) => t.erp_item_id, (t) => t.product_name ?? t.erp_item_id).map(([k, g]) =>
    row(k, g.label, g.pairs, { productRow: true }),
  );
  const totals = row("total", "Total", targetedAll, {});

  // A conversion the plans did not ask for: reported beside the figures, never in them. For a team
  // read, only those the team itself recorded.
  const convertedNotTargeted = conversions.filter(
    (c) => !targetedAll.has(pair(c.erp_contact_id, c.erp_item_id)) && (q.reps === null || q.reps.includes(c.set_by)),
  ).length;
  const counted = lines.filter((l) => (l.erpItemId === null ? true : targetedAll.has(pair(l.erpContactId, l.erpItemId))));
  const all = tally(counted);

  return {
    from: q.from,
    to: q.to,
    erpItemId: q.erpItemId,
    currency: q.currency,
    scope: q.reps === null ? "tenant" : "team",
    definitions: ACQUISITION_DEFINITIONS,
    totals,
    byRep,
    byTerritory,
    byProduct,
    convertedNotTargeted,
    unconverted: unconvertedList(all),
    uncosted: { lines: all.uncostedLines, quantity: all.uncostedQuantity },
    costedAtCurrentCost: { lines: all.currentCostLines, amount: money(all.currentCostConverted) },
    triangulated: spendTriangulated(counted),
  };
}

/** The report as CSV: one line per row, the section first. Quoted where a label could need it. */
export function acquisitionCsv(r: AcquisitionReport): string {
  const q = (v: string | number | null): string => {
    const text = v === null ? "" : String(v);
    // A label starting with = + - @ is a formula to a spreadsheet; prefix it so it reads as text.
    const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  const header = [
    "section", "key", "label", "targeted_pairs", "targeted_doctors", "converted_pairs", "converted_doctors",
    "conversion_rate", `product_spend_${r.currency}`, `other_spend_${r.currency}`, `total_spend_${r.currency}`,
    `cac_${r.currency}`, `cac_total_${r.currency}`, "avg_days_to_conversion", "conversions_without_start",
  ];
  const line = (section: string, x: AcquisitionRow): string =>
    [
      section, x.key, x.label, x.targetedPairs, x.targetedDoctors, x.convertedPairs, x.convertedDoctors,
      x.conversionRate, x.productSpend, x.otherSpend, x.totalSpend, x.cac, x.cacTotal, x.avgDaysToConversion,
      x.conversionsWithoutStart,
    ]
      .map(q)
      .join(",");
  return [
    header.join(","),
    line("total", r.totals),
    ...r.byRep.map((x) => line("rep", x)),
    ...r.byTerritory.map((x) => line("territory", x)),
    ...r.byProduct.map((x) => line("product", x)),
  ].join("\n") + "\n";
}
