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
  mapSubscription,
  signStripePayload,
  StripeRequestError,
  type StripeApi,
  type StripeCustomer,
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

export class FakeStripeModel {
  readonly prices = new Map<string, Raw>();
  readonly customers = new Map<string, Raw>();
  readonly subscriptions = new Map<string, Raw>();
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

  private expandItem(item: Raw): Raw {
    const priceId = item["price"] as string;
    return { ...item, price: this.prices.get(priceId) ?? { id: priceId, object: "price" } };
  }

  /** The subscription as Stripe would answer it, items expanded with their price. */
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

  createSubscription(input: { customer: string; prices: readonly string[]; trialDays: number | null; metadata: Record<string, string>; status?: string }): Raw {
    const now = this.nowSeconds();
    const trialEnd = input.trialDays === null ? null : now + input.trialDays * DAY;
    const periodEnd = trialEnd ?? now + 30 * DAY;
    const id = this.id("sub");
    const s: Raw = {
      id,
      object: "subscription",
      customer: input.customer,
      status: input.status ?? (trialEnd !== null ? "trialing" : "active"),
      metadata: { ...input.metadata },
      current_period_end: periodEnd,
      trial_end: trialEnd,
      canceled_at: null,
      ended_at: null,
      items: {
        object: "list",
        data: input.prices.map((p) => ({ id: this.id("si"), object: "subscription_item", price: p, quantity: 1, current_period_end: periodEnd })),
      },
    };
    this.subscriptions.set(id, s);
    return s;
  }

  addItem(subscriptionId: string, priceId: string): void {
    const s = this.subscriptions.get(subscriptionId);
    if (s === undefined) throw new StripeRequestError("No such subscription", 404, "resource_missing");
    const items = (s["items"] as { data: Raw[] }).data;
    items.push({ id: this.id("si"), object: "subscription_item", price: priceId, quantity: 1, current_period_end: s["current_period_end"] });
  }

  setItemPrice(itemId: string, priceId: string): void {
    for (const s of this.subscriptions.values()) {
      for (const item of (s["items"] as { data: Raw[] }).data) {
        if (item["id"] === itemId) {
          item["price"] = priceId;
          return;
        }
      }
    }
    throw new StripeRequestError("No such subscription item", 404, "resource_missing");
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
    return this.call("POST", "/v1/subscription_items", input, input.idempotencyKey, () => this.model.addItem(input.subscriptionId, input.priceId));
  }

  updateSubscriptionItemPrice(input: Parameters<StripeApi["updateSubscriptionItemPrice"]>[0]): Promise<void> {
    return this.call("POST", `/v1/subscription_items/${input.itemId}`, input, input.idempotencyKey, () => this.model.setItemPrice(input.itemId, input.priceId));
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
      const m = path.match(/^\/v1\/(subscriptions|customers|subscription_items)\/([A-Za-z0-9_]+)$/);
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
          metadata: (params["metadata"] as Record<string, string> | undefined) ?? {},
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
          metadata: (params["metadata"] as Record<string, string> | undefined) ?? {},
        });
        return model.view(s["id"] as string);
      }
      if (method === "POST" && path === "/v1/subscription_items") {
        model.addItem(String(params["subscription"]), String(params["price"]));
        return { object: "subscription_item" };
      }
      if (method === "POST" && path === "/v1/billing_portal/sessions") {
        return { object: "billing_portal.session", url: `http://127.0.0.1/fake-portal/${String(params["customer"])}` };
      }
      if (m !== null) {
        const [, kind, id] = m as unknown as [string, string, string];
        if (kind === "subscriptions" && method === "GET") return model.view(id);
        if (kind === "subscriptions" && method === "POST") {
          const s = model.subscriptions.get(id);
          if (s === undefined) throw new StripeRequestError("No such subscription", 404, "resource_missing");
          s["metadata"] = { ...(s["metadata"] as Record<string, string>), ...((params["metadata"] as Record<string, string> | undefined) ?? {}) };
          return model.view(id);
        }
        if (kind === "customers" && method === "POST") {
          const c = model.customers.get(id);
          if (c === undefined) throw new StripeRequestError("No such customer", 404, "resource_missing");
          c["metadata"] = { ...(c["metadata"] as Record<string, string>), ...((params["metadata"] as Record<string, string> | undefined) ?? {}) };
          return c;
        }
        if (kind === "subscription_items" && method === "POST") {
          model.setItemPrice(id, String(params["price"]));
          return { object: "subscription_item", id };
        }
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
