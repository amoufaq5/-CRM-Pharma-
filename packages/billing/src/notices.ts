import { noticeText, raiseNotification, type NoticeText } from "@crm/notify";
import type { PoolClient } from "pg";

import { crmBand, type UserBandId } from "./catalog.js";

/**
 * What the company's CRM administrators are told about the band, in the inbox (and wherever their
 * endpoints route `billing_band_changed`). One notice per administrator per band reached: the dedup
 * key names the item, the event and the band, never a time, so an hourly reconciliation that finds
 * the same company still over the same cap tells nobody twice.
 */

export const BAND_NOTICE_EVENTS = ["moved_up", "moved_up_in_free_month", "over_trial_cap", "needs_quote", "move_up_not_configured"] as const;
export type BandNoticeEvent = (typeof BAND_NOTICE_EVENTS)[number];

export interface BandNotice {
  readonly event: BandNoticeEvent;
  readonly itemId: string;
  readonly fromBand: UserBandId;
  readonly toBand: UserBandId;
  readonly users: number;
  /** For a move inside the free first month (docs/ADR-0011): when it ends. */
  readonly freeUntil?: string | null;
}

/**
 * How loud a band notice is, and what it says in each language. The sentences are in `@crm/notify`'s
 * notice texts (docs/ADR-0027); the band's cap is read here, from the catalog, and handed over.
 */
export function bandNoticeText(n: BandNotice): { readonly text: NoticeText; readonly severity: "info" | "warning" } {
  const severity: "info" | "warning" = n.event === "moved_up" || n.event === "moved_up_in_free_month" ? "info" : "warning";
  return {
    severity,
    text: noticeText("billing_band_changed", {
      event: n.event,
      users: n.users,
      fromMaxUsers: crmBand(n.fromBand).maxUsers,
      toMaxUsers: crmBand(n.toBand).maxUsers,
      freeUntil: n.freeUntil ?? null,
    }),
  };
}

export async function notifyBandAdministrators(tx: PoolClient, tenantId: string, n: BandNotice): Promise<number> {
  const text = bandNoticeText(n);
  const { rows: admins } = await tx.query<{ rep_profile_id: string }>(
    "SELECT DISTINCT rep_profile_id::text AS rep_profile_id FROM crm.role_holders('administrator')",
  );
  let raised = 0;
  for (const admin of admins) {
    const r = await raiseNotification(tx, tenantId, {
      recipientRepProfileId: admin.rep_profile_id,
      kind: "billing_band_changed",
      severity: text.severity,
      text: text.text,
      dedupKey: `billing-band:${n.event}:${n.itemId}:${n.fromBand}:${n.toBand}`,
      payload: { event: n.event, fromBand: n.fromBand, toBand: n.toBand, users: n.users, ...(n.freeUntil != null ? { freeUntil: n.freeUntil } : {}) },
    });
    if (r.created) raised += 1;
  }
  return raised;
}

/**
 * A company's trial step that keeps failing (docs/ADR-0016, closing ADR-0010's open item). The
 * scheduler retries with backoff for ever, which is right for an outage and wrong for a fault
 * only a person can fix — a revoked key, a price Stripe does not know, an account Stripe has
 * closed — where the retries go on unseen. After `TRIAL_STUCK_AFTER_ATTEMPTS` failed attempts the
 * company's administrators are told, and told again roughly daily (every
 * `TRIAL_STUCK_REPEAT_ATTEMPTS` further failures at the hourly ceiling) while it stays stuck.
 */
export const TRIAL_STUCK_AFTER_ATTEMPTS = 5;
export const TRIAL_STUCK_REPEAT_ATTEMPTS = 24;

/** Whether the attempt that just failed, making `attempts` in all, is one the administrators hear about. */
export function trialStuckNoticeDue(attempts: number): boolean {
  if (attempts < TRIAL_STUCK_AFTER_ATTEMPTS) return false;
  return (attempts - TRIAL_STUCK_AFTER_ATTEMPTS) % TRIAL_STUCK_REPEAT_ATTEMPTS === 0;
}

/** Tells every current administrator that the trial step is stuck. Returns how many were raised. */
export async function notifyTrialStuck(tx: PoolClient, tenantId: string, attempts: number, reason: string): Promise<number> {
  const { rows: admins } = await tx.query<{ rep_profile_id: string }>(
    "SELECT DISTINCT rep_profile_id::text AS rep_profile_id FROM crm.role_holders('administrator')",
  );
  let raised = 0;
  for (const admin of admins) {
    const r = await raiseNotification(tx, tenantId, {
      recipientRepProfileId: admin.rep_profile_id,
      kind: "billing_trial_stuck",
      severity: "urgent",
      text: noticeText("billing_trial_stuck", { attempts, reason }),
      dedupKey: `billing-trial-stuck:${String(attempts)}`,
      payload: { attempts, reason: reason.slice(0, 300) },
    });
    if (r.created) raised += 1;
  }
  return raised;
}
