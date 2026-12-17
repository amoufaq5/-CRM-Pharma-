import { describe, expect, it } from "vitest";

import { CRM_FIRST_MONTH_FREE, productId } from "./catalog.js";
import { FakeStripeModel } from "./fake-stripe.js";
import { freeMonthCharge } from "./free-month.js";

/**
 * The measurement behind docs/ADR-0011: four ways a company that already pays could be given the
 * CRM's first month free, each driven through the same Stripe stand-in on the same calendar, and
 * the CRM's share of every invoice the company receives read back.
 *
 *   A  prorate at once            — what ADR-0010 did for an annual subscription (`create_prorations`)
 *   B  one month off, once        — a coupon worth a twelfth of the band's annual price, on the item
 *   C  100% off the item, then charge the rest when the thirty days end — the decision
 *   D  add the item only on day 30, prorated then
 *
 * Calendar: the company's ERP subscription renews on its own date; the CRM is added on 16 Dec 2026
 * (day 0); a band move u10 → u25 happens on day 10; the thirty days end on 15 Jan 2027 (day 30).
 * Each option moves the band the way it would have to: A, B and D prorate it (`always_invoice`); C
 * moves it unprorated, because the month is free at any band.
 */

const T0 = Date.parse("2026-12-16T09:00:00.000Z") / 1000;
const DAY = 86_400;
type Option = "A" | "B" | "C" | "D";
type Raw = Record<string, unknown>;
type Line = { amount: number; description: string; discount_amounts: { amount: number }[] };

/** One invoice the company received, reduced to when it was issued and what the CRM's lines on it came to. */
interface Billed {
  readonly day: number;
  readonly crm: number;
}

function run(option: Option, interval: "month" | "year", periodStartedDaysAgo: number): { readonly invoices: readonly Billed[]; readonly lines: readonly string[] } {
  let now = T0;
  const model = new FakeStripeModel(() => now);
  const customer = model.createCustomer({ name: "Acme", email: null, metadata: {} })["id"] as string;
  const sub = model.createSubscription({
    customer,
    prices: [`price_crossengin_erp_core_u25_${interval}`],
    trialDays: null,
    metadata: {},
    periodStartSeconds: T0 - periodStartedDaysAgo * DAY,
  })["id"] as string;
  const u10 = `price_crossengin_crm_pharma_u10_${interval}`;
  const u25 = `price_crossengin_crm_pharma_u25_${interval}`;
  const freeUntil = T0 + CRM_FIRST_MONTH_FREE.days * DAY;
  let itemId: string | null = null;

  const until = (t: number): void => {
    while (now < t) {
      const s = model.subscriptions.get(sub)!;
      const next = Math.min(t, s["current_period_end"] as number);
      now = next;
      model.renewDue();
      if (next === t) break;
    }
  };

  // Day 0: the CRM is added.
  // ADR-0010's rule: annual prorated (onto the next invoice), monthly unprorated.
  if (option === "A") itemId = model.addItem(sub, u10, { proration: interval === "year" ? "create_prorations" : "none" })["id"] as string;
  if (option === "B") {
    // One month of the band: for an annual line a twelfth of a year at ten months' price.
    const oneMonth = interval === "year" ? Math.round(199_000 / 12) : 19_900;
    model.createCoupon({ id: "one_month", name: "First month free", amount_off: oneMonth, duration: "once" });
    itemId = model.addItem(sub, u10, { proration: "always_invoice", couponIds: ["one_month"] })["id"] as string;
  }
  if (option === "C") {
    model.createCoupon({
      id: CRM_FIRST_MONTH_FREE.couponId,
      name: CRM_FIRST_MONTH_FREE.couponName,
      percent_off: 100,
      duration: "forever",
      applies_to: { products: [productId("crm_pharma")] },
    });
    itemId = model.addItem(sub, u10, { proration: "none", couponIds: [CRM_FIRST_MONTH_FREE.couponId] })["id"] as string;
    const receipt = model.createInvoice({ customer, subscription: sub });
    model.addInvoiceItem({ customer, invoice: receipt["id"] as string, amount: 0, description: "Pharma CRM — first month free", period: { start: T0, end: freeUntil } });
    model.finalize(receipt["id"] as string);
  }

  // Day 10: an eleventh login moves the band.
  until(T0 + 10 * DAY);
  if (itemId !== null) model.setItemPrice(itemId, u25, option === "C" ? "none" : "always_invoice");

  // Day 30: the thirty days end.
  until(freeUntil);
  if (option === "C" && itemId !== null) {
    model.setItemDiscounts(itemId, []);
    const s = model.subscriptions.get(sub)!;
    const charge = freeMonthCharge({
      unitAmount: model.prices.get(u25)!["unit_amount"] as number,
      quantity: 1,
      freeUntil,
      periodStart: s["current_period_start"] as number,
      periodEnd: s["current_period_end"] as number,
    });
    const inv = model.createInvoice({ customer, subscription: sub });
    model.addInvoiceItem({ customer, invoice: inv["id"] as string, amount: charge.cents, description: "Pharma CRM — after the first month free", period: { start: charge.from, end: charge.until } });
    model.finalize(inv["id"] as string);
  }
  if (option === "D") itemId = model.addItem(sub, u25, { proration: "always_invoice" })["id"] as string;

  // Through the next renewal of the CRM line's period after day 30.
  const s = model.subscriptions.get(sub)!;
  until((s["current_period_end"] as number) + 1);

  // Every invoice that carries a CRM line, in the order the company received them.
  const invoices = [...model.invoices.values()]
    .sort((a, b) => (a["created"] as number) - (b["created"] as number))
    .map((inv) => ({ inv, crmLines: ((inv["lines"] as { data: Line[] }).data as Line[]).filter((l) => l.description.includes("Pharma CRM")) }))
    .filter((x) => x.crmLines.length > 0)
    .map(({ inv, crmLines }): Billed => ({
      day: Math.round(((inv["created"] as number) - T0) / DAY),
      crm: crmLines.reduce((a, l) => a + l.amount - l.discount_amounts.reduce((x, d) => x + d.amount, 0), 0),
    }));
  const lines = [...model.invoices.values()].flatMap((inv) => ((inv["lines"] as { data: Raw[] }).data as Line[]).filter((l) => l.description.includes("Pharma CRM")).map((l) => l.description));
  return { invoices, lines };
}

describe("four ways to give a paying company the CRM's first month free (docs/ADR-0011)", () => {
  // An annual ERP subscription 200 days into its year: the CRM joins with 165 days left; the year
  // renews on day 165. u10 is $1,990 a year, u25 $3,990.
  describe("annual, 165 days left in the year", () => {
    it("A, prorating (ADR-0010's annual rule): no free day; the move's invoice carries day 0's proration too", () => {
      // u10 for days 0–165 (899.59, pending since day 0) − u10 for days 10–165 (845.07) + u25 for
      // days 10–165 (1,694.38): every one of the thirty days is billed, ten at u10 and twenty at u25.
      expect(run("A", "year", 200).invoices).toEqual([
        { day: 10, crm: 174_890 },
        { day: 165, crm: 399_000 },
      ]);
    });

    it("B, a one-month coupon applied once: the first CRM invoice is not $0, and the move bills the free days at the difference", () => {
      expect(run("B", "year", 200).invoices).toEqual([
        { day: 0, crm: 73_376 }, // 899.59 for days 0–165, less the coupon's 165.83 — charged on day 0
        { day: 10, crm: 84_931 }, // u25 − u10 for days 10–165, twenty free days included
        { day: 165, crm: 399_000 },
      ]);
    });

    it("C, the decision: a $0 receipt, nothing on the band move, then the rest of the year at the band reached", () => {
      const { invoices, lines } = run("C", "year", 200);
      expect(invoices).toEqual([
        { day: 0, crm: 0 }, // the receipt, naming the thirty days
        { day: 30, crm: 147_575 }, // u25 for days 30–165: 3,990 × 135/365
        { day: 165, crm: 399_000 },
      ]);
      expect(lines).toEqual(["Pharma CRM — first month free", "Pharma CRM — after the first month free", "1 × Pharma CRM (at $3990.00 / year)"]);
    });

    it("D, adding the item only on day 30: C's money, but no receipt and, for thirty days, no CRM line in Stripe", () => {
      expect(run("D", "year", 200).invoices).toEqual([
        { day: 30, crm: 147_575 },
        { day: 165, crm: 399_000 },
      ]);
    });
  });

  // A monthly ERP subscription 21 days into its month: it renews on day 9 (25 Dec) — inside the
  // thirty days — and again on day 40 (25 Jan). u10 is $199 a month, u25 $399.
  describe("monthly, renewing on day 9", () => {
    it("A, unprorated (ADR-0010's monthly rule): free for the nine days to the renewal, not thirty", () => {
      expect(run("A", "month", 21).invoices).toEqual([
        { day: 9, crm: 19_900 }, // the renewal bills a full month of u10 from day 9
        { day: 10, crm: 19_355 }, // u25 − u10 for days 10–40
        { day: 40, crm: 39_900 },
      ]);
    });

    it("B, a one-month coupon applied once: spent on day 0's nine-day proration, so again nine free days", () => {
      expect(run("B", "month", 21).invoices).toEqual([
        { day: 0, crm: 0 }, // days 0–9 (59.70), wholly covered by the coupon, which is then spent
        { day: 9, crm: 19_900 },
        { day: 10, crm: 19_355 },
        { day: 40, crm: 39_900 },
      ]);
    });

    it("C, the decision: $0 receipt, the CRM line $0 on the day-9 renewal, the rest of that month on day 30", () => {
      expect(run("C", "month", 21).invoices).toEqual([
        { day: 0, crm: 0 }, // the receipt
        { day: 9, crm: 0 }, // 199.00 on the renewal, all of it discounted
        { day: 30, crm: 12_871 }, // u25 for 15–25 Jan: ten of the period's 31 days
        { day: 40, crm: 39_900 },
      ]);
    });

    it("D: C's money, with the same thirty days of no CRM line in Stripe", () => {
      expect(run("D", "month", 21).invoices).toEqual([
        { day: 30, crm: 12_871 },
        { day: 40, crm: 39_900 },
      ]);
    });
  });
});
