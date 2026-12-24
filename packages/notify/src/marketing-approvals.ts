import type { PoolClient } from "pg";

import { noticeText, type MarketingRequestType } from "./notice-text.js";
import { raiseNotification } from "./raise.js";

/**
 * Telling whoever may decide a marketing request's pending step that it waits for them (0146,
 * 0250, docs/ADR-0025).
 *
 * WHO comes from `crm.marketing_request_deciders`, which reads the absence calendar: a supervisor
 * or marketing approver away while somebody else can decide is not asked; their marketing delegate
 * is, in their place; and when everybody who could decide is away they are all asked, marked
 * away. Because the answer changes while a request waits — an absence starts at 13:00, ends at
 * 18:00, is recorded or cancelled — the scheduler asks again on every tick and the routes that file
 * or decide a request, or record or cancel an absence, ask at once. The dedup key names the request
 * and the step, so nobody is told twice about one step, and a newcomer (a delegate the moment an
 * absence begins) is told once.
 *
 * Here rather than in the API, beside the four-eyes sweep, for that sweep's reason: the scheduler
 * and the absence routes in `@crm/sample` have to reach it, and a function both call cannot
 * drift into two sentences about one fact.
 */

export interface MarketingApprovalSweep {
  /** Requests waiting on a step. */
  readonly pending: number;
  /** Notices raised by this pass. */
  readonly told: number;
  /** Requests whose every possible decider is away (they are still asked). */
  readonly allAway: number;
}

interface Row {
  readonly request_id: string;
  readonly step: "manager" | "marketing";
  readonly rep_name: string;
  readonly estimated_cost: string;
  readonly currency: string;
  /** One of the CHECK's six (0146), which is what the notice text names. */
  readonly request_type: MarketingRequestType;
  readonly hcp_name: string;
  readonly planned_on: string;
  readonly recipient: string;
  readonly standing: "supervisor" | "marketing_approver" | "delegate";
  readonly on_behalf_of_name: string | null;
  readonly away: boolean;
}

const SQL = `
  SELECT r.id::text AS request_id, r.pending_step AS step, rp.display_name AS rep_name,
         r.estimated_cost::text AS estimated_cost, r.currency::text AS currency, r.request_type,
         r.hcp_name, r.planned_on::text AS planned_on,
         d.rep_profile_id::text AS recipient, d.standing, ob.display_name AS on_behalf_of_name, d.away
    FROM crm.marketing_request r
    JOIN crm.rep_profile rp ON rp.id = r.rep_profile_id
    CROSS JOIN LATERAL crm.marketing_request_deciders(r.id, $3::timestamptz) d
    LEFT JOIN crm.rep_profile ob ON ob.id = d.on_behalf_of
   WHERE r.tenant_id = $1 AND r.pending_step IS NOT NULL
     AND ($2::uuid IS NULL OR r.id = $2::uuid)
   ORDER BY r.created_at, r.id, d.rep_profile_id
   LIMIT 5000`;

export async function notifyPendingMarketingApprovals(
  tx: PoolClient,
  tenantId: string,
  opts: { readonly onlyRequestId?: string; readonly asOf?: Date } = {},
): Promise<MarketingApprovalSweep> {
  const { rows: pending } = await tx.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM crm.marketing_request
      WHERE tenant_id = $1 AND pending_step IS NOT NULL AND ($2::uuid IS NULL OR id = $2::uuid)`,
    [tenantId, opts.onlyRequestId ?? null],
  );
  const waiting = Number(pending[0]?.n ?? 0);
  // An empty queue skips the decider query, whose planning is most of a tick's cost for it.
  if (waiting === 0) return { pending: 0, told: 0, allAway: 0 };
  const { rows } = await tx.query<Row>(SQL, [tenantId, opts.onlyRequestId ?? null, opts.asOf ?? new Date()]);
  let told = 0;
  for (const n of rows) {
    const result = await raiseNotification(tx, tenantId, {
      recipientRepProfileId: n.recipient,
      kind: "marketing_request_awaiting_decision",
      severity: "info",
      text: noticeText("marketing_request_awaiting_decision", {
        step: n.step,
        standing: n.standing === "delegate" ? "delegate" : n.away ? "away" : "decider",
        repName: n.rep_name,
        estimatedCost: n.estimated_cost,
        currency: n.currency,
        requestType: n.request_type,
        hcpName: n.hcp_name,
        plannedOn: n.planned_on,
        onBehalfOf: n.on_behalf_of_name,
      }),
      dedupKey: `marketing_request:${n.request_id}:${n.step}`,
      payload: { marketingRequestId: n.request_id, step: n.step, standing: n.standing },
    });
    if (result.created) told += 1;
  }
  const ids = new Set(rows.map((r) => r.request_id));
  const allAway = [...ids].filter((id) => rows.filter((r) => r.request_id === id).every((r) => r.away)).length;
  return { pending: waiting, told, allAway };
}
