import type { ErpStandingObservation, NextAgentCheck, WriteProbe } from "@crm/acl";
import { withTenantContext } from "@crm/db";
import { raiseNotification } from "@crm/notify";
import type { Pool, PoolClient } from "pg";

/**
 * The CRM's connection to the ERP for one tenant, looked after between relay drains
 * (docs/ADR-0008): the tenant's STANDING in the ERP (0093) and an agent key ROTATION (0092).
 *
 * WHY THESE TWO ARE ONE MODULE. Both are answered by presenting a key to the ERP and reading
 * what came back, both decide whether the relay may send writes for the tenant, and both must be
 * asked even when the outbox is empty — a tenant queued for deletion with nothing to send is
 * still one whose administrators need telling, and a rotation is verified before there is any
 * write to carry. The relay itself only sees the answers: it reads `crm.erp_tenant_standing`
 * before it claims anything.
 */

/** What `checkErpConnection` needs from the ERP client. `ErpClient` satisfies it. */
export interface ErpConnectionProbe {
  probeWritePath(tenantId: string): Promise<WriteProbe>;
  verifyNextAgent(tenantId: string): Promise<NextAgentCheck>;
}

export interface ErpConnectionOptions {
  readonly pool: Pool;
  readonly client: ErpConnectionProbe;
  /** Drops the credential's cached principal for a tenant whose current agent changed. */
  readonly invalidate?: (tenantId: string) => void;
  readonly now?: () => Date;
  /** How often an OPEN tenant is probed. Default 15 minutes. */
  readonly openProbeMs?: number;
  /**
   * How often a HELD tenant is probed. Default 5 minutes: a reactivated tenant's queue should be
   * released promptly, and each probe is one request that writes nothing.
   */
  readonly heldProbeMs?: number;
  /** How often a staged agent's key is re-verified. Default 10 minutes. */
  readonly verifyEveryMs?: number;
}

export interface ErpConnectionResult {
  readonly tenantId: string;
  /** Null when the tenant has no ERP principal row, or when no probe was due. */
  readonly standing: string | null;
  readonly standingChanged: boolean;
  /** Administrators told about a change of standing. */
  readonly notified: number;
  readonly rotation:
    | { readonly kind: "none" }
    | { readonly kind: "verified" | "refused" | "unreachable"; readonly agentId: string; readonly detail: string | null };
  /** True when this pass confirmed, on the wire, that the CRM acts as the row's current agent. */
  readonly confirmed: boolean;
}

const DEFAULT_OPEN_PROBE_MS = 15 * 60_000;
const DEFAULT_HELD_PROBE_MS = 5 * 60_000;
const DEFAULT_VERIFY_EVERY_MS = 10 * 60_000;

/** The standing states during which the relay leaves the tenant's queue alone. */
export const HOLDING_STANDINGS: readonly string[] = ["writes_blocked", "reads_blocked", "key_refused", "presumed_erased"];

export function standingHoldsWrites(state: string | null): boolean {
  return state !== null && HOLDING_STANDINGS.includes(state);
}

interface PrincipalRow {
  readonly credential: string;
  readonly enabled: boolean;
  readonly agent_id: string | null;
  readonly next_agent_id: string | null;
  readonly next_verified_at: Date | null;
  readonly switched_at: Date | null;
  readonly current_confirmed_at: Date | null;
}

interface StandingRow {
  readonly state: string;
  readonly next_probe_at: Date;
  readonly observed_at: Date;
}

/**
 * Who is told, and in which words. The sentence names the remedy, because an administrator who
 * reads "the ERP refused" with no next step is left to rediscover this module.
 */
function noticeFor(
  state: string,
  erpStatus: string | null,
): { readonly severity: "info" | "warning" | "urgent"; readonly subject: string; readonly body: string } {
  switch (state) {
    case "writes_blocked":
      if (erpStatus === "pending_deletion") {
        return {
          severity: "urgent",
          subject: "The ERP has queued this workspace for deletion",
          body:
            "The ERP refuses every change to this workspace because a deletion of it has been verified there. " +
            "The CRM is holding its queued ERP writes instead of sending them; they will be delivered only if the " +
            "deletion is rejected in the ERP. If the deletion is intended, nothing more is needed here.",
        };
      }
      return {
        severity: "warning",
        subject: `The ERP has ${erpStatus === "archived" ? "archived" : "suspended"} this workspace`,
        body:
          `The ERP reports this workspace as ${erpStatus ?? "blocked"} and refuses changes to it. The CRM is holding ` +
          "its queued ERP writes and will send them once the ERP accepts writes again; nothing is lost. Ask the ERP " +
          "administrator to reactivate the workspace if this is not intended.",
      };
    case "reads_blocked":
      return {
        severity: "urgent",
        subject: "The ERP reports this workspace as deleted",
        body:
          "The ERP refuses every request for this workspace because it has been deleted there. The CRM has stopped " +
          "sending ERP writes for it. Stopping the CRM's own processing of the workspace needs the ERP's deletion " +
          "receipt, which the CRM's agent cannot read; an operator must confirm the deletion.",
      };
    case "presumed_erased":
      return {
        severity: "urgent",
        subject: "The ERP appears to have erased this workspace",
        body:
          "The ERP first queued this workspace for deletion and now no longer accepts the CRM's agent key, which is " +
          "what an erasure in the ERP does. The CRM has stopped sending ERP writes. This is presumed, not proven: a " +
          "revoked key looks the same. An operator must confirm in the ERP before the CRM's own data is touched.",
      };
    case "key_refused":
      return {
        severity: "warning",
        subject: "The ERP no longer accepts the CRM's agent key",
        body:
          "The ERP answers 401 to the CRM's agent key for this workspace: the agent may have been suspended, revoked " +
          "or its token rotated. The CRM is holding its queued ERP writes. Load a working key (see the ERP " +
          "credential section of the deployment guide) and the queue is released within minutes.",
      };
    default:
      return {
        severity: "info",
        subject: "The ERP accepts this workspace's writes again",
        body: "The ERP accepts writes for this workspace again. The CRM has released the ERP writes it was holding.",
      };
  }
}

/**
 * Records one observation, and tells the tenant's administrators when the standing CHANGED to a
 * state they have not been told about. One transaction, so a notification cannot outlive a
 * rolled-back observation, nor an observation go untold.
 *
 * Exported for the relay, which records the same kind of observation when a write it attempted is
 * refused by the ERP's tenant gate.
 */
export async function recordStanding(
  tx: PoolClient,
  tenantId: string,
  observation: ErpStandingObservation,
  nextProbeAt: Date,
): Promise<{ readonly state: string; readonly changed: boolean; readonly notified: number }> {
  const { rows } = await tx.query<{
    previous_state: string | null;
    current_state: string;
    changed: boolean;
    notified_state: string | null;
  }>(
    "SELECT previous_state, current_state, changed, notified_state FROM crm.record_erp_standing($1, $2, $3, $4, $5, $6)",
    [tenantId, observation.state, observation.erpStatus, observation.reason, observation.detail, nextProbeAt],
  );
  const r = rows[0]!;
  let notified = 0;
  // Told only about a state worth a sentence and not already told. A first observation of `open`
  // is the healthy default and nobody needs a notice that nothing is wrong; an `open` after a held
  // state is the release, which is worth one.
  const worth =
    r.current_state !== "unknown" &&
    r.notified_state !== r.current_state &&
    !(r.current_state === "open" && (r.notified_state === null || r.notified_state === "open"));
  if (r.changed && worth) {
    const { rows: standing } = await tx.query<{ erp_status: string | null; since: Date }>(
      "SELECT erp_status, since FROM crm.erp_tenant_standing WHERE tenant_id = $1",
      [tenantId],
    );
    const erpStatus = standing[0]?.erp_status ?? null;
    const since = standing[0]?.since ?? new Date();
    const notice = noticeFor(r.current_state, erpStatus);
    const { rows: admins } = await tx.query<{ rep_profile_id: string }>(
      "SELECT DISTINCT rep_profile_id FROM crm.role_holders('administrator')",
    );
    for (const admin of admins) {
      const raised = await raiseNotification(tx, tenantId, {
        recipientRepProfileId: admin.rep_profile_id,
        kind: "erp_tenant_standing_changed",
        severity: notice.severity,
        subject: notice.subject,
        body: notice.body,
        // One notice per change of standing per administrator: the instant it changed is part of
        // the key, so a later return to the same state is a new event and is told again.
        dedupKey: `erp-standing:${r.current_state}:${erpStatus ?? "-"}:${since.toISOString()}`,
        payload: { state: r.current_state, erpStatus, previousState: r.previous_state, reason: observation.reason },
      });
      if (raised.created) notified += 1;
    }
    await tx.query("UPDATE crm.erp_tenant_standing SET notified_state = $2 WHERE tenant_id = $1", [
      tenantId,
      r.current_state,
    ]);
  }
  return { state: r.current_state, changed: r.changed, notified };
}

/**
 * One pass for one tenant: verify a staged rotation, then probe the tenant's standing if a probe
 * is due. Never throws for an ERP answer; a database failure propagates, as in every other job.
 */
export async function checkErpConnection(opts: ErpConnectionOptions, tenantId: string): Promise<ErpConnectionResult> {
  const now = opts.now ?? (() => new Date());
  const client = await opts.pool.connect();
  try {
    const { principal, standing } = await withTenantContext(client, tenantId, async (tx) => {
      const p = await tx.query<PrincipalRow>(
        `SELECT credential, enabled, agent_id::text AS agent_id, next_agent_id::text AS next_agent_id, next_verified_at,
                switched_at, current_confirmed_at
           FROM crm.erp_service_principal WHERE tenant_id = $1`,
        [tenantId],
      );
      const s = await tx.query<StandingRow>(
        "SELECT state, next_probe_at, observed_at FROM crm.erp_tenant_standing WHERE tenant_id = $1",
        [tenantId],
      );
      return { principal: p.rows[0], standing: s.rows[0] };
    });

    if (principal === undefined || !principal.enabled) {
      return { tenantId, standing: null, standingChanged: false, notified: 0, rotation: { kind: "none" }, confirmed: false };
    }

    // The current agent may have been switched by a row change since this process cached it.
    // Dropping the cache is cheap and a stale one would keep presenting the old key.
    opts.invalidate?.(tenantId);

    // ---- 1. a staged rotation ------------------------------------------------------------------
    let rotation: ErpConnectionResult["rotation"] = { kind: "none" };
    const verifyEvery = opts.verifyEveryMs ?? DEFAULT_VERIFY_EVERY_MS;
    if (
      principal.credential === "agent_key" &&
      principal.next_agent_id !== null &&
      (principal.next_verified_at === null || now().getTime() - principal.next_verified_at.getTime() >= verifyEvery)
    ) {
      const check = await opts.client.verifyNextAgent(tenantId);
      if (check.kind !== "none") {
        const detail = check.kind === "verified" ? null : check.detail;
        rotation = { kind: check.kind, agentId: check.agentId, detail };
        // `unreachable` is not an answer about the key, so it is not recorded: a network blip must
        // not turn a verified rotation into a refused one, nor the reverse.
        if (check.kind !== "unreachable") {
          await withTenantContext(client, tenantId, (tx) =>
            tx.query("SELECT crm.record_next_erp_agent_check($1, $2, $3, $4)", [
              tenantId,
              check.agentId,
              check.kind === "verified" ? check.self.roles : null,
              check.kind === "refused" ? check.detail : null,
            ]),
          );
        }
      }
    }

    // ---- 2. the tenant's standing --------------------------------------------------------------
    // A switch the CRM has not yet confirmed is probed on the next pass rather than at the
    // schedule's next turn: the confirmation is what tells an ERP administrator the previous
    // agent may be retired, and the open schedule is fifteen minutes long. Once one probe has
    // been observed after the switch the schedule applies again, so a held tenant whose switch
    // can never be confirmed is not probed on every tick.
    const switchAwaitsProbe =
      principal.switched_at !== null &&
      principal.current_confirmed_at === null &&
      (standing === undefined || standing.observed_at.getTime() < principal.switched_at.getTime());
    if (!switchAwaitsProbe && standing !== undefined && standing.next_probe_at.getTime() > now().getTime()) {
      return { tenantId, standing: standing.state, standingChanged: false, notified: 0, rotation, confirmed: false };
    }
    const probe = await opts.client.probeWritePath(tenantId);
    const held = standingHoldsWrites(probe.observation.state);
    const nextProbeAt = new Date(now().getTime() + (held ? (opts.heldProbeMs ?? DEFAULT_HELD_PROBE_MS) : (opts.openProbeMs ?? DEFAULT_OPEN_PROBE_MS)));
    const recorded = await withTenantContext(client, tenantId, async (tx) => {
      const r = await recordStanding(tx, tenantId, probe.observation, nextProbeAt);
      // The probe passed the identity check with the CURRENT key, so it is the evidence that the
      // CRM acts as the row's agent — which is what tells an ERP administrator, after a switch,
      // that the previous agent may be revoked.
      let confirmed = false;
      if (probe.observation.state === "open" && probe.agentId !== null && probe.agentId === principal.agent_id) {
        const { rows } = await tx.query<{ ok: boolean }>("SELECT crm.record_erp_agent_confirmed($1, $2) AS ok", [
          tenantId,
          probe.agentId,
        ]);
        confirmed = rows[0]?.ok === true;
      }
      return { ...r, confirmed };
    });
    return {
      tenantId,
      standing: recorded.state,
      standingChanged: recorded.changed,
      notified: recorded.notified,
      rotation,
      confirmed: recorded.confirmed,
    };
  } finally {
    client.release();
  }
}

/** One line for the scheduler's log. Capitalised when something needs a person. */
export function summariseErpConnection(r: ErpConnectionResult): string {
  const parts: string[] = [];
  if (r.standing !== null && standingHoldsWrites(r.standing)) parts.push(`HELD=${r.standing}`);
  else if (r.standing !== null) parts.push(`standing=${r.standing}`);
  if (r.standingChanged) parts.push("changed");
  if (r.notified > 0) parts.push(`notified=${String(r.notified)}`);
  if (r.rotation.kind !== "none") {
    parts.push(`${r.rotation.kind === "refused" ? "ROTATION_REFUSED" : `rotation=${r.rotation.kind}`}:${r.rotation.agentId}`);
  }
  if (r.confirmed) parts.push("confirmed");
  return parts.length === 0 ? "erp=-" : `erp ${parts.join(" ")}`;
}
