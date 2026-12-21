import { withTenantContext } from "@crm/db";
import type { Pool, PoolClient } from "pg";

import { crmLineOf, snapshotOf } from "./access.js";
import {
  CRM_FIRST_MONTH_FREE,
  CRM_TENANT_METADATA_KEY,
  CRM_TRIAL,
  ERP_TENANT_METADATA_KEY,
  FREE_MONTH_METADATA,
  TENANT_METADATA_KEY,
  lookupKey,
  type BillingInterval,
} from "./catalog.js";
import { ensureFirstMonthCoupon, FREE_MONTH_MS } from "./free-month.js";
import { notifyTrialStuck, trialStuckNoticeDue } from "./notices.js";
import {
  administratorEmail,
  ensureTrialStep,
  markFreeMonthGranted,
  markTrialCustomer,
  markTrialDone,
  markTrialFailed,
  promiseFreeMonth,
  readFreeMonth,
  recordSnapshot,
  tenantDisplayName,
  type TrialStep,
} from "./store.js";
import type { StripeApi, StripeCustomer, StripePriceDirectory, StripeSubscription } from "./stripe.js";

/**
 * Gives a company its `crm_pharma` line the first time the CRM sees it.
 *
 * A company is provisioned by hand (`INSERT INTO crm.tenant`), so this cannot be part of
 * provisioning and must never fail it: the scheduler's `billing_trial` job ensures one
 * `crm.billing_trial_start` row per tenant and carries it forward, retrying with backoff while
 * Stripe is unreachable. Every call is idempotent: Stripe idempotency keys per tenant, and a search
 * for what an earlier attempt may have created before anything new is created.
 *
 * Three cases, decided by what Stripe already holds for the company (one customer, one subscription):
 *
 *  - NO CUSTOMER, or a customer with no live subscription: a 30-day trial subscription carrying the
 *    10-user monthly CRM line, no card, canceled at the trial's end if none is added — which starts
 *    the read-only grace rather than leaving an unpaid invoice.
 *  - A LIVE SUBSCRIPTION WITHOUT A CRM LINE (the company buys the ERP): the CRM line is ADDED to it,
 *    rather than a second customer or subscription. On a TRIALING subscription the subscription's
 *    own trial covers it; on an ACTIVE one — monthly or annual, the company already pays — it gets
 *    the free first month (`free-month.ts`, docs/ADR-0011): Stripe trials a subscription, not an item.
 *  - A LIVE SUBSCRIPTION WITH A CRM LINE: adopted; nothing is created.
 *
 * The company's metadata gets `crm_tenant_id` beside the ERP's `erp_tenant_id`, both naming the
 * same id (in this CRM a tenant's id is the ERP tenant's id).
 */

export const TRIAL_RETRY_BASE_MS = 60 * 1000;
export const TRIAL_RETRY_MAX_MS = 60 * 60 * 1000;
/** With no Stripe key there is nothing to retry until a deployment adds one; asked again hourly. */
export const TRIAL_NOT_CONFIGURED_RECHECK_MS = 60 * 60 * 1000;

export function trialBackoffMs(attemptsSoFar: number): number {
  return Math.min(TRIAL_RETRY_MAX_MS, TRIAL_RETRY_BASE_MS * 2 ** Math.min(attemptsSoFar, 16));
}

/** Statuses a subscription is still the company's subscription in. */
const LIVE_STATUSES = new Set(["trialing", "active", "past_due", "unpaid", "paused", "incomplete"]);

export type TrialAnswer =
  | { readonly outcome: "already_done"; readonly status: "started" | "adopted" }
  | { readonly outcome: "not_due"; readonly nextAttemptAt: string }
  | { readonly outcome: "not_configured" }
  | { readonly outcome: "started"; readonly how: "new_subscription" | "added_to_subscription"; readonly subscriptionId: string; readonly trialEnd: string | null }
  | { readonly outcome: "adopted"; readonly subscriptionId: string }
  | { readonly outcome: "failed"; readonly reason: string; readonly nextAttemptAt: string };

export interface TrialStarterOptions {
  readonly pool: Pool;
  readonly stripe: StripeApi | null;
  readonly prices: StripePriceDirectory | null;
  readonly now?: () => Date;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class TrialStarter {
  constructor(private readonly opts: TrialStarterOptions) {}

  private now(): Date {
    return (this.opts.now ?? ((): Date => new Date()))();
  }

  /**
   * One pass for one company: ensure its row, and move it forward if it is due. Never throws for
   * Stripe. `held` is a connection the caller already holds outside any transaction — the
   * scheduler's tick client — so a pass does not open a second one; without it, one is taken from
   * the pool and released.
   */
  async run(tenantId: string, held?: PoolClient): Promise<TrialAnswer> {
    const client = held ?? (await this.opts.pool.connect());
    try {
      const now = this.now();
      const step = await withTenantContext(client, tenantId, (tx) => ensureTrialStep(tx, tenantId, now));
      if (step.status === "started" || step.status === "adopted") return { outcome: "already_done", status: step.status };
      if (Date.parse(step.nextAttemptAt) > now.getTime()) return { outcome: "not_due", nextAttemptAt: step.nextAttemptAt };
      if (this.opts.stripe === null || this.opts.prices === null) {
        const next = new Date(now.getTime() + TRIAL_NOT_CONFIGURED_RECHECK_MS);
        await withTenantContext(client, tenantId, (tx) =>
          markTrialFailed(tx, tenantId, "no Stripe API key is configured, so nothing was created in Stripe", next, false),
        );
        return { outcome: "not_configured" };
      }
      try {
        return await this.attempt(client, step, this.opts.stripe, this.opts.prices, now);
      } catch (err) {
        const reason = errText(err);
        const next = new Date(now.getTime() + trialBackoffMs(step.attempts));
        const attempts = step.attempts + 1;
        await withTenantContext(client, tenantId, async (tx) => {
          await markTrialFailed(tx, tenantId, reason, next);
          if (trialStuckNoticeDue(attempts)) await notifyTrialStuck(tx, tenantId, attempts, reason);
        });
        return { outcome: "failed", reason, nextAttemptAt: next.toISOString() };
      }
    } finally {
      if (held === undefined) client.release();
    }
  }

  private async attempt(
    client: PoolClient,
    step: TrialStep,
    stripe: StripeApi,
    prices: StripePriceDirectory,
    now: Date,
  ): Promise<TrialAnswer> {
    const tenantId = step.tenantId;
    const tenantMetadata = { [CRM_TENANT_METADATA_KEY]: tenantId, [ERP_TENANT_METADATA_KEY]: tenantId };

    const customer = await this.findOrCreateCustomer(client, step, stripe, tenantMetadata);
    if (customer.metadata[CRM_TENANT_METADATA_KEY] !== tenantId) {
      // A customer the ERP made: it names the company by `erp_tenant_id`. Add the CRM's key beside
      // it — before the row remembers the customer, so a failure here is retried rather than skipped.
      await stripe.updateCustomerMetadata(customer.id, { [CRM_TENANT_METADATA_KEY]: tenantId });
    }
    if (step.stripeCustomerId !== customer.id) {
      await withTenantContext(client, tenantId, (tx) => markTrialCustomer(tx, tenantId, customer.id));
    }

    const subs = await stripe.listSubscriptions(customer.id);
    const live = subs.filter((s) => LIVE_STATUSES.has(s.status));
    if (live.length > 1) {
      // One subscription per company is the model; two live ones is a state a person must settle,
      // and adding the CRM to either would be a guess about which one the company pays.
      throw new Error(
        `customer ${customer.id} has ${String(live.length)} live subscriptions (${live.map((s) => s.id).join(", ")}); ` +
          `the model is one per company — cancel the extra one in Stripe`,
      );
    }
    const existing = live[0];

    if (existing !== undefined) {
      await this.ensureSubscriptionMetadata(stripe, existing, tenantId);
      const existingLine = crmLineOf(existing);
      if (existingLine !== null) {
        // An earlier attempt of OURS may have added the line and stopped before writing it down:
        // the promised free month says so, and the attempt is finished rather than called adoption.
        const promised = await withTenantContext(client, tenantId, (tx) => readFreeMonth(tx, tenantId));
        if (promised !== null && promised.status === "promised" && promised.subscriptionId === existing.id) {
          const granted = await this.grant(client, tenantId, existing, existingLine.itemId, now);
          await this.record(client, tenantId, existing, now);
          await withTenantContext(client, tenantId, (tx) =>
            markTrialDone(tx, tenantId, { status: "started", outcome: "added_to_subscription", customerId: customer.id, subscriptionId: existing.id, at: now }),
          );
          return { outcome: "started", how: "added_to_subscription", subscriptionId: existing.id, trialEnd: granted };
        }
        await this.record(client, tenantId, existing, now);
        await withTenantContext(client, tenantId, (tx) =>
          markTrialDone(tx, tenantId, { status: "adopted", outcome: "adopted_existing", customerId: customer.id, subscriptionId: existing.id, at: now }),
        );
        return { outcome: "adopted", subscriptionId: existing.id };
      }
      if (existing.status !== "trialing" && existing.status !== "active") {
        // A lapsed or paused subscription owes money first; adding the CRM to it now would bill a
        // company that cannot pay for what it has. Retried until it is settled.
        throw new Error(`the company's subscription ${existing.id} is ${existing.status}; the CRM line is added once it is active again`);
      }
      // The ERP's interval decides the CRM's: one invoice per period for the company.
      const interval = intervalOf(existing);
      const key = lookupKey("crm_pharma", CRM_TRIAL.band, interval);
      const priceId = await prices.priceIdFor(key);
      if (priceId === null) {
        throw new Error(`no active Stripe price carries ${key}; run the ERP's 'operate-server stripe-catalog'`);
      }
      if (!freeMonthApplies(existing.status)) {
        // Trialing: the subscription's own trial covers the line; nothing is prorated or invoiced.
        await stripe.addSubscriptionItem({ subscriptionId: existing.id, priceId, prorationBehavior: "none", idempotencyKey: `crm-trial-item-${tenantId}` });
        const after = await stripe.retrieveSubscription(existing.id);
        await this.record(client, tenantId, after, now);
        await withTenantContext(client, tenantId, (tx) =>
          markTrialDone(tx, tenantId, { status: "started", outcome: "added_to_subscription", customerId: customer.id, subscriptionId: existing.id, at: now }),
        );
        return { outcome: "started", how: "added_to_subscription", subscriptionId: existing.id, trialEnd: after.trialEnd === null ? null : new Date(after.trialEnd * 1000).toISOString() };
      }
      // Active: the company already pays. Its free month is promised BEFORE the item is added, so
      // an attempt that adds the item and stops before writing it down is recognised by the next.
      await withTenantContext(client, tenantId, (tx) =>
        promiseFreeMonth(tx, { tenantId, subscriptionId: existing.id, interval, grantedAt: now, freeUntil: new Date(now.getTime() + FREE_MONTH_MS) }),
      );
      await ensureFirstMonthCoupon(stripe);
      await stripe.addSubscriptionItem({
        subscriptionId: existing.id,
        priceId,
        // Nothing for the free month now; the rest of the period is invoiced when it ends.
        prorationBehavior: "none",
        couponIds: [CRM_FIRST_MONTH_FREE.couponId],
        // Nothing time-dependent in the request: a retry must send Stripe the very same one.
        metadata: { [FREE_MONTH_METADATA.kind]: "item" },
        idempotencyKey: `crm-trial-item-${tenantId}-free-month`,
      });
      const after = await stripe.retrieveSubscription(existing.id);
      const line = crmLineOf(after);
      if (line === null) throw new Error(`Stripe answered the CRM item added to ${existing.id}, and the subscription read back without it`);
      const granted = await this.grant(client, tenantId, after, line.itemId, now);
      await this.record(client, tenantId, after, now);
      await withTenantContext(client, tenantId, (tx) =>
        markTrialDone(tx, tenantId, { status: "started", outcome: "added_to_subscription", customerId: customer.id, subscriptionId: existing.id, at: now }),
      );
      return { outcome: "started", how: "added_to_subscription", subscriptionId: existing.id, trialEnd: granted };
    }

    const priceId = await prices.priceIdFor(lookupKey("crm_pharma", CRM_TRIAL.band, "month"));
    if (priceId === null) {
      throw new Error(`no active Stripe price carries ${lookupKey("crm_pharma", CRM_TRIAL.band, "month")}; run the ERP's 'operate-server stripe-catalog'`);
    }
    const sub = await stripe.createSubscription({
      customerId: customer.id,
      priceId,
      trialPeriodDays: CRM_TRIAL.days,
      // `tenant_id` too: the ERP's webhook attributes a subscription by it, so the ERP records this
      // company's one subscription — and that it holds the CRM and no ERP Core line.
      metadata: { ...tenantMetadata, [TENANT_METADATA_KEY]: tenantId },
      idempotencyKey: `crm-trial-subscription-${tenantId}`,
    });
    await this.record(client, tenantId, sub, now);
    await withTenantContext(client, tenantId, (tx) =>
      markTrialDone(tx, tenantId, { status: "started", outcome: "new_subscription", customerId: customer.id, subscriptionId: sub.id, at: now }),
    );
    return {
      outcome: "started",
      how: "new_subscription",
      subscriptionId: sub.id,
      trialEnd: sub.trialEnd === null ? null : new Date(sub.trialEnd * 1000).toISOString(),
    };
  }

  /**
   * The company's one Stripe customer: the one this row remembers, else one an earlier attempt or
   * the ERP made (searched by the CRM's key, then the ERP's), else a new one under an idempotency
   * key per tenant.
   */
  private async findOrCreateCustomer(
    client: PoolClient,
    step: TrialStep,
    stripe: StripeApi,
    metadata: Readonly<Record<string, string>>,
  ): Promise<StripeCustomer> {
    const tenantId = step.tenantId;
    if (step.stripeCustomerId !== null) return { id: step.stripeCustomerId, metadata: { [CRM_TENANT_METADATA_KEY]: tenantId } };
    const ours = await stripe.searchCustomersByMetadata(CRM_TENANT_METADATA_KEY, tenantId);
    if (ours[0] !== undefined) return ours[0];
    const erps = await stripe.searchCustomersByMetadata(ERP_TENANT_METADATA_KEY, tenantId);
    if (erps[0] !== undefined) return erps[0];
    const who = await withTenantContext(client, tenantId, async (tx) => ({
      name: (await tenantDisplayName(tx, tenantId)) ?? tenantId,
      email: await administratorEmail(tx, tenantId),
    }));
    return stripe.createCustomer({ name: who.name, email: who.email, metadata, idempotencyKey: `crm-trial-customer-${tenantId}` });
  }

  private async ensureSubscriptionMetadata(stripe: StripeApi, sub: StripeSubscription, tenantId: string): Promise<void> {
    if (sub.metadata[CRM_TENANT_METADATA_KEY] === tenantId) return;
    await stripe.updateSubscriptionMetadata(sub.id, { [CRM_TENANT_METADATA_KEY]: tenantId });
  }

  /**
   * The free month starts when Stripe created the item — not when the first attempt began, which
   * an outage can put days earlier — and lasts thirty days. Returns its end.
   */
  private async grant(client: PoolClient, tenantId: string, sub: StripeSubscription, itemId: string, now: Date): Promise<string> {
    const created = sub.items.find((i) => i.id === itemId)?.created ?? null;
    const grantedAt = created === null ? now : new Date(created * 1000);
    const freeUntil = new Date(grantedAt.getTime() + FREE_MONTH_MS);
    await withTenantContext(client, tenantId, (tx) => markFreeMonthGranted(tx, tenantId, { subscriptionId: sub.id, itemId, grantedAt, freeUntil, at: now }));
    return freeUntil.toISOString();
  }

  /** The subscription as the CRM now knows it, without waiting for the webhook. */
  private async record(client: PoolClient, tenantId: string, sub: StripeSubscription, now: Date): Promise<void> {
    await withTenantContext(client, tenantId, (tx) => recordSnapshot(tx, snapshotOf(tenantId, sub, now)));
  }
}

/**
 * Whether the CRM line joining a company's existing subscription gets the free first month
 * (docs/ADR-0011). On a `trialing` subscription it does not need one — the subscription's own trial
 * covers the line, unprorated and uninvoiced. On an `active` one, monthly or annual alike, the
 * company already pays, and the CRM's first thirty days are free by the same rule for both: before
 * ADR-0011 a monthly line was free only until the subscription's renewal (a day to a month) and an
 * annual one was prorated at once, with no free time at all.
 */
export function freeMonthApplies(status: string): boolean {
  return status === "active";
}

/** The interval of a subscription's catalogued lines; month when none says. */
function intervalOf(sub: StripeSubscription): BillingInterval {
  for (const item of sub.items) if (item.recurringInterval === "year") return "year";
  return "month";
}

export function formatTrialAnswer(tenantId: string, a: TrialAnswer): string | null {
  switch (a.outcome) {
    case "already_done":
    case "not_due":
      return null;
    case "not_configured":
      return `tenant ${tenantId}: no Stripe API key, so no CRM line was created; the company keeps full access until one is`;
    case "started":
      return `tenant ${tenantId}: CRM line started (${a.how}) on ${a.subscriptionId}${a.trialEnd !== null ? `, trial ends ${a.trialEnd}` : ""}`;
    case "adopted":
      return `tenant ${tenantId}: the company's subscription ${a.subscriptionId} already carries a CRM line; adopted`;
    case "failed":
      return `tenant ${tenantId}: CRM line not created yet (${a.reason}); next attempt ${a.nextAttemptAt}`;
  }
}
