import { withTenantContext } from "@crm/db";
import type { Pool, PoolClient } from "pg";

import { decideAccess, type AccessDecision, type BillingSnapshot, type TrialStepState } from "./access.js";
import { CRM_BANDS, crmBand, lookupKey, type UserBandId } from "./catalog.js";
import type { BillingConfig } from "./config.js";
import { BandReconciler, type BandResult } from "./reconcile.js";
import { countBillableUsers, readBillingAccount, readTrialStep, type TrialStep } from "./store.js";
import { HttpStripeClient, StripePriceDirectory, StripeRequestError, type StripeApi } from "./stripe.js";
import { TrialStarter, type TrialAnswer } from "./trial.js";
import { ingestStripeWebhook, type WebhookResult } from "./webhook.js";

/**
 * Billing, assembled once per process from the configuration and the pool: the API's gate, its
 * three routes, the login hook, and the scheduler's two jobs all go through one of these, so the
 * access rule, the Stripe client and the reconciler are built in one place.
 */

/** The access rule is asked on every request; a company's answer is kept this long per process. */
export const ACCESS_CACHE_MS = 10_000;

export interface BillingSummary {
  readonly configured: true;
  readonly access: AccessDecision["access"];
  readonly reason: AccessDecision["reason"];
  readonly status: AccessDecision["status"];
  readonly lapsedAt: string | null;
  readonly graceEndsAt: string | null;
  readonly trialEnd: string | null;
  readonly currentPeriodEnd: string | null;
  readonly plan: {
    readonly module: "crm_pharma";
    readonly band: UserBandId;
    readonly interval: "month" | "year";
    readonly maxUsers: number | null;
    readonly monthlyUsd: number | null;
    readonly renewsAt: string | null;
  } | null;
  readonly users: number;
  readonly overBand: boolean;
  readonly trialStep: {
    readonly status: TrialStep["status"];
    readonly outcome: TrialStep["outcome"];
    readonly attempts: number;
    readonly lastError: string | null;
    readonly nextAttemptAt: string;
  } | null;
  readonly portalAvailable: boolean;
  readonly stripeConfigured: boolean;
}

/** Raised when the billing portal is asked for and cannot be given. Mapped to a 409 by the API. */
export class BillingPortalUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillingPortalUnavailableError";
  }
}

export interface BillingServiceOptions {
  readonly pool: Pool;
  readonly config: BillingConfig;
  /** Injected in tests and the live run; built from the configuration otherwise. */
  readonly stripe?: StripeApi | null;
  readonly now?: () => Date;
}

export class BillingService {
  readonly stripe: StripeApi | null;
  readonly prices: StripePriceDirectory | null;
  readonly reconciler: BandReconciler;
  readonly trials: TrialStarter;
  private readonly cache = new Map<string, { readonly at: number; readonly decision: AccessDecision }>();

  constructor(private readonly opts: BillingServiceOptions) {
    const cfg = opts.config;
    this.stripe =
      opts.stripe !== undefined
        ? opts.stripe
        : cfg.stripeApiKey === null
          ? null
          : new HttpStripeClient({ apiKey: cfg.stripeApiKey, ...(cfg.stripeBaseUrl !== null ? { baseUrl: cfg.stripeBaseUrl } : {}) });
    const keys = CRM_BANDS.filter((b) => b.monthlyUsd !== null).flatMap((b) => [
      lookupKey("crm_pharma", b.id, "month"),
      lookupKey("crm_pharma", b.id, "year"),
    ]);
    this.prices = this.stripe === null ? null : new StripePriceDirectory(this.stripe, keys, this.now);
    const common = { pool: opts.pool, stripe: this.stripe, prices: this.prices, ...(opts.now !== undefined ? { now: opts.now } : {}) };
    this.reconciler = new BandReconciler(common);
    this.trials = new TrialStarter(common);
  }

  private readonly now = (): Date => (this.opts.now ?? ((): Date => new Date()))();

  /** What the gate asks on every request. Cached briefly; a webhook for the company forgets it. */
  async access(tenantId: string): Promise<AccessDecision> {
    const t = this.now().getTime();
    const hit = this.cache.get(tenantId);
    if (hit !== undefined && t - hit.at < ACCESS_CACHE_MS) return hit.decision;
    const client = await this.opts.pool.connect();
    try {
      const { snapshot, trial } = await withTenantContext(client, tenantId, async (tx) => ({
        snapshot: await readBillingAccount(tx, tenantId),
        trial: await readTrialStep(tx, tenantId),
      }));
      const decision = decideAccess(snapshot, trial?.status ?? "absent", this.now());
      this.cache.set(tenantId, { at: t, decision });
      return decision;
    } finally {
      client.release();
    }
  }

  forget(tenantId: string): void {
    this.cache.delete(tenantId);
  }

  async summary(tenantId: string): Promise<BillingSummary> {
    const client = await this.opts.pool.connect();
    try {
      const { snapshot, trial, users } = await withTenantContext(client, tenantId, async (tx) => ({
        snapshot: await readBillingAccount(tx, tenantId),
        trial: await readTrialStep(tx, tenantId),
        users: await countBillableUsers(tx),
      }));
      return this.summarise(snapshot, trial, users);
    } finally {
      client.release();
    }
  }

  private summarise(snapshot: BillingSnapshot | null, trial: TrialStep | null, users: number): BillingSummary {
    const decision = decideAccess(snapshot, trial?.status ?? "absent", this.now());
    const line = snapshot?.crmLine ?? null;
    return {
      configured: true,
      access: decision.access,
      reason: decision.reason,
      status: decision.status,
      lapsedAt: decision.lapsedAt,
      graceEndsAt: decision.graceEndsAt,
      trialEnd: snapshot?.trialEnd ?? null,
      currentPeriodEnd: snapshot?.currentPeriodEnd ?? null,
      plan:
        line === null
          ? null
          : {
              module: "crm_pharma",
              band: line.band,
              interval: line.interval,
              maxUsers: line.maxUsers,
              monthlyUsd: crmBand(line.band).monthlyUsd,
              renewsAt: line.currentPeriodEnd ?? snapshot?.currentPeriodEnd ?? null,
            },
      users,
      overBand: line !== null && line.maxUsers !== null && users > line.maxUsers,
      trialStep:
        trial === null
          ? null
          : { status: trial.status, outcome: trial.outcome, attempts: trial.attempts, lastError: trial.lastError, nextAttemptAt: trial.nextAttemptAt },
      portalAvailable: this.stripe !== null && this.opts.config.portalReturnUrl !== null && snapshot !== null && snapshot.stripeCustomerId !== null,
      stripeConfigured: this.stripe !== null,
    };
  }

  /** A Stripe billing portal session for the company's customer. */
  async portal(tenantId: string): Promise<{ readonly url: string }> {
    const returnUrl = this.opts.config.portalReturnUrl;
    if (this.stripe === null) throw new BillingPortalUnavailableError("this deployment has no Stripe key, so the billing portal cannot be opened");
    if (returnUrl === null) throw new BillingPortalUnavailableError("this deployment sets no CRM_BILLING_PORTAL_RETURN_URL, so the billing portal is not offered");
    const client = await this.opts.pool.connect();
    let customer: string | null;
    try {
      customer = await withTenantContext(client, tenantId, async (tx) => (await readBillingAccount(tx, tenantId))?.stripeCustomerId ?? null);
    } finally {
      client.release();
    }
    if (customer === null) throw new BillingPortalUnavailableError("this company has no Stripe customer yet; its CRM line is still being set up");
    try {
      return await this.stripe.createBillingPortalSession({ customerId: customer, returnUrl });
    } catch (err) {
      if (err instanceof StripeRequestError) throw new BillingPortalUnavailableError(`Stripe did not open the portal: ${err.message}`);
      throw err;
    }
  }

  async ingest(payload: string, signatureHeader: string): Promise<WebhookResult> {
    const r = await ingestStripeWebhook({ pool: this.opts.pool, payload, signatureHeader, secret: this.opts.config.webhookSecret, now: this.now() });
    if (r.ok && r.applied) this.forget(r.tenantId);
    return r;
  }

  /** The login hook: counts against the band after the write committed. Never throws into the caller. */
  loginsChanged(tenantId: string, onResult: (r: BandResult) => void, onError: (err: unknown) => void): void {
    this.reconciler.trigger(
      tenantId,
      (r) => {
        if (r.outcome === "moved_up" || r.outcome === "moved_down") this.forget(tenantId);
        onResult(r);
      },
      onError,
    );
  }

  async reconcile(tenantId: string, held?: PoolClient): Promise<BandResult> {
    const r = await this.reconciler.reconcile(tenantId, held);
    if (r.outcome === "moved_up" || r.outcome === "moved_down") this.forget(tenantId);
    return r;
  }

  async trial(tenantId: string, held?: PoolClient): Promise<TrialAnswer> {
    const a = await this.trials.run(tenantId, held);
    if (a.outcome === "started" || a.outcome === "adopted") this.forget(tenantId);
    return a;
  }
}

