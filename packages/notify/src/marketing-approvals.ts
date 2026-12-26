import type { PoolClient } from "pg";

import { noticeText, type MarketingRequestType } from "./notice-text.js";
import { raiseNotification } from "./raise.js";

/**
 * Telling whoever may decide a marketing request's pending step that it waits for them (0146,
 * 0250, docs/ADR-0025).
 *
 * WHO comes from `crm.marketing_step_deciders` (asked once per distinct step, 0310), which reads the absence calendar: a supervisor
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
  /**
   * Notices raised to administrators because every decider of a step is away (0280,
   * docs/ADR-0028): once per episode, so zero on most passes.
   */
  readonly adminsTold: number;
}

/** Stands for "nobody signed" in the sweep's join, so a NULL signer compares equal to itself. Never a rep's id. */
const NO_ONE = "00000000-0000-0000-0000-000000000000";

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
  readonly on_behalf_of: string | null;
  readonly away: boolean;
  readonly requester: string;
  /** When the decider's absence ends (ISO), and the same as they read it, in its own zone. */
  readonly back_at: string | null;
  readonly back_until: string | null;
}

// The deciders are asked once per distinct step — who filed it, which step, who signed the manager
// step or for whom — not once per request (0310, docs/ADR-0031), as the approval queue does.
const SQL = `
  WITH pend AS MATERIALIZED (
    SELECT r.id, r.pending_step, r.rep_profile_id, r.manager_decided_by, r.manager_decided_for, r.estimated_cost,
           r.currency, r.request_type, r.hcp_name, r.planned_on, r.created_at
      FROM crm.marketing_request r
     WHERE r.tenant_id = $1 AND r.pending_step IS NOT NULL
       AND ($2::uuid IS NULL OR r.id = $2::uuid)
  ),
  keys AS MATERIALIZED (
    SELECT DISTINCT p.rep_profile_id, p.pending_step, p.manager_decided_by, p.manager_decided_for FROM pend p
  ),
  dec AS MATERIALIZED (
    SELECT k.rep_profile_id AS requester, k.pending_step AS step,
           coalesce(k.manager_decided_by, '${NO_ONE}'::uuid) AS mby,
           coalesce(k.manager_decided_for, '${NO_ONE}'::uuid) AS mfor,
           d.rep_profile_id, d.standing, d.on_behalf_of, d.away
      FROM keys k
      CROSS JOIN LATERAL crm.marketing_step_deciders(k.rep_profile_id, k.pending_step, k.manager_decided_by,
                                                     k.manager_decided_for, $3::timestamptz) d
  )
  SELECT r.id::text AS request_id, r.pending_step AS step, rp.display_name AS rep_name,
         r.estimated_cost::text AS estimated_cost, r.currency::text AS currency, r.request_type,
         r.hcp_name, r.planned_on::text AS planned_on,
         d.rep_profile_id::text AS recipient, d.standing, ob.display_name AS on_behalf_of_name,
         d.on_behalf_of::text AS on_behalf_of, d.away, r.rep_profile_id::text AS requester,
         CASE WHEN d.away THEN crm.absence_ends_at(d.rep_profile_id, $3::timestamptz)::text END AS back_at,
         CASE WHEN d.away THEN crm.absence_until(d.rep_profile_id, $3::timestamptz) END AS back_until
    FROM pend r
    JOIN crm.rep_profile rp ON rp.id = r.rep_profile_id
    JOIN dec d ON d.requester = r.rep_profile_id AND d.step = r.pending_step
              AND d.mby = coalesce(r.manager_decided_by, '${NO_ONE}'::uuid)
              AND d.mfor = coalesce(r.manager_decided_for, '${NO_ONE}'::uuid)
    LEFT JOIN crm.rep_profile ob ON ob.id = d.on_behalf_of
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
  const at = opts.asOf ?? new Date();
  // Episodes first (0310, docs/ADR-0031): one whose return has passed ended then, and one whose step
  // is no longer all-away ends now, before this pass decides what is still all-away.
  await tx.query("SELECT crm.settle_marketing_all_away_episodes($1, $2, $3)", [tenantId, opts.onlyRequestId ?? null, at]);
  // An empty queue skips the decider query, whose planning is most of a tick's cost for it.
  if (waiting === 0) return { pending: 0, told: 0, allAway: 0, adminsTold: 0 };
  const { rows } = await tx.query<Row>(SQL, [tenantId, opts.onlyRequestId ?? null, at]);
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
      // A delegate's key names whom they stand in for (0280): told again when named in somebody's
      // place, once per absent person.
      dedupKey:
        n.standing === "delegate" && n.on_behalf_of !== null
          ? `marketing_request:${n.request_id}:${n.step}:for:${n.on_behalf_of}`
          : `marketing_request:${n.request_id}:${n.step}`,
      payload: { marketingRequestId: n.request_id, step: n.step, standing: n.standing },
    });
    if (result.created) told += 1;
  }
  const ids = new Set(rows.map((r) => r.request_id));
  const allAwayIds = [...ids].filter((id) => rows.filter((r) => r.request_id === id).every((r) => r.away));
  const adminsTold = await tellAdministrators(tx, tenantId, rows, allAwayIds, at);
  return { pending: waiting, told, allAway: allAwayIds.length, adminsTold };
}

/**
 * EVERYBODY WHO COULD DECIDE IS AWAY (0280, docs/ADR-0028). The away deciders are asked anyway,
 * above; the administrators are told too, because they are the ones who can name another marketing
 * approver. Once per EPISODE: a spell that starts when a pass finds every decider of the step away
 * and ends at the moment somebody can decide again. Since 0310 (docs/ADR-0031) that moment is the
 * database's: the episode is opened with the end the absence calendar gives it, and a write that
 * lets somebody decide (a cancelled absence, a new approver, the step decided) ends it in its own
 * transaction, so a decider who comes back and leaves again between two passes makes two episodes.
 * The notice's key names the episode, so the same spell is told once and a later one is told again.
 */
async function tellAdministrators(
  tx: PoolClient,
  tenantId: string,
  rows: readonly Row[],
  allAwayIds: readonly string[],
  at: Date,
): Promise<number> {
  let told = 0;
  for (const id of allAwayIds) {
    const deciders = rows.filter((r) => r.request_id === id);
    const first = deciders[0]!;
    // The episode covering this moment, opened if none does; its end is the moment the calendar
    // says somebody can decide again (0310, docs/ADR-0031).
    const { rows: episode } = await tx.query<{ id: string | null }>(
      "SELECT crm.open_marketing_all_away_episode($1, $2, $3, $4)::text AS id",
      [tenantId, id, first.step, at],
    );
    const episodeId = episode[0]?.id ?? null;
    if (episodeId === null) continue;
    const soonest = deciders
      .filter((d) => d.back_at !== null)
      .sort((a, b) => Date.parse(a.back_at!) - Date.parse(b.back_at!))[0];
    const { rows: admins } = await tx.query<{ id: string }>(
      `SELECT h.rep_profile_id::text AS id FROM crm.role_holders('administrator') h WHERE h.rep_profile_id <> $1::uuid`,
      [first.requester],
    );
    for (const admin of admins) {
      const result = await raiseNotification(tx, tenantId, {
        recipientRepProfileId: admin.id,
        kind: "marketing_deciders_all_away",
        severity: "warning",
        text: noticeText("marketing_deciders_all_away", {
          step: first.step,
          repName: first.rep_name,
          estimatedCost: first.estimated_cost,
          currency: first.currency,
          requestType: first.request_type,
          hcpName: first.hcp_name,
          plannedOn: first.planned_on,
          deciders: new Set(deciders.map((d) => d.recipient)).size,
          backAt: soonest?.back_until ?? null,
        }),
        dedupKey: `marketing_request:${id}:${first.step}:all_away:${episodeId}`,
        payload: { marketingRequestId: id, step: first.step, episodeId },
      });
      if (result.created) told += 1;
    }
  }
  return told;
}
