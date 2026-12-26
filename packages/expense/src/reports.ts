import type { PoolClient } from "pg";

import { InvalidDateError } from "./errors.js";
import type { ExpenseClaimState } from "./states.js";
import { CLAIM_COLUMNS, type ExpenseClaim } from "./store.js";

/**
 * Two reads over many claims: a manager's queue, and spend per healthcare professional.
 *
 * Both take a `PoolClient` inside `withTenantContext`, like the rest of the CRM's stores.
 */

// ---------------------------------------------------------------------------
// The team's claims
// ---------------------------------------------------------------------------

export interface TeamClaim extends ExpenseClaim {
  readonly rep_display_name: string;
}

/**
 * The claims of every rep the caller supervises, excluding their own.
 *
 * Scoped INSIDE the SQL by `crm.managed_rep_ids` (0019), as `teamPlans` is — not by filtering
 * afterwards on ids the route supplied, which is one `AND` away from a peer's claims. RLS does not
 * help here: a manager and a peer's rep are in the same tenant.
 *
 * Oldest spend first within a state, because a claim against a month about to close should be
 * decided before one from yesterday.
 */
export async function listTeamClaims(
  tx: PoolClient,
  tenantId: string,
  managerRepProfileId: string,
  options: { readonly states?: readonly ExpenseClaimState[]; readonly limit?: number } = {},
): Promise<readonly TeamClaim[]> {
  const columns = CLAIM_COLUMNS.split(", ")
    .map((c) => `c.${c}`)
    .join(", ");
  const { rows } = await tx.query<TeamClaim>(
    `SELECT ${columns}, r.display_name AS rep_display_name
       FROM crm.expense_claim c
       JOIN crm.managed_rep_ids($2, CURRENT_DATE) m ON m.rep_profile_id = c.rep_profile_id
       JOIN crm.rep_profile r ON r.tenant_id = c.tenant_id AND r.id = c.rep_profile_id
      WHERE c.tenant_id = $1
        AND ($3::text[] IS NULL OR c.state = ANY($3::text[]))
      ORDER BY c.incurred_on, c.created_at
      LIMIT $4`,
    [tenantId, managerRepProfileId, options.states ?? null, Math.max(1, Math.min(options.limit ?? 200, 500))],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// The claims waiting for THIS person's decision (0280, docs/ADR-0028)
// ---------------------------------------------------------------------------

/** How the caller stands on a claim they may decide now (`crm.expense_claimant_deciders`). */
export interface DecisionQueueClaim extends TeamClaim {
  /** `supervisor` in their own right, or `delegate` for an absent supervisor. */
  readonly queue_standing: "supervisor" | "delegate";
  readonly queue_on_behalf_of: string | null;
  readonly queue_on_behalf_of_name: string | null;
  /** True when the caller is away too and is asked only because everybody else who could decide is. */
  readonly queue_away: boolean;
}

/**
 * The submitted claims the caller may approve or reject right now, absence applied: the ones they
 * supervise and nobody has passed elsewhere, and the ones an absent supervisor's expense delegate
 * (themself) now decides. The same function the approve route enforces, so the queue and the
 * refusal cannot disagree.
 *
 * Narrowed before the decider function is asked to the claims the caller supervises or could be a
 * delegate for — an absence current now naming them — so a company with many claims waiting asks
 * the function for this person's candidates only.
 *
 * Asked per CLAIMANT, not per claim (0300, docs/ADR-0030): who decides a claim depends on the
 * claimant and the moment only, so `crm.expense_claimant_deciders(claimant, now())` is the same
 * answer for every claim one rep has waiting, and the planner computes it once per claimant
 * (a Memoize node) instead of once per claim. Measured on 2,000 and 20,000 submitted claims from
 * 50 reps: about 1.9 s and 5 s per call before, 18 ms and 37 ms after (ADR-0030 §4).
 */
export async function listDecisionQueue(
  tx: PoolClient,
  tenantId: string,
  repProfileId: string,
  options: { readonly limit?: number } = {},
): Promise<readonly DecisionQueueClaim[]> {
  const columns = CLAIM_COLUMNS.split(", ")
    .map((c) => `c.${c}`)
    .join(", ");
  const { rows } = await tx.query<DecisionQueueClaim>(
    `SELECT ${columns}, r.display_name AS rep_display_name,
            d.standing AS queue_standing, d.on_behalf_of::text AS queue_on_behalf_of,
            ob.display_name AS queue_on_behalf_of_name, d.away AS queue_away
       FROM crm.expense_claim c
       JOIN crm.rep_profile r ON r.tenant_id = c.tenant_id AND r.id = c.rep_profile_id
       CROSS JOIN LATERAL crm.expense_claimant_deciders(c.rep_profile_id, now()) d
       LEFT JOIN crm.rep_profile ob ON ob.id = d.on_behalf_of
      WHERE c.tenant_id = $1 AND c.state = 'submitted' AND c.rep_profile_id <> $2
        AND (c.rep_profile_id IN (SELECT m.rep_profile_id FROM crm.managed_rep_ids($2, CURRENT_DATE) m)
             OR EXISTS (SELECT 1 FROM crm.rep_absence a
                         WHERE a.cancelled_at IS NULL AND a.starts_at <= now() AND a.ends_at > now()
                           AND $2 IN (a.delegate_expense_rep_profile_id, a.delegate_rep_profile_id)))
        AND d.rep_profile_id = $2
      ORDER BY c.submitted_at, c.id
      LIMIT $3`,
    [tenantId, repProfileId, Math.max(1, Math.min(options.limit ?? 200, 500))],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Spend per healthcare professional (0079)
// ---------------------------------------------------------------------------

/**
 * The states whose money a transparency report counts.
 *
 * `approved`, `posted` and `reimbursed` are spend the company has agreed to bear. `draft` and
 * `submitted` are not decided yet; `rejected` and `withdrawn` will never be paid. Reporting either
 * of those groups would put value against a doctor's name that was never transferred.
 */
export const REPORTABLE_SPEND_STATES: readonly ExpenseClaimState[] = ["approved", "posted", "reimbursed"];

/** A year and a little: a disclosure period is a calendar year, and a query wider is a mistake. */
export const HCP_SPEND_MAX_DAYS = 400;

export interface HcpSpendRow {
  readonly erp_contact_id: string;
  /** The name on the most recent claim in the period; `names` says when the claims disagreed. */
  readonly hcp_name: string;
  readonly names: readonly string[];
  readonly currency: string;
  /** Decimal strings, never numbers (README rule 4). */
  readonly total: string;
  readonly reimbursed_total: string;
  readonly claims: number;
  readonly accounts: readonly { readonly erp_account_id: string; readonly name: string | null }[];
  readonly first_incurred_on: string;
  readonly last_incurred_on: string;
}

export interface HcpSpendReport {
  readonly from: string;
  readonly to: string;
  readonly states: readonly ExpenseClaimState[];
  readonly data: readonly HcpSpendRow[];
  /**
   * Counted spend in the period that names no professional, per currency.
   *
   * Said rather than left out, because a report that lists only what it can attribute reads as
   * complete. A large figure here is a coverage problem — reps not recording who the spend was
   * for — and a compliance officer needs to see it to chase it.
   */
  readonly unattributed: readonly { readonly currency: string; readonly claims: number; readonly total: string }[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Spend per healthcare professional, per currency, for claims incurred in `[from, to]`.
 *
 * Grouped by the ERP Contact id and never by the name: two doctors can share a name, and one doctor
 * can be spelled two ways by two reps. When the claims disagree about the name, every spelling is in
 * `names` so a reader can see it.
 *
 * Per currency, because amounts in two currencies cannot be added without an exchange rate this CRM
 * does not hold — converting is the ERP's job.
 */
export async function hcpSpendReport(
  tx: PoolClient,
  tenantId: string,
  period: { readonly from: string; readonly to: string },
): Promise<HcpSpendReport> {
  for (const [field, value] of [
    ["from", period.from],
    ["to", period.to],
  ] as const) {
    if (!DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
      throw new InvalidDateError(field, value);
    }
  }
  const days = (Date.parse(`${period.to}T00:00:00Z`) - Date.parse(`${period.from}T00:00:00Z`)) / 86_400_000;
  if (days < 0) throw new InvalidDateError("to", `${period.to} (before ${period.from})`);
  if (days > HCP_SPEND_MAX_DAYS) {
    throw new InvalidDateError("to", `${period.to} (more than ${HCP_SPEND_MAX_DAYS} days after ${period.from})`);
  }

  const states = [...REPORTABLE_SPEND_STATES];
  const { rows } = await tx.query<HcpSpendRow & { claims: string }>(
    `WITH spend AS (
       SELECT c.*
         FROM crm.expense_claim c
        WHERE c.tenant_id = $1
          AND c.erp_contact_id IS NOT NULL
          AND c.state = ANY($4::text[])
          AND c.incurred_on BETWEEN $2::date AND $3::date
     )
     SELECT s.erp_contact_id::text AS erp_contact_id,
            (array_agg(s.hcp_name ORDER BY s.incurred_on DESC, s.created_at DESC))[1] AS hcp_name,
            array_agg(DISTINCT s.hcp_name ORDER BY s.hcp_name) AS names,
            s.currency::text AS currency,
            sum(s.amount)::text AS total,
            COALESCE(sum(s.amount) FILTER (WHERE s.state = 'reimbursed'), 0)::numeric(14,2)::text AS reimbursed_total,
            count(*)::text AS claims,
            (SELECT COALESCE(json_agg(json_build_object('erp_account_id', a.erp_account_id, 'name', a.name)
                                      ORDER BY a.erp_account_id), '[]'::json)
               FROM (SELECT DISTINCT s2.erp_account_id::text AS erp_account_id, snap.name
                       FROM spend s2
                       LEFT JOIN crm.account_snapshot snap
                         ON snap.tenant_id = s2.tenant_id AND snap.erp_account_id = s2.erp_account_id
                      WHERE s2.erp_contact_id = s.erp_contact_id AND s2.currency = s.currency) a) AS accounts,
            min(s.incurred_on)::text AS first_incurred_on,
            max(s.incurred_on)::text AS last_incurred_on
       FROM spend s
      GROUP BY s.erp_contact_id, s.currency
      ORDER BY sum(s.amount) DESC, s.erp_contact_id, s.currency`,
    [tenantId, period.from, period.to, states],
  );

  const { rows: unattributed } = await tx.query<{ currency: string; claims: string; total: string }>(
    `SELECT currency::text AS currency, count(*)::text AS claims, sum(amount)::text AS total
       FROM crm.expense_claim
      WHERE tenant_id = $1 AND erp_contact_id IS NULL
        AND state = ANY($4::text[])
        AND incurred_on BETWEEN $2::date AND $3::date
      GROUP BY currency
      ORDER BY currency`,
    [tenantId, period.from, period.to, states],
  );

  return {
    from: period.from,
    to: period.to,
    states,
    data: rows.map((r) => ({ ...r, claims: Number(r.claims) })),
    unattributed: unattributed.map((u) => ({ currency: u.currency, claims: Number(u.claims), total: u.total })),
  };
}
