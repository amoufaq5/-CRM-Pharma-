import { describe, expect, it } from "vitest";

import {
  ACCESS_REASONS,
  attributeTenant,
  crmLineOf,
  decideAccess,
  graceEndsAt,
  lapseInstant,
  snapshotOf,
  type BillingSnapshot,
  type SubscriptionStatus,
} from "./access.js";
import type { StripeSubscription } from "./stripe.js";

const TENANT = "a1000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-16T12:00:00.000Z");

function item(id: string, key: string, interval = "month"): StripeSubscription["items"][number] {
  return { id, priceId: `price_${key}`, lookupKey: key, recurringInterval: interval, priceMetadata: {}, quantity: 1, unitAmount: null, currency: null, currentPeriodStart: null, currentPeriodEnd: 1_800_000_000, metadata: {}, created: null, discounts: [] };
}

function sub(over: Partial<StripeSubscription> = {}): StripeSubscription {
  return {
    id: "sub_1",
    customerId: "cus_1",
    status: "active",
    metadata: { erp_tenant_id: TENANT },
    items: [item("si_erp", "crossengin_erp_core_u25_month"), item("si_crm", "crossengin_crm_pharma_u10_month")],
    currentPeriodStart: null,
    currentPeriodEnd: 1_800_000_000,
    trialEnd: null,
    canceledAt: null,
    endedAt: null,
    ...over,
  };
}

function snap(status: SubscriptionStatus, over: Partial<BillingSnapshot> = {}): BillingSnapshot {
  return { ...snapshotOf(TENANT, sub({ status }), NOW), ...over };
}

describe("reading a subscription the ERP shares", () => {
  it("takes the CRM's own line and ignores the ERP's", () => {
    const line = crmLineOf(sub());
    expect(line).toMatchObject({ itemId: "si_crm", band: "u10", interval: "month", maxUsers: 10 });
  });

  it("finds no CRM line on an ERP-only subscription", () => {
    expect(crmLineOf(sub({ items: [item("si_erp", "crossengin_erp_core_u25_month")] }))).toBeNull();
  });

  it("dates a lapse from the subscription's own end, else from when it was seen", () => {
    expect(lapseInstant({ status: "canceled", endedAt: 1_700_000_000, canceledAt: 1_690_000_000 }, NOW)).toBe(new Date(1_700_000_000_000).toISOString());
    expect(lapseInstant({ status: "canceled", endedAt: null, canceledAt: 1_690_000_000 }, NOW)).toBe(new Date(1_690_000_000_000).toISOString());
    expect(lapseInstant({ status: "past_due", endedAt: null, canceledAt: null }, NOW)).toBe(NOW.toISOString());
    expect(lapseInstant({ status: "unpaid", endedAt: null, canceledAt: null }, NOW)).toBe(NOW.toISOString());
    expect(lapseInstant({ status: "active", endedAt: null, canceledAt: null }, NOW)).toBeNull();
    expect(lapseInstant({ status: "paused", endedAt: null, canceledAt: null }, NOW)).toBeNull();
  });
});

describe("which company a subscription is", () => {
  it("accepts any of the three keys when they agree", () => {
    expect(attributeTenant({ crm_tenant_id: TENANT })).toEqual({ kind: "tenant", tenantId: TENANT });
    expect(attributeTenant({ erp_tenant_id: TENANT, tenant_id: TENANT })).toEqual({ kind: "tenant", tenantId: TENANT });
    expect(attributeTenant({ crm_tenant_id: TENANT.toUpperCase(), erp_tenant_id: TENANT })).toEqual({ kind: "tenant", tenantId: TENANT });
  });

  it("refuses keys that disagree, and a value that is not a tenant id", () => {
    expect(attributeTenant({ crm_tenant_id: TENANT, erp_tenant_id: "b2000000-0000-4000-8000-000000000002" }).kind).toBe("conflict");
    expect(attributeTenant({ tenant_id: "acme" }).kind).toBe("conflict");
  });

  it("says nobody when nothing names a company", () => {
    expect(attributeTenant({})).toEqual({ kind: "none" });
    expect(attributeTenant({ crm_tenant_id: "" })).toEqual({ kind: "none" });
  });
});

describe("the access rule", () => {
  it("lets a trialing or active company do everything", () => {
    expect(decideAccess(snap("trialing"), "started", NOW)).toMatchObject({ access: "full", reason: "subscribed" });
    expect(decideAccess(snap("active"), "adopted", NOW)).toMatchObject({ access: "full", reason: "subscribed" });
  });

  it("gives a lapsed company reads for fourteen days from the lapse, then blocks it", () => {
    for (const status of ["past_due", "canceled", "unpaid"] as const) {
      const lapsed = new Date(NOW.getTime() - 13 * 86_400_000).toISOString();
      const inGrace = decideAccess(snap(status, { lapsedAt: lapsed }), "started", NOW);
      expect(inGrace).toMatchObject({ access: "read_only", reason: "lapsed_read_only", graceEndsAt: graceEndsAt(lapsed) });
      const old = new Date(NOW.getTime() - 14 * 86_400_000).toISOString();
      expect(decideAccess(snap(status, { lapsedAt: old }), "started", NOW)).toMatchObject({ access: "blocked", reason: "grace_expired" });
    }
  });

  it("counts a lapsed row with no instant from when it was seen, never leaving it open", () => {
    const seen = new Date(NOW.getTime() - 20 * 86_400_000).toISOString();
    expect(decideAccess(snap("past_due", { lapsedAt: null, observedAt: seen }), "started", NOW)).toMatchObject({ access: "blocked" });
  });

  it("blocks paused, incomplete and expired subscriptions", () => {
    for (const status of ["paused", "incomplete", "incomplete_expired"] as const) {
      expect(decideAccess(snap(status), "started", NOW)).toMatchObject({ access: "blocked", reason: "not_active" });
    }
  });

  it("lets a company in while nothing is recorded yet, because the missing row is the CRM's own state", () => {
    expect(decideAccess(null, "absent", NOW)).toMatchObject({ access: "full", reason: "provisioning", status: null });
    expect(decideAccess(null, "pending", NOW)).toMatchObject({ access: "full", reason: "provisioning" });
  });

  it("lets an ERP-only subscription in only while the CRM is still adding its line", () => {
    const erpOnly = snap("active", { crmLine: null });
    expect(decideAccess(erpOnly, "pending", NOW)).toMatchObject({ access: "full", reason: "provisioning" });
    expect(decideAccess(erpOnly, "customer_created", NOW)).toMatchObject({ access: "full", reason: "provisioning" });
    expect(decideAccess(erpOnly, "started", NOW)).toMatchObject({ access: "blocked", reason: "crm_not_subscribed" });
  });

  it("gives a lapsed ERP-only subscription the same fourteen days while the line is still being added, and no more", () => {
    // The trial step will not add the CRM to a subscription that owes money, so "still adding"
    // could last for ever; the subscription's own status bounds it.
    const recent = new Date(NOW.getTime() - 3 * 86_400_000).toISOString();
    expect(decideAccess(snap("past_due", { crmLine: null, lapsedAt: recent }), "pending", NOW)).toMatchObject({
      access: "read_only",
      reason: "lapsed_read_only",
    });
    const old = new Date(NOW.getTime() - 30 * 86_400_000).toISOString();
    expect(decideAccess(snap("canceled", { crmLine: null, lapsedAt: old }), "pending", NOW)).toMatchObject({ access: "blocked", reason: "grace_expired" });
    expect(decideAccess(snap("paused", { crmLine: null }), "customer_created", NOW)).toMatchObject({ access: "blocked", reason: "not_active" });
  });

  it("answers every reason it declares", () => {
    const seen = new Set<string>();
    const lapsed = new Date(NOW.getTime() - 86_400_000).toISOString();
    for (const [s, t] of [
      [null, "absent"],
      [snap("active"), "started"],
      [snap("past_due", { lapsedAt: lapsed }), "started"],
      [snap("past_due", { lapsedAt: "2020-01-01T00:00:00.000Z" }), "started"],
      [snap("active", { crmLine: null }), "started"],
      [snap("paused"), "started"],
    ] as const) {
      seen.add(decideAccess(s, t, NOW).reason);
    }
    // `billing_off` is the API's answer when billing is not configured; the rule is never asked then.
    expect([...seen, "billing_off"].sort()).toEqual([...ACCESS_REASONS].sort());
  });
});
