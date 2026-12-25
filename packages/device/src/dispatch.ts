import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { MAX_ATTEMPTS, nextDelayMs, type WebhookPayload } from "@crm/notify";

import { revokeDeviceById } from "./devices.js";
import { PUSH_URL_PREFIX, type PushOutcome, type PushSender } from "./sender.js";

/**
 * Draining the push queue (0090).
 *
 * @crm/notify's dispatcher discipline, copied rather than shared because the queue is
 * different: claim with `FOR UPDATE SKIP LOCKED` and move `next_attempt_at` forward in the same
 * statement, make the external call between two short transactions, settle. Backoff and the
 * attempt ceiling are notify's own (`nextDelayMs`, `MAX_ATTEMPTS`) — one curve for "a
 * destination is briefly down", not two.
 *
 * Three things a webhook delivery does not need and a push does:
 *
 *   * EXPIRY. A push queued yesterday that has not left is not news any more; sending it now
 *     buzzes a phone about something the rep has already seen in the app. Older than a day is
 *     `expired`, and never sent.
 *   * SKIP WHEN IT IS NO LONGER NEEDED. A notification the rep has already READ (on another
 *     phone, or in the app) or that has been pruned or erased is `skipped`. The check happens
 *     in the claim, so a push is never sent for something that stopped mattering.
 *   * REVOKE A DEAD TOKEN. FCM's `UNREGISTERED` means the app was uninstalled. The registration
 *     is ended there and then, and the device's other queued pushes are skipped with it.
 */

/** A push is news for a day. Older and still unsent, it is expired rather than sent. */
export const PUSH_EXPIRY_MS = 24 * 3_600_000;
/** Settled rows are kept a week, for "did my phone get it" questions, then pruned. */
export const PUSH_RETENTION_MS = 7 * 24 * 3_600_000;

export interface ClaimedPush {
  readonly id: string;
  readonly notification_id: string;
  readonly device_id: string;
  readonly kind: string;
  readonly attempts: number;
  readonly token: string;
  /** The push title's language: the reader's chosen language, else the device's (docs/ADR-0029). */
  readonly locale: string;
  readonly rep_profile_id: string;
  readonly created_at: Date;
}

/** Settles what should not be sent, before anything is claimed. Returns the counts. */
export async function settleUnsendable(
  tx: PoolClient,
  tenantId: string,
  now: Date,
): Promise<{ expired: number; skipped: number }> {
  const expired = await tx.query(
    `UPDATE crm.push_delivery
        SET state = 'expired', settled_at = $2,
            last_error = 'not sent within a day of the notification, so it is no longer news'
      WHERE tenant_id = $1 AND state IN ('pending', 'in_flight') AND created_at <= $3`,
    [tenantId, now, new Date(now.getTime() - PUSH_EXPIRY_MS)],
  );
  const skipped = await tx.query(
    `WITH why AS (
       SELECT p.id,
              CASE
                WHEN d.revoked_at IS NOT NULL THEN 'the device registration ended before this was sent'
                WHEN n.id IS NULL THEN 'the notification no longer exists'
                WHEN n.read_at IS NOT NULL THEN 'the notification was already read'
              END AS reason
         FROM crm.push_delivery p
         JOIN crm.push_device d ON d.tenant_id = p.tenant_id AND d.id = p.device_id
         LEFT JOIN crm.notification n ON n.tenant_id = p.tenant_id AND n.id = p.notification_id
        WHERE p.tenant_id = $1 AND p.state IN ('pending', 'in_flight')
     )
     UPDATE crm.push_delivery p
        SET state = 'skipped', settled_at = $2, last_error = why.reason
       FROM why
      WHERE p.id = why.id AND why.reason IS NOT NULL`,
    [tenantId, now],
  );
  return { expired: expired.rowCount ?? 0, skipped: skipped.rowCount ?? 0 };
}

export async function claimDuePushes(
  tx: PoolClient,
  tenantId: string,
  now: Date,
  limit = 50,
  random: () => number = Math.random,
): Promise<readonly ClaimedPush[]> {
  const { rows } = await tx.query<ClaimedPush>(
    `WITH due AS (
       SELECT p.id
         FROM crm.push_delivery p
        WHERE p.tenant_id = $1 AND p.state IN ('pending', 'in_flight') AND p.next_attempt_at <= $2
        ORDER BY p.next_attempt_at, p.seq
        LIMIT $3
        FOR UPDATE SKIP LOCKED
     ),
     claimed AS (
       UPDATE crm.push_delivery p
          SET state = 'in_flight', attempts = p.attempts + 1,
              next_attempt_at = $2::timestamptz + ($4 || ' milliseconds')::interval
        WHERE p.id IN (SELECT id FROM due)
        RETURNING p.id, p.tenant_id, p.notification_id, p.device_id, p.kind, p.attempts, p.seq, p.created_at
     )
     -- The title's language is the reader's own choice where they have made one (crm.rep_language,
     -- docs/ADR-0029), else the phone's. Not the company default: a person who never chose is
     -- better served by the language their phone is set to than by a company-wide guess.
     SELECT c.id, c.notification_id, c.device_id, c.kind, c.attempts, c.created_at,
            d.token, COALESCE(l.locale, d.locale) AS locale, d.rep_profile_id
       FROM claimed c
       JOIN crm.push_device d ON d.tenant_id = c.tenant_id AND d.id = c.device_id
       LEFT JOIN crm.rep_language l ON l.tenant_id = d.tenant_id AND l.rep_profile_id = d.rep_profile_id
      ORDER BY c.seq`,
    [tenantId, now, limit, nextDelayMs(1, random)],
  );
  return rows;
}

export interface PushDispatchResult {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly dead: number;
  readonly expired: number;
  readonly skipped: number;
  /** Registrations ended because FCM said the token is dead. */
  readonly revoked: number;
  readonly pruned: number;
  readonly pending: number;
}

export interface PushDispatcherOptions {
  readonly pool: Pool;
  /**
   * Null when this deployment has no FCM credential. The queue is still kept: pushes are
   * expired, skipped and pruned on the same schedule, so a server with no push configured does
   * not accumulate a row per notification per phone for ever. Nothing is claimed or sent.
   */
  readonly sender: PushSender | null;
  /** The NAME of the environment variable holding the service-account key. */
  readonly secretEnv: string;
  readonly batchSize?: number;
  readonly now?: () => Date;
  readonly random?: () => number;
}

/**
 * The payload handed to the sender. Built here from the push row alone — no subject, no body,
 * no recipient name — so even a sender that read them would find nothing (see sender.ts).
 */
export function pushPayload(tenantId: string, push: ClaimedPush): WebhookPayload {
  return {
    deliveryId: push.id,
    notificationId: push.notification_id,
    tenantId,
    kind: push.kind as WebhookPayload["kind"],
    severity: "info",
    subject: "",
    body: "",
    recipient: { repProfileId: push.rep_profile_id, displayName: "" },
    subjectRef: { table: null, id: null },
    payload: { locale: push.locale },
    createdAt: push.created_at.toISOString(),
  };
}

export class PushDispatcher {
  constructor(private readonly opts: PushDispatcherOptions) {}

  async drainTenant(tenantId: string): Promise<PushDispatchResult> {
    const now = this.opts.now ?? ((): Date => new Date());
    const random = this.opts.random ?? Math.random;
    const client = await this.opts.pool.connect();
    let delivered = 0;
    let retried = 0;
    let dead = 0;
    let revoked = 0;
    try {
      const unsendable = await withTenantContext(client, tenantId, (tx) => settleUnsendable(tx, tenantId, now()));
      const sender = this.opts.sender;
      const claimed =
        sender === null
          ? []
          : await withTenantContext(client, tenantId, (tx) => claimDuePushes(tx, tenantId, now(), this.opts.batchSize ?? 50, random));

      // Devices ended during THIS pass. A batch can hold two pushes for one phone; once FCM has
      // said the first token is dead, the second is already settled `skipped` by the revocation
      // and must not be sent to a token we have just been told is gone.
      const gone = new Set<string>();
      for (const push of claimed) {
        if (gone.has(push.device_id)) continue;
        if (sender === null) break;
        const outcome: PushOutcome = await sender.send(pushPayload(tenantId, push), {
          id: push.device_id,
          url: `${PUSH_URL_PREFIX}${push.token}`,
          secretEnv: this.opts.secretEnv,
        });
        await withTenantContext(client, tenantId, async (tx) => {
          const at = now();
          if (outcome.kind === "delivered") {
            await tx.query(
              `UPDATE crm.push_delivery SET state = 'delivered', settled_at = $2, last_status = $3, last_error = NULL
                WHERE id = $1`,
              [push.id, at, outcome.status ?? null],
            );
            await tx.query(`UPDATE crm.push_device SET last_push_at = $3 WHERE tenant_id = $1 AND id = $2`, [
              tenantId,
              push.device_id,
              at,
            ]);
            delivered += 1;
            return;
          }
          const dies = outcome.kind === "dead" || push.attempts >= MAX_ATTEMPTS;
          if (dies) {
            await tx.query(
              `UPDATE crm.push_delivery SET state = 'dead', settled_at = $2, last_status = $3, last_error = left($4, 2000)
                WHERE id = $1`,
              [
                push.id,
                at,
                outcome.status ?? null,
                outcome.kind === "dead" ? (outcome.error ?? "failed") : `${outcome.error ?? "failed"} (gave up after ${push.attempts} attempts)`,
              ],
            );
            dead += 1;
          } else {
            await tx.query(
              `UPDATE crm.push_delivery
                  SET state = 'pending', last_status = $3, last_error = left($4, 2000),
                      next_attempt_at = $2::timestamptz + ($5 || ' milliseconds')::interval
                WHERE id = $1`,
              [push.id, at, outcome.status ?? null, outcome.error ?? null, nextDelayMs(push.attempts, random)],
            );
            retried += 1;
          }
          if (outcome.deviceGone !== undefined) {
            gone.add(push.device_id);
            if (await revokeDeviceById(tx, tenantId, push.device_id, outcome.deviceGone, at)) revoked += 1;
          }
        });
      }

      const after = await withTenantContext(client, tenantId, async (tx) => {
        const pruned = await tx.query(
          `DELETE FROM crm.push_delivery
            WHERE tenant_id = $1 AND state NOT IN ('pending', 'in_flight') AND settled_at <= $2`,
          [tenantId, new Date(now().getTime() - PUSH_RETENTION_MS)],
        );
        const { rows } = await tx.query<{ n: string }>(
          `SELECT count(*) AS n FROM crm.push_delivery WHERE tenant_id = $1 AND state IN ('pending', 'in_flight')`,
          [tenantId],
        );
        return { pruned: pruned.rowCount ?? 0, pending: Number(rows[0]!.n) };
      });

      return {
        claimed: claimed.length,
        delivered,
        retried,
        dead,
        expired: unsendable.expired,
        skipped: unsendable.skipped,
        revoked,
        pruned: after.pruned,
        pending: after.pending,
      };
    } finally {
      client.release();
    }
  }
}

/** One line for the scheduler's log. Zeroes are left out except the two that always matter. */
export function summarisePushDispatch(r: PushDispatchResult): string {
  const parts = [`push claimed=${r.claimed}`, `delivered=${r.delivered}`];
  if (r.retried > 0) parts.push(`retried=${r.retried}`);
  if (r.dead > 0) parts.push(`dead=${r.dead}`);
  if (r.expired > 0) parts.push(`expired=${r.expired}`);
  if (r.skipped > 0) parts.push(`skipped=${r.skipped}`);
  if (r.revoked > 0) parts.push(`REVOKED=${r.revoked}`);
  if (r.pruned > 0) parts.push(`pruned=${r.pruned}`);
  parts.push(`pending=${r.pending}`);
  return parts.join(" ");
}
