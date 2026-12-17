import { standingFromWriteError, type ErpClient, type ErpStandingObservation } from "@crm/acl";
import { withTenantContext } from "@crm/db";
import type { Pool } from "pg";

import { nextDelayMs, policyFor, TRANSIENT_BACKOFF } from "./backoff.js";
import { raiseDeadLetterAlarm } from "./dead-letters.js";
import { dispatch, parseOperation, UnknownOperationError } from "./dispatch.js";
import { recordStanding, standingHoldsWrites } from "./connection.js";
import { classify, type Outcome } from "./outcome.js";
import {
  claimBatch,
  markDead,
  markHeld,
  markDelivered,
  settlementExceptions,
  markRetry,
  outboxLag,
  reclaimStale,
  type OutboxLag,
  type OutboxRow,
} from "./store.js";

export interface RelayOptions {
  readonly pool: Pool;
  readonly client: ErpClient;
  /** Identifies this worker in `claimed_by`, for debugging a stuck queue. */
  readonly workerId: string;
  readonly batchSize?: number;
  /** How long a claim is held before another worker may reclaim it. */
  readonly leaseMs?: number;
  readonly now?: () => Date;
  readonly random?: () => number;
  readonly onEvent?: (event: RelayEvent) => void;
}

export type RelayEvent =
  | { readonly type: "delivered"; readonly row: OutboxRow }
  | { readonly type: "already_delivered"; readonly row: OutboxRow }
  | { readonly type: "retry"; readonly row: OutboxRow; readonly delayMs: number; readonly outcome: Outcome }
  | { readonly type: "dead"; readonly row: OutboxRow; readonly outcome: Outcome }
  | { readonly type: "reclaimed"; readonly tenantId: string; readonly count: number }
  /**
   * Another worker settled this row first, so our settlement was refused.
   *
   * `reclaimStale` exists so a killed worker's rows are not stranded, and it necessarily
   * creates an overlap: A claims, its lease expires, the row returns to `pending`, B claims
   * it, and then A's ERP call finally returns. Both try to settle. The guards in `store.ts`
   * make the database refuse the loser; this event is how the loss becomes visible instead
   * of being counted as a settlement that happened.
   */
  | { readonly type: "settle_lost"; readonly row: OutboxRow; readonly outcome: Outcome }
  /**
   * The ERP refused this write because of the TENANT, not the write: its tenant gate named a
   * state that blocks writes, or the agent key stopped being accepted (docs/ADR-0008). The row was
   * put back unattempted, the rest of the batch with it, and the tenant's standing recorded.
   */
  | { readonly type: "held"; readonly row: OutboxRow; readonly observation: ErpStandingObservation };

export interface RelayResult {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly dead: number;
  /** Notifications raised for dead letters, counting the rep and each supervisor. */
  readonly alarmed: number;
  /**
   * Dead letters whose producing table is not mapped to a rep, so nobody was told. Counted
   * rather than ignored: it is the one case a dead letter passes silently, and it should
   * show up in the scheduler's log line.
   */
  readonly unattributed: number;
  /**
   * Settlements the database refused because another worker got there first.
   *
   * Counted rather than silently dropped: a non-zero number here means two workers raced
   * over the same row, which `reclaimStale` makes possible by design, and it is the
   * difference between "this row was settled" and "we tried to settle a row somebody else
   * had". Before the guards in `store.ts` these were counted as settlements that happened.
   */
  readonly settleLost: number;
  /**
   * How this tenant's deliveries were settled, EXCLUDING the ordinary `accepted` (0076).
   *
   * Cumulative over the tenant's whole queue rather than over this drain, and that is the
   * useful shape: the question it answers is "is this deployment's idempotency guarantee
   * resting on a driver message the platform never promised to keep", which is a property of
   * the history and not of one batch. A non-zero `duplicate_key_text` is that dependency
   * being exercised; `read_back` is the probe doing the work instead.
   *
   * `accepted` is left out because it is the overwhelming majority of every queue, and a
   * number that is always large sits badly next to the ones that matter.
   */
  readonly settlements: ReadonlyMap<string, number>;
  readonly lag: OutboxLag;
  /**
   * The tenant's standing in the ERP when it held the queue (0093) — `writes_blocked`,
   * `key_refused` and so on — or null when the drain ran. A held drain claims nothing: the rows
   * stay `pending` with their attempt counts untouched, because a suspended tenant is not a write
   * that failed.
   */
  readonly held: string | null;
  /** Rows put back unattempted because the tenant's standing blocked them mid-batch. */
  readonly heldRows: number;
}

const DEFAULT_BATCH = 25;
/** How long a row refused for its tenant's standing waits before it is looked at again. */
const HELD_RETRY_MS = 5 * 60_000;
const DEFAULT_LEASE_MS = 60_000;

/**
 * Drains one tenant's outbox against the ERP.
 *
 * Shape and its reasons:
 *
 * - **Per tenant, not global.** Every query runs inside `withTenantContext`, so
 *   RLS confines it. Draining the whole table in one pass would mean bypassing
 *   RLS, which is the one thing this architecture refuses to do.
 * - **Claim and settle are separate transactions.** The ERP call happens
 *   BETWEEN them, never inside one: holding a Postgres transaction open across
 *   a network round trip pins a connection and turns an ERP slowdown into
 *   database connection exhaustion.
 * - **Each row settles independently.** One poisoned row must not roll back the
 *   settlement of its batch-mates that succeeded.
 */
export class OutboxRelay {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly now: () => Date;
  private readonly random: () => number;

  constructor(private readonly options: RelayOptions) {
    this.batchSize = options.batchSize ?? DEFAULT_BATCH;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? Math.random;
  }

  async drainTenant(tenantId: string): Promise<RelayResult> {
    const client = await this.options.pool.connect();
    try {
      // THE TENANT'S STANDING FIRST (0093). A tenant the ERP has suspended, queued for deletion or
      // stopped accepting the key for is not a tenant whose writes are failing one by one: sending
      // them would refuse each, and the old reading of that refusal dead-lettered every queued
      // write with an urgent alarm at the rep. `checkErpConnection` probes and releases the hold.
      const standing = await withTenantContext(client, tenantId, async (tx) => {
        const { rows } = await tx.query<{ state: string }>(
          "SELECT state FROM crm.erp_tenant_standing WHERE tenant_id = $1",
          [tenantId],
        );
        return rows[0]?.state ?? null;
      });
      if (standingHoldsWrites(standing)) {
        const lag = await withTenantContext(client, tenantId, (tx) => outboxLag(tx, tenantId, this.now()));
        return {
          claimed: 0,
          delivered: 0,
          retried: 0,
          dead: 0,
          alarmed: 0,
          unattributed: 0,
          settleLost: 0,
          settlements: new Map(),
          lag,
          held: standing,
          heldRows: 0,
        };
      }

      const reclaimed = await withTenantContext(client, tenantId, (tx) =>
        reclaimStale(tx, tenantId, this.leaseMs, this.now()),
      );
      if (reclaimed > 0) {
        this.options.onEvent?.({ type: "reclaimed", tenantId, count: reclaimed });
      }

      const rows = await withTenantContext(client, tenantId, (tx) =>
        claimBatch(tx, tenantId, this.options.workerId, this.batchSize, this.now()),
      );

      let delivered = 0;
      let retried = 0;
      let dead = 0;
      let alarmed = 0;
      let unattributed = 0;
      let lost = 0;
      let heldRows = 0;
      let heldBy: ErpStandingObservation | null = null;

      for (const row of rows) {
        // Once the ERP has said the TENANT blocks writes, the rest of the batch is put back
        // unattempted: each would be refused for the same reason, and each attempt is a request
        // the answer to which is already known.
        if (heldBy !== null) {
          await withTenantContext(client, tenantId, (tx) =>
            markHeld(tx, row.id, new Date(this.now().getTime() + HELD_RETRY_MS), `held: ${heldBy!.detail}`),
          );
          heldRows += 1;
          this.options.onEvent?.({ type: "held", row, observation: heldBy });
          continue;
        }

        // Deliberately outside any transaction — see the class comment.
        const attempted = await this.attempt(row);
        if ("held" in attempted) {
          heldBy = attempted.held;
          const observation = attempted.held;
          await withTenantContext(client, tenantId, async (tx) => {
            await markHeld(tx, row.id, new Date(this.now().getTime() + HELD_RETRY_MS), `held: ${observation.detail}`);
            await recordStanding(tx, tenantId, observation, new Date(this.now().getTime() + HELD_RETRY_MS));
          });
          heldRows += 1;
          this.options.onEvent?.({ type: "held", row, observation });
          continue;
        }
        const outcome = attempted;

        await withTenantContext(client, tenantId, async (tx) => {
          switch (outcome.kind) {
            case "delivered":
            case "already_delivered": {
              // THE ONE GUARD HERE THAT IS NOT A LIVE RACE. `markDelivered` is deliberately
              // the only settle with no state predicate — `store.ts`'s header argues why:
              // `A dead-letters → B delivers` has to be allowed, because the write really
              // did land. So this branch can only fire if the outbox row was DELETED under
              // the drain. Kept for the shape (every settlement is guarded, and a reader
              // should not have to remember which one is exempt) and noted so nobody takes
              // it for the race the other three answer.
              // Taken from the outcome, never defaulted here (0076). `Outcome` is a union that
              // REQUIRES `settledBy` on both delivered kinds, so there is nothing to fall back
              // to — which is the point: the first version of this line read
              // `outcome.settledBy ?? "duplicate_key_text"`, a default that would have
              // misreported the mechanism for any future branch that forgot to set one.
              if (!(await markDelivered(tx, row.id, this.now(), outcome.response, outcome.settledBy))) {
                lost += 1;
                this.options.onEvent?.({ type: "settle_lost", row, outcome });
                return;
              }
              delivered += 1;
              this.options.onEvent?.({
                type: outcome.kind === "delivered" ? "delivered" : "already_delivered",
                row,
              });
              return;
            }
            case "dead": {
              // The guard first, and the alarm only after it holds. `markDead` refuses a
              // row another worker has already DELIVERED, and that is the ordering with a
              // user-visible consequence: the write reached the ERP, and raising the alarm
              // anyway tells a rep urgently that it did not — about a write that is fine.
              if (!(await markDead(tx, row.id, this.now(), outcome.reason, outcome.facts ?? null))) {
                lost += 1;
                this.options.onEvent?.({ type: "settle_lost", row, outcome });
                return;
              }
              dead += 1;
              // In the SAME transaction as the state change: there must be no window in
              // which a write is permanently dead and nobody was told.
              const alarm = await raiseDeadLetterAlarm(tx, tenantId, row, outcome.reason);
              alarmed += alarm.notified;
              if (alarm.repProfileId === null) unattributed += 1;
              this.options.onEvent?.({ type: "dead", row, outcome });
              return;
            }
            default: {
              const policy = policyFor(outcome.kind);
              if (row.attempts >= policy.maxAttempts) {
                const reason = `giving up after ${row.attempts} attempts — ${outcome.reason}`;
                if (!(await markDead(tx, row.id, this.now(), reason))) {
                  lost += 1;
                  this.options.onEvent?.({ type: "settle_lost", row, outcome });
                  return;
                }
                dead += 1;
                const alarm = await raiseDeadLetterAlarm(tx, tenantId, row, reason);
                alarmed += alarm.notified;
                if (alarm.repProfileId === null) unattributed += 1;
                this.options.onEvent?.({ type: "dead", row, outcome: { ...outcome, reason } });
                return;
              }
              const delayMs = nextDelayMs(row.attempts, policy, this.random);
              if (
                !(await markRetry(tx, row.id, new Date(this.now().getTime() + delayMs), outcome.reason))
              ) {
                // `markRetry` refuses a row already `dead`. Without the guard this put a
                // dead letter back in the queue with `revive_count` untouched, which the
                // 0036 trigger reads as a revive nobody performed — the relay
                // manufacturing by hand the exact falsehood the history exists to expose.
                lost += 1;
                this.options.onEvent?.({ type: "settle_lost", row, outcome });
                return;
              }
              retried += 1;
              this.options.onEvent?.({ type: "retry", row, delayMs, outcome });
            }
          }
        });
      }

      const { lag, settlements } = await withTenantContext(client, tenantId, async (tx) => ({
        lag: await outboxLag(tx, tenantId, this.now()),
        settlements: await settlementExceptions(tx, tenantId),
      }));
      return {
        claimed: rows.length,
        delivered,
        retried,
        dead,
        alarmed,
        unattributed,
        settleLost: lost,
        settlements,
        lag,
        held: heldBy?.state ?? null,
        heldRows,
      };
    } finally {
      client.release();
    }
  }

  /**
   * One dispatch attempt, reduced to an outcome — or to `{held}` when the failure was about the
   * tenant's standing in the ERP rather than about this write (docs/ADR-0008). Never throws.
   */
  private async attempt(
    row: OutboxRow,
  ): Promise<(Outcome & { response?: unknown }) | { readonly held: ErpStandingObservation }> {
    let isTransition = false;
    try {
      // Parsed up front so a malformed operation dead-letters with a readable
      // reason rather than being classified as a transient fault and retried
      // ten times first.
      isTransition = parseOperation(row.operation).kind === "transition";
    } catch (err) {
      if (err instanceof UnknownOperationError) {
        return { kind: "dead", reason: err.message };
      }
      throw err;
    }

    try {
      const { response } = await dispatch(this.options.client, row);
      // `accepted` here and nowhere else: this is the one path where the ERP answered THIS
      // attempt. Every other delivered outcome is a recovery, and `classify` names which (0076).
      return { kind: "delivered", reason: "ok", settledBy: "accepted", response };
    } catch (err) {
      const standing = standingFromWriteError(err);
      if (standing !== null) return { held: standing };
      const outcome = classify({ error: err, isTransition, targetRecordId: row.target_record_id });
      return outcome.kind === "already_delivered" ? { ...outcome, response: null } : outcome;
    }
  }
}

export { TRANSIENT_BACKOFF };
