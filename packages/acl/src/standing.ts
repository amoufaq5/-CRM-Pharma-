import { AgentIdentityRefusedError } from "./agent.js";
import { ErpError } from "./problems.js";

/**
 * What the CRM's ERP agent can observe about ITS OWN TENANT's lifecycle in the ERP
 * (docs/ADR-0004). Pure: every function here reads an answer the client already has.
 *
 * WHY THIS IS NOT THE TOMBSTONE READER. `tombstones.ts` reads the deletion receipt, which is a
 * platform route an agent may never read (`agent_person_only`). What an agent CAN see is the
 * ERP's tenant-status gate (`--tenant-status-gate`, on in the shipped compose), which wraps every
 * gateway handler except `platform.*` and refuses a request the tenant's state forbids with
 *
 *   403 {type: ".../problems/tenant-lifecycle-state", tenantStatus, reason, detail}
 *
 * — `reason` is `tenant_writes_blocked` for a write to a suspended, archived or pending-deletion
 * tenant and `tenant_reads_blocked` for anything to a deleted one. And it can see its own key stop
 * working: the ERP's Article 17 erasure deletes `meta.agents`, after which the key is a plain 401,
 * indistinguishable from a revocation.
 *
 * THE RULE, inherited from `tombstones.ts`: nothing here infers a deletion. A 401 is
 * `key_refused`; only the database, holding the previous observation, may call a 401 that follows
 * `pending_deletion` `presumed_erased` — and even then it is presumed, and it does not stop the
 * tenant (0050 still needs the receipt for that).
 */

/** The tenant lifecycle states the ERP names (`TENANT_STATUSES`). */
export const ERP_TENANT_STATUSES = ["active", "suspended", "archived", "pending_deletion", "deleted"] as const;
export type ErpTenantStatus = (typeof ERP_TENANT_STATUSES)[number];

/** The problem-type slug the gate answers a forbidden request with. */
export const TENANT_LIFECYCLE_PROBLEM = "tenant_lifecycle_state";
/** The problem-type slug the gate answers when it could not read the tenant's state. */
export const TENANT_STATUS_UNAVAILABLE_PROBLEM = "tenant_status_unavailable";

export interface TenantLifecycleRefusal {
  /** The state the ERP named, or null for `tenant_not_provisioned` (`tenantStatus: null`). */
  readonly erpStatus: ErpTenantStatus | null;
  /** `tenant_writes_blocked`, `tenant_reads_blocked` or `tenant_not_provisioned`. */
  readonly reason: string;
  readonly detail: string;
}

/**
 * The gate's refusal, if this error is one. `null` for every other error, including an ordinary
 * 403 from RBAC — which is the distinction the relay used to miss, reading a suspended tenant as a
 * missing role and dead-lettering every queued write.
 */
export function tenantLifecycleRefusal(err: unknown): TenantLifecycleRefusal | null {
  if (!(err instanceof ErpError) || err.status !== 403 || err.code !== TENANT_LIFECYCLE_PROBLEM) return null;
  const raw = (typeof err.raw === "object" && err.raw !== null ? err.raw : {}) as Record<string, unknown>;
  const status = raw["tenantStatus"];
  const reason = typeof raw["reason"] === "string" ? (raw["reason"] as string) : "tenant_lifecycle_state";
  const erpStatus =
    typeof status === "string" && (ERP_TENANT_STATUSES as readonly string[]).includes(status)
      ? (status as ErpTenantStatus)
      : null;
  return { erpStatus, reason, detail: err.detail ?? "the ERP refused the request for the tenant's lifecycle state" };
}

/** Whether a refusal says the ERP will not take writes (true for every state the gate names). */
export function blocksWrites(r: TenantLifecycleRefusal): boolean {
  return r.erpStatus !== "active";
}

/**
 * What one look at the tenant amounted to. The CRM's standing states (0093) minus
 * `presumed_erased`, which only the database derives — from the PREVIOUS observation.
 */
export type ErpStandingObservation =
  | { readonly state: "open"; readonly erpStatus: null; readonly reason: string; readonly detail: string }
  | {
      readonly state: "writes_blocked";
      readonly erpStatus: "suspended" | "archived" | "pending_deletion";
      readonly reason: string;
      readonly detail: string;
    }
  | { readonly state: "reads_blocked"; readonly erpStatus: "deleted"; readonly reason: string; readonly detail: string }
  | { readonly state: "key_refused"; readonly erpStatus: null; readonly reason: string; readonly detail: string }
  | { readonly state: "unknown"; readonly erpStatus: null; readonly reason: string; readonly detail: string };

const MAX_DETAIL = 400;
const squeeze = (s: string): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= MAX_DETAIL ? one : `${one.slice(0, MAX_DETAIL - 3)}...`;
};

/**
 * Classifies the answer to the write probe (`ErpClient.probeWritePath`): a `POST
 * /v1/agent/proposals` with an empty body, which writes nothing either way.
 *
 * - the handler answered (400 `invalid_request`, or 403 `not_an_agent` for a bearer credential):
 *   the request got PAST the tenant gate, so the write path is open;
 * - the gate refused: the state it named;
 * - a 401, or an identity refusal caused by one: the key is not accepted;
 * - an identity refusal for any other reason (an administrator role, a different agent): not a
 *   statement about the tenant at all — `unknown`, with the reason, because the probe could not
 *   ask the question;
 * - anything else, including the gate's own 503 and a network failure: `unknown`.
 */
export function classifyProbeError(err: unknown): ErpStandingObservation {
  const refusal = tenantLifecycleRefusal(err);
  if (refusal !== null) {
    if (refusal.erpStatus === "deleted") {
      return { state: "reads_blocked", erpStatus: "deleted", reason: refusal.reason, detail: squeeze(refusal.detail) };
    }
    if (refusal.erpStatus === "suspended" || refusal.erpStatus === "archived" || refusal.erpStatus === "pending_deletion") {
      return { state: "writes_blocked", erpStatus: refusal.erpStatus, reason: refusal.reason, detail: squeeze(refusal.detail) };
    }
    // `tenant_not_provisioned` (no `meta.tenants` row) or a state this CRM does not know.
    return { state: "unknown", erpStatus: null, reason: refusal.reason, detail: squeeze(refusal.detail) };
  }
  if (err instanceof AgentIdentityRefusedError) {
    return err.ground === "key_not_accepted"
      ? { state: "key_refused", erpStatus: null, reason: "agent_key_not_accepted", detail: squeeze(err.message) }
      : { state: "unknown", erpStatus: null, reason: `agent_identity_${err.ground}`, detail: squeeze(err.message) };
  }
  if (err instanceof ErpError) {
    if (err.status === 401) {
      return { state: "key_refused", erpStatus: null, reason: err.code, detail: squeeze(err.message) };
    }
    if (err.status === 400 && err.code === "invalid_request") {
      return { state: "open", erpStatus: null, reason: "probe_reached_handler", detail: "the ERP's tenant gate let a write through" };
    }
    if (err.status === 403 && err.code === "not_an_agent") {
      return { state: "open", erpStatus: null, reason: "probe_reached_handler", detail: "the ERP's tenant gate let a write through" };
    }
    return { state: "unknown", erpStatus: null, reason: err.code.slice(0, 100), detail: squeeze(err.message) };
  }
  return {
    state: "unknown",
    erpStatus: null,
    reason: "no_answer",
    detail: squeeze(`no answer from the ERP: ${err instanceof Error ? err.message : String(err)}`),
  };
}

/**
 * The observation a write the RELAY attempted amounts to, or `null` when the failure says nothing
 * about the tenant (an ordinary refusal, a validation error, a timeout). Narrower than
 * `classifyProbeError` on purpose: a relay write that got a 400 was refused for its payload, which
 * says nothing about whether the tenant takes writes.
 */
export function standingFromWriteError(err: unknown): ErpStandingObservation | null {
  const refusal = tenantLifecycleRefusal(err);
  if (refusal !== null) {
    const o = classifyProbeError(err);
    return o.state === "unknown" ? null : o;
  }
  if (err instanceof AgentIdentityRefusedError && err.ground === "key_not_accepted") return classifyProbeError(err);
  // A plain 401 on a write is left to the relay's transient retry: for a bearer credential it
  // is a token that refreshes, and for an agent key the identity check re-asks within its
  // window and raises `key_not_accepted` above — so the hold is decided by that, not here.
  return null;
}
