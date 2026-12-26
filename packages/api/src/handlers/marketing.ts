import type { PoolClient } from "pg";
import { noticeText, notifyPendingMarketingApprovals, raiseNotification } from "@crm/notify";

import { ApiError, forbidden, notFound, validationFailed } from "../problems.js";
import type { Principal } from "../principal.js";
import { triangulatedShare, type TriangulatedShare } from "./conversion-basis.js";

/**
 * Marketing requests, the company's marketing configuration, and adoption stages (migrations
 * 0145–0148, docs/ADR-0015).
 *
 * A store module beside its routes, as `taxonomy.ts` is: one caller, no other process reads it.
 * Every function takes a `PoolClient` inside `withTenantContext`, so RLS confines every query to
 * the caller's tenant whatever the SQL says; the supervision and approver rules are asked of the
 * database (`crm.rep_can_supervise`, `crm.is_marketing_approver`) rather than restated.
 *
 * Refusals leave as `ApiError`s. The database raises its own refusals with a stable prefix
 * (`marketing-request-account: …`), which `translate` turns into the problem type a client acts
 * on; anything it does not recognise propagates and becomes the generic 500.
 */

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------

export const REQUEST_TYPES = [
  "congress_sponsorship",
  "cme_meeting",
  "speaker_programme",
  "materials",
  "extra_samples",
  "other",
] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const TOV_CATEGORIES = [
  "donation_grant",
  "event_registration",
  "event_travel_accommodation",
  "event_sponsorship",
  "fee_for_service",
  "fee_for_service_expenses",
  "other",
] as const;
export type TovCategory = (typeof TOV_CATEGORIES)[number];

export const PAID_TO = ["hcp", "hco", "third_party"] as const;
export type PaidTo = (typeof PAID_TO)[number];

/**
 * The transfer-of-value category a request type is filed under when the rep does not choose one.
 *
 * The EFPIA template's columns: a congress is "contribution to costs of events", a speaker is "fee
 * for service", and the rest have no column of their own. A default, not a rule — a sponsored
 * congress paid as a grant to the hospital is `donation_grant`, and the form lets the rep say so.
 */
export const DEFAULT_TOV_CATEGORY: Readonly<Record<RequestType, TovCategory>> = {
  congress_sponsorship: "event_registration",
  cme_meeting: "event_sponsorship",
  speaker_programme: "fee_for_service",
  materials: "other",
  extra_samples: "other",
  other: "other",
};

export const REQUEST_STATES = ["submitted", "approved", "refused", "cancelled", "completed"] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

/** States whose value a budget and a cap count: everything that may still be, or has been, spent. */
export const COMMITTED_STATES: readonly RequestState[] = ["submitted", "approved", "completed"];

/** The expense-claim states whose money the company has agreed to bear (0079's `REPORTABLE_SPEND_STATES`). */
export const REPORTABLE_CLAIM_STATES = ["approved", "posted", "reimbursed"] as const;

// ---------------------------------------------------------------------------------------------
// Translating the database's refusals
// ---------------------------------------------------------------------------------------------

interface PgLikeError {
  readonly code?: string;
  readonly message?: string;
  readonly constraint?: string;
}

/**
 * The prefix of each refusal a trigger in 0145–0147 raises, and what a client is told it is.
 *
 * By prefix, because the message after the colon carries the specifics (which account, which
 * date) a client should see, and the prefix is the stable part.
 */
const PREFIXES: ReadonlyArray<readonly [string, ApiError["kind"]]> = [
  ["marketing-request-account", "outside_territory"],
  ["adoption-stage-account", "outside_territory"],
  ["marketing-request-visit", "validation_failed"],
  ["marketing-request-claim", "validation_failed"],
  ["marketing-request-actual-future", "validation_failed"],
  ["marketing-request-born-decided", "validation_failed"],
  ["marketing-request-delegate", "forbidden"],
  ["adoption-stage-unknown", "validation_failed"],
  ["adoption-stage-future", "validation_failed"],
  ["adoption-stage-too-old", "validation_failed"],
  ["adoption-stage-converted", "validation_failed"],
  ["adoption-stage-too-few", "validation_failed"],
  ["marketing-request-frozen", "conflict"],
  ["marketing-request-closed", "invalid_transition"],
  ["marketing-request-transition", "invalid_transition"],
  ["marketing-request-decided", "conflict"],
  ["marketing-request-order", "conflict"],
  ["marketing-budget-overlap", "conflict"],
];

/** Constraints a write can meet that are about WHO, not what: four eyes. */
const FOUR_EYES = new Set([
  "marketing_request_four_eyes_manager",
  "marketing_request_four_eyes_marketing",
  "marketing_request_four_eyes_refusal",
  "marketing_request_four_eyes_by_delegation",
]);

export function translate(err: unknown): unknown {
  const e = err as PgLikeError;
  if (typeof e?.code !== "string") return err;
  const message = e.message ?? "";
  for (const [prefix, kind] of PREFIXES) {
    if (message.startsWith(prefix)) return new ApiError(kind, message);
  }
  if (e.code === "23514" && e.constraint !== undefined && FOUR_EYES.has(e.constraint)) {
    return forbidden(`four eyes: ${e.constraint.replaceAll("_", " ")} — the requester, or whoever signed the other step, may not sign this one`);
  }
  if (e.code === "23514" && e.constraint !== undefined) {
    return validationFailed(`the request breaks ${e.constraint}`);
  }
  if (e.code === "23505") return new ApiError("conflict", `already exists (${e.constraint ?? "unique key"})`);
  if (e.code === "23503") return validationFailed(`names a record this company does not have (${e.constraint ?? "reference"})`);
  return err;
}

/** Runs a store step and translates what the database refused. */
async function db<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw translate(err);
  }
}

// ---------------------------------------------------------------------------------------------
// Who may do what
// ---------------------------------------------------------------------------------------------

/** Whether the caller may sign the marketing step today (0145). */
export async function isMarketingApprover(tx: PoolClient, repProfileId: string): Promise<boolean> {
  const { rows } = await tx.query<{ ok: boolean }>("SELECT crm.is_marketing_approver($1) AS ok", [repProfileId]);
  return rows[0]?.ok === true;
}

/**
 * Whether the caller reads marketing money across the whole tenant rather than their team's.
 *
 * Marketing approvers decide spend across territories, compliance answers for transparency
 * disclosures, and administrators configure all of it. Everyone else sees their own and their
 * team's — the same line `managed_rep_ids` draws for every other team read.
 */
export async function hasTenantScope(tx: PoolClient, p: Principal): Promise<boolean> {
  if (p.roles.includes("administrator") || p.roles.includes("compliance")) return true;
  return isMarketingApprover(tx, p.repProfileId);
}

export async function canSupervise(tx: PoolClient, manager: string, rep: string): Promise<boolean> {
  const { rows } = await tx.query<{ ok: boolean }>("SELECT crm.rep_can_supervise($1, $2) AS ok", [manager, rep]);
  return rows[0]?.ok === true;
}

/**
 * The reps whose marketing data the caller reads: `null` for the whole tenant, otherwise the caller
 * and everyone they supervise today.
 */
export async function scopeReps(tx: PoolClient, p: Principal, scope: "team" | "tenant"): Promise<readonly string[] | null> {
  if (scope === "tenant") {
    if (!(await hasTenantScope(tx, p))) {
      throw forbidden("the whole company's marketing figures are for marketing approvers, compliance and administrators; ask for scope=team");
    }
    return null;
  }
  const { rows } = await tx.query<{ id: string }>(
    "SELECT $1::uuid AS id UNION SELECT rep_profile_id FROM crm.managed_rep_ids($1, CURRENT_DATE)",
    [p.repProfileId],
  );
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------------------------
// The policy (0145)
// ---------------------------------------------------------------------------------------------

export interface MarketingPolicy {
  readonly reportingCurrency: string | null;
  readonly requireManagerApproval: boolean;
  readonly requireMarketingApproval: boolean;
  readonly marketingApprovalThreshold: string | null;
  readonly requireBudget: boolean;
  readonly hcpAnnualCap: string | null;
  /**
   * The company's functional currency (0231, docs/ADR-0023): the first currency a pair with no
   * direct rate is converted through, before USD and EUR. Null: none named.
   */
  readonly functionalCurrency: string | null;
  /** False when the tenant has never written a policy and every value is the default. */
  readonly configured: boolean;
}

export async function getPolicy(tx: PoolClient): Promise<MarketingPolicy> {
  const { rows } = await tx.query<{
    reporting_currency: string | null;
    require_manager_approval: boolean;
    require_marketing_approval: boolean;
    marketing_approval_threshold: string | null;
    require_budget: boolean;
    hcp_annual_cap: string | null;
    functional_currency: string | null;
  }>(
    `SELECT reporting_currency, require_manager_approval, require_marketing_approval,
            marketing_approval_threshold::text, require_budget, hcp_annual_cap::text,
            functional_currency::text
       FROM crm.marketing_policy`,
  );
  const r = rows[0];
  if (r === undefined) {
    return {
      reportingCurrency: null,
      requireManagerApproval: true,
      requireMarketingApproval: true,
      marketingApprovalThreshold: null,
      requireBudget: false,
      hcpAnnualCap: null,
      functionalCurrency: null,
      configured: false,
    };
  }
  return {
    reportingCurrency: r.reporting_currency,
    requireManagerApproval: r.require_manager_approval,
    requireMarketingApproval: r.require_marketing_approval,
    marketingApprovalThreshold: r.marketing_approval_threshold,
    requireBudget: r.require_budget,
    hcpAnnualCap: r.hcp_annual_cap,
    functionalCurrency: r.functional_currency,
    configured: true,
  };
}

export interface PolicyInput {
  readonly reportingCurrency: string | null;
  readonly requireManagerApproval: boolean;
  readonly requireMarketingApproval: boolean;
  readonly marketingApprovalThreshold: string | null;
  readonly requireBudget: boolean;
  readonly hcpAnnualCap: string | null;
  /** Omitted: left as it is. */
  readonly functionalCurrency?: string | null | undefined;
}

/** The whole policy, replaced. Runs inside the route's attribution block (0061). */
export async function setPolicy(tx: PoolClient, tenantId: string, input: PolicyInput): Promise<MarketingPolicy> {
  await db(() =>
    tx.query(
      `INSERT INTO crm.marketing_policy (tenant_id, reporting_currency, require_manager_approval,
              require_marketing_approval, marketing_approval_threshold, require_budget, hcp_annual_cap,
              functional_currency)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8::boolean THEN $9::char(3) END)
       ON CONFLICT (tenant_id) DO UPDATE
          SET reporting_currency = EXCLUDED.reporting_currency,
              require_manager_approval = EXCLUDED.require_manager_approval,
              require_marketing_approval = EXCLUDED.require_marketing_approval,
              marketing_approval_threshold = EXCLUDED.marketing_approval_threshold,
              require_budget = EXCLUDED.require_budget,
              hcp_annual_cap = EXCLUDED.hcp_annual_cap,
              functional_currency = CASE WHEN $8::boolean THEN EXCLUDED.functional_currency
                                         ELSE crm.marketing_policy.functional_currency END,
              updated_at = now()`,
      [
        tenantId,
        input.reportingCurrency,
        input.requireManagerApproval,
        input.requireMarketingApproval,
        input.marketingApprovalThreshold,
        input.requireBudget,
        input.hcpAnnualCap,
        input.functionalCurrency !== undefined,
        input.functionalCurrency ?? null,
      ],
    ),
  );
  return getPolicy(tx);
}

/** The reporting currency, or a refusal naming the setting that supplies it. */
export async function requireReportingCurrency(tx: PoolClient): Promise<string> {
  const currency = (await getPolicy(tx)).reportingCurrency;
  if (currency === null) {
    throw new ApiError(
      "conflict",
      "this company has not chosen a reporting currency for marketing spend; an administrator sets it under Marketing settings (PUT /v1/admin/marketing/policy)",
    );
  }
  return currency;
}

// ---------------------------------------------------------------------------------------------
// Approvers, rates, budgets (0145)
// ---------------------------------------------------------------------------------------------

export interface Approver {
  readonly repProfileId: string;
  readonly displayName: string;
  readonly active: boolean;
  readonly repStatus: string;
}

export async function listApprovers(tx: PoolClient): Promise<readonly Approver[]> {
  const { rows } = await tx.query<{ rep_profile_id: string; display_name: string; active: boolean; status: string }>(
    `SELECT a.rep_profile_id, r.display_name, a.active, r.status
       FROM crm.marketing_approver a
       JOIN crm.rep_profile r ON r.tenant_id = a.tenant_id AND r.id = a.rep_profile_id
      ORDER BY r.display_name`,
  );
  return rows.map((r) => ({ repProfileId: r.rep_profile_id, displayName: r.display_name, active: r.active, repStatus: r.status }));
}

export async function setApprover(tx: PoolClient, tenantId: string, repProfileId: string, active: boolean): Promise<void> {
  const { rows } = await tx.query("SELECT 1 FROM crm.rep_profile WHERE id = $1", [repProfileId]);
  if (rows.length === 0) throw notFound(`no rep ${repProfileId}`);
  await db(() =>
    tx.query(
      `INSERT INTO crm.marketing_approver (tenant_id, rep_profile_id, active) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, rep_profile_id) DO UPDATE SET active = EXCLUDED.active, updated_at = now()
       WHERE crm.marketing_approver.active IS DISTINCT FROM EXCLUDED.active`,
      [tenantId, repProfileId, active],
    ),
  );
}

export interface FxRate {
  readonly fromCurrency: string;
  readonly toCurrency: string;
  readonly validFrom: string;
  readonly rate: string;
}

export async function listFxRates(tx: PoolClient): Promise<readonly FxRate[]> {
  const { rows } = await tx.query<{ from_currency: string; to_currency: string; valid_from: string; rate: string }>(
    `SELECT from_currency, to_currency, valid_from::text, rate::text
       FROM crm.marketing_fx_rate ORDER BY from_currency, to_currency, valid_from DESC`,
  );
  return rows.map((r) => ({ fromCurrency: r.from_currency, toCurrency: r.to_currency, validFrom: r.valid_from, rate: r.rate }));
}

export async function setFxRate(tx: PoolClient, tenantId: string, input: FxRate): Promise<void> {
  await db(() =>
    tx.query(
      `INSERT INTO crm.marketing_fx_rate (tenant_id, from_currency, to_currency, valid_from, rate)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, from_currency, to_currency, valid_from)
         DO UPDATE SET rate = EXCLUDED.rate, updated_at = now()
         WHERE crm.marketing_fx_rate.rate IS DISTINCT FROM EXCLUDED.rate`,
      [tenantId, input.fromCurrency, input.toCurrency, input.validFrom, input.rate],
    ),
  );
}

export interface Budget {
  readonly id: string;
  readonly erpItemId: string;
  readonly productName: string | null;
  readonly territoryId: string | null;
  readonly territoryName: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly amount: string;
  readonly currency: string;
  readonly active: boolean;
  /** What committed requests draw on it, in its currency, at the rates in force on their dates. */
  readonly committed: string;
  readonly remaining: string;
  /** Currencies of committed requests no rate converts into this budget's currency. */
  readonly unconvertible: readonly string[];
  /**
   * The budget as the reporting currency reads it (ADR-0019 §3). A budget is KEPT in its own
   * currency — it is the ceiling somebody signed, and the requests under it are checked against it in
   * that currency — so a change of reporting currency never rewrites it. What changes is how it is
   * shown: converted at one rate, the rate for the end of its period or today if that is earlier (the
   * ERP's, else the company's own, the latest on or before that date). Null when the company has no
   * reporting currency; `rate` null when no rate converts the budget's currency.
   */
  readonly reporting: BudgetInReportingCurrency | null;
}

/** Where a conversion's rate came from: 0191's three, and `triangulated` through a third currency (0231). */
export type RateSource = "same" | "erp" | "company" | "triangulated";

/**
 * One leg of a triangulated rate, as `crm.fx_quote` used it (0231, docs/ADR-0023): `rate` converts
 * `from` into `to` and is the inverse of the stored rate when `inverse` is true.
 */
export interface RateLeg {
  readonly from: string;
  readonly to: string;
  readonly rate: string;
  readonly inverse: boolean;
  readonly source: "erp" | "company";
  readonly rateOn: string;
}

export interface BudgetInReportingCurrency {
  readonly currency: string;
  readonly rate: string | null;
  readonly rateOn: string | null;
  readonly source: RateSource | null;
  /** For a triangulated rate: the third currency and both legs. Null otherwise. */
  readonly via: string | null;
  readonly legs: readonly RateLeg[] | null;
  readonly amount: string | null;
  readonly committed: string | null;
  readonly remaining: string | null;
}

interface BudgetRow {
  id: string;
  erp_item_id: string;
  product_name: string | null;
  territory_id: string | null;
  territory_name: string | null;
  period_start: string;
  period_end: string;
  amount: string;
  currency: string;
  active: boolean;
  committed: string;
  remaining: string;
  unconvertible: string[] | null;
  reporting_currency: string | null;
  rep_rate: string | null;
  rep_rate_on: string | null;
  rep_source: RateSource | null;
  rep_via: string | null;
  rep_legs: RateLeg[] | null;
}

/**
 * The budgets with their standing. `committed` sums every request in a committed state whose product,
 * date and territory fall under the budget, at its actual cost once recorded and its estimate until
 * then (`crm.marketing_request_value`); a request no rate converts is listed, not counted as zero.
 */
const BUDGET_SELECT = `
  SELECT b.id, b.erp_item_id::text, ps.name AS product_name, b.territory_id, t.name AS territory_name,
         b.period_start::text, b.period_end::text, b.amount::text, b.currency::text, b.active,
         COALESCE(u.committed, 0)::numeric(14,2)::text AS committed,
         (b.amount - COALESCE(u.committed, 0))::numeric(14,2)::text AS remaining,
         u.unconvertible,
         pol.reporting_currency::text AS reporting_currency,
         q.rate::text AS rep_rate, q.rate_on::text AS rep_rate_on, q.source AS rep_source,
         q.via AS rep_via, q.legs AS rep_legs
    FROM crm.marketing_budget b
    LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = b.tenant_id AND ps.erp_item_id = b.erp_item_id
    LEFT JOIN crm.territory t ON t.tenant_id = b.tenant_id AND t.id = b.territory_id
    LEFT JOIN crm.marketing_policy pol ON pol.tenant_id = b.tenant_id
    LEFT JOIN LATERAL crm.fx_quote(b.currency::text, pol.reporting_currency::text, LEAST(b.period_end, CURRENT_DATE)) q ON true
    LEFT JOIN LATERAL (
      SELECT sum(v.value) AS committed,
             array_agg(DISTINCT v.ccy) FILTER (WHERE v.value IS NULL) AS unconvertible
        FROM (SELECT crm.marketing_request_value(r, b.currency) AS value,
                     COALESCE(r.actual_currency, r.currency)::text AS ccy
                FROM crm.marketing_request r
               WHERE r.erp_item_id = b.erp_item_id
                 AND r.planned_on BETWEEN b.period_start AND b.period_end
                 AND (b.territory_id IS NULL OR r.territory_id = b.territory_id)
                 AND r.state = ANY ($1::text[])) v
    ) u ON true`;

function toBudget(r: BudgetRow): Budget {
  return {
    id: r.id,
    erpItemId: r.erp_item_id,
    productName: r.product_name,
    territoryId: r.territory_id,
    territoryName: r.territory_name,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    amount: r.amount,
    currency: r.currency,
    active: r.active,
    committed: r.committed,
    remaining: r.remaining,
    unconvertible: r.unconvertible ?? [],
    reporting:
      r.reporting_currency === null
        ? null
        : {
            currency: r.reporting_currency,
            rate: r.rep_rate,
            rateOn: r.rep_rate_on,
            source: r.rep_source,
            via: r.rep_via,
            legs: r.rep_legs,
            amount: convertMoney(r.amount, r.rep_rate),
            committed: convertMoney(r.committed, r.rep_rate),
            remaining: convertMoney(r.remaining, r.rep_rate),
          },
  };
}

/** `amount × rate`, rounded half away from zero to the cent, exactly (no float); null with no rate. */
export function convertMoney(amount: string, rate: string | null): string | null {
  if (rate === null) return null;
  const parse = (v: string): { n: bigint; scale: number } => {
    const neg = v.startsWith("-");
    const [w = "0", f = ""] = (neg ? v.slice(1) : v).split(".");
    const n = BigInt(w + f) * (neg ? -1n : 1n);
    return { n, scale: f.length };
  };
  const a = parse(amount);
  const r = parse(rate);
  const product = a.n * r.n;
  const scale = a.scale + r.scale;
  // Down to cents: divide by 10^(scale-2), rounding half away from zero.
  const shift = scale - 2;
  let centsValue: bigint;
  if (shift <= 0) {
    centsValue = product * 10n ** BigInt(-shift);
  } else {
    const d = 10n ** BigInt(shift);
    const neg = product < 0n;
    const abs = neg ? -product : product;
    const q = (abs * 2n + d) / (2n * d);
    centsValue = neg ? -q : q;
  }
  const neg = centsValue < 0n;
  const abs = neg ? -centsValue : centsValue;
  return `${neg ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

/**
 * The active budgets summed in the reporting currency, each converted at its own rate (see
 * `Budget.reporting`). A budget no rate converts is listed by its currency and left out of the sums,
 * never converted at a guess.
 */
export interface BudgetTotals {
  readonly currency: string;
  readonly amount: string;
  readonly committed: string;
  readonly remaining: string;
  readonly budgets: number;
  readonly unconverted: readonly { readonly currency: string; readonly amount: string; readonly budgets: number }[];
}

export function budgetTotals(budgets: readonly Budget[]): BudgetTotals | null {
  const active = budgets.filter((b) => b.active);
  const currency = budgets.find((b) => b.reporting !== null)?.reporting?.currency ?? null;
  if (currency === null) return null;
  const toCents = (v: string): bigint => {
    const neg = v.startsWith("-");
    const [w = "0", f = ""] = (neg ? v.slice(1) : v).split(".");
    const c = BigInt(w) * 100n + BigInt((f + "00").slice(0, 2));
    return neg ? -c : c;
  };
  const show = (c: bigint): string => {
    const neg = c < 0n;
    const a = neg ? -c : c;
    return `${neg ? "-" : ""}${a / 100n}.${String(a % 100n).padStart(2, "0")}`;
  };
  let amount = 0n;
  let committed = 0n;
  let remaining = 0n;
  let counted = 0;
  const unconverted = new Map<string, { amount: bigint; budgets: number }>();
  for (const b of active) {
    const rep = b.reporting;
    if (rep === null || rep.amount === null || rep.committed === null || rep.remaining === null) {
      const u = unconverted.get(b.currency) ?? { amount: 0n, budgets: 0 };
      u.amount += toCents(b.amount);
      u.budgets += 1;
      unconverted.set(b.currency, u);
      continue;
    }
    amount += toCents(rep.amount);
    committed += toCents(rep.committed);
    remaining += toCents(rep.remaining);
    counted += 1;
  }
  return {
    currency,
    amount: show(amount),
    committed: show(committed),
    remaining: show(remaining),
    budgets: counted,
    unconverted: [...unconverted.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([c, u]) => ({ currency: c, amount: show(u.amount), budgets: u.budgets })),
  };
}

export async function listBudgets(tx: PoolClient, opts: { readonly includeInactive?: boolean } = {}): Promise<readonly Budget[]> {
  const { rows } = await tx.query<BudgetRow>(
    `${BUDGET_SELECT}
      WHERE ($2::boolean OR b.active)
      ORDER BY b.period_start DESC, b.erp_item_id, t.name NULLS FIRST`,
    [COMMITTED_STATES, opts.includeInactive === true],
  );
  return rows.map(toBudget);
}

export interface BudgetInput {
  readonly erpItemId: string;
  readonly territoryId: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly amount: string;
  readonly currency: string;
}

export async function createBudget(tx: PoolClient, tenantId: string, input: BudgetInput): Promise<Budget> {
  const { rows: item } = await tx.query("SELECT 1 FROM crm.product_snapshot WHERE erp_item_id = $1", [input.erpItemId]);
  if (item.length === 0) throw validationFailed(`no product ${input.erpItemId} in the ERP mirror`, { erpItemId: "unknown product" });
  const { rows } = await db(() =>
    tx.query<{ id: string }>(
      `INSERT INTO crm.marketing_budget (tenant_id, erp_item_id, territory_id, period_start, period_end, amount, currency)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [tenantId, input.erpItemId, input.territoryId, input.periodStart, input.periodEnd, input.amount, input.currency],
    ),
  );
  return requireBudget(tx, rows[0]!.id);
}

export async function updateBudget(
  tx: PoolClient,
  id: string,
  patch: { readonly amount?: string; readonly active?: boolean },
): Promise<Budget> {
  await requireBudget(tx, id);
  await db(() =>
    tx.query(
      `UPDATE crm.marketing_budget
          SET amount = COALESCE($2::numeric, amount), active = COALESCE($3::boolean, active)
        WHERE id = $1`,
      [id, patch.amount ?? null, patch.active ?? null],
    ),
  );
  return requireBudget(tx, id);
}

async function requireBudget(tx: PoolClient, id: string): Promise<Budget> {
  const { rows } = await tx.query<BudgetRow>(`${BUDGET_SELECT} WHERE b.id = $2`, [COMMITTED_STATES, id]);
  const r = rows[0];
  if (r === undefined) throw notFound(`no marketing budget ${id}`);
  return toBudget(r);
}

// ---------------------------------------------------------------------------------------------
// Marketing requests (0146)
// ---------------------------------------------------------------------------------------------

export interface MarketingRequest {
  readonly id: string;
  readonly repProfileId: string;
  readonly repName: string;
  readonly erpAccountId: string;
  readonly accountName: string | null;
  readonly erpContactId: string;
  readonly hcpName: string;
  readonly erpItemId: string;
  readonly productName: string | null;
  readonly territoryId: string | null;
  readonly visitId: string | null;
  readonly requestType: RequestType;
  readonly plannedOn: string;
  readonly estimatedCost: string;
  readonly currency: string;
  readonly justification: string;
  readonly tovCategory: TovCategory;
  readonly paidTo: PaidTo;
  readonly hcpCountry: string | null;
  readonly requiredSteps: readonly ("manager" | "marketing")[];
  /**
   * What the marketing-approval threshold was judged at when the request was filed (0191,
   * ADR-0019): the estimate in the reporting currency and the rate used — the rate for the planned
   * date, or the nearest earlier one, from the ERP or from the company's own rates. Null when the
   * policy had no threshold, or no rate existed (marketing then signs whatever the amount).
   */
  readonly threshold: ThresholdQuote | null;
  readonly state: RequestState;
  readonly pendingStep: "manager" | "marketing" | null;
  readonly manager: Decision | null;
  readonly marketing: Decision | null;
  readonly refusal: {
    readonly by: string;
    readonly byName: string;
    readonly at: string;
    readonly step: string;
    readonly reason: string;
    /** The absent approver a marketing delegate refused it for (0250), or null. */
    readonly for: string | null;
    readonly forName: string | null;
  } | null;
  readonly cancellation: { readonly at: string; readonly reason: string } | null;
  readonly actual: {
    readonly cost: string;
    readonly currency: string;
    readonly on: string;
    readonly recordedBy: string;
    readonly recordedAt: string;
    readonly expenseClaimId: string | null;
    readonly reference: string | null;
  } | null;
  readonly createdAt: string;
}

export interface ThresholdQuote {
  /** The estimate converted into the reporting currency. */
  readonly estimate: string;
  readonly rate: string;
  /** The date of the rate used. Before `plannedOn` when no rate existed on the planned date itself. */
  readonly rateOn: string;
  readonly source: RateSource;
  /**
   * For a `triangulated` rate, both legs as used (0231, docs/ADR-0023), frozen with the request so
   * the basis of the decision can always be shown. Null for any other source.
   */
  readonly basis: readonly RateLeg[] | null;
  /** The planned date was after the day of filing, so the latest rate then was used. */
  readonly plannedInFuture: boolean;
  /** The rate is older than the planned date: the nearest earlier rate was used. */
  readonly nearestEarlier: boolean;
}

export interface Decision {
  readonly by: string;
  readonly byName: string;
  readonly at: string;
  readonly note: string | null;
  /**
   * Whom it was decided for, when a marketing delegate decided in an absent approver's place (0250,
   * docs/ADR-0025). Null when the decider decided as themself.
   */
  readonly for: string | null;
  readonly forName: string | null;
}

const REQUEST_SELECT = `
  SELECT r.id, r.rep_profile_id, rp.display_name AS rep_name, r.erp_account_id::text, acc.name AS account_name,
         r.erp_contact_id::text, r.hcp_name, r.erp_item_id::text, ps.name AS product_name, r.territory_id,
         r.visit_id, r.request_type, r.planned_on::text, r.estimated_cost::text, r.currency::text,
         r.justification, r.tov_category, r.paid_to, r.hcp_country::text, r.required_steps, r.state,
         r.pending_step,
         r.manager_decided_by, md.display_name AS manager_name, r.manager_decided_at, r.manager_note,
         r.manager_decided_for, mf.display_name AS manager_for_name,
         r.marketing_decided_by, kd.display_name AS marketing_name, r.marketing_decided_at, r.marketing_note,
         r.marketing_decided_for, kf.display_name AS marketing_for_name,
         r.refused_by, rd.display_name AS refused_name, r.refused_at, r.refused_step, r.refusal_reason,
         r.refused_for, rf.display_name AS refused_for_name,
         r.cancelled_at, r.cancellation_reason,
         r.actual_cost::text, r.actual_currency::text, r.actual_on::text, r.actual_recorded_by,
         r.actual_recorded_at, r.expense_claim_id, r.actual_reference, r.created_at,
         r.threshold_estimate::text, r.threshold_rate::text, r.threshold_rate_on::text, r.threshold_rate_source,
         r.threshold_rate_basis,
         (r.planned_on > (r.created_at AT TIME ZONE 'UTC')::date) AS planned_in_future
    FROM crm.marketing_request r
    JOIN crm.rep_profile rp ON rp.tenant_id = r.tenant_id AND rp.id = r.rep_profile_id
    LEFT JOIN crm.rep_profile md ON md.tenant_id = r.tenant_id AND md.id = r.manager_decided_by
    LEFT JOIN crm.rep_profile kd ON kd.tenant_id = r.tenant_id AND kd.id = r.marketing_decided_by
    LEFT JOIN crm.rep_profile rd ON rd.tenant_id = r.tenant_id AND rd.id = r.refused_by
    LEFT JOIN crm.rep_profile mf ON mf.tenant_id = r.tenant_id AND mf.id = r.manager_decided_for
    LEFT JOIN crm.rep_profile kf ON kf.tenant_id = r.tenant_id AND kf.id = r.marketing_decided_for
    LEFT JOIN crm.rep_profile rf ON rf.tenant_id = r.tenant_id AND rf.id = r.refused_for
    LEFT JOIN crm.account_snapshot acc ON acc.tenant_id = r.tenant_id AND acc.erp_account_id = r.erp_account_id
    LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = r.tenant_id AND ps.erp_item_id = r.erp_item_id`;

type RequestRow = Record<string, unknown> & {
  id: string;
  rep_profile_id: string;
  required_steps: ("manager" | "marketing")[];
  state: RequestState;
  pending_step: "manager" | "marketing" | null;
};

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toRequest(r: RequestRow): MarketingRequest {
  const decision = (by: unknown, name: unknown, at: unknown, note: unknown, forId: unknown, forName: unknown): Decision | null =>
    by === null ? null : { by: String(by), byName: String(name), at: iso(at), note: s(note), for: s(forId), forName: s(forName) };
  return {
    id: r.id,
    repProfileId: r.rep_profile_id,
    repName: String(r["rep_name"]),
    erpAccountId: String(r["erp_account_id"]),
    accountName: s(r["account_name"]),
    erpContactId: String(r["erp_contact_id"]),
    hcpName: String(r["hcp_name"]),
    erpItemId: String(r["erp_item_id"]),
    productName: s(r["product_name"]),
    territoryId: s(r["territory_id"]),
    visitId: s(r["visit_id"]),
    requestType: r["request_type"] as RequestType,
    plannedOn: String(r["planned_on"]),
    estimatedCost: String(r["estimated_cost"]),
    currency: String(r["currency"]),
    justification: String(r["justification"]),
    tovCategory: r["tov_category"] as TovCategory,
    paidTo: r["paid_to"] as PaidTo,
    hcpCountry: s(r["hcp_country"]),
    requiredSteps: r.required_steps,
    threshold:
      r["threshold_rate"] === null || r["threshold_rate"] === undefined
        ? null
        : {
            estimate: String(r["threshold_estimate"]),
            rate: String(r["threshold_rate"]),
            rateOn: String(r["threshold_rate_on"]),
            source: r["threshold_rate_source"] as ThresholdQuote["source"],
            basis: (r["threshold_rate_basis"] as RateLeg[] | null | undefined) ?? null,
            plannedInFuture: r["planned_in_future"] === true,
            nearestEarlier: String(r["threshold_rate_on"]) < String(r["planned_on"]),
          },
    state: r.state,
    pendingStep: r.pending_step,
    manager: decision(
      r["manager_decided_by"],
      r["manager_name"],
      r["manager_decided_at"],
      r["manager_note"],
      r["manager_decided_for"],
      r["manager_for_name"],
    ),
    marketing: decision(
      r["marketing_decided_by"],
      r["marketing_name"],
      r["marketing_decided_at"],
      r["marketing_note"],
      r["marketing_decided_for"],
      r["marketing_for_name"],
    ),
    refusal:
      r["refused_by"] === null
        ? null
        : {
            by: String(r["refused_by"]),
            byName: String(r["refused_name"]),
            at: iso(r["refused_at"]),
            step: String(r["refused_step"]),
            reason: String(r["refusal_reason"]),
            for: s(r["refused_for"]),
            forName: s(r["refused_for_name"]),
          },
    cancellation: r["cancelled_at"] === null ? null : { at: iso(r["cancelled_at"]), reason: String(r["cancellation_reason"]) },
    actual:
      r["actual_cost"] === null
        ? null
        : {
            cost: String(r["actual_cost"]),
            currency: String(r["actual_currency"]),
            on: String(r["actual_on"]),
            recordedBy: String(r["actual_recorded_by"]),
            recordedAt: iso(r["actual_recorded_at"]),
            expenseClaimId: s(r["expense_claim_id"]),
            reference: s(r["actual_reference"]),
          },
    createdAt: iso(r["created_at"]),
  };
}

async function loadRequest(tx: PoolClient, id: string, lock = false): Promise<MarketingRequest | null> {
  if (lock) await tx.query("SELECT 1 FROM crm.marketing_request WHERE id = $1 FOR UPDATE", [id]);
  const { rows } = await tx.query<RequestRow>(`${REQUEST_SELECT} WHERE r.id = $1`, [id]);
  return rows[0] === undefined ? null : toRequest(rows[0]);
}

/**
 * A request the caller may read: their own, one they supervise the requester of, one waiting on
 * them as a marketing approver, or any for the tenant-wide readers. Everything else is a 404 —
 * "missing" and "not yours" are one answer, as for a claim.
 */
export async function getRequest(tx: PoolClient, p: Principal, id: string): Promise<MarketingRequest> {
  const r = await loadRequest(tx, id);
  if (r === null) throw notFound(`no marketing request ${id}`);
  if (r.repProfileId === p.repProfileId) return r;
  if (await canSupervise(tx, p.repProfileId, r.repProfileId)) return r;
  if (await hasTenantScope(tx, p)) return r;
  // A marketing delegate deciding for an absent approver reads what they were asked to decide, and
  // keeps reading what they decided (0250).
  if ((await decidersOf(tx, id)).some((d) => d.repProfileId === p.repProfileId)) return r;
  if ([r.manager?.by, r.marketing?.by, r.refusal?.by].includes(p.repProfileId)) return r;
  throw notFound(`no marketing request ${id}`);
}

/** One person who may decide a request's pending step now (`crm.marketing_request_deciders`). */
interface Decider {
  readonly repProfileId: string;
  readonly standing: "supervisor" | "marketing_approver" | "delegate";
  readonly onBehalfOf: string | null;
  readonly onBehalfOfName: string | null;
  readonly away: boolean;
}

async function decidersOf(tx: PoolClient, id: string): Promise<readonly Decider[]> {
  const { rows } = await tx.query<{
    rep_profile_id: string;
    standing: Decider["standing"];
    on_behalf_of: string | null;
    on_behalf_of_name: string | null;
    away: boolean;
  }>(
    `SELECT d.rep_profile_id, d.standing, d.on_behalf_of, ob.display_name AS on_behalf_of_name, d.away
       FROM crm.marketing_request_deciders($1) d
       LEFT JOIN crm.rep_profile ob ON ob.id = d.on_behalf_of`,
    [id],
  );
  return rows.map((d) => ({
    repProfileId: d.rep_profile_id,
    standing: d.standing,
    onBehalfOf: d.on_behalf_of,
    onBehalfOfName: d.on_behalf_of_name,
    away: d.away,
  }));
}

export interface FileRequestInput {
  readonly id?: string;
  readonly erpAccountId: string;
  readonly erpContactId: string;
  readonly hcpName: string;
  readonly erpItemId: string;
  readonly visitId?: string | null;
  readonly requestType: RequestType;
  readonly plannedOn: string;
  readonly estimatedCost: string;
  readonly currency: string;
  readonly justification: string;
  readonly tovCategory?: TovCategory;
  readonly paidTo?: PaidTo;
  readonly hcpCountry?: string | null;
}

export interface FileResult {
  readonly request: MarketingRequest;
  /** False when the id had already been filed with the same substance: a retry, answered as before. */
  readonly created: boolean;
}

/**
 * Files a request. Idempotent by id: the same id with the same substance answers the stored request,
 * and the same id with anything else is a conflict rather than an overwrite.
 *
 * Inside one transaction (the route's tenant context): the row is written, the budgets and the
 * doctor's cap are checked against it — locking the budgets so two requests racing for the last
 * of one are decided one after the other — and the approvers of its first step are told. A refused
 * check rolls the row back with it.
 */
export async function fileRequest(tx: PoolClient, p: Principal, input: FileRequestInput): Promise<FileResult> {
  if (input.id !== undefined) {
    const existing = await loadRequest(tx, input.id);
    if (existing !== null) {
      const same =
        existing.repProfileId === p.repProfileId &&
        existing.erpContactId === input.erpContactId &&
        existing.erpItemId === input.erpItemId &&
        existing.plannedOn === input.plannedOn &&
        Number(existing.estimatedCost) === Number(input.estimatedCost) &&
        existing.currency === input.currency;
      if (!same) throw new ApiError("conflict", `marketing request ${input.id} already exists with different content`);
      return { request: existing, created: false };
    }
  }
  const requestType = input.requestType;
  const { rows } = await db(() =>
    tx.query<{ id: string }>(
      `INSERT INTO crm.marketing_request
         (id, tenant_id, rep_profile_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, visit_id,
          request_type, planned_on, estimated_cost, currency, justification, tov_category, paid_to, hcp_country)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       RETURNING id`,
      [
        input.id ?? null,
        p.tenantId,
        p.repProfileId,
        input.erpAccountId,
        input.erpContactId,
        input.hcpName.trim(),
        input.erpItemId,
        input.visitId ?? null,
        requestType,
        input.plannedOn,
        input.estimatedCost,
        input.currency,
        input.justification.trim(),
        input.tovCategory ?? DEFAULT_TOV_CATEGORY[requestType],
        input.paidTo ?? "third_party",
        input.hcpCountry ?? null,
      ],
    ),
  );
  const id = rows[0]!.id;
  const { rows: item } = await tx.query("SELECT 1 FROM crm.product_snapshot WHERE erp_item_id = $1", [input.erpItemId]);
  if (item.length === 0) {
    throw validationFailed(`no product ${input.erpItemId} in the ERP mirror`, { erpItemId: "unknown product" });
  }
  await checkBudgets(tx, id, { requireOne: true });
  await checkHcpCap(tx, id);
  const request = (await loadRequest(tx, id))!;
  await tellApprovers(tx, request);
  return { request, created: true };
}

/** A budget a request would exceed, for the refusal's body. */
export interface BudgetBreach {
  readonly budgetId: string;
  readonly territoryId: string | null;
  readonly amount: string;
  readonly currency: string;
  readonly committedBefore: string;
  readonly remaining: string;
  readonly requested: string;
}

/**
 * Refuses the request when it would take a budget past its amount, naming each budget's remaining
 * figure; refuses it when the policy requires a budget and none covers it; refuses it when its own
 * value, or another committed request's under the same budget, has no rate into the budget's
 * currency — a ceiling that cannot be added up is not one, and "enter the rate" is the remedy.
 *
 * Locks the matching budgets first (`FOR UPDATE`), so two requests filed at once against the last
 * of a budget queue on the lock and the second sees the first.
 */
export async function checkBudgets(tx: PoolClient, requestId: string, opts: { readonly requireOne: boolean }): Promise<void> {
  const { rows: budgets } = await tx.query<{ id: string }>(
    `SELECT b.id FROM crm.marketing_budget b
       JOIN crm.marketing_request r ON r.id = $1
      WHERE b.active AND b.erp_item_id = r.erp_item_id
        AND r.planned_on BETWEEN b.period_start AND b.period_end
        AND (b.territory_id IS NULL OR b.territory_id = r.territory_id)
      ORDER BY b.id
        FOR UPDATE OF b`,
    [requestId],
  );
  if (budgets.length === 0) {
    if (opts.requireOne && (await getPolicy(tx)).requireBudget) {
      throw new ApiError(
        "conflict",
        "no active marketing budget covers this product on the planned date, and this company requires one; ask marketing to open a budget",
      );
    }
    return;
  }
  const breaches: BudgetBreach[] = [];
  for (const { id } of budgets) {
    const { rows } = await tx.query<{
      amount: string;
      currency: string;
      territory_id: string | null;
      before: string;
      requested: string | null;
      unconvertible: string[] | null;
      over: boolean;
    }>(
      `WITH me AS (SELECT * FROM crm.marketing_request WHERE id = $2),
            vals AS (
              SELECT r.id = $2 AS mine, crm.marketing_request_value(r, b.currency) AS value,
                     COALESCE(r.actual_currency, r.currency)::text AS ccy
                FROM crm.marketing_budget b
                JOIN crm.marketing_request r
                  ON r.erp_item_id = b.erp_item_id
                 AND r.planned_on BETWEEN b.period_start AND b.period_end
                 AND (b.territory_id IS NULL OR r.territory_id = b.territory_id)
                 AND r.state = ANY ($3::text[])
               WHERE b.id = $1)
       SELECT b.amount::text, b.currency::text, b.territory_id,
              COALESCE((SELECT sum(value) FROM vals WHERE NOT mine), 0)::numeric(14,2)::text AS before,
              (SELECT value FROM vals WHERE mine)::numeric(14,2)::text AS requested,
              (SELECT array_agg(DISTINCT ccy) FROM vals WHERE value IS NULL) AS unconvertible,
              COALESCE((SELECT sum(value) FROM vals), 0) > b.amount AS over
         FROM crm.marketing_budget b WHERE b.id = $1`,
      [id, requestId, COMMITTED_STATES],
    );
    const b = rows[0]!;
    if (b.unconvertible !== null && b.unconvertible.length > 0) {
      throw new ApiError(
        "conflict",
        `a marketing budget for this product is kept in ${b.currency}, and there is no exchange rate from ${b.unconvertible.join(", ")} into ${b.currency} for the dates involved; an administrator enters it under Marketing settings`,
      );
    }
    if (b.over) {
      const remaining = (Number(b.amount) - Number(b.before)).toFixed(2);
      breaches.push({
        budgetId: id,
        territoryId: b.territory_id,
        amount: b.amount,
        currency: b.currency,
        committedBefore: b.before,
        remaining,
        requested: b.requested ?? "0.00",
      });
    }
  }
  if (breaches.length > 0) {
    const what = breaches
      .map((b) => `${b.territoryId === null ? "the product budget" : "the territory budget"} has ${b.remaining} ${b.currency} left of ${b.amount} and this asks for ${b.requested}`)
      .join("; ");
    throw new ApiError("conflict", `marketing budget exceeded: ${what}`);
  }
}

/**
 * Refuses a request that would take the doctor past the policy's annual cap, naming what is left.
 *
 * The year is the calendar year of `planned_on`. What counts (ADR-0015 §3): every committed request
 * for the doctor that year, at its actual cost once recorded and its estimate until then, plus the
 * expense claims that name the doctor in a reportable state that year and are not the evidence of a
 * request (counting those would count one payment twice). Samples are not a transfer of value under
 * the EFPIA code and are left out.
 */
export async function checkHcpCap(tx: PoolClient, requestId: string): Promise<void> {
  const standing = await hcpCapStanding(tx, requestId);
  if (standing === null) return;
  if (standing.unconvertible.length > 0) {
    throw new ApiError(
      "conflict",
      `this doctor's annual cap is kept in ${standing.currency}, and there is no exchange rate from ${standing.unconvertible.join(", ")} for the dates involved; an administrator enters it under Marketing settings`,
    );
  }
  if (standing.over) {
    // The triangulated part is named in the sentence, so the figure is never read as quoted when it
    // was built from other rates; the legs are on the request's cap standing (ADR-0026).
    const through =
      standing.triangulated === null
        ? ""
        : ` (${standing.triangulated.converted} ${standing.currency} of that was converted through other currencies: ${standing.triangulated.conversions
            .map((c) => `${c.currency} via ${c.via.replaceAll(",", " and ")} at ${c.rate} of ${c.rateOn}`)
            .join("; ")})`;
    throw new ApiError(
      "conflict",
      `this would take the value transferred to the doctor in ${standing.year} to ${standing.total} ${standing.currency}, above the company's annual cap of ${standing.cap}${through}`,
    );
  }
}

/**
 * Where a request leaves its doctor against the annual cap (ADR-0015 §3), with the basis of every
 * conversion in the total (docs/ADR-0026): what `checkHcpCap` decides on, readable on demand from
 * the request's page. Null when the company has no cap or no reporting currency.
 *
 * The year is the calendar year of `planned_on`. What counts: every committed request for the doctor
 * that year, at its actual cost once recorded and its estimate until then, plus the expense claims
 * that name the doctor in a reportable state that year and are not the evidence of a request
 * (counting those would count one payment twice). The request itself counts when it is committed or
 * being decided; `includesThisRequest` says whether it did.
 */
export interface HcpCapStanding {
  readonly year: number;
  readonly cap: string;
  readonly currency: string;
  /** The total the cap is compared with, to the cent; null when part of it has no rate. */
  readonly total: string | null;
  readonly over: boolean;
  readonly unconvertible: readonly string[];
  readonly lines: number;
  readonly includesThisRequest: boolean;
  /** The part of the total converted through another currency, and through which rates. */
  readonly triangulated: TriangulatedShare | null;
}

export async function hcpCapStanding(tx: PoolClient, requestId: string): Promise<HcpCapStanding | null> {
  const policy = await getPolicy(tx);
  if (policy.hcpAnnualCap === null || policy.reportingCurrency === null) return null;
  const { rows } = await tx.query<{
    id: string;
    year: number;
    currency: string;
    amount: string;
    value: string | null;
    rate: string | null;
    rate_on: string | null;
    rate_source: RateSource | null;
    rate_via: string | null;
    rate_legs: RateLeg[] | null;
    total: string | null;
  }>(
    // One row per counted line with its own conversion, so the total's basis can be shown; each
    // line's value is shown to the cent, while the total is the unrounded values summed and
    // rounded once, as the check always compared it. A request's value uses its actual cost and
    // currency on its actual date once recorded, and its estimate on its planned date until then
    // (`crm.marketing_request_value`'s rule).
    `WITH me AS (SELECT * FROM crm.marketing_request WHERE id = $1),
          yr AS (SELECT make_date(extract(year FROM me.planned_on)::int, 1, 1) AS d0,
                        make_date(extract(year FROM me.planned_on)::int, 12, 31) AS d1,
                        extract(year FROM me.planned_on)::int AS y FROM me),
          src AS (
            SELECT r.id::text AS id, COALESCE(r.actual_currency, r.currency)::text AS ccy,
                   COALESCE(r.actual_cost, r.estimated_cost) AS amount,
                   CASE WHEN r.actual_cost IS NOT NULL THEN r.actual_on ELSE r.planned_on END AS on_date
              FROM crm.marketing_request r, me, yr
             WHERE r.erp_contact_id = me.erp_contact_id AND r.state = ANY ($3::text[])
               AND r.planned_on BETWEEN yr.d0 AND yr.d1
            UNION ALL
            SELECT c.id::text, c.currency::text, c.amount, c.incurred_on
              FROM crm.expense_claim c, me, yr
             WHERE c.erp_contact_id = me.erp_contact_id AND c.state = ANY ($4::text[])
               AND c.incurred_on BETWEEN yr.d0 AND yr.d1
               AND NOT EXISTS (SELECT 1 FROM crm.marketing_request x WHERE x.expense_claim_id = c.id))
     SELECT s.id, (SELECT y FROM yr) AS year, s.ccy AS currency, s.amount::numeric(14,2)::text AS amount,
            (s.amount * fx.rate)::numeric(14,2)::text AS value,
            fx.rate::text AS rate, fx.rate_on::text AS rate_on, fx.source AS rate_source, fx.via AS rate_via, fx.legs AS rate_legs,
            -- The total exactly as the check always summed it: unrounded values, rounded once.
            (sum(s.amount * fx.rate) OVER ())::numeric(14,2)::text AS total
       FROM src s
       LEFT JOIN LATERAL crm.fx_quote(s.ccy, $2, s.on_date) fx ON true`,
    [requestId, policy.reportingCurrency, COMMITTED_STATES, REPORTABLE_CLAIM_STATES],
  );
  const year =
    rows[0]?.year ??
    (await tx.query<{ y: number }>("SELECT extract(year FROM planned_on)::int AS y FROM crm.marketing_request WHERE id = $1", [requestId]))
      .rows[0]?.y;
  if (year === undefined) throw notFound(`no marketing request ${requestId}`);
  const unconvertible = [...new Set(rows.filter((r) => r.value === null).map((r) => r.currency))].sort();
  const summed = rows[0]?.total ?? "0.00";
  const total = unconvertible.length > 0 ? null : summed;
  return {
    year,
    cap: policy.hcpAnnualCap,
    currency: policy.reportingCurrency,
    total,
    over: total !== null && toCents(total) > toCents(policy.hcpAnnualCap),
    unconvertible,
    lines: rows.length,
    includesThisRequest: rows.some((r) => r.id === requestId),
    triangulated: triangulatedShare(
      rows.map((r) => ({
        currency: r.currency,
        amount: r.amount,
        converted: r.value,
        rateSource: r.rate_source,
        rate: r.rate,
        rateOn: r.rate_on,
        via: r.rate_via,
        legs: r.rate_legs,
      })),
    ),
  };
}

const toCents = (v: string): bigint => {
  const neg = v.startsWith("-");
  const [w = "0", f = ""] = (neg ? v.slice(1) : v).split(".");
  const c = BigInt(w) * 100n + BigInt((f + "00").slice(0, 2));
  return neg ? -c : c;
};

/**
 * Tells whoever can decide the request's pending step that it is waiting for them.
 *
 * Who that is reads the absence calendar (0250, docs/ADR-0025): `notifyPendingMarketingApprovals`
 * asks `crm.marketing_request_deciders`, the same answer `decideRequest` enforces, so the people
 * told and the people allowed cannot drift. A request nobody can decide is not an error at filing:
 * it waits, and the admin screen shows the approver list is empty.
 */
async function tellApprovers(tx: PoolClient, r: MarketingRequest): Promise<number> {
  if (r.pendingStep === null) return 0;
  const tenantId = (await tx.query<{ t: string }>("SELECT tenant_id::text AS t FROM crm.marketing_request WHERE id = $1", [r.id]))
    .rows[0]!.t;
  return (await notifyPendingMarketingApprovals(tx, tenantId, { onlyRequestId: r.id })).told;
}

async function tellRequester(tx: PoolClient, r: MarketingRequest, event: "approved" | "refused"): Promise<void> {
  const tenantId = (await tx.query<{ t: string }>("SELECT tenant_id::text AS t FROM crm.marketing_request WHERE id = $1", [r.id]))
    .rows[0]!.t;
  await raiseNotification(tx, tenantId, {
    recipientRepProfileId: r.repProfileId,
    kind: "marketing_request_decided",
    severity: event === "refused" ? "warning" : "info",
    text: noticeText(
      "marketing_request_decided",
      event === "approved"
        ? { event, hcpName: r.hcpName, estimatedCost: r.estimatedCost, currency: r.currency }
        : {
            event,
            hcpName: r.hcpName,
            step: r.refusal?.step === "manager" || r.refusal?.step === "marketing" ? r.refusal.step : null,
            reason: r.refusal?.reason ?? "",
          },
    ),
    dedupKey: `marketing_request:${r.id}:${event}`,
    payload: { marketingRequestId: r.id, state: r.state },
  });
}

/**
 * Decides the pending step. The step decides who may: the manager step needs someone who
 * supervises the requester today, the marketing step a marketing approver. Never the requester, and
 * the marketing step never by whoever signed the manager step — said here with a sentence, and held
 * by the CHECKs in 0146 whatever writes.
 *
 * The final approval re-checks the budgets and the doctor's cap, because a budget can have been cut
 * or filled since the request was filed.
 */
export async function decideRequest(
  tx: PoolClient,
  p: Principal,
  id: string,
  input: { readonly decision: "approve" | "refuse"; readonly note?: string | undefined; readonly reason?: string | undefined },
): Promise<MarketingRequest> {
  const r = await loadRequest(tx, id, true);
  if (r === null) throw notFound(`no marketing request ${id}`);
  const step = r.pendingStep;
  if (step === null) {
    throw new ApiError("invalid_transition", `marketing request ${id} is ${r.state} and waits for no approval`);
  }
  if (r.repProfileId === p.repProfileId) {
    throw forbidden("a marketing request may not be approved or refused by the rep who filed it");
  }
  // Who may decide now reads the absence calendar (0250): an approver away while somebody else can
  // decide is passed over, and their marketing delegate decides in their place.
  const deciders = await decidersOf(tx, id);
  const me = deciders.find((d) => d.repProfileId === p.repProfileId);
  if (me === undefined) {
    if (step === "marketing" && (r.manager?.by === p.repProfileId || r.manager?.for === p.repProfileId)) {
      throw forbidden("the marketing step may not be signed by whoever signed the manager step — that would be one signature twice");
    }
    const standing =
      step === "manager" ? await canSupervise(tx, p.repProfileId, r.repProfileId) : await isMarketingApprover(tx, p.repProfileId);
    if (standing) {
      const { rows: away } = await tx.query<{ until: string | null }>(
        // 0280: read in the zone the absence was recorded in — the absent person's own.
        `SELECT crm.absence_until($1, now()) AS until`,
        [p.repProfileId],
      );
      const until = away[0]?.until ?? null;
      throw forbidden(
        `you are recorded as away${until === null ? "" : ` until ${until}`} and somebody else can decide request ${id}; ` +
          "cancel or shorten the absence to decide it yourself",
      );
    }
    // Not 404: the caller may well be a marketing approver who can read it and is simply early.
    throw forbidden(
      step === "manager"
        ? `request ${id} is waiting for the requester's manager, and you do not supervise ${r.repName}`
        : `request ${id} is waiting for a marketing approver, and you are not one`,
    );
  }
  const decidedFor = me.standing === "delegate" ? me.onBehalfOf : null;

  if (input.decision === "refuse") {
    const reason = (input.reason ?? "").trim();
    if (reason.length < 10) throw validationFailed("a refusal needs a reason of at least 10 characters", { reason: "too short" });
    await db(() =>
      tx.query(
        `UPDATE crm.marketing_request
            SET state = 'refused', refused_by = $2, refused_at = now(), refused_step = $3, refusal_reason = $4,
                refused_for = $5
          WHERE id = $1`,
        [id, p.repProfileId, step, reason, decidedFor],
      ),
    );
    const out = (await loadRequest(tx, id))!;
    await tellRequester(tx, out, "refused");
    return out;
  }

  const note = input.note === undefined || input.note.trim() === "" ? null : input.note.trim();
  const last = r.requiredSteps.filter((s) => s !== step).every((s) => (s === "manager" ? r.manager !== null : r.marketing !== null));
  await db(() =>
    tx.query(
      step === "manager"
        ? `UPDATE crm.marketing_request
              SET manager_decided_by = $2, manager_decided_at = now(), manager_note = $3,
                  manager_decided_for = $5,
                  state = CASE WHEN $4::boolean THEN 'approved' ELSE state END
            WHERE id = $1`
        : `UPDATE crm.marketing_request
              SET marketing_decided_by = $2, marketing_decided_at = now(), marketing_note = $3,
                  marketing_decided_for = $5,
                  state = CASE WHEN $4::boolean THEN 'approved' ELSE state END
            WHERE id = $1`,
      [id, p.repProfileId, note, last, decidedFor],
    ),
  );
  if (last) {
    await checkBudgets(tx, id, { requireOne: false });
    await checkHcpCap(tx, id);
  }
  const out = (await loadRequest(tx, id))!;
  if (last) await tellRequester(tx, out, "approved");
  else await tellApprovers(tx, out);
  return out;
}

export async function cancelRequest(tx: PoolClient, p: Principal, id: string, reason: string): Promise<MarketingRequest> {
  const r = await loadRequest(tx, id, true);
  if (r === null || r.repProfileId !== p.repProfileId) {
    if (r !== null && (await canSupervise(tx, p.repProfileId, r.repProfileId))) {
      throw forbidden("only the rep who filed a marketing request cancels it; a manager refuses it instead");
    }
    throw notFound(`no marketing request ${id}`);
  }
  await db(() =>
    tx.query(
      "UPDATE crm.marketing_request SET state = 'cancelled', cancelled_at = now(), cancellation_reason = $2 WHERE id = $1",
      [id, reason.trim()],
    ),
  );
  return (await loadRequest(tx, id))!;
}

export interface ActualInput {
  readonly actualCost?: string | undefined;
  readonly currency?: string | undefined;
  readonly actualOn?: string | undefined;
  readonly expenseClaimId?: string | undefined;
  readonly reference?: string | undefined;
}

/**
 * Records what an approved request actually cost, which completes it.
 *
 * By the requester, or by a marketing approver or administrator (an invoice paid by head office
 * arrives there, not on the rep's phone). Naming an expense claim takes the amount, currency and
 * date from the claim (0146's trigger) — the receipt is the claim's.
 */
export async function recordActual(tx: PoolClient, p: Principal, id: string, input: ActualInput): Promise<MarketingRequest> {
  const r = await loadRequest(tx, id, true);
  if (r === null) throw notFound(`no marketing request ${id}`);
  const mayRecord =
    r.repProfileId === p.repProfileId || p.roles.includes("administrator") || (await isMarketingApprover(tx, p.repProfileId));
  if (!mayRecord) {
    if (await canSupervise(tx, p.repProfileId, r.repProfileId)) {
      throw forbidden("the actual cost is recorded by the requester, a marketing approver or an administrator");
    }
    throw notFound(`no marketing request ${id}`);
  }
  if (r.state !== "approved") {
    throw new ApiError("invalid_transition", `marketing request ${id} is ${r.state}; an actual cost is recorded on an approved request`);
  }
  const claim = input.expenseClaimId ?? null;
  if (claim === null && (input.actualCost === undefined || input.currency === undefined || input.actualOn === undefined)) {
    throw validationFailed("an actual cost needs an amount, a currency and a date, or an expense claim that paid it", {
      actualCost: "required without expenseClaimId",
    });
  }
  await db(() =>
    tx.query(
      `UPDATE crm.marketing_request
          SET state = 'completed',
              actual_cost = COALESCE($2::numeric, 0), actual_currency = COALESCE($3, currency),
              actual_on = COALESCE($4::date, CURRENT_DATE),
              actual_recorded_by = $5, actual_recorded_at = now(),
              expense_claim_id = $6, actual_reference = $7
        WHERE id = $1`,
      [id, input.actualCost ?? null, input.currency ?? null, input.actualOn ?? null, p.repProfileId, claim, input.reference?.trim() || null],
    ),
  );
  return (await loadRequest(tx, id))!;
}

/** The caller's own requests, newest first. */
export async function listMyRequests(
  tx: PoolClient,
  p: Principal,
  opts: { readonly states?: readonly RequestState[]; readonly limit?: number } = {},
): Promise<readonly MarketingRequest[]> {
  const { rows } = await tx.query<RequestRow>(
    `${REQUEST_SELECT}
      WHERE r.rep_profile_id = $1 AND ($2::text[] IS NULL OR r.state = ANY ($2::text[]))
      ORDER BY r.created_at DESC LIMIT $3`,
    [p.repProfileId, opts.states ?? null, Math.max(1, Math.min(opts.limit ?? 100, 500))],
  );
  return rows.map(toRequest);
}

/**
 * The approval queue: every request whose pending step the caller may decide now, by
 * `crm.marketing_step_deciders` (0250, 0310) — a supervisor's manager steps and a marketing approver's
 * marketing steps, minus those they are away for while somebody else can decide, plus those an
 * absent approver passed to them as marketing delegate. Never the caller's own requests. Oldest
 * planned date first: an approval needed for next week's congress comes first.
 *
 * Each row says how the caller stands: `queueStanding` is `delegate` (with `queueOnBehalfOfName`)
 * when they decide for somebody away, and `queueAway` is true when they are away themself and
 * only asked because everybody else is too.
 */
export async function approvalQueue(tx: PoolClient, p: Principal): Promise<readonly QueuedRequest[]> {
  // The deciders are asked once per distinct step (who filed it, which step, who signed the manager
  // step or for whom), not once per request (0310, docs/ADR-0031): the answer depends on nothing
  // else, and a queue of thousands of requests from fifty people asks it a few hundred times. Each
  // question is materialized before the join, so the planner cannot fold it back into a per-request
  // evaluation. NULL signers are compared through a sentinel so the join can hash.
  const { rows } = await tx.query<RequestRow & { q_standing: string; q_on_behalf_name: string | null; q_away: boolean }>(
    `WITH keys AS MATERIALIZED (
       SELECT DISTINCT r.rep_profile_id, r.pending_step, r.manager_decided_by, r.manager_decided_for
         FROM crm.marketing_request r
        WHERE r.pending_step IS NOT NULL AND r.rep_profile_id <> $1
     ),
     mine AS MATERIALIZED (
       SELECT k.rep_profile_id, k.pending_step,
              coalesce(k.manager_decided_by, '${NO_ONE}'::uuid) AS mby,
              coalesce(k.manager_decided_for, '${NO_ONE}'::uuid) AS mfor,
              q.q_standing, q.q_on_behalf_name, q.q_away
         FROM keys k
         CROSS JOIN LATERAL (
           SELECT d.standing AS q_standing, ob.display_name AS q_on_behalf_name, d.away AS q_away
             FROM crm.marketing_step_deciders(k.rep_profile_id, k.pending_step, k.manager_decided_by, k.manager_decided_for, now()) d
             LEFT JOIN crm.rep_profile ob ON ob.id = d.on_behalf_of
            WHERE d.rep_profile_id = $1
            LIMIT 1
         ) q
     )
     SELECT x.*, m.q_standing, m.q_on_behalf_name, m.q_away
       FROM (${REQUEST_SELECT} WHERE r.pending_step IS NOT NULL AND r.rep_profile_id <> $1) x
       JOIN mine m ON m.rep_profile_id = x.rep_profile_id AND m.pending_step = x.pending_step
                  AND m.mby = coalesce(x.manager_decided_by, '${NO_ONE}'::uuid)
                  AND m.mfor = coalesce(x.manager_decided_for, '${NO_ONE}'::uuid)
      ORDER BY x.planned_on, x.created_at, x.id
      LIMIT 500`,
    [p.repProfileId],
  );
  return rows.map((row) => ({
    ...toRequest(row),
    queueStanding: row.q_standing as Decider["standing"],
    queueOnBehalfOfName: row.q_on_behalf_name,
    queueAway: row.q_away,
  }));
}

/** Stands for "nobody signed" in the queue's join, so a NULL signer compares equal to itself. Never a rep's id. */
const NO_ONE = "00000000-0000-0000-0000-000000000000";

/** A request in the caller's approval queue, with how they stand on it (0250). */
export interface QueuedRequest extends MarketingRequest {
  readonly queueStanding: "supervisor" | "marketing_approver" | "delegate";
  readonly queueOnBehalfOfName: string | null;
  readonly queueAway: boolean;
}

/** Requests about one doctor the caller may read, for the doctor's page. */
export async function requestsForHcp(
  tx: PoolClient,
  reps: readonly string[] | null,
  contactId: string,
): Promise<readonly MarketingRequest[]> {
  const { rows } = await tx.query<RequestRow>(
    `${REQUEST_SELECT}
      WHERE r.erp_contact_id = $1 AND ($2::uuid[] IS NULL OR r.rep_profile_id = ANY ($2::uuid[]))
      ORDER BY r.planned_on DESC, r.created_at DESC LIMIT 200`,
    [contactId, reps],
  );
  return rows.map(toRequest);
}

// ---------------------------------------------------------------------------------------------
// Adoption stages (0147)
// ---------------------------------------------------------------------------------------------

export interface AdoptionStage {
  readonly code: string;
  readonly sortOrder: number;
  readonly nameEn: string;
  readonly nameAr: string;
  readonly converted: boolean;
  readonly lost: boolean;
}

export async function listStages(tx: PoolClient): Promise<{ readonly custom: boolean; readonly stages: readonly AdoptionStage[] }> {
  const { rows } = await tx.query<{
    code: string;
    sort_order: number;
    name_en: string;
    name_ar: string;
    converted: boolean;
    lost: boolean;
    custom: boolean;
  }>("SELECT * FROM crm.adoption_stages()");
  return {
    custom: rows[0]?.custom ?? false,
    stages: rows.map((r) => ({
      code: r.code,
      sortOrder: r.sort_order,
      nameEn: r.name_en,
      nameAr: r.name_ar,
      converted: r.converted,
      lost: r.lost,
    })),
  };
}

/**
 * Replaces the tenant's stage list: the given stages are written as active, every other code the
 * tenant ever had is retired (never deleted — events name it). The database's deferred check holds
 * the list to exactly one converted stage at commit.
 */
export async function replaceStages(tx: PoolClient, tenantId: string, stages: readonly AdoptionStage[]): Promise<void> {
  const codes = stages.map((st) => st.code);
  if (new Set(codes).size !== codes.length) throw validationFailed("a stage code appears twice", { stages: "duplicate code" });
  await db(async () => {
    await tx.query(
      "UPDATE crm.adoption_stage SET active = false, updated_at = now() WHERE active AND NOT (code = ANY ($1::text[]))",
      [codes],
    );
    for (const st of stages) {
      await tx.query(
        `INSERT INTO crm.adoption_stage (tenant_id, code, sort_order, name_en, name_ar, converted, lost, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, true)
         ON CONFLICT (tenant_id, code) DO UPDATE
            SET sort_order = EXCLUDED.sort_order, name_en = EXCLUDED.name_en, name_ar = EXCLUDED.name_ar,
                converted = EXCLUDED.converted, lost = EXCLUDED.lost, active = true, updated_at = now()
          WHERE (crm.adoption_stage.sort_order, crm.adoption_stage.name_en, crm.adoption_stage.name_ar,
                 crm.adoption_stage.converted, crm.adoption_stage.lost, crm.adoption_stage.active)
                IS DISTINCT FROM
                (EXCLUDED.sort_order, EXCLUDED.name_en, EXCLUDED.name_ar, EXCLUDED.converted, EXCLUDED.lost, true)`,
        [tenantId, st.code, st.sortOrder, st.nameEn.trim(), st.nameAr.trim(), st.converted, st.lost],
      );
    }
    // The deferred check fires at commit; ask for it now so its refusal belongs to this request.
    await tx.query("SET CONSTRAINTS crm.adoption_stage_one_converted IMMEDIATE");
  });
}

export interface StageEvent {
  readonly id: string;
  readonly erpAccountId: string;
  readonly erpContactId: string;
  readonly hcpName: string;
  readonly erpItemId: string;
  readonly productName: string | null;
  readonly stageCode: string;
  readonly converted: boolean;
  readonly lost: boolean;
  readonly effectiveOn: string;
  readonly reason: string;
  readonly setBy: string;
  readonly setByName: string;
  readonly recordedAt: string;
}

const EVENT_SELECT = `
  SELECT e.id, e.erp_account_id::text, e.erp_contact_id::text, e.hcp_name, e.erp_item_id::text,
         ps.name AS product_name, e.stage_code, e.converted, e.lost, e.effective_on::text, e.reason,
         e.set_by, rp.display_name AS set_by_name, e.recorded_at
    FROM crm.hcp_adoption_event e
    JOIN crm.rep_profile rp ON rp.tenant_id = e.tenant_id AND rp.id = e.set_by
    LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = e.tenant_id AND ps.erp_item_id = e.erp_item_id`;

function toEvent(r: Record<string, unknown>): StageEvent {
  return {
    id: String(r["id"]),
    erpAccountId: String(r["erp_account_id"]),
    erpContactId: String(r["erp_contact_id"]),
    hcpName: String(r["hcp_name"]),
    erpItemId: String(r["erp_item_id"]),
    productName: s(r["product_name"]),
    stageCode: String(r["stage_code"]),
    converted: r["converted"] === true,
    lost: r["lost"] === true,
    effectiveOn: String(r["effective_on"]),
    reason: String(r["reason"]),
    setBy: String(r["set_by"]),
    setByName: String(r["set_by_name"]),
    recordedAt: iso(r["recorded_at"]),
  };
}

export interface StageInput {
  readonly erpAccountId: string;
  readonly erpContactId: string;
  readonly hcpName: string;
  readonly erpItemId: string;
  readonly stageCode: string;
  readonly effectiveOn: string;
  readonly reason: string;
}

export async function recordStage(tx: PoolClient, p: Principal, input: StageInput): Promise<StageEvent> {
  const { rows: item } = await tx.query("SELECT 1 FROM crm.product_snapshot WHERE erp_item_id = $1", [input.erpItemId]);
  if (item.length === 0) throw validationFailed(`no product ${input.erpItemId} in the ERP mirror`, { erpItemId: "unknown product" });
  const { rows } = await db(() =>
    tx.query<{ id: string }>(
      `INSERT INTO crm.hcp_adoption_event
         (tenant_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, stage_code, effective_on, reason, set_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [
        p.tenantId,
        input.erpAccountId,
        input.erpContactId,
        input.hcpName.trim(),
        input.erpItemId,
        input.stageCode,
        input.effectiveOn,
        input.reason.trim(),
        p.repProfileId,
      ],
    ),
  );
  const { rows: out } = await tx.query<Record<string, unknown>>(`${EVENT_SELECT} WHERE e.id = $1`, [rows[0]!.id]);
  return toEvent(out[0]!);
}

/**
 * A doctor's adoption history, every product, oldest first, as far as the caller may read it.
 *
 * Readable when the caller covers one of the accounts the history was recorded at today, recorded
 * it, supervises whoever did, or reads the whole tenant.
 */
export async function hcpHistory(
  tx: PoolClient,
  p: Principal,
  contactId: string,
  tenantScope: boolean,
): Promise<readonly StageEvent[]> {
  const { rows } = await tx.query<Record<string, unknown>>(
    `${EVENT_SELECT}
      WHERE e.erp_contact_id = $1
        AND ($3::boolean
             OR crm.rep_can_supervise($2, e.set_by)
             OR crm.rep_can_see_account($2, e.erp_account_id::text, CURRENT_DATE))
      ORDER BY e.erp_item_id, e.effective_on, e.recorded_at, e.id`,
    [contactId, p.repProfileId, tenantScope],
  );
  return rows.map(toEvent);
}

/** The current stage per product: the last event of each history. */
export function currentStages(history: readonly StageEvent[]): readonly StageEvent[] {
  const latest = new Map<string, StageEvent>();
  for (const e of history) latest.set(e.erpItemId, e);
  return [...latest.values()];
}

/** Stages recorded by the reps in scope over a window, newest first — the team's adoption feed. */
export async function teamStageEvents(
  tx: PoolClient,
  reps: readonly string[] | null,
  window: { readonly from: string; readonly to: string },
): Promise<readonly StageEvent[]> {
  const { rows } = await tx.query<Record<string, unknown>>(
    `${EVENT_SELECT}
      WHERE ($1::uuid[] IS NULL OR e.set_by = ANY ($1::uuid[]))
        AND e.effective_on BETWEEN $2::date AND $3::date
      ORDER BY e.effective_on DESC, e.recorded_at DESC LIMIT 500`,
    [reps, window.from, window.to],
  );
  return rows.map(toEvent);
}
