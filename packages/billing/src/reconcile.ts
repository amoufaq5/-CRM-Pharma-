import { withTenantContext } from "@crm/db";
import type { Pool, PoolClient } from "pg";

import { snapshotOf, type BillingSnapshot, type CrmLine } from "./access.js";
import { bandForUsers, bandIsAbove, lookupKey, type UserBandId } from "./catalog.js";
import { notifyBandAdministrators, type BandNoticeEvent } from "./notices.js";
import { isFreeMonthOpen } from "./free-month.js";
import { countBillableUsers, lockFreeMonth, readBillingAccount, readFreeMonth, recordSnapshot } from "./store.js";
import type { StripeApi, StripePriceDirectory } from "./stripe.js";

/**
 * Counts a company's CRM users against its `crm_pharma` band and moves the line when it must.
 *
 * The accepted rules, and nothing else: each module counts its own users; going over a band moves
 * the company up a band AT ONCE, prorated, and tells its administrators; going under waits for
 * renewal; over 200 users is quoted; NOBODY IS EVER REFUSED — this runs after the login was enabled
 * and cannot fail it. With no Stripe key nothing is called and the situation is reported.
 *
 * Runs when a login is enabled (the API, fire-and-forget after the write commits) and hourly per
 * tenant (the scheduler's `billing_reconcile`). Two passes for one company coalesce into one more,
 * so an eleventh login enabled during a pass is still counted — the ERP's `BandReconciler` shape.
 */

/** How long before renewal a move down is made: it then changes only the next period's price. */
export const DOWNGRADE_LEAD_MS = 24 * 60 * 60 * 1000;

export const BAND_OUTCOMES = [
  "no_subscription",
  "no_crm_line",
  "within_band",
  "moved_up",
  "move_up_not_configured",
  "move_up_failed",
  "needs_quote",
  "over_trial_cap",
  "lapsed_not_moved",
  "price_missing",
  "downgrade_waits",
  "moved_down",
  "move_down_failed",
] as const;
export type BandOutcome = (typeof BAND_OUTCOMES)[number];

export interface BandResult {
  readonly tenantId: string;
  readonly users: number;
  readonly band: UserBandId | null;
  readonly target: UserBandId | null;
  readonly outcome: BandOutcome;
  readonly detail: string | null;
  /** New administrator notices raised by this pass. */
  readonly notified: number;
}

/** The outcomes an operator must act on; logged at warning. */
export const BAND_OUTCOME_NEEDS_OPERATOR: Readonly<Record<BandOutcome, boolean>> = Object.freeze({
  no_subscription: false,
  no_crm_line: false,
  within_band: false,
  moved_up: false,
  move_up_not_configured: true,
  move_up_failed: true,
  needs_quote: true,
  over_trial_cap: false,
  lapsed_not_moved: false,
  price_missing: true,
  downgrade_waits: false,
  moved_down: false,
  move_down_failed: true,
});

export interface BandReconcilerOptions {
  readonly pool: Pool;
  /** Null when no Stripe key is configured: nothing is called, and every move is reported. */
  readonly stripe: StripeApi | null;
  readonly prices: StripePriceDirectory | null;
  readonly now?: () => Date;
  readonly downgradeLeadMs?: number;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class BandReconciler {
  private readonly inFlight = new Map<string, Promise<BandResult>>();
  private readonly rerun = new Set<string>();

  constructor(private readonly opts: BandReconcilerOptions) {}

  private now(): Date {
    return (this.opts.now ?? ((): Date => new Date()))();
  }

  /**
   * `held`: a connection the caller holds outside any transaction (the scheduler's tick client),
   * used instead of taking one from the pool.
   */
  async reconcile(tenantId: string, held?: PoolClient): Promise<BandResult> {
    const running = this.inFlight.get(tenantId);
    if (running !== undefined) {
      this.rerun.add(tenantId);
      return running;
    }
    const pass = (async (): Promise<BandResult> => {
      try {
        let result = await this.pass(tenantId, held);
        while (this.rerun.delete(tenantId)) result = await this.pass(tenantId, held);
        return result;
      } finally {
        this.inFlight.delete(tenantId);
      }
    })();
    this.inFlight.set(tenantId, pass);
    return pass;
  }

  /** Fire-and-forget for a login write: never throws into the caller, reports instead. */
  trigger(tenantId: string, onDone: (r: BandResult) => void, onError: (err: unknown) => void): void {
    this.reconcile(tenantId).then(onDone, onError);
  }

  private async pass(tenantId: string, held?: PoolClient): Promise<BandResult> {
    const client = held ?? (await this.opts.pool.connect());
    try {
      const { snapshot, users } = await withTenantContext(client, tenantId, async (tx) => ({
        snapshot: await readBillingAccount(tx, tenantId),
        users: await countBillableUsers(tx),
      }));
      const result = (outcome: BandOutcome, line: CrmLine | null, target: UserBandId | null, detail: string | null = null, notified = 0): BandResult => ({
        tenantId,
        users,
        band: line?.band ?? null,
        target,
        outcome,
        detail,
        notified,
      });
      if (snapshot === null) return result("no_subscription", null, null);
      const line = snapshot.crmLine;
      if (line === null) return result("no_crm_line", null, null);
      const target = bandForUsers(users);
      // A quoted line is the quote's: nothing here moves a company onto or off one.
      if (line.band === "quoted") return result("within_band", line, target);

      const notify = async (event: BandNoticeEvent, toBand: UserBandId, freeUntil: string | null = null): Promise<number> =>
        withTenantContext(client, tenantId, (tx) =>
          notifyBandAdministrators(tx, tenantId, { event, itemId: line.itemId, fromBand: line.band, toBand, users, freeUntil }),
        );

      const over = line.maxUsers !== null && users > line.maxUsers;
      if (over) {
        if (target === "quoted") return result("needs_quote", line, target, null, await notify("needs_quote", target));
        if (snapshot.status === "trialing") {
          // No card, so nothing to charge: the company is told, and the line moves at conversion.
          return result("over_trial_cap", line, target, null, await notify("over_trial_cap", target));
        }
        // A lapsed company owes money first.
        if (snapshot.status !== "active") return result("lapsed_not_moved", line, target, `status ${snapshot.status}`);
        if (this.opts.stripe === null || this.opts.prices === null) {
          return result("move_up_not_configured", line, target, null, await notify("move_up_not_configured", target));
        }
        const key = lookupKey("crm_pharma", target, line.interval);
        let priceId: string | null;
        try {
          priceId = await this.opts.prices.priceIdFor(key);
        } catch (err) {
          return result("move_up_failed", line, target, errText(err));
        }
        if (priceId === null) return result("price_missing", line, target, key);
        const stripe = this.opts.stripe;
        const toPrice = priceId;
        let freeUntil: string | null;
        try {
          freeUntil = await withTenantContext(client, tenantId, async (tx) => {
            // Under the free month's lock: the settlement either ran before this (and the move is
            // prorated like any other) or runs after it (and charges the band reached).
            await lockFreeMonth(tx, tenantId);
            const fm = await readFreeMonth(tx, tenantId);
            const free = fm !== null && isFreeMonthOpen(fm) && fm.itemId === line.itemId;
            // `always_invoice`: the move takes effect now and the prorated difference is invoiced
            // now — on an annual line `create_prorations` would leave it a year. Inside the free
            // month (docs/ADR-0011) it is `none`: the free time is not charged at either band, and
            // the month's end invoices the rest of the period at the band reached.
            await stripe.updateSubscriptionItemPrice({
              itemId: line.itemId,
              priceId: toPrice,
              prorationBehavior: free ? "none" : "always_invoice",
              idempotencyKey: `crm-band-up-${line.itemId}-${target}${free ? "-free-month" : ""}`,
            });
            return free ? fm.freeUntil : null;
          });
        } catch (err) {
          return result("move_up_failed", line, target, errText(err));
        }
        await this.refresh(client, snapshot);
        return freeUntil === null
          ? result("moved_up", line, target, null, await notify("moved_up", target))
          : result("moved_up", line, target, `in the free month, until ${freeUntil}: nothing charged now`, await notify("moved_up_in_free_month", target, freeUntil));
      }

      if (bandIsAbove(line.band, target)) {
        // Under the band: the period has been paid at this band, so the move waits for renewal and
        // is made in the last day before it with no proration, changing only the next period.
        const periodEnd = line.currentPeriodEnd ?? snapshot.currentPeriodEnd;
        const lead = this.opts.downgradeLeadMs ?? DOWNGRADE_LEAD_MS;
        const due = periodEnd !== null && Date.parse(periodEnd) - this.now().getTime() <= lead && snapshot.status === "active";
        if (!due || this.opts.stripe === null || this.opts.prices === null) {
          return result("downgrade_waits", line, target, periodEnd === null ? null : `renewal ${periodEnd}`);
        }
        const key = lookupKey("crm_pharma", target, line.interval);
        let priceId: string | null;
        try {
          priceId = await this.opts.prices.priceIdFor(key);
        } catch (err) {
          return result("move_down_failed", line, target, errText(err));
        }
        if (priceId === null) return result("price_missing", line, target, key);
        try {
          await this.opts.stripe.updateSubscriptionItemPrice({
            itemId: line.itemId,
            priceId,
            prorationBehavior: "none",
            idempotencyKey: `crm-band-down-${line.itemId}-${target}-${periodEnd ?? "none"}`,
          });
        } catch (err) {
          return result("move_down_failed", line, target, errText(err));
        }
        await this.refresh(client, snapshot);
        return result("moved_down", line, target);
      }
      return result("within_band", line, target);
    } finally {
      if (held === undefined) client.release();
    }
  }

  /** Reads the subscription back after a move, so the next count is against the new band without waiting for a webhook. */
  private async refresh(client: PoolClient, snap: BillingSnapshot): Promise<void> {
    if (this.opts.stripe === null) return;
    try {
      const sub = await this.opts.stripe.retrieveSubscription(snap.stripeSubscriptionId);
      await withTenantContext(client, snap.tenantId, (tx) => recordSnapshot(tx, snapshotOf(snap.tenantId, sub, this.now())));
    } catch {
      // The move landed; the webhook will carry the new band. A failed read-back costs one stale
      // hour at most, and must not turn a successful move into a reported failure.
    }
  }
}

/** One log line for a pass that is not simply within its band. Null when there is nothing to say. */
export function formatBandResult(r: BandResult): string | null {
  if (r.outcome === "within_band" || r.outcome === "no_subscription" || r.outcome === "no_crm_line") return null;
  return (
    `tenant ${r.tenantId}, ${String(r.users)} user(s): crm_pharma ${r.band ?? "-"}→${r.target ?? "-"}: ${r.outcome}` +
    (r.detail !== null ? ` (${r.detail})` : "") +
    (r.notified > 0 ? ` notified=${String(r.notified)}` : "")
  );
}
