import { remindDisclosureDeadline, summariseDisclosureDeadline } from "@crm/api";
import { withTenantContext } from "@crm/db";
import type { OutboxRelay } from "@crm/relay";
import {
  notifyPendingApprovals,
  notifyPendingMarketingApprovals,
  notifyPendingExpenseApprovals,
  pruneNotifications,
  type EndpointProbeRunner,
  type NotificationDispatcher,
} from "@crm/notify";
import {
  notifyPendingCountApprovals,
  pollIssues,
  reconcileAll,
  sweepExpiredStock,
  warnExpiringLicences,
  type StockMovementReader,
} from "@crm/sample";
import {
  advanceErpApprovals,
  summariseErpApprovalPass,
  summariseExpensePostSweep,
  sweepApprovedExpenseClaims,
} from "@crm/expense";
import {
  summariseTenantDeletionWatch,
  runReferentialCheck,
  sweepAbandonStoppedWork,
  watchTenantDeletion,
  type SnapshotRefresher,
} from "@crm/sync";
import { sweepReceipts } from "@crm/erasure";
import type { TombstoneReader } from "@crm/acl";
import { summarisePushDispatch, type PushDispatcher } from "@crm/device";
import { formatBandResult, formatFreeMonthAnswer, formatTrialAnswer, type BillingService } from "@crm/billing";
import type { Pool, PoolClient } from "pg";

import type { JobName, PlatformJobName } from "./jobs.js";
import {
  activeTenants,
  claimDueJobs,
  claimDuePlatformJobs,
  ensureJobs,
  recordPlatformResult,
  recordResult,
} from "./store.js";

export interface SchedulerOptions {
  readonly pool: Pool;
  readonly relay: OutboxRelay;
  readonly refresher: SnapshotRefresher;
  /**
   * Optional: without it the `notify_dispatch` job reports that it is unconfigured rather
   * than failing. In-app notifications still land — they are rows, written by whatever
   * raised them — so a deployment with no webhook endpoints needs no dispatcher.
   */
  readonly notifications?: NotificationDispatcher;
  /**
   * Optional: answers endpoint probes an administrator has requested (0034).
   *
   * Deliberately NOT its own `scheduled_job` kind. `notify_dispatch` already ticks every
   * 30s per tenant, which is the latency an administrator waiting on a test-send needs,
   * and a second job would add a row to `crm.scheduled_job` and a value to its CHECK for
   * work that is answered by a function call. The probe has to run HERE and not in the
   * API because the secret an endpoint names lives in this process's environment — a
   * check in the API would answer confidently about the wrong one.
   */
  readonly endpointProbes?: EndpointProbeRunner;
  /**
   * Optional: drains the push queue to registered phones (0090, docs/ADR-0006).
   *
   * On the `notify_dispatch` tick for the endpoint probes' reason — a push is a notification
   * leaving the building, 30s is the latency it needs, and a job of its own would grow
   * `crm.scheduled_job`'s CHECK for a function call. The binary always passes one: with no FCM
   * credential its sender is null and the pass only expires, skips and prunes, so queued pushes
   * go after a day, which is what they should do when nothing can send them.
   */
  readonly push?: PushDispatcher;
  /**
   * Optional: asks, per tenant, whether every channel its endpoints name has a sender in
   * THIS process.
   *
   * The same question the binary answers once at boot, asked again on each `notify_dispatch`
   * tick — because an `email` endpoint created a minute after a webhook-only scheduler
   * started was not noticed until the next restart. Its deliveries retry with a readable
   * reason (a missing sender is a fact about the binary, not the destination) and nobody is
   * told, which is the gap.
   *
   * The reason this is a verdict and not a log line is the objection the ADR raised against
   * doing it at all: a check per tick is a line every thirty seconds, and a line that is
   * always there is a line nobody reads. So the Scheduler remembers the last verdict per
   * tenant and reports only a CHANGE — a deployment that boots covered and stays covered
   * says nothing more, and the moment a channel becomes unsendable it says so once.
   *
   * Injected as a function rather than taken as the notify module's checker, so the
   * Scheduler depends on the answer and not on how it is obtained; that is also what lets a
   * test drive the transition rather than build endpoints.
   */
  readonly channelCoverage?: (tenantId: string) => Promise<ChannelCoverageAnswer>;
  /**
   * Optional: reads the ERP's tenant-deletion receipts, so `tenant_deletion_watch` can ask.
   *
   * Optional for the reason `notifications` is, and the reason matters more here. The route
   * it reads exists only when the ERP runs `--tenant-deletion-routes`, and is readable only
   * by a role an operator put in `--tenant-tombstone-read-role` — neither of which this
   * process can arrange. A deployment missing either would otherwise have a job that fails
   * on every tick forever, which is how a real signal becomes a line nobody reads. So
   * without it the job reports itself unconfigured, and with it a 403 or a 404 is recorded
   * as `unknown` WITH its reason rather than thrown: `packages/acl`'s classifier never
   * infers a deletion, and never reports a refusal as a clean bill of health either.
   *
   * An `ErpClient` satisfies this. Taken as the narrow reader interface so a test can supply
   * four lines instead of a server, and so the Scheduler depends on the answer rather than on
   * how it is obtained — `channelCoverage`'s precedent.
   */
  readonly tombstones?: TombstoneReader;
  /**
   * Optional: what the `sample_issue_poll` job reads the ERP's stock movements through
   * (ADR-0005). Without it the job reports itself unconfigured — the CRM still works, but
   * no issue reaches a rep, so nobody can receive stock until somebody wires it.
   */
  readonly stockMovements?: StockMovementReader;
  /**
   * Optional: looks after the CRM's connection to the ERP for one tenant before each drain — the
   * tenant's standing (0093: is it suspended, queued for deletion, is the key still accepted) and a
   * staged agent-key rotation (0092). Returns one log fragment. `checkErpConnection` from
   * `@crm/relay`, bound to the ERP client, is the deployed one.
   */
  readonly erpConnection?: (tenantId: string) => Promise<string>;
  /**
   * Optional: the CRM's billing of its own module (0120, docs/ADR-0010). Absent when the deployment
   * has not turned billing on (`CRM_BILLING`), and then `billing_trial` and `billing_reconcile`
   * report themselves off and do nothing — today's behaviour, said in the job's line.
   */
  readonly billing?: BillingService;
  /** How often to look for due work. Not the job cadence — that is per job. */
  readonly tickIntervalMs?: number;
  readonly now?: () => Date;
  readonly random?: () => number;
  readonly onEvent?: (event: SchedulerEvent) => void;
  /** Injected so tests drive time instead of waiting for it. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * What a coverage check answers. Structural on purpose — see `channelCoverage`.
 *
 * `verdict` is the whole of the dedup key: `covered`, `dormant` (a channel with no sender
 * here, but every endpoint on it disabled, so nothing is late yet) or `unsendable`.
 */
export interface ChannelCoverageAnswer {
  readonly verdict: string;
  readonly lines: readonly string[];
}

export type SchedulerEvent =
  | { readonly type: "tick_start"; readonly tenants: number }
  | { readonly type: "job_start"; readonly tenantId: string; readonly job: JobName }
  | {
      readonly type: "job_ok";
      readonly tenantId: string;
      readonly job: JobName;
      readonly durationMs: number;
      readonly detail: string;
    }
  | {
      readonly type: "job_error";
      readonly tenantId: string;
      readonly job: JobName;
      readonly durationMs: number;
      readonly error: string;
    }
  // 0067. The deployment's own jobs, kept as their own event types rather than reusing the three
  // above with a sentinel tenant: every line this process writes carries `tenantId` when it has
  // one, and a `job_ok` with a made-up tenant would be a line nobody could filter correctly.
  | { readonly type: "platform_job_start"; readonly job: PlatformJobName }
  | {
      readonly type: "platform_job_ok";
      readonly job: PlatformJobName;
      readonly durationMs: number;
      readonly detail: string;
    }
  | {
      readonly type: "platform_job_error";
      readonly job: PlatformJobName;
      readonly durationMs: number;
      readonly error: string;
    }
  | { readonly type: "tick_error"; readonly error: string }
  | { readonly type: "stopped" };

const DEFAULT_TICK_MS = 10_000;

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // Resolve immediately on shutdown rather than making the operator wait out
    // a full tick interval before the process exits.
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * Drives the relay and the snapshot refresher on a timer.
 *
 * The shape, and the reasons:
 *
 * - **Run-then-wait, never `setInterval`.** A tick that outruns its interval
 *   must not have the next one start on top of it. `setInterval` would stack
 *   them until the process died; this waits the interval AFTER the work
 *   finishes, so a slow tick self-throttles.
 * - **One tenant's failure is isolated.** A tenant whose ERP credential has
 *   expired must not stop every other tenant's relay. Each tenant, and each job
 *   within it, is caught separately.
 * - **Every query runs inside `withTenantContext`** except reading the tenant
 *   registry, which holds no tenant data. The scheduler never sees across
 *   tenants.
 * - **Graceful stop.** `stop()` waits for the tick in flight, so a deploy does
 *   not kill a half-drained outbox mid-dispatch.
 */
export class Scheduler {
  private readonly tickIntervalMs: number;
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;
  /**
   * The last channel-coverage verdict per tenant, so only a change is reported.
   *
   * Absent means `covered`, deliberately: the binary already logs the boot verdict, so a
   * deployment that starts unsendable has been told once and does not need telling again
   * every thirty seconds. What that costs is stated rather than hidden — this is
   * per-process state, so a restart forgets it and a still-unsendable tenant is reported
   * again by the boot check, which is the right surface for it anyway.
   */
  private readonly coverage = new Map<string, string>();

  constructor(private readonly options: SchedulerOptions) {
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_MS;
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** Starts the loop. Returns immediately; use `stop()` to drain and finish. */
  start(): void {
    if (this.running !== null) return;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.running = (async () => {
      while (!signal.aborted) {
        try {
          await this.tick();
        } catch (err) {
          // The loop itself must survive anything — a dropped connection, a
          // registry read failing. Dying here would silently stop every tenant.
          this.options.onEvent?.({ type: "tick_error", error: String(err).slice(0, 500) });
        }
        if (signal.aborted) break;
        await this.sleep(this.tickIntervalMs, signal);
      }
      this.options.onEvent?.({ type: "stopped" });
    })();
  }

  /** Signals shutdown and waits for the in-flight tick to finish. */
  async stop(): Promise<void> {
    this.controller?.abort();
    const running = this.running;
    this.running = null;
    this.controller = null;
    await running;
  }

  /** One pass over every active tenant. Exposed so tests drive it directly. */
  async tick(): Promise<void> {
    const client = await this.options.pool.connect();
    let tenants: readonly { tenant_id: string }[] = [];
    try {
      tenants = await activeTenants(client);
    } finally {
      client.release();
    }

    this.options.onEvent?.({ type: "tick_start", tenants: tenants.length });

    for (const tenant of tenants) {
      try {
        await this.tickTenant(tenant.tenant_id);
      } catch (err) {
        // Isolated on purpose: one tenant's problem is not everyone's.
        this.options.onEvent?.({ type: "tick_error", error: `${tenant.tenant_id}: ${String(err).slice(0, 300)}` });
      }
    }

    // AFTER the tenants, and isolated the same way (0067). Platform work is about the deployment
    // rather than about anybody's data, and it goes last for the same reason it exists: nothing
    // in it is a rep waiting on a write, so it must not delay the loop above. A failure here is
    // one more `tick_error` and not a dead tick — the per-tenant work has already been done.
    try {
      await this.tickPlatform();
    } catch (err) {
      this.options.onEvent?.({ type: "tick_error", error: `platform: ${String(err).slice(0, 300)}` });
    }
  }

  /**
   * The deployment's own jobs, claimed from `crm.platform_job`.
   *
   * NO TENANT CONTEXT ANYWHERE IN HERE, which is the whole point and also the hazard. The table
   * is platform-wide and the claim must run outside a tenant — but the WORK may enter one (the
   * receipt sweep enters each tenant's context in turn to read rows that are RLS-forced), so the
   * claim and the work deliberately use different connections: a claim that handed its own client
   * to a job which then opened a tenant context would be opening a nested transaction, which
   * `withTenantContext` refuses outright.
   */
  private async tickPlatform(): Promise<void> {
    const client = await this.options.pool.connect();
    let due: readonly { job: PlatformJobName }[] = [];
    try {
      due = await claimDuePlatformJobs(client, this.now(), this.random);
    } finally {
      client.release();
    }

    for (const { job } of due) {
      this.options.onEvent?.({ type: "platform_job_start", job });
      const started = Date.now();
      let outcome: { ok: boolean; detail?: string; error?: string };
      let detail = "";
      try {
        detail = await this.executePlatform(job);
        outcome = { ok: true, detail };
      } catch (err) {
        outcome = { ok: false, error: String(err).slice(0, 2000) };
      }
      const durationMs = Date.now() - started;
      const recorder = await this.options.pool.connect();
      try {
        await recordPlatformResult(
          recorder,
          job,
          {
            ok: outcome.ok,
            durationMs,
            ...(outcome.error !== undefined ? { error: outcome.error } : {}),
            ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
          },
          this.now(),
          this.random,
        );
      } catch {
        // Swallowed like `runJob`'s, and for the same reason: a job that DID its work and could
        // not write down that it had must not look like a job that failed. The next tick re-runs
        // it, which is safe because every platform job here is idempotent.
      } finally {
        recorder.release();
      }
      if (outcome.ok) {
        this.options.onEvent?.({ type: "platform_job_ok", job, durationMs, detail });
      } else {
        this.options.onEvent?.({ type: "platform_job_error", job, durationMs, error: outcome.error ?? "" });
      }
    }
  }

  private async executePlatform(job: PlatformJobName): Promise<string> {
    switch (job) {
      case "receipt_verify": {
        // 0067. THE VERDICT IS THE LINE, because there is nobody to notify: `crm.notification` is
        // addressed to a rep and endpoints are per tenant, a deleted tenant has no reps, and
        // telling every live tenant's administrators about another tenant's erasure receipt would
        // be the cross-tenant disclosure the erasure exists to prevent. So this process's own log
        // is the channel, `TAMPERED=` is capitalised for a shipper to alert on, and the row in
        // `crm.receipt_verification_run` is what an operator reads afterwards.
        //
        // The pool, not a client: the sweep opens one short transaction per tenant to read rows
        // that are RLS-forced, which it cannot do on a connection already inside one.
        const r = await sweepReceipts(this.options.pool, this.now());
        return r.summary;
      }
      case "abandon_stopped_work": {
        // 0068, and the SECOND instance of the platform work 0067 added — which its own header
        // predicted, for this exact reason: a tenant the ERP deleted is removed from
        // `activeTenants`, so no per-tenant job can ever reach the rows it left queued.
        //
        // The backstop, not the mechanism: `watchTenantDeletion` settles in the same transaction
        // that stops the tenant. On a healthy deployment this line is zeroes.
        const r = await sweepAbandonStoppedWork(this.options.pool);
        return r.summary;
      }
    }
  }

  private async tickTenant(tenantId: string): Promise<void> {
    const client = await this.options.pool.connect();
    try {
      const now = this.now();
      await withTenantContext(client, tenantId, (tx) => ensureJobs(tx, tenantId, now));
      const due = await withTenantContext(client, tenantId, (tx) =>
        claimDueJobs(tx, tenantId, now, this.random),
      );

      for (const job of due) {
        await this.runJob(client, tenantId, job.job);
      }
    } finally {
      client.release();
    }
  }

  private async runJob(client: PoolClient, tenantId: string, job: JobName): Promise<void> {
    this.options.onEvent?.({ type: "job_start", tenantId, job });
    const started = Date.now();
    try {
      // THE TICK'S OWN CLIENT, not a second one (0067). `tickTenant` holds a connection for the
      // whole tenant and every job used to connect ANOTHER from the same pool on top of it —
      // doubling this process's connection peak for no gain, because the held client is not
      // inside a transaction between jobs and is therefore perfectly usable. It cost a CI run
      // to notice: with a hundred test files in parallel against one server, the second
      // connection is what makes `too many clients` reachable, and a job that fails that way
      // disappears from the line an assertion is counting.
      const detail = await this.execute(client, tenantId, job);
      const durationMs = Date.now() - started;
      await withTenantContext(client, tenantId, (tx) =>
        recordResult(tx, tenantId, job, { ok: true, durationMs }, this.now(), this.random),
      );
      this.options.onEvent?.({ type: "job_ok", tenantId, job, durationMs, detail });
    } catch (err) {
      const durationMs = Date.now() - started;
      const error = String(err).slice(0, 2000);
      await withTenantContext(client, tenantId, (tx) =>
        recordResult(tx, tenantId, job, { ok: false, durationMs, error }, this.now(), this.random),
      ).catch(() => undefined);
      this.options.onEvent?.({ type: "job_error", tenantId, job, durationMs, error });
    }
  }

  /**
   * The channel-coverage verdict for this tenant, but ONLY when it has changed.
   *
   * Returns a fragment to append to the job's summary line, or an empty string — which is
   * the whole design. A check per tick with a line per tick would be a line every thirty
   * seconds per tenant, and the ADR's objection to running this check at all was precisely
   * that. Reporting the transition instead gives the thing the boot check cannot: the
   * moment an endpoint appears on a channel this process has no sender for.
   *
   * A failure to ASK is swallowed, like the probe runner's below and for the same reason:
   * the notifications went out, and an unanswerable diagnostic is not a reason to engage
   * the job's failure backoff and stop delivering for this tenant. It is reported in the
   * line rather than thrown.
   */
  private async coverageChange(tenantId: string): Promise<string> {
    const check = this.options.channelCoverage;
    if (check === undefined) return "";
    let answer: ChannelCoverageAnswer;
    try {
      answer = await check(tenantId);
    } catch (err) {
      return ` | coverage UNKNOWN: ${err instanceof Error ? err.message : String(err)}`;
    }
    // Absent means `covered`: see the field's comment. So a boot that is already
    // unsendable is reported by the binary and not again here, and a tenant that becomes
    // unsendable later is reported once, at the tick that notices.
    const previous = this.coverage.get(tenantId) ?? "covered";
    if (answer.verdict === previous) return "";
    this.coverage.set(tenantId, answer.verdict);
    const detail = answer.lines.length > 0 ? `: ${answer.lines.join("; ")}` : "";
    return ` | coverage ${previous} -> ${answer.verdict}${detail}`;
  }

  /** Dispatches to the thing that actually does the work. Returns a one-line summary. */
  /**
   * One job, on the connection `tickTenant` already holds.
   *
   * THE CLIENT IS PASSED IN rather than taken from the pool, and the comment is here because
   * the opposite is the obvious thing to write. `tickTenant` holds a connection for the whole
   * tenant; a job that opened a second one doubled the peak for nothing, since the held client
   * sits between `withTenantContext` blocks and is not inside a transaction. What it bought was a
   * way to fail: a hundred test files in parallel against one server reach `too many clients`,
   * and a job that dies that way vanishes from the log line an operator — or an assertion — is
   * reading.
   *
   * It does mean every case here must leave the client as it found it: outside a transaction and
   * outside a tenant context. `withTenantContext` enforces the first by refusing to nest, which
   * is what makes this safe rather than merely tidy.
   */
  private async execute(client: PoolClient, tenantId: string, job: JobName): Promise<string> {
    switch (job) {
      case "relay_drain": {
        // The tenant's standing in the ERP and any staged agent rotation (docs/ADR-0008), asked
        // BEFORE the drain so the drain reads a fresh hold — and asked whether or not the queue has
        // anything in it, because a tenant queued for deletion with an empty outbox still has
        // administrators who need telling. Its own failure does not stop the drain: the drain
        // reads whatever standing was last recorded.
        let erp = "";
        if (this.options.erpConnection !== undefined) {
          try {
            erp = `${await this.options.erpConnection(tenantId)} `;
          } catch (err) {
            erp = `erp=ERROR(${err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)}) `;
          }
        }
        const r = await this.options.relay.drainTenant(tenantId);
        if (r.held !== null && r.claimed === 0) {
          return `${erp}HELD=${r.held} pending=${r.lag.pending} — the ERP will not take this tenant's writes; nothing was sent`;
        }
        return (
          erp +
          `${r.heldRows > 0 ? `HELD=${r.held ?? "?"} heldRows=${r.heldRows} ` : ""}` +
          `claimed=${r.claimed} delivered=${r.delivered} retried=${r.retried} dead=${r.dead} ` +
          `alarmed=${r.alarmed} unattributed=${r.unattributed} ` +
          // A refused settlement means two workers raced the same row — which `reclaimStale`
          // makes possible by design — and the loser's outcome was discarded rather than
          // written. The counter existed and no deployed process could see it: this line was
          // the operator's only view of a drain, and a race read exactly like a quiet one.
          // Prefixed rather than folded in, so a non-zero value is legible at a glance in a
          // line that is otherwise all zeroes on a healthy tenant.
          `${r.settleLost > 0 ? `LOST=${r.settleLost} ` : ""}` +
          // HOW DELIVERIES WERE SETTLED, when any of them was settled by something other than
          // the ERP accepting the write (0076). Appended only when there is something to say,
          // for the reason the LOST prefix above gives: a line that always carries a number
          // nobody reads is a line nobody reads. `duplicate_key_text` appearing here is the
          // thing worth seeing — it means this deployment's idempotency guarantee is resting on
          // a node-postgres message the ERP never promised to keep, which is the dependency
          // ADR-0001 carried as "breaks silently and in the expensive direction".
          `${
            r.settlements.size > 0
              ? `settled=${[...r.settlements].map(([k, n]) => `${k}:${String(n)}`).sort().join(",")} `
              : ""
          }` +
          // `oldest=-s` is not a duration, and this line is the operator's only view of a
          // drain. An empty queue says so in words.
          `pending=${r.lag.pending} oldest=` +
          `${r.lag.oldestPendingAgeSeconds === null ? "none" : `${r.lag.oldestPendingAgeSeconds}s`}`
        );
      }
      case "expiry_sweep": {
        // The only job that works purely inside the CRM's own tables — no ERP call — so
        // it runs in one transaction and either the whole night's sweep lands or none of
        // it does. That is the right granularity for something that runs again tomorrow.
        const r = await withTenantContext(client, tenantId, (tx) =>
          sweepExpiredStock(tx, tenantId, { asOf: this.now() }),
        );
        // 0181 (docs/ADR-0018): prescriber licences about to run out, in the same nightly pass —
        // the other expiry this product watches. Its own transaction, so a warning that cannot
        // be raised never takes the stock sweep with it, and the line says which half did what.
        const l = await withTenantContext(client, tenantId, (tx) =>
          warnExpiringLicences(tx, tenantId, this.now().toISOString().slice(0, 10)),
        );
        // 0240 (docs/ADR-0024): the yearly transfers-of-value disclosure deadline, a date like the
        // two above — since 0270 (docs/ADR-0027) every unfinished year, each country on the date
        // the company set for it. Its own transaction for the same reason the licence warning has one.
        const d = await withTenantContext(client, tenantId, (tx) =>
          remindDisclosureDeadline(tx, tenantId, this.now().toISOString().slice(0, 10)),
        );
        return (
          `expired=${r.expiredHoldings} opened=${r.opened} resolved=${r.resolved} ` +
          `overdue=${r.markedOverdue} autoWrittenOff=${r.autoWrittenOff} writeOffsMirrored=${r.writeOffsMirrored} ` +
          `unattributed=${r.unattributed} graceDays=${r.policy.grace_days} ` +
          `licencesExpiring=${l.expiring} licenceWarnings=${l.notified} ` +
          summariseDisclosureDeadline(d)
        );
      }
      case "notify_prune": {
        // In the CRM's own tables only, like the expiry sweep, so it runs in one
        // transaction: either tonight's prune lands or none of it does.
        const r = await withTenantContext(client, tenantId, (tx) =>
          pruneNotifications(tx, tenantId, { asOf: this.now() }),
        );
        return (
          `deletedRead=${r.deletedRead} deletedUnread=${r.deletedUnread} ` +
          `keptSubjectOpen=${r.keptSubjectOpen} keptDeliveryUnsettled=${r.keptDeliveryUnsettled} ` +
          `unknownSubjects=${r.unknownSubjects} more=${r.moreRemaining} ` +
          `retainRead=${r.policy.retain_read_days}d retainUnread=${r.policy.retain_unread_days}d ` +
          // The guard's numbers go in every line, not only on a refusal: a share that
          // has been creeping towards the ceiling is the warning, and it is only
          // visible if the ordinary line carries it.
          `share=${r.sharePercent}%/${r.guard.prune_max_share_percent}% ` +
          `prunable=${r.prunableTotal} inbox=${r.inboxTotal}` +
          (r.overridden ? " overridden=true" : "") +
          // A pass the FLOOR let through over the ceiling used to read like a pass that
          // was within it — `overridden` is only ever true when the guard tripped, and
          // the floor stops it tripping. Named here so the log says which knob did it.
          (r.floorWaived ? ` FLOOR-WAIVED: ${r.floorWaivedReason ?? "under the row floor"}` : "") +
          // A refusal deleted NOTHING, so it must not read like a quiet zero.
          (r.refused ? ` REFUSED: ${r.refusalReason ?? "over the ceiling"}` : "") +
          // Phase two: `crm.notification_delivery`, under its own horizon and its own
          // share of its own table (0046). Its numbers go in the same line because it is
          // the same pass and the same transaction — a second line would read like a
          // second job, which is the thing it deliberately is not. A share OF THE INBOX
          // says nothing about a delete from the delivery table, which is why the two
          // phases measure separately and refuse independently.
          ` | deliveries deleted=${r.delivery.deleted} keptUnsettled=${r.delivery.keptUnsettled} ` +
          `orphaned=${r.delivery.orphaned} more=${r.delivery.moreRemaining} ` +
          `retainDelivery=${r.delivery.retainDeliveryDays}d ` +
          `share=${r.delivery.sharePercent}%/${r.guard.prune_max_share_percent}% ` +
          `prunable=${r.delivery.prunableTotal} pushes=${r.delivery.deliveryTotal}` +
          (r.delivery.overridden ? " overridden=true" : "") +
          (r.delivery.floorWaived
            ? ` FLOOR-WAIVED: ${r.delivery.floorWaivedReason ?? "under the row floor"}`
            : "") +
          (r.delivery.refused
            ? ` REFUSED: ${r.delivery.refusalReason ?? "over the ceiling"}`
            : "")
        );
      }
      case "notify_approvals": {
        // In the CRM's own tables only, like the two sweeps above, so it runs in one
        // transaction: either this pass's notices land or none of them do.
        //
        // The counters are the whole value of the line. `notified` is zero on a healthy
        // tenant and non-zero exactly when the audience MOVED — an officer appointed since
        // the last tick — which is the state this job exists for. `blocked` is the one
        // condition the product cannot fix for itself: a proposal nobody in the tenant may
        // decide, waiting on an administrator to appoint a second holder of the grant. It is
        // prefixed rather than folded in, like the relay's `LOST=`, so a non-zero value is
        // legible at a glance in a line that is otherwise all zeroes.
        const r = await withTenantContext(client, tenantId, (tx) =>
          // `this.now()` rather than the function's own default, like both sweeps above:
          // one clock per tick, and a job whose idea of "late" came from somewhere the
          // scheduler cannot control is a job no test can pin.
          notifyPendingApprovals(tx, tenantId, { asOf: this.now() }),
        );
        // 0180 (docs/ADR-0018): stock counts waiting for a manager. Re-asking the approver chain
        // on every pass is what makes escalation reach people: when a level's time is up the
        // next one up is told, once. Its own transaction, like the licence warnings.
        //
        // 0250 (docs/ADR-0025): marketing requests read the absence calendar too, and an absence
        // can begin or end between ticks — at 13:00, not at midnight — so who may decide a step
        // is asked again on every pass. A newcomer (a delegate as an absence starts) is told once.
        // In the stock counts' transaction rather than a third one: a transaction per tenant per
        // tick is most of this job's cost when nothing is waiting, and both sweeps are re-asked
        // in full on the next tick, so neither loses anything if the other rolls them back.
        //
        // 0280 (docs/ADR-0028): expense claims are routed by the absence calendar too — a claim
        // waiting on an away supervisor reaches their delegate — and an absence can start between
        // ticks, so the same transaction re-asks them.
        const { c, m, e } = await withTenantContext(client, tenantId, async (tx) => ({
          c: await notifyPendingCountApprovals(tx, tenantId),
          m: await notifyPendingMarketingApprovals(tx, tenantId, { asOf: this.now() }),
          e: await notifyPendingExpenseApprovals(tx, tenantId, { asOf: this.now() }),
        }));
        return (
          // 0064. An escalation is the loudest thing this job can report and the rarest:
          // it means a proposal passed its deadline undecided and everybody who could have
          // acted has now been told once, at `urgent`. First in the line for that reason.
          `${r.escalated > 0 ? `ESCALATED=${r.escalated} ` : ""}` +
          `${r.blocked > 0 ? `BLOCKED=${r.blocked} ` : ""}` +
          // A blocked proposal with nobody to tell is the end of the chain: the only
          // administrator is the person waiting. Named separately because it is the one
          // case where a non-zero `blocked` produced no notification and never will.
          `${r.unreportable > 0 ? `UNREPORTABLE=${r.unreportable} ` : ""}` +
          // 0250: every holder who could decide is away. Not blocked — they may still decide —
          // but an administrator has been told, so it is named.
          `${r.allAway > 0 ? `ALL-AWAY=${r.allAway} ` : ""}` +
          `pending=${r.pending} overdue=${r.overdue} ` +
          `notified=${r.notified} alreadyKnown=${r.alreadyKnown} ` +
          `countsPending=${c.pending} countApprovers=${c.told}` +
          // Only when there is something: a tenant with no marketing requests keeps its line.
          (m.pending > 0 || m.told > 0 ? ` marketingPending=${m.pending} marketingApprovers=${m.told}` : "") +
          (m.allAway > 0 ? ` MARKETING-ALL-AWAY=${m.allAway}` : "") +
          // 0280: administrators told that every decider of a step is away, once per episode.
          (m.adminsTold > 0 ? ` MARKETING-ADMINS-TOLD=${m.adminsTold}` : "") +
          (e.pending > 0 || e.told > 0 ? ` expensesPending=${e.pending} expenseApprovers=${e.told}` : "") +
          (e.allAway > 0 ? ` EXPENSES-ALL-AWAY=${e.allAway}` : "")
        );
      }
      case "referential_check": {
        // ADR-0001 Q1'S OTHER HALF, ten migrations after the table that was built to hold it.
        // One transaction, like the sweeps above: the rows of a sweep belong together, and a
        // partial one that committed half its findings would be indistinguishable from a
        // complete one.
        //
        // The counters are the whole value of the line, and two of the three are capitalised
        // because they are the ones that mean somebody has to act. `ORPHANS=` is a CRM row
        // naming a record its own mirror does not hold — 0005's two cases, an ERP deletion
        // nobody told us about or a write that got past validation. `UNVERIFIABLE=` is the
        // fail-closed arm: a mirror too stale to call anything an orphan, so nothing was
        // counted. A line of zeroes is the claim this job exists to be able to make.
        const r = await withTenantContext(client, tenantId, (tx) =>
          // `this.now()`, like every job above: one clock per tick, and a check whose idea
          // of "too stale" came from somewhere the scheduler cannot control is a check no
          // test can pin.
          runReferentialCheck(tx, tenantId, this.now()),
        );
        return `${r.summary}${r.notified > 0 ? ` notified=${String(r.notified)}` : ""}`;
      }
      case "sample_issue_poll": {
        const reader = this.options.stockMovements;
        if (reader === undefined) return "unconfigured: no ERP stock-movement reader";
        // One transaction for the tenant, one savepoint per location inside it (`pollIssues`),
        // so a location the ERP refuses to list does not lose the others' issues.
        const r = await withTenantContext(client, tenantId, (tx) => pollIssues(tx, tenantId, reader, this.now()));
        return (
          `${r.failed.length > 0 ? `FAILED=${String(r.failed.length)} ` : ""}` +
          `${r.awaitingLot > 0 ? `AWAITING_LOT=${String(r.awaitingLot)} ` : ""}` +
          `locations=${String(r.locations)} movements=${String(r.movementsRead)} new=${String(r.newMovements)} ` +
          `incremental=${String(r.incrementalReads)} full=${String(r.fullReads)} issues=${String(r.issuesCreated)} ` +
          `paired_link=${String(r.pairedByLink)} paired_reference=${String(r.pairedByReference)}`
        );
      }
      case "billing_trial": {
        const billing = this.options.billing;
        if (billing === undefined) return "off: CRM_BILLING is not on";
        // The tick's client, unwrapped: the starter opens its own tenant contexts around each
        // Stripe call, so no transaction is held open across a network round trip.
        const a = await billing.trial(tenantId, client);
        // Then the free first month of a company that added the CRM to a subscription it already
        // paid for (docs/ADR-0011): its $0 receipt, and the invoice for the rest of the period the
        // moment its thirty days are over. Every minute, so that charge is never a tick late.
        const f = await billing.freeMonth(tenantId, client);
        const trialLine = formatTrialAnswer(tenantId, a) ?? a.outcome;
        const freeLine = formatFreeMonthAnswer(tenantId, f);
        return freeLine === null ? trialLine : `${trialLine}; ${freeLine}`;
      }
      case "billing_reconcile": {
        const billing = this.options.billing;
        if (billing === undefined) return "off: CRM_BILLING is not on";
        const r = await billing.reconcile(tenantId, client);
        return formatBandResult(r) ?? `${r.outcome} users=${String(r.users)} band=${r.band ?? "-"}`;
      }
      case "sample_reconcile": {
        const r = await withTenantContext(client, tenantId, (tx) => reconcileAll(tx, tenantId, this.now()));
        return (
          `${r.withDifferences > 0 ? `DIFFERENCES=${String(r.withDifferences)} ` : ""}` +
          `reps=${String(r.reps)} notified=${String(r.notified)}`
        );
      }
      case "tenant_deletion_watch": {
        const tombstones = this.options.tombstones;
        if (tombstones === undefined) {
          // Not a failure. See the option's doc: the route may not exist and the read may not
          // be granted, and a job that failed on every tick for a deployment that cannot fix
          // it would bury the tenants that CAN be watched.
          return "unconfigured: no tombstone reader (the ERP needs --tenant-deletion-routes and a --tenant-tombstone-read-role this credential holds)";
        }
        // The tick's client, UNWRAPPED: `watchTenantDeletion` opens its own tenant context, and
        // the registry read it may do afterwards is of the RLS-exempt `crm.tenant` and must not
        // be inside one. That is exactly the state `execute` promises to hand every case —
        // outside a transaction and outside a context — which is why this works on a shared
        // connection rather than needing one of its own.
        return summariseTenantDeletionWatch(await watchTenantDeletion(client, tombstones, tenantId));
      }
      case "expense_post": {
        // The tick's client, deliberately NOT wrapped: the sweep opens one transaction per
        // claim, so one claim that cannot post must not roll back the ones that already did. It refuses a client that is already in a tenant context rather than
        // nesting a BEGIN inside one, which is why the wrapper is its job and not ours.
        //
        // Then the second half of the same job (docs/ADR-0003): a posted claim's ERP `Expense`
        // lands in `draft`, and the ERP's `submit` and `approve` are each a proposal a person
        // there approves. This pass asks for the next step once the previous one has executed,
        // and records the approval once `approve` has. Same job and not a new one because it is
        // the rest of "hand the claim to the ERP", it needs the same per-claim transactions,
        // and a job name is a CHECK-constrained vocabulary nothing else needs to grow for it.
        // After the posting sweep, so a claim posted this tick is in the same pass — its create
        // is not delivered yet, so it reads as waiting and files nothing early.
        const asOf = this.now();
        const posted = summariseExpensePostSweep(
          await sweepApprovedExpenseClaims(client, tenantId, { asOf }),
        );
        const approval = summariseErpApprovalPass(await advanceErpApprovals(client, tenantId, { asOf }));
        return `${posted} ; ${approval}`;
      }
      case "notify_dispatch": {
        // Asked FIRST, and outside the dispatcher guard, because the answer is about this
        // process's senders rather than about anything the dispatcher does — a deployment
        // with no dispatcher configured at all is exactly one that wants to hear that an
        // endpoint has appeared on a channel it cannot send.
        const coverage = await this.coverageChange(tenantId);

        const dispatcher = this.options.notifications;
        if (dispatcher === undefined) {
          return `no dispatcher configured; in-app notifications unaffected${coverage}`;
        }
        const r = await dispatcher.drainTenant(tenantId);
        const line =
          `claimed=${r.claimed} delivered=${r.delivered} retried=${r.retried} ` +
          `dead=${r.dead} pending=${r.pending}` +
          // Only when non-zero, like `LOST=` on the relay line: an orphan means somebody
          // removed a notification out from under a queued push, which is not an endpoint
          // problem and is not something a healthy deployment ever shows.
          (r.orphaned > 0 ? ` ORPHANED=${r.orphaned}` : "");
        // Probes ride this tick rather than a job of their own. A probe failure must not
        // fail the dispatch: the notifications went out, and an administrator's test-send
        // going unanswered is not a reason to engage the job's failure backoff and stop
        // delivering for this tenant.
        // The push queue after the endpoints, and like the probes it cannot fail the dispatch:
        // a phone that did not buzz is not a reason to stop delivering this tenant's webhooks.
        let pushLine = "";
        if (this.options.push !== undefined) {
          try {
            pushLine = ` | ${summarisePushDispatch(await this.options.push.drainTenant(tenantId))}`;
          } catch (err) {
            pushLine = ` | push FAILED: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        const probes = this.options.endpointProbes;
        if (probes === undefined) return `${line}${pushLine}${coverage}`;
        try {
          const p = await probes.runTenant(tenantId);
          if (p.claimed === 0) return `${line}${pushLine}${coverage}`;
          const verdicts = Object.entries(p.byVerdict)
            .filter(([, n]) => n > 0)
            .map(([v, n]) => `${v}=${String(n)}`)
            .join(" ");
          return (
            `${line}${pushLine} | probes=${p.claimed} ${verdicts}` +
            `${p.abandoned > 0 ? ` abandoned=${String(p.abandoned)}` : ""}${coverage}`
          );
        } catch (err) {
          return `${line}${pushLine} | probes FAILED: ${err instanceof Error ? err.message : String(err)}${coverage}`;
        }
      }
      case "snapshot_incremental":
      case "snapshot_full": {
        const mode = job === "snapshot_full" ? "full" : "incremental";
        const results = await this.options.refresher.refreshAll(tenantId, mode);
        const failed = results.filter((r): r is { snapshot: never; error: string } => "error" in r);
        if (failed.length > 0) {
          // Surfaced as a job failure so the backoff and the failure counter
          // engage; refreshAll already made sure the other snapshots still ran.
          throw new Error(`${failed.length} snapshot(s) failed: ${failed.map((f) => f.error).join("; ")}`);
        }
        const ok = results.filter((r): r is Exclude<typeof r, { error: string }> => !("error" in r));
        const upserted = ok.reduce((n, r) => n + r.upserted, 0);
        const deleted = ok.reduce((n, r) => n + r.deleted, 0);
        const rejected = ok.reduce((n, r) => n + r.rejected.length, 0);
        const read = ok.reduce((n, r) => n + r.read, 0);
        // `mode` is what we ASKED for. `degraded` is what the ERP could actually do, and
        // until it was reported this line said `mode=incremental` while the job paged
        // every record of every entity — the one human-visible signal asserting the
        // opposite of what happened. Named per snapshot, because which entities cannot be
        // read incrementally is the fact an operator acts on.
        const degraded = ok.filter((r) => r.degraded).map((r) => r.snapshot);
        return (
          `mode=${mode} read=${read} upserted=${upserted} deleted=${deleted} rejected=${rejected}` +
          (degraded.length === 0
            ? ""
            : ` UNBOUNDED: ${degraded.join(",")} published no filterable+sortable updated_at, ` +
              `so \`since\` bounded nothing and each was read in full; their high-water marks ` +
              `were NOT advanced, because a keyset walk over an unsorted view can skip rows`)
        );
      }
    }
  }
}
