import { raiseNotification } from "@crm/notify";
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

function capText(band: UserBandId): string {
  const b = crmBand(band);
  return b.maxUsers === null ? "a quoted plan" : `the ${String(b.maxUsers)}-user band`;
}

export function bandNoticeText(n: BandNotice): { readonly subject: string; readonly body: string; readonly severity: "info" | "warning" } {
  switch (n.event) {
    case "moved_up":
      return {
        severity: "info",
        subject: `The CRM plan moved up to ${capText(n.toBand)}`,
        body:
          `${String(n.users)} people can now sign in to the CRM, more than ${capText(n.fromBand)} covers, so the plan moved to ` +
          `${capText(n.toBand)} at once. The difference for the rest of this billing period is invoiced now. Nobody was refused. ` +
          `If you disable logins, the plan moves back down at renewal.`,
      };
    case "moved_up_in_free_month":
      return {
        severity: "info",
        subject: `The CRM plan moved up to ${capText(n.toBand)}`,
        body:
          `${String(n.users)} people can now sign in to the CRM, more than ${capText(n.fromBand)} covers, so the plan moved to ` +
          `${capText(n.toBand)} at once. Your first CRM month is free${n.freeUntil != null ? ` until ${n.freeUntil.slice(0, 10)}` : ""}, ` +
          `so nothing is charged for the move now; when the free month ends, the rest of the billing period is invoiced at ` +
          `${capText(n.toBand)}. Nobody was refused.`,
      };
    case "over_trial_cap":
      return {
        severity: "warning",
        subject: "The CRM trial covers 10 users",
        body:
          `${String(n.users)} people can now sign in to the CRM and the trial covers ${capText(n.fromBand)}. Nobody was refused. ` +
          `The plan moves to ${capText(n.toBand)} when the trial ends and a card is on file.`,
      };
    case "needs_quote":
      return {
        severity: "warning",
        subject: "The CRM needs a quoted plan",
        body:
          `${String(n.users)} people can now sign in to the CRM, more than the largest listed band covers (200). Nobody was refused. ` +
          `Ask CrossEngin for a quoted plan; until then the current plan stays as it is.`,
      };
    case "move_up_not_configured":
      return {
        severity: "warning",
        subject: "The CRM plan could not be moved up",
        body:
          `${String(n.users)} people can now sign in to the CRM, more than ${capText(n.fromBand)} covers. Nobody was refused. ` +
          `This deployment has no Stripe key, so the plan was not changed; the operator has been told in the log.`,
      };
  }
}

/** Tells every current administrator once. Returns how many new notices were raised. */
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
      subject: text.subject,
      body: text.body,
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
      subject: "Setting up this company's CRM subscription keeps failing",
      body:
        `The CRM has tried ${String(attempts)} times to set up this company's CRM line in Stripe and each attempt failed. ` +
        `The last answer was: ${reason.slice(0, 300)}. It keeps trying; whoever runs the deployment's Stripe account needs to fix the cause.`,
      dedupKey: `billing-trial-stuck:${String(attempts)}`,
      payload: { attempts, reason: reason.slice(0, 300) },
    });
    if (r.created) raised += 1;
  }
  return raised;
}
