import { checkStripeBaseUrl } from "./stripe.js";

/**
 * Billing's configuration, from the environment only (docs/ADR-0010). Nothing here is ever read
 * from argv, a file the image carries, or the database, and nothing here is ever logged.
 *
 *   CRM_BILLING                     `on` turns billing on. Absent or `off` is today's behaviour:
 *                                   no gate, no webhook route, no scheduled billing job.
 *   CRM_STRIPE_WEBHOOK_SECRET       the signing secret of the CRM's OWN webhook endpoint in Stripe
 *                                   (`whsec_…`). Required when billing is on.
 *   CRM_STRIPE_API_KEY              a key for the CRM alone — a restricted key is the recommendation
 *   STRIPE_API_KEY                  — else the deployment's shared key. Optional: without either,
 *                                   nothing is called and every move or trial is reported instead.
 *   STRIPE_API_BASE_URL             a Stripe-compatible stand-in (https, or http on loopback only).
 *   CRM_BILLING_PORTAL_RETURN_URL   where Stripe's billing portal sends an administrator back to;
 *                                   without it the portal link is not offered.
 */

export class BillingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillingConfigError";
  }
}

export interface BillingConfig {
  readonly enabled: true;
  /**
   * Null only in a process that never verifies a webhook (the scheduler, docs/ADR-0016): it
   * sends trials and band moves and never receives Stripe's calls, so requiring the secret there
   * made rotating it a two-process change for one process's sake.
   */
  readonly webhookSecret: string | null;
  /** Null when no key is configured. */
  readonly stripeApiKey: string | null;
  /** Which variable the key came from, for the boot line; never the key. */
  readonly stripeApiKeySource: "CRM_STRIPE_API_KEY" | "STRIPE_API_KEY" | null;
  readonly stripeBaseUrl: string | null;
  readonly portalReturnUrl: string | null;
}

export type BillingConfigResult = { readonly enabled: false } | BillingConfig;

function trimmed(env: Readonly<Record<string, string | undefined>>, name: string): string | null {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? null : v;
}

export interface BillingConfigOptions {
  /**
   * Whether this process serves the webhook route. The API does (the default); the scheduler
   * does not, and passes `false` so the secret is not required of it. A secret that IS set is
   * still checked for shape either way.
   */
  readonly verifiesWebhooks?: boolean;
}

/** Throws `BillingConfigError` for a configuration that is on and cannot work — at boot, not at the first webhook. */
export function billingConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: BillingConfigOptions = {},
): BillingConfigResult {
  const flag = trimmed(env, "CRM_BILLING");
  if (flag === null || flag === "off") return { enabled: false };
  if (flag !== "on") throw new BillingConfigError(`CRM_BILLING must be "on" or "off", not ${JSON.stringify(flag)}`);

  const webhookSecret = trimmed(env, "CRM_STRIPE_WEBHOOK_SECRET");
  if (webhookSecret === null && options.verifiesWebhooks !== false) {
    throw new BillingConfigError(
      "CRM_BILLING=on needs CRM_STRIPE_WEBHOOK_SECRET: the signing secret of the CRM's own webhook endpoint in Stripe. " +
        "Without it no subscription change can reach the CRM, and every company would be judged on a record nothing updates.",
    );
  }
  if (webhookSecret !== null && !/^whsec_[A-Za-z0-9]{8,}$/.test(webhookSecret)) {
    throw new BillingConfigError("CRM_STRIPE_WEBHOOK_SECRET does not look like a Stripe webhook signing secret (whsec_…)");
  }

  const own = trimmed(env, "CRM_STRIPE_API_KEY");
  const shared = trimmed(env, "STRIPE_API_KEY");
  const key = own ?? shared;
  if (key !== null && !/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.test(key)) {
    throw new BillingConfigError(
      `${own !== null ? "CRM_STRIPE_API_KEY" : "STRIPE_API_KEY"} does not look like a Stripe secret or restricted key (sk_… or rk_…)`,
    );
  }

  const base = trimmed(env, "STRIPE_API_BASE_URL");
  let stripeBaseUrl: string | null = null;
  if (base !== null) {
    try {
      stripeBaseUrl = checkStripeBaseUrl(base);
    } catch (err) {
      throw new BillingConfigError((err as Error).message);
    }
  }

  const ret = trimmed(env, "CRM_BILLING_PORTAL_RETURN_URL");
  if (ret !== null) {
    let url: URL;
    try {
      url = new URL(ret);
    } catch {
      throw new BillingConfigError("CRM_BILLING_PORTAL_RETURN_URL is not a URL");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))) {
      throw new BillingConfigError("CRM_BILLING_PORTAL_RETURN_URL must be https (or http on loopback, for development)");
    }
  }

  return {
    enabled: true,
    webhookSecret,
    stripeApiKey: key,
    stripeApiKeySource: own !== null ? "CRM_STRIPE_API_KEY" : shared !== null ? "STRIPE_API_KEY" : null,
    stripeBaseUrl,
    portalReturnUrl: ret,
  };
}

/** The `[billing]` boot line, said either way. Names no secret, no key and no tenant. */
export function formatBillingBootLine(cfg: BillingConfigResult): { readonly level: "info" | "warn"; readonly line: string } {
  if (!cfg.enabled) {
    return { level: "info", line: "[billing] off (CRM_BILLING is not on): no company is gated, counted or billed" };
  }
  const parts = ["[billing] ON: the crm_pharma line of each company's Stripe subscription decides access; lapsed companies read for 14 days, then are blocked"];
  parts.push(
    cfg.stripeApiKey !== null
      ? `Stripe key from ${cfg.stripeApiKeySource ?? "?"}: an enabled login past the band moves the line up at once, prorated, and a new company gets a 30-day trial`
      : "NO Stripe key (CRM_STRIPE_API_KEY or STRIPE_API_KEY): no band is moved and no trial is created — each is reported instead, and a company with no recorded subscription keeps full access",
  );
  parts.push(cfg.stripeBaseUrl !== null ? `Stripe at ${cfg.stripeBaseUrl}` : "Stripe at api.stripe.com");
  parts.push(cfg.portalReturnUrl !== null ? "billing portal offered" : "no CRM_BILLING_PORTAL_RETURN_URL, so the billing portal link is not offered");
  return { level: cfg.stripeApiKey === null ? "warn" : "info", line: parts.join("; ") };
}
