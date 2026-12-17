/**
 * The CRM's half of CrossEngin's accepted subscription model (CrossEngin ADR-0530), as data.
 *
 * The ERP owns the whole catalog (`packages/operate-runtime/src/module-catalog.ts` there): three
 * modules, their bands, their prices and how a Stripe price is recognised as one of them. The CRM
 * needs exactly one of those modules, `crm_pharma`, and every string below is the ERP's spelling
 * on purpose — the module id, the band ids, the lookup key `crossengin_<module>_<band>_<interval>`,
 * the product id, the price metadata keys and the customer/subscription metadata keys — so one
 * Stripe catalog, created once by the ERP's `operate-server stripe-catalog`, serves both products.
 * `catalog.test.ts` pins each of them as a literal, so a drift here is a failing test rather than a
 * price this CRM silently cannot read.
 *
 * Nothing here talks to Stripe.
 */

/** Every module id the shared catalog declares. The CRM reads one; it must recognise the others to skip them. */
export const BILLING_MODULE_IDS = ["erp_core", "erp_industry_pack", "crm_pharma"] as const;
export type BillingModuleId = (typeof BILLING_MODULE_IDS)[number];

/** The module this CRM is. */
export const CRM_MODULE_ID = "crm_pharma" satisfies BillingModuleId;

export const BILLING_INTERVALS = ["month", "year"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

/** Smallest first. `quoted` is the band past the largest capped one: no list price, a cap of its own. */
export const USER_BAND_IDS = ["u10", "u25", "u50", "u100", "u200", "quoted"] as const;
export type UserBandId = (typeof USER_BAND_IDS)[number];

export interface UserBand {
  readonly id: UserBandId;
  /** The most users the band admits; null only for `quoted`. */
  readonly maxUsers: number | null;
  /** The list price per month in whole US dollars; null only for `quoted`. */
  readonly monthlyUsd: number | null;
}

/** The Pharma CRM's bands, as the accepted model prices them. */
export const CRM_BANDS: readonly UserBand[] = Object.freeze([
  { id: "u10", maxUsers: 10, monthlyUsd: 199 },
  { id: "u25", maxUsers: 25, monthlyUsd: 399 },
  { id: "u50", maxUsers: 50, monthlyUsd: 699 },
  { id: "u100", maxUsers: 100, monthlyUsd: 1199 },
  { id: "u200", maxUsers: 200, monthlyUsd: 1990 },
  { id: "quoted", maxUsers: null, monthlyUsd: null },
]);

/** An annual price is ten months of the monthly one. */
export const ANNUAL_PRICE_MONTHS = 10;

/** The trial a company gets when it first gets the CRM: 30 days, no card, the 10-user band. */
export const CRM_TRIAL = Object.freeze({ days: 30, band: "u10" as UserBandId });

/**
 * The free first month a company gets when the CRM joins a subscription it ALREADY PAYS FOR — an
 * active ERP subscription, monthly or annual (docs/ADR-0011). Stripe trials a subscription and never
 * one item, so this is not a Stripe trial: the item carries this coupon as an item-level discount
 * (so any renewal inside the thirty days bills the CRM nothing), is added unprorated, and the CRM
 * invoices the rest of the period at the band's price the moment the thirty days end.
 *
 * The coupon is part of the shared catalog, spelled the ERP's way (`crossengin_*`): the CRM creates
 * it when it is missing, and the ERP's `stripe-catalog` should create the same one. It is RESTRICTED
 * to the CRM's product, so it can never discount an ERP line even if someone attaches it to a whole
 * subscription in the dashboard, and `forever` because the free month is ended by the CRM — which
 * removes the discount and invoices the rest in one act — and not by a coupon clock counting
 * calendar months.
 */
export const CRM_FIRST_MONTH_FREE = Object.freeze({
  days: 30,
  couponId: "crossengin_crm_pharma_first_month_free",
  couponName: "First month of the Pharma CRM free",
  percentOff: 100,
  duration: "forever" as const,
});

/** Metadata the CRM writes on the CRM item, its free-month invoices and their lines. */
export const FREE_MONTH_METADATA = Object.freeze({
  /**
   * What a thing is to the free month: `item` on the CRM item that got one, `receipt` on the $0
   * invoice and its line, `charge` on the invoice for the rest of the period and its line.
   */
  kind: "crossengin_free_month",
  /** On an invoice line: the subscription item it bills, so a retry finds a line it already added. */
  item: "crossengin_subscription_item",
});

/** A lapsed subscription keeps read access this long, counted from `lapsed_at`; then it is blocked. */
export const LAPSED_READ_ONLY_GRACE_DAYS = 14;

/** The prefix every catalogued Stripe lookup key, product id and coupon id carries. */
export const STRIPE_CATALOG_PREFIX = "crossengin";

/**
 * The metadata keys on a Stripe customer and subscription naming the company. The ERP writes
 * `erp_tenant_id` (and `tenant_id`, which its webhook reads); the CRM adds `crm_tenant_id` beside
 * them. In this CRM a tenant's id IS the ERP's tenant id (deploy/README.md, "Provisioning a
 * tenant"), so all three name the same company and two that disagree are refused.
 */
export const ERP_TENANT_METADATA_KEY = "erp_tenant_id";
export const CRM_TENANT_METADATA_KEY = "crm_tenant_id";
export const TENANT_METADATA_KEY = "tenant_id";

/** The price metadata a quoted price (which has no lookup key) names its module, band and cap with. */
export const PRICE_METADATA = Object.freeze({
  module: "crossengin_module",
  band: "crossengin_band",
  maxUsers: "crossengin_max_users",
});

export function lookupKey(module: BillingModuleId, band: UserBandId, interval: BillingInterval): string {
  return `${STRIPE_CATALOG_PREFIX}_${module}_${band}_${interval}`;
}

/** The Stripe product id the ERP's set-up command creates for a module. */
export function productId(module: BillingModuleId): string {
  return `${STRIPE_CATALOG_PREFIX}_${module}`;
}

export function crmBand(band: UserBandId): UserBand {
  const b = CRM_BANDS.find((x) => x.id === band);
  if (b === undefined) throw new Error(`no CRM band ${band}`);
  return b;
}

/**
 * The smallest band whose cap admits `users`, or `quoted` when none does. Below one is the smallest
 * band: a company with nobody enabled still holds the band it bought.
 */
export function bandForUsers(users: number): UserBandId {
  for (const b of CRM_BANDS) {
    if (b.maxUsers !== null && users <= b.maxUsers) return b.id;
  }
  return "quoted";
}

/** Whether `a` is a larger band than `b`. */
export function bandIsAbove(a: UserBandId, b: UserBandId): boolean {
  return USER_BAND_IDS.indexOf(a) > USER_BAND_IDS.indexOf(b);
}

/** The line's list price in US cents for the interval; null for `quoted`. */
export function unitAmountCents(band: UserBandId, interval: BillingInterval): number | null {
  const b = crmBand(band);
  if (b.monthlyUsd === null) return null;
  return b.monthlyUsd * 100 * (interval === "year" ? ANNUAL_PRICE_MONTHS : 1);
}

function isInterval(v: string | null | undefined): v is BillingInterval {
  return v === "month" || v === "year";
}
function isModule(v: string | null | undefined): v is BillingModuleId {
  return (BILLING_MODULE_IDS as readonly (string | null | undefined)[]).includes(v);
}
function isBand(v: string | null | undefined): v is UserBandId {
  return (USER_BAND_IDS as readonly (string | null | undefined)[]).includes(v);
}

function positiveInt(v: string | undefined): number | null {
  if (v === undefined || !/^[1-9][0-9]{0,6}$/.test(v)) return null;
  return Number(v);
}

/** The facts about a Stripe price a subscription line carries. */
export interface StripePriceFacts {
  readonly priceId: string | null;
  readonly lookupKey: string | null;
  /** `price.recurring.interval`: the authority on the interval, over whatever the lookup key says. */
  readonly recurringInterval: string | null;
  readonly metadata: Readonly<Record<string, string>>;
}

export type ResolvedPrice =
  | {
      readonly kind: "module";
      readonly module: BillingModuleId;
      readonly band: UserBandId;
      readonly interval: BillingInterval;
      /** The band's cap; for `quoted`, the price's own `crossengin_max_users`, or null. */
      readonly maxUsers: number | null;
    }
  | { readonly kind: "other" };

/**
 * What a Stripe price is, read the way the ERP reads it: the catalogued lookup key first, then the
 * price's own `crossengin_*` metadata (how a quoted price names its module and cap). The price's
 * recurring interval wins over the key's, so a key naming `month` on a yearly price is not believed.
 * Anything else — the AI metered line, an unknown price — is `other` and gates nothing here.
 */
export function resolvePrice(price: StripePriceFacts): ResolvedPrice {
  const interval = isInterval(price.recurringInterval) ? price.recurringInterval : null;
  if (price.lookupKey !== null) {
    const m = /^crossengin_([a-z_]+)_(u10|u25|u50|u100|u200|quoted)_(month|year)$/.exec(price.lookupKey);
    if (m !== null) {
      const [, module, band, keyed] = m;
      if (isModule(module) && isBand(band) && isInterval(keyed) && (interval === null || interval === keyed)) {
        return line(module, band, keyed, price.metadata);
      }
    }
  }
  const module = price.metadata[PRICE_METADATA.module];
  const band = price.metadata[PRICE_METADATA.band];
  if (isModule(module) && isBand(band) && interval !== null) return line(module, band, interval, price.metadata);
  return { kind: "other" };
}

function line(
  module: BillingModuleId,
  band: UserBandId,
  interval: BillingInterval,
  metadata: Readonly<Record<string, string>>,
): ResolvedPrice {
  // Only the CRM's bands are declared here; another module's cap is not this CRM's to know, and
  // nothing here reads it.
  const maxUsers =
    band === "quoted"
      ? positiveInt(metadata[PRICE_METADATA.maxUsers])
      : module === CRM_MODULE_ID
        ? crmBand(band).maxUsers
        : null;
  return { kind: "module", module, band, interval, maxUsers };
}
