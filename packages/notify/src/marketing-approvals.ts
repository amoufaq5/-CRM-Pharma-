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
  /**
   * Notices raised to administrators because every decider of a step is away (0280,
   * docs/ADR-0028): once per episode, so zero on most passes.
   */
  readonly adminsTold: number;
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
  readonly on_behalf_of: string | null;
  readonly away: boolean;
  readonly requester: string;
  /** When the decider's absence ends (ISO), and the same as they read it, in its own zone. */
  readonly back_at: string | null;
  readonly back_until: string | null;
}

const SQL = `
  SELECT r.id::text AS request_id, r.pending_step AS step, rp.display_name AS rep_name,
         r.estimated_cost::text AS estimated_cost, r.currency::text AS currency, r.request_type,
         r.hcp_name, r.planned_on::text AS planned_on,
         d.rep_profile_id::text AS recipient, d.standing, ob.display_name AS on_behalf_of_name,
         d.on_behalf_of::text AS on_behalf_of, d.away, r.rep_profile_id::text AS requester,
         CASE WHEN d.away THEN crm.absence_ends_at(d.rep_profile_id, $3::timestamptz)::text END AS back_at,
         CASE WHEN d.away THEN crm.absence_until(d.rep_profile_id, $3::timestamptz) END AS back_until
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
  // An empty queue skips the decider query, whose planning is most of a tick's cost for it. An
  // episode left open by a step since decided is still closed.
  if (waiting === 0) {
    await closeEpisodes(tx, tenantId, opts.onlyRequestId ?? null, []);
    return { pending: 0, told: 0, allAway: 0, adminsTold: 0 };
  }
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
  const adminsTold = await tellAdministrators(tx, tenantId, rows, allAwayIds);
  await closeEpisodes(
    tx,
    tenantId,
    opts.onlyRequestId ?? null,
    allAwayIds.map((id) => `${id}:${rows.find((r) => r.request_id === id)!.step}`),
  );
  return { pending: waiting, told, allAway: allAwayIds.length, adminsTold };
}

/**
 * EVERYBODY WHO COULD DECIDE IS AWAY (0280, docs/ADR-0028). The away deciders are asked anyway,
 * above; the administrators are told too, because they are the ones who can name another marketing
 * approver. Once per EPISODE: a spell that starts when a pass finds every decider of the step away
 * and ends when a pass finds somebody present again, or the step decided. The notice's key names
 * the episode, so the same spell is told once and a later one is told again.
 */
async function tellAdministrators(
  tx: PoolClient,
  tenantId: string,
  rows: readonly Row[],
  allAwayIds: readonly string[],
): Promise<number> {
  let told = 0;
  for (const id of allAwayIds) {
    const deciders = rows.filter((r) => r.request_id === id);
    const first = deciders[0]!;
    await tx.query(
      `INSERT INTO crm.marketing_all_away_episode (tenant_id, marketing_request_id, step)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, marketing_request_id, step) WHERE ended_at IS NULL DO NOTHING`,
      [tenantId, id, first.step],
    );
    const { rows: episode } = await tx.query<{ id: string }>(
      `SELECT id::text AS id FROM crm.marketing_all_away_episode
        WHERE tenant_id = $1 AND marketing_request_id = $2 AND step = $3 AND ended_at IS NULL`,
      [tenantId, id, first.step],
    );
    const episodeId = episode[0]!.id;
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

/**
 * Ends every open episode in scope whose request and step is no longer all-away: somebody can decide
 * it now, or the step was decided, refused or cancelled. `stillAway` holds `requestId:step` pairs.
 */
async function closeEpisodes(
  tx: PoolClient,
  tenantId: string,
  onlyRequestId: string | null,
  stillAway: readonly string[],
): Promise<void> {
  await tx.query(
    `UPDATE crm.marketing_all_away_episode e
        SET ended_at = GREATEST(clock_timestamp(), e.started_at)
      WHERE e.tenant_id = $1 AND e.ended_at IS NULL
        AND ($2::uuid IS NULL OR e.marketing_request_id = $2::uuid)
        AND NOT ((e.marketing_request_id::text || ':' || e.step) = ANY ($3::text[]))`,
    [tenantId, onlyRequestId, [...stillAway]],
  );
}
