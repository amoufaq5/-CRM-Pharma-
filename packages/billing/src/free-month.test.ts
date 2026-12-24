import { describe, expect, it } from "vitest";

import { CRM_FIRST_MONTH_FREE, FREE_MONTH_METADATA } from "./catalog.js";
import { addInterval, prorate } from "./fake-stripe.js";
import { couponProblem, freeMonthCharge, formatFreeMonthAnswer, isFreeMonthOpen } from "./free-month.js";
import { bandNoticeText } from "./notices.js";
import type { FreeMonth } from "./store.js";

const D = (iso: string): number => Date.parse(iso) / 1000;

describe("the free month's vocabulary (shared with the ERP's catalog)", () => {
  it("names the coupon and the metadata the crossengin way", () => {
    expect(CRM_FIRST_MONTH_FREE).toEqual({
      days: 30,
      couponId: "crossengin_crm_pharma_first_month_free",
      couponName: "First month of the Pharma CRM free",
      percentOff: 100,
      duration: "forever",
    });
    expect(FREE_MONTH_METADATA).toEqual({ kind: "crossengin_free_month", item: "crossengin_subscription_item" });
  });
});

describe("what the rest of the period after the free month costs", () => {
  it("is Stripe's proration of the band's price from the month's end to the period's", () => {
    const periodStart = D("2026-05-30T09:00:00Z");
    const periodEnd = D("2027-05-30T09:00:00Z");
    const freeUntil = D("2027-01-15T09:00:00Z");
    const c = freeMonthCharge({ unitAmount: 399_000, quantity: 1, freeUntil, periodStart, periodEnd });
    expect(c).toEqual({ cents: Math.round((399_000 * 135) / 365), from: freeUntil, until: periodEnd });
    // The same figure the stand-in's proration gives, which is Stripe's arithmetic.
    expect(c.cents).toBe(prorate(399_000, 1, freeUntil, periodStart, periodEnd));
  });

  it("charges the whole period when the free month ended before it began, and nothing when it reached the end", () => {
    const ps = D("2027-01-25T09:00:00Z");
    const pe = D("2027-02-25T09:00:00Z");
    expect(freeMonthCharge({ unitAmount: 19_900, quantity: 1, freeUntil: D("2027-01-15T09:00:00Z"), periodStart: ps, periodEnd: pe })).toEqual({ cents: 19_900, from: ps, until: pe });
    expect(freeMonthCharge({ unitAmount: 19_900, quantity: 1, freeUntil: pe, periodStart: ps, periodEnd: pe }).cents).toBe(0);
    expect(freeMonthCharge({ unitAmount: 19_900, quantity: 1, freeUntil: pe + 86_400, periodStart: ps, periodEnd: pe }).cents).toBe(0);
  });

  it("anchors a period on the same calendar day, clamped to the month's end", () => {
    expect(new Date(addInterval(D("2026-01-31T09:00:00Z"), "month") * 1000).toISOString()).toBe("2026-02-28T09:00:00.000Z");
    expect(new Date(addInterval(D("2026-05-30T09:00:00Z"), "year") * 1000).toISOString()).toBe("2027-05-30T09:00:00.000Z");
  });
});

describe("the coupon a deployment holds under the free month's id", () => {
  const good = { id: CRM_FIRST_MONTH_FREE.couponId, percentOff: 100, amountOff: null, duration: "forever", valid: true, appliesToProducts: ["crossengin_crm_pharma"] };

  it("is used when it is 100% off, forever, and restricted to the CRM's product", () => {
    expect(couponProblem(good)).toBeNull();
  });

  it("is refused when it could discount anything else, or less than all of it", () => {
    expect(couponProblem({ ...good, appliesToProducts: null })).toMatch(/not restricted/);
    expect(couponProblem({ ...good, appliesToProducts: ["crossengin_crm_pharma", "crossengin_erp_core"] })).toMatch(/also applies to crossengin_erp_core/);
    expect(couponProblem({ ...good, percentOff: 50 })).toMatch(/50%/);
    expect(couponProblem({ ...good, percentOff: null, amountOff: 100 })).toMatch(/an amount/);
    expect(couponProblem({ ...good, duration: "repeating" })).toMatch(/not forever/);
    expect(couponProblem({ ...good, valid: false })).toMatch(/no longer valid/);
  });
});

describe("whether the free month still governs the line", () => {
  const fm = (over: Partial<FreeMonth>): FreeMonth => ({
    tenantId: "t",
    status: "granted",
    subscriptionId: "sub_1",
    itemId: "si_1",
    interval: "year",
    grantedAt: "2026-12-16T09:00:00.000Z",
    freeUntil: "2027-01-15T09:00:00.000Z",
    receiptInvoiceId: null,
    chargeInvoiceId: null,
    chargedCents: null,
    chargedFrom: null,
    chargedUntil: null,
    settlementNote: null,
    settledAt: null,
    attempts: 0,
    lastError: null,
    nextAttemptAt: "2026-12-16T09:00:00.000Z",
    ...over,
  });

  it("does from the promise until its end is acted on — the charge decided, not merely the date passed", () => {
    expect(isFreeMonthOpen(null)).toBe(false);
    expect(isFreeMonthOpen(fm({ status: "promised", itemId: null }))).toBe(true);
    expect(isFreeMonthOpen(fm({}))).toBe(true);
    expect(isFreeMonthOpen(fm({ chargedCents: 100 }))).toBe(false);
    expect(isFreeMonthOpen(fm({ status: "settled", chargedCents: 100 }))).toBe(false);
    expect(isFreeMonthOpen(fm({ status: "ended" }))).toBe(false);
  });
});

describe("what the administrators and the operator are told", () => {
  it("does not say a move inside the free month is invoiced now", () => {
    const t = bandNoticeText({ event: "moved_up_in_free_month", itemId: "si_1", fromBand: "u10", toBand: "u25", users: 11, freeUntil: "2027-01-15T09:00:00.000Z" });
    const en = t.text.copies.en;
    expect(en.subject).toBe("The CRM plan moved up to the 25-user band");
    expect(en.body).toContain("Your first CRM month is free until 2027-01-15");
    expect(en.body).toContain("nothing is charged for the move now");
    expect(en.body).not.toContain("invoiced now");
    // The same facts in Arabic (docs/ADR-0027): the band and the date the free month ends.
    expect(t.text.copies.ar.subject).toContain("شريحة 25 مستخدم");
    expect(t.text.copies.ar.body).toContain("2027-01-15");
  });

  it("logs the receipt and the settlement, and stays quiet otherwise", () => {
    expect(formatFreeMonthAnswer("t", { outcome: "none" })).toBeNull();
    expect(formatFreeMonthAnswer("t", { outcome: "not_due", freeUntil: "x" })).toBeNull();
    expect(formatFreeMonthAnswer("t", { outcome: "settled", cents: 147_575, invoiceId: "in_1", from: "a", until: "b" })).toBe(
      "tenant t: free CRM month ended; 1475.75 invoiced (in_1) for a to b",
    );
  });
});
