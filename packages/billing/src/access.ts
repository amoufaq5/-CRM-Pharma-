import {
  CRM_MODULE_ID,
  CRM_TENANT_METADATA_KEY,
  ERP_TENANT_METADATA_KEY,
  LAPSED_READ_ONLY_GRACE_DAYS,
  TENANT_METADATA_KEY,
  resolvePrice,
  type BillingInterval,
  type UserBandId,
} from "./catalog.js";
import type { StripeSubscription } from "./stripe.js";

/**
 * What the CRM keeps of a company's subscription, and what it grants.
 *
 * Pure: the webhook, the trial starter and the band mover all turn a Stripe subscription into a
 * `BillingSnapshot` here, and the API's gate turns a stored one into an `AccessDecision` here, so
 * the rule is stated once and every path that writes or reads it agrees.
 */

export const SUBSCRIPTION_STATUSES = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export function isSubscriptionStatus(v: string): v is SubscriptionStatus {
  return (SUBSCRIPTION_STATUSES as readonly string[]).includes(v);
}

/** The statuses that read for the grace period once they carry a lapse. */
export const GRACE_ELIGIBLE_STATUSES: readonly SubscriptionStatus[] = ["past_due", "canceled", "unpaid"];

/** The CRM's line on a subscription. */
export interface CrmLine {
  readonly itemId: string;
  readonly priceId: string | null;
  readonly lookupKey: string | null;
  readonly band: UserBandId;
  readonly interval: BillingInterval;
  /** The band's cap; null only for an uncapped quoted line. */
  readonly maxUsers: number | null;
  /** ISO 8601, when Stripe gave one for the item. */
  readonly currentPeriodEnd: string | null;
}

/** One row of `crm.billing_account`, in the CRM's words. */
export interface BillingSnapshot {
  readonly tenantId: string;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string;
  readonly status: SubscriptionStatus;
  /** Null when the subscription carries no `crm_pharma` line. */
  readonly crmLine: CrmLine | null;
  readonly currentPeriodEnd: string | null;
  readonly trialEnd: string | null;
  readonly lapsedAt: string | null;
  /** When Stripe described this subscription. The store refuses an older one. */
  readonly observedAt: string;
}

function iso(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

/**
 * When access stopped being full, for a lapsed status, or null. A cancellation carries its own
 * instant (`ended_at`, else `canceled_at`); `past_due` and `unpaid` carry none, so the moment Stripe
 * described the subscription stands for it. The store keeps the earliest — CrossEngin ADR-0524's
 * rule, so the CRM and the ERP count the same fourteen days from the same moment.
 */
export function lapseInstant(sub: Pick<StripeSubscription, "status" | "endedAt" | "canceledAt">, observedAt: Date): string | null {
  if (sub.status === "canceled") return iso(sub.endedAt ?? sub.canceledAt) ?? observedAt.toISOString();
  if (sub.status === "past_due" || sub.status === "unpaid") return observedAt.toISOString();
  return null;
}

/** The `crm_pharma` line, read the way the ERP reads its own. Null when there is none. */
export function crmLineOf(sub: StripeSubscription): CrmLine | null {
  for (const item of sub.items) {
    const resolved = resolvePrice({
      priceId: item.priceId,
      lookupKey: item.lookupKey,
      recurringInterval: item.recurringInterval,
      metadata: item.priceMetadata,
    });
    if (resolved.kind === "module" && resolved.module === CRM_MODULE_ID) {
      return {
        itemId: item.id,
        priceId: item.priceId,
        lookupKey: item.lookupKey,
        band: resolved.band,
        interval: resolved.interval,
        maxUsers: resolved.maxUsers,
        currentPeriodEnd: iso(item.currentPeriodEnd),
      };
    }
  }
  return null;
}

export type TenantAttribution =
  | { readonly kind: "tenant"; readonly tenantId: string }
  | { readonly kind: "none" }
  | { readonly kind: "conflict"; readonly ids: readonly string[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Which company a subscription belongs to. `crm_tenant_id` is the CRM's own; a subscription the ERP
 * created carries `erp_tenant_id` and `tenant_id` and no CRM key yet — and in this CRM a tenant's id
 * IS the ERP tenant's id, so those name the same company. Two keys naming different companies is a
 * subscription nobody should trust either way, and it is refused rather than guessed.
 */
export function attributeTenant(metadata: Readonly<Record<string, string>>): TenantAttribution {
  const ids = [CRM_TENANT_METADATA_KEY, ERP_TENANT_METADATA_KEY, TENANT_METADATA_KEY]
    .map((k) => metadata[k])
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .map((v) => v.toLowerCase());
  const distinct = [...new Set(ids)];
  if (distinct.length === 0) return { kind: "none" };
  if (distinct.length > 1) return { kind: "conflict", ids: distinct };
  const only = distinct[0]!;
  return UUID_RE.test(only) ? { kind: "tenant", tenantId: only } : { kind: "conflict", ids: distinct };
}

/** A Stripe subscription to the snapshot the CRM stores. */
export function snapshotOf(tenantId: string, sub: StripeSubscription, observedAt: Date): BillingSnapshot {
  const status: SubscriptionStatus = isSubscriptionStatus(sub.status) ? sub.status : "incomplete";
  return {
    tenantId,
    stripeCustomerId: sub.customerId.length > 0 ? sub.customerId : null,
    stripeSubscriptionId: sub.id,
    status,
    crmLine: crmLineOf(sub),
    currentPeriodEnd: iso(sub.currentPeriodEnd),
    trialEnd: iso(sub.trialEnd),
    lapsedAt: lapseInstant(sub, observedAt),
    observedAt: observedAt.toISOString(),
  };
}

// ---- access -------------------------------------------------------------------------------------

export const ACCESS_LEVELS = ["full", "read_only", "blocked"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export const ACCESS_REASONS = [
  /** Billing is not configured on this deployment: today's behaviour. */
  "billing_off",
  /** Trialing or active. */
  "subscribed",
  /** No subscription recorded yet, while the CRM's own step to create one is still running. */
  "provisioning",
  /** Lapsed, inside the 14 days: reads only. */
  "lapsed_read_only",
  /** Lapsed past the 14 days. */
  "grace_expired",
  /** The company's subscription exists and carries no CRM line, and the CRM is not adding one. */
  "crm_not_subscribed",
  /** Paused, incomplete or expired: nothing is paid for. */
  "not_active",
] as const;
export type AccessReason = (typeof ACCESS_REASONS)[number];

export interface AccessDecision {
  readonly access: AccessLevel;
  readonly reason: AccessReason;
  readonly status: SubscriptionStatus | null;
  readonly lapsedAt: string | null;
  /** When reads stop, for a lapsed company; null otherwise. */
  readonly graceEndsAt: string | null;
}

export function graceEndsAt(lapsedAt: string | null): string | null {
  if (lapsedAt === null) return null;
  const t = Date.parse(lapsedAt);
  if (Number.isNaN(t)) return null;
  return new Date(t + LAPSED_READ_ONLY_GRACE_DAYS * 86_400_000).toISOString();
}

/** The trial step's state, as far as the access rule cares: is the CRM still making the line? */
export type TrialStepState = "absent" | "pending" | "customer_created" | "started" | "adopted";

/**
 * The rule. `trialing` and `active` allow everything. `past_due`, `canceled` and `unpaid` read for
 * fourteen days from `lapsed_at` and are blocked after; `paused`, `incomplete` and
 * `incomplete_expired` are blocked.
 *
 * A company with NO recorded subscription is let in, and that is a decision rather than a gap: the
 * missing row is the CRM's own state (Stripe unreachable at provisioning, no key configured, a
 * webhook not yet delivered), not anything the company did, and refusing a company because our own
 * call failed would make Stripe's availability the CRM's. The status route and the boot line say it.
 *
 * A subscription with no CRM line is let in only while the CRM's own step is still adding one,
 * and then only as far as the subscription's status allows: an ERP subscription that has lapsed
 * gives the CRM the same fourteen days and no more (the trial step will not add a line to a
 * subscription that owes money, so "still adding" could otherwise last for ever). Once the step
 * has finished and there is still no line, the company has an ERP subscription and not the CRM,
 * and is blocked.
 */
export function decideAccess(snapshot: BillingSnapshot | null, trial: TrialStepState, now: Date): AccessDecision {
  if (snapshot === null) {
    return { access: "full", reason: "provisioning", status: null, lapsedAt: null, graceEndsAt: null };
  }
  const byStatus = accessByStatus(snapshot, now);
  if (snapshot.crmLine === null) {
    const making = trial === "absent" || trial === "pending" || trial === "customer_created";
    if (!making) {
      return { status: snapshot.status, lapsedAt: snapshot.lapsedAt, access: "blocked", reason: "crm_not_subscribed", graceEndsAt: null };
    }
    return byStatus.access === "full" ? { ...byStatus, reason: "provisioning" } : byStatus;
  }
  return byStatus;
}

/** The status half of the rule, for a subscription the CRM is (or is becoming) a line of. */
function accessByStatus(snapshot: BillingSnapshot, now: Date): AccessDecision {
  const base = { status: snapshot.status, lapsedAt: snapshot.lapsedAt };
  switch (snapshot.status) {
    case "active":
    case "trialing":
      return { ...base, access: "full", reason: "subscribed", graceEndsAt: null };
    case "past_due":
    case "canceled":
    case "unpaid": {
      // A lapsed row always carries its instant (the store writes one for every lapsed status);
      // one without — written by hand — is counted from when it was observed, never left open.
      const ends = graceEndsAt(snapshot.lapsedAt ?? snapshot.observedAt);
      if (ends !== null && now.getTime() < Date.parse(ends)) {
        return { ...base, access: "read_only", reason: "lapsed_read_only", graceEndsAt: ends };
      }
      return { ...base, access: "blocked", reason: "grace_expired", graceEndsAt: ends };
    }
    default:
      return { ...base, access: "blocked", reason: "not_active", graceEndsAt: null };
  }
}
