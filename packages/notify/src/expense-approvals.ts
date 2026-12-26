import type { PoolClient } from "pg";

import { noticeText } from "./notice-text.js";
import { raiseNotification } from "./raise.js";

/**
 * Telling whoever may decide a submitted expense claim that it waits for them (0280, docs/ADR-0028).
 *
 * WHO comes from `crm.expense_claimant_deciders` (0300; the per-claim `crm.expense_claim_deciders`
 * is a wrapper over it), which reads the absence calendar by the rule the
 * other kinds use: a supervisor away while somebody else can decide is not asked; their expense
 * delegate is, in their place; when everybody is away they are all asked, marked away. The approve
 * and reject routes enforce the same answer, so the people told and the people allowed cannot drift.
 *
 * Asked when a claim is submitted, when an absence is recorded or cancelled, and by the scheduler on
 * every `notify_approvals` pass, because an absence can begin at 13:00. The dedup key names the
 * claim (and, for a delegate, whom they stand in for), so nobody is told twice for one reason.
 *
 * The binding approval of a claim still happens in the ERP (ADR-0003); this is the CRM's own
 * first-line approval, which is what a supervisor does on `POST /v1/expenses/:id/approve`.
 */

export interface ExpenseApprovalSweep {
  /** Claims waiting for a decision. */
  readonly pending: number;
  /** Notices raised by this pass. */
  readonly told: number;
  /** Claims whose every possible decider is away (they are still asked). */
  readonly allAway: number;
}

interface Row {
  readonly claim_id: string;
  readonly rep_name: string;
  readonly amount: string;
  readonly currency: string;
  readonly category: string;
  readonly incurred_on: string;
  readonly recipient: string;
  readonly standing: "supervisor" | "delegate";
  readonly on_behalf_of: string | null;
  readonly on_behalf_of_name: string | null;
  readonly away: boolean;
}

// The deciders depend on the claimant and the moment only, so the function is asked by claimant: the
// planner then evaluates it once per claimant rather than once per claim (docs/ADR-0030 §4).
const SQL = `
  SELECT c.id::text AS claim_id, rp.display_name AS rep_name, c.amount::text AS amount, c.currency::text AS currency,
         c.crm_category AS category, c.incurred_on::text AS incurred_on,
         d.rep_profile_id::text AS recipient, d.standing, d.on_behalf_of::text AS on_behalf_of,
         ob.display_name AS on_behalf_of_name, d.away
    FROM crm.expense_claim c
    JOIN crm.rep_profile rp ON rp.id = c.rep_profile_id
    CROSS JOIN LATERAL crm.expense_claimant_deciders(c.rep_profile_id, $3::timestamptz) d
    LEFT JOIN crm.rep_profile ob ON ob.id = d.on_behalf_of
   WHERE c.tenant_id = $1 AND c.state = 'submitted'
     AND ($2::uuid IS NULL OR c.id = $2::uuid)
   ORDER BY c.submitted_at, c.id, d.rep_profile_id
   LIMIT 5000`;

export async function notifyPendingExpenseApprovals(
  tx: PoolClient,
  tenantId: string,
  opts: { readonly onlyClaimId?: string; readonly asOf?: Date } = {},
): Promise<ExpenseApprovalSweep> {
  const { rows: pending } = await tx.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM crm.expense_claim
      WHERE tenant_id = $1 AND state = 'submitted' AND ($2::uuid IS NULL OR id = $2::uuid)`,
    [tenantId, opts.onlyClaimId ?? null],
  );
  const waiting = Number(pending[0]?.n ?? 0);
  // An empty queue skips the decider query, as the marketing sweep does.
  if (waiting === 0) return { pending: 0, told: 0, allAway: 0 };
  const { rows } = await tx.query<Row>(SQL, [tenantId, opts.onlyClaimId ?? null, opts.asOf ?? new Date()]);
  let told = 0;
  for (const n of rows) {
    const result = await raiseNotification(tx, tenantId, {
      recipientRepProfileId: n.recipient,
      kind: "expense_claim_awaiting_decision",
      severity: "info",
      text: noticeText("expense_claim_awaiting_decision", {
        standing: n.standing === "delegate" ? "delegate" : n.away ? "away" : "decider",
        repName: n.rep_name,
        amount: n.amount,
        currency: n.currency,
        category: n.category,
        incurredOn: n.incurred_on,
        onBehalfOf: n.on_behalf_of_name,
      }),
      dedupKey:
        n.standing === "delegate" && n.on_behalf_of !== null
          ? `expense_claim:${n.claim_id}:for:${n.on_behalf_of}`
          : `expense_claim:${n.claim_id}`,
      payload: { expenseClaimId: n.claim_id, standing: n.standing },
    });
    if (result.created) told += 1;
  }
  const ids = new Set(rows.map((r) => r.claim_id));
  const allAway = [...ids].filter((id) => rows.filter((r) => r.claim_id === id).every((r) => r.away)).length;
  return { pending: waiting, told, allAway };
}
