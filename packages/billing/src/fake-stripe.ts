import type { IncomingMessage, ServerResponse } from "node:http";

import {
  BILLING_INTERVALS,
  BILLING_MODULE_IDS,
  PRICE_METADATA,
  USER_BAND_IDS,
  crmBand,
  lookupKey,
  productId,
  unitAmountCents,
  type BillingInterval,
} from "./catalog.js";
import {
  mapCoupon,
  mapInvoice,
  mapSubscription,
  signStripePayload,
  StripeRequestError,
  type StripeApi,
  type StripeCoupon,
  type StripeCustomer,
  type StripeInvoice,
  type StripePriceSummary,
  type StripeSubscription,
} from "./stripe.js";

/**
 * A stand-in for the part of Stripe the CRM's billing uses: an in-memory model holding Stripe-shaped
 * objects, served two ways — as a `StripeApi` for the suites, and over HTTP (`handleFakeStripe`) for
 * the live verification, where the real `HttpStripeClient` talks to it through `STRIPE_API_BASE_URL`.
 *
 * It is a test instrument and never a source of truth: it models the subscription, customer, price
 * and subscription-item resources as far as those calls touch them, honours idempotency keys, and
 * records every call so a suite can assert what was asked. `reachable = false` makes every call fail
 * the way an unreachable Stripe does.
 */

export interface FakeCall {
  readonly method: string;
  readonly path: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly idempotencyKey: string | null;
}

type Raw = Record<string, unknown>;

const DAY = 86_400;

type Proration = "none" | "create_prorations" | "always_invoice";

/** What the fake calls each catalogued product on an invoice line. */
const PRODUCT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  crossengin_erp_core: "ERP Core",
  crossengin_erp_industry_pack: "Industry pack",
  crossengin_crm_pharma: "Pharma CRM",
});

/**
 * One calendar step of a billing interval from `seconds`, in UTC, the way Stripe anchors a period:
 * the same day of the next month (or year), clamped to the month's last day.
 */
export function addInterval(seconds: number, interval: BillingInterval, count = 1): number {
  const d = new Date(seconds * 1000);
  const day = d.getUTCDate();
  const target = new Date(d.getTime());
  target.setUTCDate(1);
  if (interval === "month") target.setUTCMonth(target.getUTCMonth() + count);
  else target.setUTCFullYear(target.getUTCFullYear() + count);
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return Math.floor(target.getTime() / 1000);
}

/** Stripe's proration: the price for the part of the period from `from` to its end, to the cent. */
export function prorate(unitAmount: number, quantity: number, from: number, periodStart: number, periodEnd: number): number {
  if (periodEnd <= periodStart) return 0;
  const left = Math.max(0, periodEnd - Math.max(from, periodStart));
  return Math.round((unitAmount * quantity * left) / (periodEnd - periodStart));
}

function fmtDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

export class FakeStripeModel {
  readonly prices = new Map<string, Raw>();
  readonly customers = new Map<string, Raw>();
  readonly subscriptions = new Map<string, Raw>();
  readonly coupons = new Map<string, Raw>();
  readonly invoices = new Map<string, Raw>();
  /** Invoice items not yet on an invoice: Stripe bills them on the subscription's next invoice. */
  readonly pendingItems: Raw[] = [];
  readonly calls: FakeCall[] = [];
  reachable = true;
  private seq = 0;
  private readonly idempotent = new Map<string, unknown>();

  constructor(
    /** Unix seconds; the model's clock. */
    public nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    // The ERP's catalog: every module × band × interval, the vocabulary `stripe-catalog` creates.
    for (const module of BILLING_MODULE_IDS) {
      for (const band of USER_BAND_IDS) {
        if (crmBand(band).monthlyUsd === null) continue;
        for (const interval of BILLING_INTERVALS) {
          const key = lookupKey(module, band, interval);
          this.prices.set(`price_${key}`, {
            id: `price_${key}`,
            object: "price",
            active: true,
            lookup_key: key,
            product: productId(module),
            currency: "usd",
            unit_amount: unitAmountCents(band, interval),
            recurring: { interval, interval_count: 1 },
            metadata: {
              [PRICE_METADATA.module]: module,
              [PRICE_METADATA.band]: band,
              [PRICE_METADATA.maxUsers]: String(crmBand(band).maxUsers),
            },
          });
        }
      }
    }
  }

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}_fake${String(this.seq).padStart(6, "0")}`;
  }

  /** Records the call, honours reachability, and replays an idempotent POST. */
  run<T>(call: FakeCall, fn: () => T): T {
    this.calls.push(call);
    if (!this.reachable) throw new StripeRequestError(`Stripe could not be reached (${call.method} ${call.path}): connect ECONNREFUSED`, null, null);
    if (call.idempotencyKey !== null) {
      const k = `${call.path}|${call.idempotencyKey}`;
      if (this.idempotent.has(k)) return this.idempotent.get(k) as T;
      const out = fn();
      this.idempotent.set(k, out);
      return out;
    }
    return fn();
  }

  priceByKey(key: string): Raw | undefined {
    return this.prices.get(`price_${key}`);
  }

  private price(id: string): Raw {
    return this.prices.get(id) ?? { id, object: "price" };
  }

  private intervalOfPrice(priceId: string): BillingInterval {
    return interval((this.price(priceId)["recurring"] as Raw | undefined)?.["interval"]) ?? "month";
  }

  private productName(priceId: string): string {
    const product = this.price(priceId)["product"];
    return (typeof product === "string" ? PRODUCT_NAMES[product] : undefined) ?? String(product ?? priceId);
  }

  private expandItem(item: Raw): Raw {
    const priceId = item["price"] as string;
    return { ...item, price: this.price(priceId), discounts: ((item["discounts"] as Raw[] | undefined) ?? []).map((d) => ({ ...d })) };
  }

  /** The subscription as Stripe would answer it, items expanded with their price and discounts. */
  view(id: string): Raw {
    const s = this.subscriptions.get(id);
    if (s === undefined) throw new StripeRequestError(`Stripe refused GET /v1/subscriptions/${id}: No such subscription`, 404, "resource_missing");
    const items = (s["items"] as { data: Raw[] }).data.map((i) => this.expandItem(i));
    return { ...s, items: { object: "list", data: items } };
  }

  createCustomer(input: { name: string; email: string | null; metadata: Record<string, string> }): Raw {
    const c: Raw = { id: this.id("cus"), object: "customer", name: input.name, email: input.email, metadata: { ...input.metadata } };
    this.customers.set(c["id"] as string, c);
    return c;
  }

  /**
   * A subscription. With `trialDays` it trials from now; without, it is active, and its period
   * starts at `periodStartSeconds` (default now) and lasts one interval of its first price — so a
   * suite can hold a company's annual subscription two hundred days into its year.
   */
  createSubscription(input: {
    customer: string;
    prices: readonly string[];
    trialDays: number | null;
    metadata: Record<string, string>;
    status?: string;
    periodStartSeconds?: number;
  }): Raw {
    const now = this.nowSeconds();
    const trialEnd = input.trialDays === null ? null : now + input.trialDays * DAY;
    const periodStart = trialEnd !== null ? now : (input.periodStartSeconds ?? now);
    const periodEnd = trialEnd ?? addInterval(periodStart, this.intervalOfPrice(input.prices[0] ?? ""));
    const id = this.id("sub");
    const s: Raw = {
      id,
      object: "subscription",
      customer: input.customer,
      status: input.status ?? (trialEnd !== null ? "trialing" : "active"),
      metadata: { ...input.metadata },
      current_period_start: periodStart,
      current_period_end: periodEnd,
      trial_end: trialEnd,
      canceled_at: null,
      ended_at: null,
      items: {
        object: "list",
        data: input.prices.map((p) => ({
          id: this.id("si"),
          object: "subscription_item",
          price: p,
          quantity: 1,
          created: now,
          current_period_start: periodStart,
          current_period_end: periodEnd,
          metadata: {},
          discounts: [],
        })),
      },
    };
    this.subscriptions.set(id, s);
    return s;
  }

  private subscriptionOfItem(itemId: string): { sub: Raw; item: Raw } {
    for (const sub of this.subscriptions.values()) {
      for (const item of (sub["items"] as { data: Raw[] }).data) if (item["id"] === itemId) return { sub, item };
    }
    throw new StripeRequestError("No such subscription item", 404, "resource_missing");
  }

  private discountFor(couponId: string, subscriptionItem: string): Raw {
    const coupon = this.coupons.get(couponId);
    if (coupon === undefined) throw new StripeRequestError(`No such coupon: '${couponId}'`, 400, "resource_missing");
    const now = this.nowSeconds();
    const months = typeof coupon["duration_in_months"] === "number" ? coupon["duration_in_months"] : null;
    return {
      id: this.id("di"),
      object: "discount",
      coupon: { ...coupon },
      subscription_item: subscriptionItem,
      start: now,
      end: coupon["duration"] === "repeating" && months !== null ? addInterval(now, "month", months) : null,
    };
  }

  /** Adds an item, with Stripe's three proration behaviours and the item's own coupons. */
  addItem(subscriptionId: string, priceId: string, opts: { proration?: Proration; couponIds?: readonly string[]; metadata?: Record<string, string> } = {}): Raw {
    const s = this.subscriptions.get(subscriptionId);
    if (s === undefined) throw new StripeRequestError("No such subscription", 404, "resource_missing");
    const items = (s["items"] as { data: Raw[] }).data;
    const itemId = this.id("si");
    const item: Raw = {
      id: itemId,
      object: "subscription_item",
      price: priceId,
      quantity: 1,
      created: this.nowSeconds(),
      current_period_start: s["current_period_start"],
      current_period_end: s["current_period_end"],
      metadata: { ...(opts.metadata ?? {}) },
      discounts: (opts.couponIds ?? []).map((c) => this.discountFor(c, itemId)),
    };
    items.push(item);
    const proration = opts.proration ?? "none";
    if (proration !== "none" && s["status"] !== "trialing") {
      const now = this.nowSeconds();
      const amount = prorate(this.price(priceId)["unit_amount"] as number, 1, now, s["current_period_start"] as number, s["current_period_end"] as number);
      this.pendingItems.push(this.prorationLine(s, item, amount, `Remaining time on ${this.productName(priceId)} after ${fmtDate(now)}`));
      if (proration === "always_invoice") this.invoiceNow(s, "subscription_update");
    }
    return item;
  }

  private prorationLine(s: Raw, item: Raw, amount: number, description: string): Raw {
    return {
      id: this.id("ii"),
      object: "invoiceitem",
      customer: s["customer"],
      subscription: s["id"],
      subscription_item: item["id"],
      amount,
      currency: "usd",
      description,
      proration: true,
      period: { start: this.nowSeconds(), end: s["current_period_end"] },
      metadata: {},
    };
  }

  setItemPrice(itemId: string, priceId: string, proration: Proration = "none"): void {
    const { sub, item } = this.subscriptionOfItem(itemId);
    const oldPrice = item["price"] as string;
    item["price"] = priceId;
    if (proration === "none" || sub["status"] === "trialing") return;
    const now = this.nowSeconds();
    const ps = item["current_period_start"] as number;
    const pe = item["current_period_end"] as number;
    const qty = (item["quantity"] as number | undefined) ?? 1;
    this.pendingItems.push(
      this.prorationLine(sub, item, -prorate(this.price(oldPrice)["unit_amount"] as number, qty, now, ps, pe), `Unused time on ${this.productName(oldPrice)} after ${fmtDate(now)}`),
      this.prorationLine(sub, item, prorate(this.price(priceId)["unit_amount"] as number, qty, now, ps, pe), `Remaining time on ${this.productName(priceId)} after ${fmtDate(now)}`),
    );
    if (proration === "always_invoice") this.invoiceNow(sub, "subscription_update");
  }

  /** An item's own discounts become exactly these, by discount id or by a new coupon. */
  setItemDiscounts(itemId: string, discounts: readonly ({ discount: string } | { coupon: string })[]): void {
    const { item } = this.subscriptionOfItem(itemId);
    const before = (item["discounts"] as Raw[] | undefined) ?? [];
    item["discounts"] = discounts.map((d) => {
      if ("coupon" in d) return this.discountFor(d.coupon, itemId);
      const kept = before.find((x) => x["id"] === d.discount);
      if (kept === undefined) throw new StripeRequestError(`No such discount: '${d.discount}'`, 400, "resource_missing");
      return kept;
    });
  }

  /** Moves a subscription to a status the way Stripe's own lifecycle would, stamping canceled/ended. */
  setStatus(subscriptionId: string, status: string): void {
    const s = this.subscriptions.get(subscriptionId);
    if (s === undefined) throw new Error(`no fake subscription ${subscriptionId}`);
    s["status"] = status;
    if (status === "canceled") {
      s["canceled_at"] = this.nowSeconds();
      s["ended_at"] = this.nowSeconds();
    }
  }

  // ---- coupons ---------------------------------------------------------------------------------

  createCoupon(input: { id: string; name: string; percent_off?: number; amount_off?: number; currency?: string; duration: string; duration_in_months?: number; applies_to?: { products: string[] }; metadata?: Record<string, string> }): Raw {
    if (this.coupons.has(input.id)) throw new StripeRequestError("Coupon already exists.", 400, "resource_already_exists");
    const c: Raw = {
      id: input.id,
      object: "coupon",
      name: input.name,
      percent_off: input.percent_off ?? null,
      amount_off: input.amount_off ?? null,
      currency: input.currency ?? (input.amount_off !== undefined ? "usd" : null),
      duration: input.duration,
      duration_in_months: input.duration_in_months ?? null,
      applies_to: input.applies_to ?? null,
      metadata: { ...(input.metadata ?? {}) },
      valid: true,
    };
    this.coupons.set(input.id, c);
    return c;
  }

  coupon(id: string): Raw {
    const c = this.coupons.get(id);
    if (c === undefined) throw new StripeRequestError(`No such coupon: '${id}'`, 404, "resource_missing");
    return c;
  }

  // ---- invoices --------------------------------------------------------------------------------

  /** A draft invoice taking no pending items (`pending_invoice_items_behavior=exclude`). */
  createInvoice(input: { customer: string; subscription: string | null; description?: string | null; metadata?: Record<string, string> }): Raw {
    const inv: Raw = {
      id: this.id("in"),
      object: "invoice",
      customer: input.customer,
      subscription: input.subscription,
      status: "draft",
      billing_reason: "manual",
      created: this.nowSeconds(),
      currency: "usd",
      description: input.description ?? null,
      metadata: { ...(input.metadata ?? {}) },
      total: 0,
      lines: { object: "list", data: [] as Raw[] },
    };
    this.invoices.set(inv["id"] as string, inv);
    return inv;
  }

  /** An invoice item: onto a draft invoice when one is named, else pending for the next invoice. */
  addInvoiceItem(input: { customer: string; invoice?: string; subscription?: string; amount: number; currency?: string; description: string; period?: { start: number; end: number }; metadata?: Record<string, string> }): Raw {
    const ii: Raw = {
      id: this.id("ii"),
      object: "invoiceitem",
      customer: input.customer,
      subscription: input.subscription ?? null,
      subscription_item: null,
      amount: input.amount,
      currency: input.currency ?? "usd",
      description: input.description,
      proration: false,
      period: input.period ?? { start: this.nowSeconds(), end: this.nowSeconds() },
      metadata: { ...(input.metadata ?? {}) },
    };
    if (input.invoice !== undefined) {
      const inv = this.invoice(input.invoice);
      if (inv["status"] !== "draft") throw new StripeRequestError("You can only add invoice items to draft invoices.", 400, "invoice_not_editable");
      (inv["lines"] as { data: Raw[] }).data.push(this.lineFromItem(ii));
      inv["total"] = this.totalOf(inv);
    } else {
      this.pendingItems.push(ii);
    }
    return ii;
  }

  invoice(id: string): Raw {
    const inv = this.invoices.get(id);
    if (inv === undefined) throw new StripeRequestError(`No such invoice: '${id}'`, 404, "resource_missing");
    return inv;
  }

  /** Finalizes a draft. The fake collects at once — it stands for a card on file — so it is paid. */
  finalize(id: string): Raw {
    const inv = this.invoice(id);
    if (inv["status"] !== "draft") return inv;
    inv["total"] = this.totalOf(inv);
    inv["status"] = "paid";
    inv["finalized_at"] = this.nowSeconds();
    return inv;
  }

  private lineFromItem(ii: Raw): Raw {
    return {
      id: this.id("il"),
      object: "line_item",
      invoice_item: ii["id"],
      subscription_item: ii["subscription_item"],
      amount: ii["amount"],
      currency: ii["currency"],
      description: ii["description"],
      proration: ii["proration"],
      period: ii["period"],
      metadata: ii["metadata"],
      discount_amounts: [] as Raw[],
    };
  }

  private totalOf(inv: Raw): number {
    let total = 0;
    for (const l of (inv["lines"] as { data: Raw[] }).data) {
      total += l["amount"] as number;
      for (const d of (l["discount_amounts"] as Raw[] | undefined) ?? []) total -= d["amount"] as number;
    }
    return total;
  }

  /**
   * Applies each line's subscription item's own discounts, active now, to that line. A
   * percent-off coupon takes its share of a charge; an amount-off one takes up to its amount once
   * per invoice. A `once` coupon is spent by the first invoice it touches; nothing discounts a
   * credit. (Whether Stripe discounts a PRORATION line by the item's discount is modelled as yes;
   * the CRM's free month never relies on it — it adds and moves its item unprorated.)
   */
  private applyItemDiscounts(sub: Raw, lines: Raw[]): void {
    const now = this.nowSeconds();
    const items = (sub["items"] as { data: Raw[] }).data;
    const spent = new Set<string>();
    for (const item of items) {
      const discounts = ((item["discounts"] as Raw[] | undefined) ?? []).filter((d) => d["end"] === null || (d["end"] as number) > now);
      for (const d of discounts) {
        const coupon = d["coupon"] as Raw;
        let budget = typeof coupon["amount_off"] === "number" ? coupon["amount_off"] : Number.POSITIVE_INFINITY;
        let touched = false;
        for (const l of lines) {
          if (l["subscription_item"] !== item["id"] || (l["amount"] as number) <= 0) continue;
          const already = ((l["discount_amounts"] as Raw[]) ?? []).reduce((a, x) => a + (x["amount"] as number), 0);
          const left = (l["amount"] as number) - already;
          const off =
            typeof coupon["percent_off"] === "number" ? Math.min(left, Math.round((left * coupon["percent_off"]) / 100)) : Math.min(left, budget);
          if (off <= 0) continue;
          budget -= off;
          touched = true;
          (l["discount_amounts"] as Raw[]).push({ amount: off, discount: d["id"], coupon: coupon["id"] });
        }
        if (touched && coupon["duration"] === "once") spent.add(d["id"] as string);
      }
      if (spent.size > 0) item["discounts"] = ((item["discounts"] as Raw[]) ?? []).filter((d) => !spent.has(d["id"] as string));
    }
  }

  /** An invoice now carrying every pending item of the subscription (what `always_invoice` does). */
  private invoiceNow(sub: Raw, reason: string, extraLines: Raw[] = []): Raw {
    const inv = this.createInvoice({ customer: sub["customer"] as string, subscription: sub["id"] as string });
    inv["billing_reason"] = reason;
    const pending = this.pendingItems.filter((ii) => ii["subscription"] === sub["id"]);
    for (const ii of pending) this.pendingItems.splice(this.pendingItems.indexOf(ii), 1);
    const lines = [...extraLines, ...pending.map((ii) => this.lineFromItem(ii))];
    this.applyItemDiscounts(sub, lines);
    (inv["lines"] as { data: Raw[] }).data.push(...lines);
    return this.finalize(inv["id"] as string);
  }

  /**
   * Renews every active (or past-due) subscription whose period has ended by the model's clock: a
   * new period one interval long, and an invoice charging each item its full price for it, with
   * the items' own discounts and every pending item.
   */
  renewDue(): Raw[] {
    const out: Raw[] = [];
    for (const sub of this.subscriptions.values()) {
      while ((sub["status"] === "active" || sub["status"] === "past_due") && (sub["current_period_end"] as number) <= this.nowSeconds()) {
        out.push(this.renew(sub["id"] as string));
      }
    }
    return out;
  }

  /** Renews one subscription at its current period's end, whatever the clock says. */
  renew(subscriptionId: string): Raw {
    const sub = this.subscriptions.get(subscriptionId);
    if (sub === undefined) throw new Error(`no fake subscription ${subscriptionId}`);
    const items = (sub["items"] as { data: Raw[] }).data;
    const start = sub["current_period_end"] as number;
    const end = addInterval(start, this.intervalOfPrice((items[0]?.["price"] as string | undefined) ?? ""));
    sub["current_period_start"] = start;
    sub["current_period_end"] = end;
    const lines: Raw[] = [];
    for (const item of items) {
      item["current_period_start"] = start;
      item["current_period_end"] = end;
      const priceId = item["price"] as string;
      const price = this.price(priceId);
      const qty = (item["quantity"] as number | undefined) ?? 1;
      const unit = price["unit_amount"] as number;
      const recurring = price["recurring"] as Raw | undefined;
      lines.push({
        id: this.id("il"),
        object: "line_item",
        subscription_item: item["id"],
        amount: unit * qty,
        currency: "usd",
        description: `${String(qty)} × ${this.productName(priceId)} (at $${(unit / 100).toFixed(2)} / ${String(recurring?.["interval"] ?? "month")})`,
        proration: false,
        period: { start, end },
        metadata: {},
        discount_amounts: [] as Raw[],
      });
    }
    return this.invoiceNow(sub, "subscription_cycle", lines);
  }

  /** For a renewal the harness forces now: the current period ends at this instant. */
  endPeriodNow(subscriptionId: string): Raw {
    const sub = this.subscriptions.get(subscriptionId);
    if (sub === undefined) throw new Error(`no fake subscription ${subscriptionId}`);
    sub["current_period_end"] = this.nowSeconds();
    for (const item of (sub["items"] as { data: Raw[] }).data) item["current_period_end"] = sub["current_period_end"];
    return this.renew(subscriptionId);
  }

  invoicesOf(customerId: string): Raw[] {
    return [...this.invoices.values()].filter((i) => i["customer"] === customerId);
  }

  /** A `customer.subscription.*` event for the subscription as it now stands, signed. */
  event(subscriptionId: string, type: string, secret: string, createdSeconds?: number): { readonly payload: string; readonly signature: string } {
    const created = createdSeconds ?? this.nowSeconds();
    const payload = JSON.stringify({ id: this.id("evt"), object: "event", type, created, data: { object: this.view(subscriptionId) } });
    return { payload, signature: signStripePayload(payload, secret, new Date(this.nowSeconds() * 1000)) };
  }

  searchCustomers(key: string, value: string): Raw[] {
    return [...this.customers.values()].filter((c) => (c["metadata"] as Record<string, string>)[key] === value);
  }
}

/** The model as a `StripeApi`, for suites that need no network. */
export class FakeStripe implements StripeApi {
  constructor(readonly model: FakeStripeModel) {}

  private call<T>(method: string, path: string, params: Readonly<Record<string, unknown>>, idempotencyKey: string | null, fn: () => T): Promise<T> {
    try {
      return Promise.resolve(this.model.run({ method, path, params, idempotencyKey }, fn));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  listPricesByLookupKeys(keys: readonly string[]): Promise<readonly StripePriceSummary[]> {
    return this.call("GET", "/v1/prices", { lookup_keys: keys }, null, () =>
      keys
        .map((k) => this.model.priceByKey(k))
        .filter((p): p is Raw => p !== undefined)
        .map((p) => ({ id: p["id"] as string, lookupKey: p["lookup_key"] as string, active: p["active"] === true })),
    );
  }

  searchCustomersByMetadata(key: string, value: string): Promise<readonly StripeCustomer[]> {
    return this.call("GET", "/v1/customers/search", { key, value }, null, () =>
      this.model.searchCustomers(key, value).map((c) => ({ id: c["id"] as string, metadata: { ...(c["metadata"] as Record<string, string>) } })),
    );
  }

  createCustomer(input: Parameters<StripeApi["createCustomer"]>[0]): Promise<StripeCustomer> {
    return this.call("POST", "/v1/customers", input, input.idempotencyKey, () => {
      const c = this.model.createCustomer({ name: input.name, email: input.email, metadata: { ...input.metadata } });
      return { id: c["id"] as string, metadata: { ...(c["metadata"] as Record<string, string>) } };
    });
  }

  updateCustomerMetadata(customerId: string, metadata: Readonly<Record<string, string>>): Promise<void> {
    return this.call("POST", `/v1/customers/${customerId}`, { metadata }, null, () => {
      const c = this.model.customers.get(customerId);
      if (c === undefined) throw new StripeRequestError("No such customer", 404, "resource_missing");
      c["metadata"] = { ...(c["metadata"] as Record<string, string>), ...metadata };
    });
  }

  listSubscriptions(customerId: string): Promise<readonly StripeSubscription[]> {
    return this.call("GET", "/v1/subscriptions", { customer: customerId }, null, () =>
      [...this.model.subscriptions.values()].filter((s) => s["customer"] === customerId).map((s) => mapSubscription(this.model.view(s["id"] as string))),
    );
  }

  retrieveSubscription(id: string): Promise<StripeSubscription> {
    return this.call("GET", `/v1/subscriptions/${id}`, {}, null, () => mapSubscription(this.model.view(id)));
  }

  createSubscription(input: Parameters<StripeApi["createSubscription"]>[0]): Promise<StripeSubscription> {
    return this.call("POST", "/v1/subscriptions", input, input.idempotencyKey, () => {
      const s = this.model.createSubscription({ customer: input.customerId, prices: [input.priceId], trialDays: input.trialPeriodDays, metadata: { ...input.metadata } });
      return mapSubscription(this.model.view(s["id"] as string));
    });
  }

  updateSubscriptionMetadata(subscriptionId: string, metadata: Readonly<Record<string, string>>): Promise<void> {
    return this.call("POST", `/v1/subscriptions/${subscriptionId}`, { metadata }, null, () => {
      const s = this.model.subscriptions.get(subscriptionId);
      if (s === undefined) throw new StripeRequestError("No such subscription", 404, "resource_missing");
      s["metadata"] = { ...(s["metadata"] as Record<string, string>), ...metadata };
    });
  }

  addSubscriptionItem(input: Parameters<StripeApi["addSubscriptionItem"]>[0]): Promise<void> {
    return this.call("POST", "/v1/subscription_items", input, input.idempotencyKey, () => {
      this.model.addItem(input.subscriptionId, input.priceId, {
        proration: input.prorationBehavior,
        ...(input.couponIds !== undefined ? { couponIds: input.couponIds } : {}),
        ...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
      });
    });
  }

  updateSubscriptionItemPrice(input: Parameters<StripeApi["updateSubscriptionItemPrice"]>[0]): Promise<void> {
    return this.call("POST", `/v1/subscription_items/${input.itemId}`, input, input.idempotencyKey, () =>
      this.model.setItemPrice(input.itemId, input.priceId, input.prorationBehavior),
    );
  }

  setSubscriptionItemDiscounts(input: { readonly itemId: string; readonly keepDiscountIds: readonly string[] }): Promise<void> {
    return this.call("POST", `/v1/subscription_items/${input.itemId}`, { discounts: input.keepDiscountIds }, null, () =>
      this.model.setItemDiscounts(input.itemId, input.keepDiscountIds.map((discount) => ({ discount }))),
    );
  }

  retrieveCoupon(id: string): Promise<StripeCoupon | null> {
    return this.call("GET", `/v1/coupons/${id}`, {}, null, () => {
      const c = this.model.coupons.get(id);
      return c === undefined ? null : mapCoupon(c);
    });
  }

  createCoupon(input: Parameters<StripeApi["createCoupon"]>[0]): Promise<StripeCoupon> {
    return this.call("POST", "/v1/coupons", input, input.idempotencyKey, () =>
      mapCoupon(
        this.model.createCoupon({
          id: input.id,
          name: input.name,
          percent_off: input.percentOff,
          duration: input.duration,
          applies_to: { products: [...input.appliesToProducts] },
          metadata: { ...input.metadata },
        }),
      ),
    );
  }

  createInvoice(input: Parameters<StripeApi["createInvoice"]>[0]): Promise<StripeInvoice> {
    return this.call("POST", "/v1/invoices", input, input.idempotencyKey, () =>
      mapInvoice(this.model.createInvoice({ customer: input.customerId, subscription: input.subscriptionId, description: input.description, metadata: { ...input.metadata } })),
    );
  }

  addInvoiceLine(input: Parameters<StripeApi["addInvoiceLine"]>[0]): Promise<void> {
    return this.call("POST", "/v1/invoiceitems", input, input.idempotencyKey, () => {
      this.model.addInvoiceItem({
        customer: input.customerId,
        invoice: input.invoiceId,
        amount: input.amount,
        currency: input.currency,
        description: input.description,
        period: { start: input.periodStart, end: input.periodEnd },
        metadata: { ...input.metadata },
      });
    });
  }

  retrieveInvoice(id: string): Promise<StripeInvoice> {
    return this.call("GET", `/v1/invoices/${id}`, {}, null, () => mapInvoice(this.model.invoice(id)));
  }

  finalizeInvoice(id: string): Promise<StripeInvoice> {
    return this.call("POST", `/v1/invoices/${id}/finalize`, {}, null, () => mapInvoice(this.model.finalize(id)));
  }

  createBillingPortalSession(input: { readonly customerId: string; readonly returnUrl: string }): Promise<{ readonly url: string }> {
    return this.call("POST", "/v1/billing_portal/sessions", input, null, () => ({
      url: `https://billing.stripe.test/p/session/${input.customerId}?return=${encodeURIComponent(input.returnUrl)}`,
    }));
  }
}

// ---- HTTP --------------------------------------------------------------------------------------

/** Stripe's bracketed form keys (`metadata[a]=b`, `items[0][price]=p`) back into an object. */
export function parseStripeForm(encoded: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (encoded.length === 0) return out;
  for (const pair of encoded.split("&")) {
    const eq = pair.indexOf("=");
    const rawKey = decodeURIComponent((eq < 0 ? pair : pair.slice(0, eq)).replace(/\+/g, " "));
    const value = eq < 0 ? "" : decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, " "));
    const parts = rawKey.split(/\[|\]\[|\]/).filter((p) => p.length > 0);
    let node: Record<string, unknown> = out;
    parts.forEach((p, i) => {
      if (i === parts.length - 1) {
        node[p] = value;
        return;
      }
      if (typeof node[p] !== "object" || node[p] === null) node[p] = {};
      node = node[p] as Record<string, unknown>;
    });
  }
  return out;
}

function valuesOf(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v === "string") return [v];
  if (typeof v === "object") return Object.values(v as Record<string, unknown>).flatMap(valuesOf);
  return [];
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function prorationOf(v: unknown): Proration {
  return v === "create_prorations" || v === "always_invoice" ? v : "none";
}

function interval(v: unknown): BillingInterval | null {
  return v === "month" || v === "year" ? v : null;
}

/**
 * The model over HTTP, answering the paths `HttpStripeClient` calls. A request while the model is
 * unreachable has its socket destroyed, which is what an unreachable host looks like to `fetch`.
 */
export async function handleFakeStripe(model: FakeStripeModel, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const url = new URL(req.url ?? "/", "http://fake.stripe");
  const method = req.method ?? "GET";
  const params = method === "GET" ? parseStripeForm(url.search.replace(/^\?/, "")) : parseStripeForm(Buffer.concat(chunks).toString("utf8"));
  const idem = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : null;
  const path = url.pathname;
  const call: FakeCall = { method, path, params, idempotencyKey: idem };
  if (!model.reachable) {
    model.calls.push(call);
    req.socket.destroy();
    return;
  }
  if (req.headers.authorization === undefined || !/^Bearer (sk|rk)_(test|live)_/.test(req.headers.authorization)) {
    send(res, 401, { error: { type: "invalid_request_error", message: "Invalid API Key provided" } });
    return;
  }
  try {
    const answer = model.run(call, (): unknown => {
      const m = path.match(/^\/v1\/(subscriptions|customers|subscription_items|coupons|invoices)\/([A-Za-z0-9_]+)$/);
      const fin = path.match(/^\/v1\/invoices\/([A-Za-z0-9_]+)\/finalize$/);
      const meta = (v: unknown): Record<string, string> => (v as Record<string, string> | undefined) ?? {};
      if (method === "GET" && path === "/v1/prices") {
        const keys = valuesOf(params["lookup_keys"]);
        return { object: "list", data: keys.map((k) => model.priceByKey(k)).filter((p) => p !== undefined) };
      }
      if (method === "GET" && path === "/v1/customers/search") {
        const q = String(params["query"] ?? "");
        const qm = q.match(/^metadata\['([a-z_]+)'\]:'([^']+)'$/);
        return { object: "search_result", data: qm === null ? [] : model.searchCustomers(qm[1]!, qm[2]!) };
      }
      if (method === "POST" && path === "/v1/customers") {
        return model.createCustomer({
          name: String(params["name"] ?? ""),
          email: typeof params["email"] === "string" ? params["email"] : null,
          metadata: meta(params["metadata"]),
        });
      }
      if (method === "GET" && path === "/v1/subscriptions") {
        const customer = String(params["customer"] ?? "");
        return { object: "list", data: [...model.subscriptions.values()].filter((s) => s["customer"] === customer).map((s) => model.view(s["id"] as string)) };
      }
      if (method === "POST" && path === "/v1/subscriptions") {
        const prices = valuesOf(params["items"]).filter((v) => v.startsWith("price_"));
        const s = model.createSubscription({
          customer: String(params["customer"]),
          prices,
          trialDays: params["trial_period_days"] === undefined ? null : Number(params["trial_period_days"]),
          metadata: meta(params["metadata"]),
        });
        return model.view(s["id"] as string);
      }
      if (method === "POST" && path === "/v1/subscription_items") {
        const coupons = Object.values((params["discounts"] as Record<string, { coupon?: string }> | undefined) ?? {})
          .map((d) => d.coupon)
          .filter((c): c is string => typeof c === "string");
        const item = model.addItem(String(params["subscription"]), String(params["price"]), {
          proration: prorationOf(params["proration_behavior"]),
          couponIds: coupons,
          metadata: meta(params["metadata"]),
        });
        return { ...item, object: "subscription_item" };
      }
      if (method === "POST" && path === "/v1/billing_portal/sessions") {
        return { object: "billing_portal.session", url: `http://127.0.0.1/fake-portal/${String(params["customer"])}` };
      }
      if (method === "POST" && path === "/v1/coupons") {
        const appliesTo = params["applies_to"] as { products?: Record<string, string> } | undefined;
        return model.createCoupon({
          id: String(params["id"]),
          name: String(params["name"] ?? ""),
          ...(params["percent_off"] !== undefined ? { percent_off: Number(params["percent_off"]) } : {}),
          ...(params["amount_off"] !== undefined ? { amount_off: Number(params["amount_off"]) } : {}),
          duration: String(params["duration"] ?? "once"),
          ...(appliesTo?.products !== undefined ? { applies_to: { products: Object.values(appliesTo.products) } } : {}),
          metadata: meta(params["metadata"]),
        });
      }
      if (method === "POST" && path === "/v1/invoices") {
        if (params["pending_invoice_items_behavior"] !== "exclude") {
          // The CRM never sweeps the subscription's pending items onto its own invoice.
          throw new StripeRequestError("the stand-in only models pending_invoice_items_behavior=exclude", 400, "parameter_unknown");
        }
        return model.createInvoice({
          customer: String(params["customer"]),
          subscription: typeof params["subscription"] === "string" ? params["subscription"] : null,
          description: typeof params["description"] === "string" ? params["description"] : null,
          metadata: meta(params["metadata"]),
        });
      }
      if (method === "GET" && path === "/v1/invoices") {
        const customer = String(params["customer"] ?? "");
        return { object: "list", data: model.invoicesOf(customer) };
      }
      if (method === "POST" && path === "/v1/invoiceitems") {
        const period = params["period"] as { start?: string; end?: string } | undefined;
        return model.addInvoiceItem({
          customer: String(params["customer"]),
          ...(typeof params["invoice"] === "string" ? { invoice: params["invoice"] } : {}),
          ...(typeof params["subscription"] === "string" ? { subscription: params["subscription"] } : {}),
          amount: Number(params["amount"]),
          currency: String(params["currency"] ?? "usd"),
          description: String(params["description"] ?? ""),
          ...(period?.start !== undefined && period.end !== undefined ? { period: { start: Number(period.start), end: Number(period.end) } } : {}),
          metadata: meta(params["metadata"]),
        });
      }
      if (fin !== null && method === "POST") return model.finalize(fin[1]!);
      if (m !== null) {
        const [, kind, id] = m as unknown as [string, string, string];
        if (kind === "subscriptions" && method === "GET") return model.view(id);
        if (kind === "subscriptions" && method === "POST") {
          const s = model.subscriptions.get(id);
          if (s === undefined) throw new StripeRequestError("No such subscription", 404, "resource_missing");
          s["metadata"] = { ...(s["metadata"] as Record<string, string>), ...meta(params["metadata"]) };
          return model.view(id);
        }
        if (kind === "customers" && method === "POST") {
          const c = model.customers.get(id);
          if (c === undefined) throw new StripeRequestError("No such customer", 404, "resource_missing");
          c["metadata"] = { ...(c["metadata"] as Record<string, string>), ...meta(params["metadata"]) };
          return c;
        }
        if (kind === "subscription_items" && method === "POST") {
          if (typeof params["price"] === "string") model.setItemPrice(id, params["price"], prorationOf(params["proration_behavior"]));
          if (params["discounts"] !== undefined) {
            const raw = params["discounts"];
            const list = raw === "" ? [] : Object.values(raw as Record<string, { discount?: string; coupon?: string }>);
            model.setItemDiscounts(
              id,
              list.map((d) => (typeof d.discount === "string" ? { discount: d.discount } : { coupon: String(d.coupon) })),
            );
          }
          return { object: "subscription_item", id };
        }
        if (kind === "coupons" && method === "GET") return model.coupon(id);
        if (kind === "invoices" && method === "GET") return model.invoice(id);
      }
      throw new StripeRequestError(`Unrecognized request URL (${method}: ${path})`, 404, "resource_missing");
    });
    send(res, 200, answer);
  } catch (err) {
    const status = err instanceof StripeRequestError && err.status !== null ? err.status : 500;
    send(res, status, { error: { type: "invalid_request_error", message: err instanceof Error ? err.message : String(err) } });
  }
}

/** The interval a fake price carries, for a suite asserting which line was created. */
export function fakePriceInterval(price: Raw | undefined): BillingInterval | null {
  return price === undefined ? null : interval((price["recurring"] as Raw | undefined)?.["interval"]);
}
