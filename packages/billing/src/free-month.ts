import { withTenantContext } from "@crm/db";
import type { Pool, PoolClient } from "pg";

import { crmLineOf } from "./access.js";
import { CRM_FIRST_MONTH_FREE, CRM_MODULE_ID, FREE_MONTH_METADATA, crmBand, productId, type UserBandId } from "./catalog.js";
import {
  lockFreeMonth,
  markFreeMonthChargeInvoice,
  markFreeMonthFailed,
  markFreeMonthReceipt,
  markFreeMonthSettled,
  readFreeMonth,
  type FreeMonth,
} from "./store.js";
import { StripeRequestError, type StripeApi, type StripeCoupon, type StripeSubscription, type StripeSubscriptionItem } from "./stripe.js";

/**
 * The free first month of the CRM for a company that adds it to a subscription it already pays for
 * (docs/ADR-0011) — the existing customer's counterpart of the new company's 30-day trial.
 *
 * Stripe trials a subscription and never one item, so the month is made of three acts on the
 * company's one subscription:
 *
 *  1. (the trial step, `trial.ts`) the `crm_pharma` item is added UNPRORATED with the restricted
 *     100%-off coupon as an item-level discount: nothing is invoiced for it now, and a renewal that
 *     falls inside the thirty days — a monthly subscription's, nearly always — bills the line $0;
 *  2. (here) a $0 invoice is issued: the free month's receipt, naming its thirty days;
 *  3. (here) the moment the thirty days end, the discount is removed and the rest of the current
 *     period is invoiced at the band the line holds THEN, by Stripe's own proration arithmetic — so
 *     from that day the company pays exactly what its other lines pay, and the next renewal is
 *     ordinary.
 *
 * A band move inside the thirty days is made unprorated (`reconcile.ts`), so it charges nothing for
 * free time and does not end the month; the charge in (3) is at the band reached.
 */

export const FREE_MONTH_MS = CRM_FIRST_MONTH_FREE.days * 86_400_000;

/** Statuses a subscription can be charged in. Paused and incomplete wait; ended ones end the month. */
const CHARGEABLE = new Set(["active", "past_due", "unpaid"]);
const ENDED = new Set(["canceled", "incomplete_expired"]);

/** Whether the free month still governs the line: given, and its end not yet acted on. */
export function isFreeMonthOpen(fm: FreeMonth | null): boolean {
  return fm !== null && (fm.status === "promised" || fm.status === "granted") && fm.chargedCents === null;
}

/**
 * What the rest of a period after the free month costs: Stripe's proration, the band's price for
 * the fraction of the item's current period left after `freeUntil`, to the cent. If the period
 * started after the free month ended (a settlement that ran late, past a renewal the discount made
 * free), the whole current period is charged.
 */
export function freeMonthCharge(input: {
  readonly unitAmount: number;
  readonly quantity: number;
  readonly freeUntil: number;
  readonly periodStart: number;
  readonly periodEnd: number;
}): { readonly cents: number; readonly from: number; readonly until: number } {
  const from = Math.min(input.periodEnd, Math.max(input.freeUntil, input.periodStart));
  const length = input.periodEnd - input.periodStart;
  const cents = length <= 0 ? 0 : Math.round((input.unitAmount * input.quantity * (input.periodEnd - from)) / length);
  return { cents, from, until: input.periodEnd };
}

/** Why the coupon a deployment holds under the free month's id cannot be used. Null when it can. */
export function couponProblem(c: StripeCoupon): string | null {
  const product = productId(CRM_MODULE_ID);
  if (!c.valid) return "it is no longer valid";
  if (c.percentOff !== CRM_FIRST_MONTH_FREE.percentOff) return `it takes ${c.percentOff === null ? "an amount" : `${String(c.percentOff)}%`} off, not 100%`;
  if (c.duration !== CRM_FIRST_MONTH_FREE.duration) return `its duration is ${c.duration ?? "unknown"}, not forever (the CRM ends the free month itself)`;
  if (c.appliesToProducts === null || c.appliesToProducts.length === 0) return `it is not restricted to the product ${product}, so it could discount an ERP line`;
  if (c.appliesToProducts.some((p) => p !== product)) return `it also applies to ${c.appliesToProducts.filter((p) => p !== product).join(", ")}`;
  return null;
}

/**
 * The free month's coupon, created when the account lacks it and checked when it has it: a coupon
 * under this id that would discount anything but the CRM, or less than all of it, is refused rather
 * than applied — the free month is not worth an ERP line billed at $0 by mistake.
 */
export async function ensureFirstMonthCoupon(stripe: StripeApi): Promise<StripeCoupon> {
  const id = CRM_FIRST_MONTH_FREE.couponId;
  let coupon = await stripe.retrieveCoupon(id);
  if (coupon === null) {
    try {
      coupon = await stripe.createCoupon({
        id,
        name: CRM_FIRST_MONTH_FREE.couponName,
        percentOff: CRM_FIRST_MONTH_FREE.percentOff,
        duration: CRM_FIRST_MONTH_FREE.duration,
        appliesToProducts: [productId(CRM_MODULE_ID)],
        metadata: { crossengin_module: CRM_MODULE_ID, [FREE_MONTH_METADATA.kind]: "coupon" },
        idempotencyKey: `crm-coupon-${id}`,
      });
    } catch (err) {
      // Created by the ERP's stripe-catalog, or another CRM process, between the read and the write.
      if (!(err instanceof StripeRequestError && err.code === "resource_already_exists")) throw err;
      coupon = await stripe.retrieveCoupon(id);
      if (coupon === null) throw err;
    }
  }
  const problem = couponProblem(coupon);
  if (problem !== null) {
    throw new Error(`the Stripe coupon ${id} cannot give the free CRM month: ${problem}. Fix or delete it in Stripe; the CRM recreates it restricted to ${productId(CRM_MODULE_ID)}`);
  }
  return coupon;
}

export type FreeMonthAnswer =
  | { readonly outcome: "none" }
  | { readonly outcome: "not_due"; readonly freeUntil: string }
  | { readonly outcome: "not_configured" }
  | { readonly outcome: "waiting"; readonly reason: string }
  | { readonly outcome: "receipt_issued"; readonly invoiceId: string; readonly freeUntil: string }
  | { readonly outcome: "settled"; readonly cents: number; readonly invoiceId: string | null; readonly from: string; readonly until: string }
  | { readonly outcome: "ended"; readonly reason: string }
  | { readonly outcome: "failed"; readonly reason: string; readonly nextAttemptAt: string };

export interface FreeMonthKeeperOptions {
  readonly pool: Pool;
  readonly stripe: StripeApi | null;
  readonly now?: () => Date;
}

/** Retry: one minute doubling to an hour, as the trial step does. */
export function freeMonthBackoffMs(attemptsSoFar: number): number {
  return Math.min(60 * 60 * 1000, 60 * 1000 * 2 ** Math.min(attemptsSoFar, 16));
}

/** While the company's subscription is paused or incomplete, the month's end is asked again hourly. */
const WAITING_RECHECK_MS = 60 * 60 * 1000;

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function day(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function bandOf(item: StripeSubscriptionItem, sub: StripeSubscription): UserBandId | null {
  const line = crmLineOf({ ...sub, items: [item] });
  return line?.band ?? null;
}

function lineName(band: UserBandId | null): string {
  const cap = band === null ? null : crmBand(band).maxUsers;
  return cap === null ? "Pharma CRM" : `Pharma CRM, up to ${String(cap)} users`;
}

export class FreeMonthKeeper {
  constructor(private readonly opts: FreeMonthKeeperOptions) {}

  private now(): Date {
    return (this.opts.now ?? ((): Date => new Date()))();
  }

  /** One pass for one company. Never throws for Stripe: a failure is recorded and retried. */
  async run(tenantId: string, held?: PoolClient): Promise<FreeMonthAnswer> {
    const client = held ?? (await this.opts.pool.connect());
    try {
      const fm = await withTenantContext(client, tenantId, (tx) => readFreeMonth(tx, tenantId));
      if (fm === null || fm.status === "settled" || fm.status === "ended") return { outcome: "none" };
      // The trial step turns a promise into a grant; until it has, there is no item to act on.
      if (fm.status === "promised") return { outcome: "waiting", reason: "the CRM line is still being added" };
      const now = this.now();
      const due = fm.receiptInvoiceId === null || now.getTime() >= Date.parse(fm.freeUntil);
      if (!due) return { outcome: "not_due", freeUntil: fm.freeUntil };
      if (Date.parse(fm.nextAttemptAt) > now.getTime()) return { outcome: "not_due", freeUntil: fm.freeUntil };
      if (this.opts.stripe === null) return { outcome: "not_configured" };
      try {
        return await this.advance(client, fm, this.opts.stripe, now);
      } catch (err) {
        const reason = errText(err);
        const next = new Date(now.getTime() + freeMonthBackoffMs(fm.attempts));
        await withTenantContext(client, tenantId, (tx) => markFreeMonthFailed(tx, tenantId, reason, next));
        return { outcome: "failed", reason, nextAttemptAt: next.toISOString() };
      }
    } finally {
      if (held === undefined) client.release();
    }
  }

  private async advance(client: PoolClient, fm: FreeMonth, stripe: StripeApi, now: Date): Promise<FreeMonthAnswer> {
    const tenantId = fm.tenantId;
    const itemId = fm.itemId!;
    if (fm.receiptInvoiceId === null) {
      const invoiceId = await this.issueReceipt(stripe, fm, itemId);
      await withTenantContext(client, tenantId, (tx) => markFreeMonthReceipt(tx, tenantId, invoiceId));
      if (now.getTime() < Date.parse(fm.freeUntil)) return { outcome: "receipt_issued", invoiceId, freeUntil: fm.freeUntil };
    }
    return this.settle(client, fm, stripe, itemId, now);
  }

  /** The free month's $0 invoice, naming its thirty days on the company's invoices. */
  private async issueReceipt(stripe: StripeApi, fm: FreeMonth, itemId: string): Promise<string> {
    const sub = await stripe.retrieveSubscription(fm.subscriptionId);
    const item = sub.items.find((i) => i.id === itemId);
    const from = Math.floor(Date.parse(fm.grantedAt) / 1000);
    const until = Math.floor(Date.parse(fm.freeUntil) / 1000);
    const description = `${lineName(item === undefined ? null : bandOf(item, sub))} — first month free, ${day(from)} to ${day(until)}`;
    const invoice = await stripe.createInvoice({
      customerId: sub.customerId,
      subscriptionId: sub.id,
      description: "Pharma CRM: your first month is free",
      metadata: { crossengin_module: CRM_MODULE_ID, [FREE_MONTH_METADATA.kind]: "receipt" },
      idempotencyKey: `crm-free-month-receipt-${itemId}`,
    });
    await this.completeInvoice(stripe, invoice.id, itemId, "receipt", {
      customerId: sub.customerId,
      amount: 0,
      currency: item?.currency ?? "usd",
      description,
      periodStart: from,
      periodEnd: until,
    });
    return invoice.id;
  }

  /**
   * Adds the one line an invoice of ours carries — unless a retry finds it already there — and
   * finalizes it. Looking for the line rather than trusting the idempotency key alone keeps a retry
   * honest past Stripe's 24-hour key window.
   */
  private async completeInvoice(
    stripe: StripeApi,
    invoiceId: string,
    itemId: string,
    kind: "receipt" | "charge",
    line: { readonly customerId: string; readonly amount: number; readonly currency: string; readonly description: string; readonly periodStart: number; readonly periodEnd: number },
  ): Promise<void> {
    const invoice = await stripe.retrieveInvoice(invoiceId);
    if (invoice.status !== "draft") return;
    const has = invoice.lines.some((l) => l.metadata[FREE_MONTH_METADATA.kind] === kind && l.metadata[FREE_MONTH_METADATA.item] === itemId);
    if (!has) {
      await stripe.addInvoiceLine({
        customerId: line.customerId,
        invoiceId,
        amount: line.amount,
        currency: line.currency,
        description: line.description,
        periodStart: line.periodStart,
        periodEnd: line.periodEnd,
        metadata: { crossengin_module: CRM_MODULE_ID, [FREE_MONTH_METADATA.kind]: kind, [FREE_MONTH_METADATA.item]: itemId },
        idempotencyKey: `crm-free-month-${kind}-line-${itemId}`,
      });
    }
    await stripe.finalizeInvoice(invoiceId);
  }

  /**
   * The end of the free month. Under the free month's lock — so a band move for this company either
   * landed before (and is charged here, at the band it reached) or lands after (and is prorated as
   * every other move is) — the discount is removed and the charge decided and written down. The
   * invoice for it is then made outside the lock, from the written figure, so a retry charges the
   * same amount.
   */
  private async settle(client: PoolClient, fm0: FreeMonth, stripe: StripeApi, itemId: string, now: Date): Promise<FreeMonthAnswer> {
    const tenantId = fm0.tenantId;
    const decided = await withTenantContext(client, tenantId, async (tx): Promise<
      | { readonly kind: "ended"; readonly reason: string }
      | { readonly kind: "waiting"; readonly reason: string }
      | { readonly kind: "charge"; readonly fm: FreeMonth; readonly customerId: string; readonly currency: string; readonly band: UserBandId | null }
    > => {
      await lockFreeMonth(tx, tenantId);
      const fm = await readFreeMonth(tx, tenantId);
      if (fm === null || fm.status !== "granted") return { kind: "ended", reason: "already settled" };
      let sub: StripeSubscription;
      try {
        sub = await stripe.retrieveSubscription(fm.subscriptionId);
      } catch (err) {
        if (err instanceof StripeRequestError && err.status === 404) {
          await markFreeMonthSettled(tx, tenantId, { status: "ended", note: "the subscription no longer exists in Stripe", at: now });
          return { kind: "ended", reason: "the subscription no longer exists in Stripe" };
        }
        throw err;
      }
      const item = sub.items.find((i) => i.id === itemId);
      if (ENDED.has(sub.status) || item === undefined) {
        const reason = item === undefined ? "the CRM line was removed during the free month" : `the subscription is ${sub.status}`;
        await markFreeMonthSettled(tx, tenantId, { status: "ended", note: reason, at: now });
        return { kind: "ended", reason };
      }
      // Removed whether or not the charge is decided yet: from here the line pays its way.
      const ours = item.discounts.filter((d) => d.couponId === CRM_FIRST_MONTH_FREE.couponId);
      if (ours.length > 0) {
        await stripe.setSubscriptionItemDiscounts({ itemId, keepDiscountIds: item.discounts.filter((d) => !ours.includes(d)).map((d) => d.id) });
      }
      if (fm.chargedCents !== null) return { kind: "charge", fm, customerId: sub.customerId, currency: item.currency ?? "usd", band: bandOf(item, sub) };
      if (!CHARGEABLE.has(sub.status)) {
        await markFreeMonthFailed(tx, tenantId, `the subscription is ${sub.status}; the rest of the period is invoiced once it is active`, new Date(now.getTime() + WAITING_RECHECK_MS), false);
        return { kind: "waiting", reason: `the subscription is ${sub.status}` };
      }
      const periodStart = item.currentPeriodStart ?? sub.currentPeriodStart;
      const periodEnd = item.currentPeriodEnd ?? sub.currentPeriodEnd;
      if (item.unitAmount === null || periodStart === null || periodEnd === null) {
        throw new Error(`Stripe did not give the CRM line's ${item.unitAmount === null ? "unit amount" : "current period"}, so its charge cannot be worked out`);
      }
      const charge = freeMonthCharge({
        unitAmount: item.unitAmount,
        quantity: item.quantity ?? 1,
        freeUntil: Math.floor(Date.parse(fm.freeUntil) / 1000),
        periodStart,
        periodEnd,
      });
      await tx.query(
        `UPDATE crm.billing_free_month SET charged_cents = $2, charged_from = $3, charged_until = $4, updated_at = now()
          WHERE tenant_id = $1 AND status = 'granted' AND charged_cents IS NULL`,
        [tenantId, charge.cents, new Date(charge.from * 1000), new Date(charge.until * 1000)],
      );
      const after = (await readFreeMonth(tx, tenantId))!;
      return { kind: "charge", fm: after, customerId: sub.customerId, currency: item.currency ?? "usd", band: bandOf(item, sub) };
    });

    if (decided.kind === "ended") return { outcome: "ended", reason: decided.reason };
    if (decided.kind === "waiting") return { outcome: "waiting", reason: decided.reason };
    const fm = decided.fm;
    const cents = fm.chargedCents!;
    const from = Date.parse(fm.chargedFrom!);
    const until = Date.parse(fm.chargedUntil!);
    if (cents === 0) {
      await withTenantContext(client, tenantId, (tx) =>
        markFreeMonthSettled(tx, tenantId, {
          status: "settled",
          invoiceId: null,
          cents: 0,
          from: new Date(from),
          until: new Date(until),
          note: "the free month reached the end of the period, so nothing was left to invoice",
          at: now,
        }),
      );
      return { outcome: "settled", cents: 0, invoiceId: null, from: new Date(from).toISOString(), until: new Date(until).toISOString() };
    }
    let invoiceId = fm.chargeInvoiceId;
    if (invoiceId === null) {
      const invoice = await stripe.createInvoice({
        customerId: decided.customerId,
        subscriptionId: fm.subscriptionId,
        description: "Pharma CRM: the rest of this billing period, after the free first month",
        metadata: { crossengin_module: CRM_MODULE_ID, [FREE_MONTH_METADATA.kind]: "charge" },
        idempotencyKey: `crm-free-month-charge-${itemId}`,
      });
      invoiceId = invoice.id;
      const id = invoiceId;
      await withTenantContext(client, tenantId, (tx) => markFreeMonthChargeInvoice(tx, tenantId, id));
    }
    await this.completeInvoice(stripe, invoiceId, itemId, "charge", {
      customerId: decided.customerId,
      amount: cents,
      currency: decided.currency,
      description: `${lineName(decided.band)} — ${day(from / 1000)} to ${day(until / 1000)}, after the first month free`,
      periodStart: Math.floor(from / 1000),
      periodEnd: Math.floor(until / 1000),
    });
    const id = invoiceId;
    await withTenantContext(client, tenantId, (tx) =>
      markFreeMonthSettled(tx, tenantId, { status: "settled", invoiceId: id, cents, from: new Date(from), until: new Date(until), note: null, at: now }),
    );
    return { outcome: "settled", cents, invoiceId: id, from: new Date(from).toISOString(), until: new Date(until).toISOString() };
  }
}

export function formatFreeMonthAnswer(tenantId: string, a: FreeMonthAnswer): string | null {
  switch (a.outcome) {
    case "none":
    case "not_due":
      return null;
    case "not_configured":
      return `tenant ${tenantId}: the free CRM month cannot be settled without a Stripe API key; the CRM line stays free until one is configured`;
    case "waiting":
      return `tenant ${tenantId}: free CRM month waits (${a.reason})`;
    case "receipt_issued":
      return `tenant ${tenantId}: free CRM month receipt ${a.invoiceId} issued; free until ${a.freeUntil}`;
    case "settled":
      return a.cents === 0
        ? `tenant ${tenantId}: free CRM month ended at the period's end; nothing left to invoice`
        : `tenant ${tenantId}: free CRM month ended; ${(a.cents / 100).toFixed(2)} invoiced (${a.invoiceId ?? "-"}) for ${a.from} to ${a.until}`;
    case "ended":
      return `tenant ${tenantId}: free CRM month ended with nothing to invoice (${a.reason})`;
    case "failed":
      return `tenant ${tenantId}: free CRM month not settled yet (${a.reason}); next attempt ${a.nextAttemptAt}`;
  }
}
