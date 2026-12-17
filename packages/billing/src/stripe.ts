import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Stripe, as much of it as the CRM's billing needs, behind one interface.
 *
 * `StripeApi` is the seam: the band mover, the trial starter and the portal route take it, so a
 * test hands them an object and the live verification hands them an `HttpStripeClient` pointed at a
 * local stand-in (`STRIPE_API_BASE_URL`, the same variable and the same rule as the ERP's: https,
 * or http on loopback only). No Stripe SDK: the API is form-encoded HTTP, eighteen calls, and a
 * dependency would be one more thing holding the secret key.
 */

/** A subscription item, as the CRM reads it. */
export interface StripeSubscriptionItem {
  readonly id: string;
  readonly priceId: string | null;
  readonly lookupKey: string | null;
  readonly recurringInterval: string | null;
  readonly priceMetadata: Readonly<Record<string, string>>;
  readonly quantity: number | null;
  /** The price's own amount in its currency's smallest unit; null for a tiered or custom price. */
  readonly unitAmount: number | null;
  readonly currency: string | null;
  /** Unix seconds, when Stripe gave it (newer API versions carry the period on the item). */
  readonly currentPeriodStart: number | null;
  readonly currentPeriodEnd: number | null;
  readonly metadata: Readonly<Record<string, string>>;
  /** Unix seconds: when the item was added to the subscription. */
  readonly created: number | null;
  /** The item's own discounts (not the subscription's), with the coupon each redeems when expanded. */
  readonly discounts: readonly StripeItemDiscount[];
}

export interface StripeItemDiscount {
  readonly id: string;
  /** Null when Stripe answered the discount's id without expanding it. */
  readonly couponId: string | null;
}

/** A subscription, as the CRM reads it. */
export interface StripeSubscription {
  readonly id: string;
  readonly customerId: string;
  readonly status: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly items: readonly StripeSubscriptionItem[];
  readonly currentPeriodStart: number | null;
  readonly currentPeriodEnd: number | null;
  readonly trialEnd: number | null;
  readonly canceledAt: number | null;
  readonly endedAt: number | null;
}

export interface StripeCustomer {
  readonly id: string;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface StripeCoupon {
  readonly id: string;
  readonly percentOff: number | null;
  readonly amountOff: number | null;
  readonly duration: string | null;
  readonly valid: boolean;
  /** The products it is restricted to; null when it applies to anything (or Stripe did not say). */
  readonly appliesToProducts: readonly string[] | null;
}

export interface StripeInvoiceLine {
  readonly amount: number;
  readonly description: string | null;
  readonly periodStart: number | null;
  readonly periodEnd: number | null;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface StripeInvoice {
  readonly id: string;
  /** draft, open, paid, uncollectible, void. */
  readonly status: string;
  readonly total: number;
  readonly currency: string | null;
  readonly lines: readonly StripeInvoiceLine[];
}

export interface StripePriceSummary {
  readonly id: string;
  readonly lookupKey: string | null;
  readonly active: boolean;
}

/** The calls the CRM makes. Structural, so a test fake needs no network. */
export interface StripeApi {
  listPricesByLookupKeys(keys: readonly string[]): Promise<readonly StripePriceSummary[]>;
  searchCustomersByMetadata(key: string, value: string): Promise<readonly StripeCustomer[]>;
  createCustomer(input: {
    readonly name: string;
    readonly email: string | null;
    readonly metadata: Readonly<Record<string, string>>;
    readonly idempotencyKey: string;
  }): Promise<StripeCustomer>;
  updateCustomerMetadata(customerId: string, metadata: Readonly<Record<string, string>>): Promise<void>;
  listSubscriptions(customerId: string): Promise<readonly StripeSubscription[]>;
  retrieveSubscription(id: string): Promise<StripeSubscription>;
  createSubscription(input: {
    readonly customerId: string;
    readonly priceId: string;
    readonly trialPeriodDays: number;
    readonly metadata: Readonly<Record<string, string>>;
    readonly idempotencyKey: string;
  }): Promise<StripeSubscription>;
  updateSubscriptionMetadata(subscriptionId: string, metadata: Readonly<Record<string, string>>): Promise<void>;
  addSubscriptionItem(input: {
    readonly subscriptionId: string;
    readonly priceId: string;
    readonly prorationBehavior: "none" | "create_prorations" | "always_invoice";
    /** Coupons redeemed as discounts on THIS item only. */
    readonly couponIds?: readonly string[];
    readonly metadata?: Readonly<Record<string, string>>;
    readonly idempotencyKey: string;
  }): Promise<void>;
  /**
   * Sets an item's own discounts to exactly the ones named (by discount id), dropping the rest,
   * without proration — a discount is not a price change.
   */
  setSubscriptionItemDiscounts(input: { readonly itemId: string; readonly keepDiscountIds: readonly string[] }): Promise<void>;
  retrieveCoupon(id: string): Promise<StripeCoupon | null>;
  createCoupon(input: {
    readonly id: string;
    readonly name: string;
    readonly percentOff: number;
    readonly duration: "forever";
    readonly appliesToProducts: readonly string[];
    readonly metadata: Readonly<Record<string, string>>;
    readonly idempotencyKey: string;
  }): Promise<StripeCoupon>;
  /**
   * A one-off invoice on the company's subscription that takes NO pending invoice items: whatever
   * the ERP left pending on the subscription stays where Stripe would have billed it.
   */
  createInvoice(input: {
    readonly customerId: string;
    readonly subscriptionId: string;
    readonly description: string;
    readonly metadata: Readonly<Record<string, string>>;
    readonly idempotencyKey: string;
  }): Promise<StripeInvoice>;
  addInvoiceLine(input: {
    readonly customerId: string;
    readonly invoiceId: string;
    readonly amount: number;
    readonly currency: string;
    readonly description: string;
    readonly periodStart: number;
    readonly periodEnd: number;
    readonly metadata: Readonly<Record<string, string>>;
    readonly idempotencyKey: string;
  }): Promise<void>;
  retrieveInvoice(id: string): Promise<StripeInvoice>;
  /** Finalizes a draft; with `auto_advance` Stripe then collects it (a $0 invoice is paid at once). */
  finalizeInvoice(id: string): Promise<StripeInvoice>;
  updateSubscriptionItemPrice(input: {
    readonly itemId: string;
    readonly priceId: string;
    readonly prorationBehavior: "none" | "create_prorations" | "always_invoice";
    readonly idempotencyKey: string;
  }): Promise<void>;
  createBillingPortalSession(input: { readonly customerId: string; readonly returnUrl: string }): Promise<{ readonly url: string }>;
}

// ---- mapping ------------------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(v)) return out;
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val;
  return out;
}

/** Thrown when a body that should be a Stripe subscription is not one. */
export class StripeShapeError extends Error {
  constructor(what: string) {
    super(`Stripe returned something that is not a ${what}`);
    this.name = "StripeShapeError";
  }
}

/** A raw Stripe `subscription` object (from an event or the API) to the shape the CRM reads. */
export function mapSubscription(raw: unknown): StripeSubscription {
  if (!isRecord(raw) || raw["object"] !== "subscription") throw new StripeShapeError("subscription");
  const id = str(raw["id"]);
  const customer = raw["customer"];
  const customerId = str(customer) ?? (isRecord(customer) ? str(customer["id"]) : null);
  const status = str(raw["status"]);
  if (id === null || customerId === null || status === null) throw new StripeShapeError("subscription");
  const itemsRaw = isRecord(raw["items"]) && Array.isArray(raw["items"]["data"]) ? (raw["items"]["data"] as unknown[]) : [];
  const items = itemsRaw.filter(isRecord).map((item): StripeSubscriptionItem => {
    const price = isRecord(item["price"]) ? item["price"] : {};
    const recurring = isRecord(price["recurring"]) ? price["recurring"] : {};
    const discounts = Array.isArray(item["discounts"]) ? (item["discounts"] as unknown[]) : [];
    return {
      id: str(item["id"]) ?? "",
      priceId: str(price["id"]) ?? str(item["price"]),
      lookupKey: str(price["lookup_key"]),
      recurringInterval: str(recurring["interval"]),
      priceMetadata: stringMap(price["metadata"]),
      quantity: num(item["quantity"]),
      unitAmount: num(price["unit_amount"]),
      currency: str(price["currency"]),
      currentPeriodStart: num(item["current_period_start"]),
      currentPeriodEnd: num(item["current_period_end"]),
      metadata: stringMap(item["metadata"]),
      created: num(item["created"]),
      discounts: discounts.flatMap((d): StripeItemDiscount[] => {
        if (typeof d === "string") return [{ id: d, couponId: null }];
        if (!isRecord(d)) return [];
        const id = str(d["id"]);
        const coupon = d["coupon"];
        const couponId = str(coupon) ?? (isRecord(coupon) ? str(coupon["id"]) : null);
        return id === null ? [] : [{ id, couponId }];
      }),
    };
  });
  return {
    id,
    customerId,
    status,
    metadata: stringMap(raw["metadata"]),
    items: items.filter((i) => i.id.length > 0),
    currentPeriodStart: num(raw["current_period_start"]) ?? items.map((i) => i.currentPeriodStart).find((x) => x !== null) ?? null,
    currentPeriodEnd: num(raw["current_period_end"]) ?? items.map((i) => i.currentPeriodEnd).find((x) => x !== null) ?? null,
    trialEnd: num(raw["trial_end"]),
    canceledAt: num(raw["canceled_at"]),
    endedAt: num(raw["ended_at"]),
  };
}

export function mapCoupon(raw: unknown): StripeCoupon {
  if (!isRecord(raw)) throw new StripeShapeError("coupon");
  const id = str(raw["id"]);
  if (id === null) throw new StripeShapeError("coupon");
  const appliesTo = raw["applies_to"];
  const products = isRecord(appliesTo) && Array.isArray(appliesTo["products"]) ? (appliesTo["products"] as unknown[]).filter((p): p is string => typeof p === "string") : null;
  return {
    id,
    percentOff: num(raw["percent_off"]),
    amountOff: num(raw["amount_off"]),
    duration: str(raw["duration"]),
    valid: raw["valid"] !== false,
    appliesToProducts: products,
  };
}

export function mapInvoice(raw: unknown): StripeInvoice {
  if (!isRecord(raw) || raw["object"] !== "invoice") throw new StripeShapeError("invoice");
  const id = str(raw["id"]);
  const status = str(raw["status"]);
  if (id === null || status === null) throw new StripeShapeError("invoice");
  const linesRaw = isRecord(raw["lines"]) && Array.isArray(raw["lines"]["data"]) ? (raw["lines"]["data"] as unknown[]) : [];
  return {
    id,
    status,
    total: num(raw["total"]) ?? 0,
    currency: str(raw["currency"]),
    lines: linesRaw.filter(isRecord).map((l): StripeInvoiceLine => {
      const period = isRecord(l["period"]) ? l["period"] : {};
      return {
        amount: num(l["amount"]) ?? 0,
        description: str(l["description"]),
        periodStart: num(period["start"]),
        periodEnd: num(period["end"]),
        metadata: stringMap(l["metadata"]),
      };
    }),
  };
}

function mapCustomer(raw: unknown): StripeCustomer {
  if (!isRecord(raw)) throw new StripeShapeError("customer");
  const id = str(raw["id"]);
  if (id === null) throw new StripeShapeError("customer");
  return { id, metadata: stringMap(raw["metadata"]) };
}

// ---- the webhook signature ----------------------------------------------------------------------

export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

export type StripeSignatureVerdict =
  | { readonly valid: true; readonly event: Record<string, unknown> }
  | {
      readonly valid: false;
      readonly reason: "header_malformed" | "timestamp_outside_tolerance" | "signature_mismatch" | "payload_not_json";
    };

/**
 * Stripe's `Stripe-Signature` scheme: `t=<unix>,v1=<hex>[,v1=<hex>…]`, the HMAC-SHA256 of
 * `<t>.<raw body>` under the endpoint's signing secret, compared in constant time against every
 * `v1` (Stripe sends two while a secret is being rolled). The timestamp bounds a replay.
 *
 * Over the RAW body: a body re-serialised from its parse is a different byte string, and the
 * signature is over bytes.
 */
export function verifyStripeSignature(
  payload: string,
  header: string,
  secret: string,
  now: Date,
  toleranceSeconds = STRIPE_SIGNATURE_TOLERANCE_SECONDS,
): StripeSignatureVerdict {
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t" && /^[0-9]{1,12}$/.test(v)) t = Number(v);
    if (k === "v1" && /^[0-9a-f]{64}$/.test(v)) v1.push(v);
  }
  if (t === null || v1.length === 0) return { valid: false, reason: "header_malformed" };
  if (Math.abs(now.getTime() / 1000 - t) > toleranceSeconds) return { valid: false, reason: "timestamp_outside_tolerance" };
  const expected = Buffer.from(createHmac("sha256", secret).update(`${String(t)}.${payload}`, "utf8").digest("hex"), "utf8");
  const matched = v1.some((sig) => {
    const given = Buffer.from(sig, "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matched) return { valid: false, reason: "signature_mismatch" };
  let event: unknown;
  try {
    event = JSON.parse(payload);
  } catch {
    return { valid: false, reason: "payload_not_json" };
  }
  if (!isRecord(event)) return { valid: false, reason: "payload_not_json" };
  return { valid: true, event };
}

/** Signs a payload the way Stripe does. For tests and the live stand-in; never used to trust anything. */
export function signStripePayload(payload: string, secret: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  return `t=${String(t)},v1=${createHmac("sha256", secret).update(`${String(t)}.${payload}`, "utf8").digest("hex")}`;
}

// ---- the HTTP client ----------------------------------------------------------------------------

export const STRIPE_DEFAULT_BASE_URL = "https://api.stripe.com";

/** Raised for any answer from Stripe that is not a success, or for a request that never got one. */
export class StripeRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "StripeRequestError";
  }
}

/**
 * The base URL a deployment may point Stripe at. https anywhere; http only on loopback, which is the
 * stand-in the live verification uses — never a plaintext secret key across a network.
 */
export function checkStripeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`STRIPE_API_BASE_URL is not a URL: ${JSON.stringify(raw)}`);
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("STRIPE_API_BASE_URL must be https, or http on loopback only");
  }
  return url.toString().replace(/\/$/, "");
}

/** Stripe's form encoding: nested keys in brackets. */
export function formEncode(params: Readonly<Record<string, unknown>>): string {
  const out: string[] = [];
  const walk = (prefix: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(`${prefix}[${String(i)}]`, v));
      return;
    }
    if (typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(`${prefix}[${k}]`, v);
      return;
    }
    out.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
  };
  for (const [k, v] of Object.entries(params)) walk(k, v);
  return out.join("&");
}

export interface HttpStripeClientOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** Per request. A Stripe call that hangs must not hold a scheduler tick or an API request for ever. */
  readonly timeoutMs?: number;
}

export class HttpStripeClient implements StripeApi {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: HttpStripeClientOptions) {
    this.baseUrl = checkStripeBaseUrl(opts.baseUrl ?? STRIPE_DEFAULT_BASE_URL);
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    params: Readonly<Record<string, unknown>> = {},
    idempotencyKey?: string,
  ): Promise<unknown> {
    const body = formEncode(params);
    const url = method === "GET" && body.length > 0 ? `${this.baseUrl}${path}?${body}` : `${this.baseUrl}${path}`;
    const headers: Record<string, string> = { authorization: `Bearer ${this.opts.apiKey}` };
    if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        ...(method === "POST" ? { body } : {}),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 20_000),
      });
    } catch (err) {
      // The message names the route and the cause, never the key.
      throw new StripeRequestError(`Stripe could not be reached (${method} ${path}): ${err instanceof Error ? err.message : String(err)}`, null, null);
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const error = isRecord(json) && isRecord(json["error"]) ? json["error"] : {};
      const message = str(error["message"]) ?? `HTTP ${String(res.status)}`;
      throw new StripeRequestError(`Stripe refused ${method} ${path}: ${message}`, res.status, str(error["code"]));
    }
    return json;
  }

  async listPricesByLookupKeys(keys: readonly string[]): Promise<readonly StripePriceSummary[]> {
    const out: StripePriceSummary[] = [];
    // Stripe takes at most ten lookup keys per list call.
    for (let i = 0; i < keys.length; i += 10) {
      const body = await this.call("GET", "/v1/prices", { lookup_keys: keys.slice(i, i + 10), limit: 100 });
      const data = isRecord(body) && Array.isArray(body["data"]) ? (body["data"] as unknown[]) : [];
      for (const p of data.filter(isRecord)) {
        const id = str(p["id"]);
        if (id !== null) out.push({ id, lookupKey: str(p["lookup_key"]), active: p["active"] === true });
      }
    }
    return out;
  }

  async searchCustomersByMetadata(key: string, value: string): Promise<readonly StripeCustomer[]> {
    if (!/^[a-z_]{1,40}$/.test(key) || !/^[0-9a-f-]{1,64}$/i.test(value)) throw new Error("refusing an unsafe customer search");
    const body = await this.call("GET", "/v1/customers/search", { query: `metadata['${key}']:'${value}'`, limit: 10 });
    const data = isRecord(body) && Array.isArray(body["data"]) ? (body["data"] as unknown[]) : [];
    return data.map(mapCustomer);
  }

  async createCustomer(input: Parameters<StripeApi["createCustomer"]>[0]): Promise<StripeCustomer> {
    return mapCustomer(
      await this.call(
        "POST",
        "/v1/customers",
        { name: input.name, ...(input.email !== null ? { email: input.email } : {}), metadata: input.metadata },
        input.idempotencyKey,
      ),
    );
  }

  async updateCustomerMetadata(customerId: string, metadata: Readonly<Record<string, string>>): Promise<void> {
    await this.call("POST", `/v1/customers/${encodeURIComponent(customerId)}`, { metadata });
  }

  async listSubscriptions(customerId: string): Promise<readonly StripeSubscription[]> {
    const body = await this.call("GET", "/v1/subscriptions", {
      customer: customerId,
      status: "all",
      limit: 20,
      expand: ["data.items.data.price", "data.items.data.discounts"],
    });
    const data = isRecord(body) && Array.isArray(body["data"]) ? (body["data"] as unknown[]) : [];
    return data.map(mapSubscription);
  }

  async retrieveSubscription(id: string): Promise<StripeSubscription> {
    return mapSubscription(
      await this.call("GET", `/v1/subscriptions/${encodeURIComponent(id)}`, { expand: ["items.data.price", "items.data.discounts"] }),
    );
  }

  async createSubscription(input: Parameters<StripeApi["createSubscription"]>[0]): Promise<StripeSubscription> {
    return mapSubscription(
      await this.call(
        "POST",
        "/v1/subscriptions",
        {
          customer: input.customerId,
          items: [{ price: input.priceId }],
          trial_period_days: input.trialPeriodDays,
          // No card is asked for, so a trial that ends with none is canceled — which starts the
          // read-only grace rather than leaving an unpaid invoice open.
          trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
          payment_settings: { save_default_payment_method: "on_subscription" },
          metadata: input.metadata,
          expand: ["items.data.price"],
        },
        input.idempotencyKey,
      ),
    );
  }

  async updateSubscriptionMetadata(subscriptionId: string, metadata: Readonly<Record<string, string>>): Promise<void> {
    await this.call("POST", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, { metadata });
  }

  async addSubscriptionItem(input: Parameters<StripeApi["addSubscriptionItem"]>[0]): Promise<void> {
    await this.call(
      "POST",
      "/v1/subscription_items",
      {
        subscription: input.subscriptionId,
        price: input.priceId,
        proration_behavior: input.prorationBehavior,
        ...(input.couponIds !== undefined && input.couponIds.length > 0 ? { discounts: input.couponIds.map((coupon) => ({ coupon })) } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      },
      input.idempotencyKey,
    );
  }

  async setSubscriptionItemDiscounts(input: { readonly itemId: string; readonly keepDiscountIds: readonly string[] }): Promise<void> {
    await this.call("POST", `/v1/subscription_items/${encodeURIComponent(input.itemId)}`, {
      // An empty string clears the list; Stripe reads an absent key as "leave it".
      discounts: input.keepDiscountIds.length === 0 ? "" : input.keepDiscountIds.map((discount) => ({ discount })),
      proration_behavior: "none",
    });
  }

  async retrieveCoupon(id: string): Promise<StripeCoupon | null> {
    try {
      return mapCoupon(await this.call("GET", `/v1/coupons/${encodeURIComponent(id)}`, { expand: ["applies_to"] }));
    } catch (err) {
      if (err instanceof StripeRequestError && err.status === 404) return null;
      throw err;
    }
  }

  async createCoupon(input: Parameters<StripeApi["createCoupon"]>[0]): Promise<StripeCoupon> {
    return mapCoupon(
      await this.call(
        "POST",
        "/v1/coupons",
        {
          id: input.id,
          name: input.name,
          percent_off: input.percentOff,
          duration: input.duration,
          applies_to: { products: input.appliesToProducts },
          metadata: input.metadata,
          expand: ["applies_to"],
        },
        input.idempotencyKey,
      ),
    );
  }

  async createInvoice(input: Parameters<StripeApi["createInvoice"]>[0]): Promise<StripeInvoice> {
    return mapInvoice(
      await this.call(
        "POST",
        "/v1/invoices",
        {
          customer: input.customerId,
          subscription: input.subscriptionId,
          pending_invoice_items_behavior: "exclude",
          auto_advance: true,
          description: input.description,
          metadata: input.metadata,
        },
        input.idempotencyKey,
      ),
    );
  }

  async addInvoiceLine(input: Parameters<StripeApi["addInvoiceLine"]>[0]): Promise<void> {
    await this.call(
      "POST",
      "/v1/invoiceitems",
      {
        customer: input.customerId,
        invoice: input.invoiceId,
        amount: input.amount,
        currency: input.currency,
        description: input.description,
        period: { start: input.periodStart, end: input.periodEnd },
        metadata: input.metadata,
      },
      input.idempotencyKey,
    );
  }

  async retrieveInvoice(id: string): Promise<StripeInvoice> {
    return mapInvoice(await this.call("GET", `/v1/invoices/${encodeURIComponent(id)}`));
  }

  async finalizeInvoice(id: string): Promise<StripeInvoice> {
    return mapInvoice(await this.call("POST", `/v1/invoices/${encodeURIComponent(id)}/finalize`, { auto_advance: true }));
  }

  async updateSubscriptionItemPrice(input: Parameters<StripeApi["updateSubscriptionItemPrice"]>[0]): Promise<void> {
    await this.call(
      "POST",
      `/v1/subscription_items/${encodeURIComponent(input.itemId)}`,
      { price: input.priceId, proration_behavior: input.prorationBehavior },
      input.idempotencyKey,
    );
  }

  async createBillingPortalSession(input: { readonly customerId: string; readonly returnUrl: string }): Promise<{ readonly url: string }> {
    const body = await this.call("POST", "/v1/billing_portal/sessions", { customer: input.customerId, return_url: input.returnUrl });
    const url = isRecord(body) ? str(body["url"]) : null;
    if (url === null) throw new StripeShapeError("billing portal session");
    return { url };
  }
}

/**
 * Lookup key → Stripe price id, read once and kept for an hour. A miss re-reads, so a price created
 * after boot is found on its first use rather than an hour later. The ERP's `StripePriceDirectory`.
 */
export class StripePriceDirectory {
  private cache: { readonly at: number; readonly byKey: ReadonlyMap<string, string> } | null = null;

  constructor(
    private readonly stripe: Pick<StripeApi, "listPricesByLookupKeys">,
    private readonly keys: readonly string[],
    private readonly now: () => Date = () => new Date(),
    private readonly ttlMs = 60 * 60 * 1000,
  ) {}

  async priceIdFor(key: string): Promise<string | null> {
    const fresh = this.cache !== null && this.now().getTime() - this.cache.at < this.ttlMs;
    if (fresh && this.cache?.byKey.has(key) === true) return this.cache.byKey.get(key) ?? null;
    const all = [...new Set([...this.keys, key])];
    const prices = await this.stripe.listPricesByLookupKeys(all);
    const byKey = new Map<string, string>();
    for (const p of prices) if (p.lookupKey !== null && p.active) byKey.set(p.lookupKey, p.id);
    this.cache = { at: this.now().getTime(), byKey };
    return byKey.get(key) ?? null;
  }
}
