import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { billingConfigFromEnv, BillingConfigError, formatBillingBootLine } from "./config.js";
import { FakeStripeModel, handleFakeStripe, parseStripeForm } from "./fake-stripe.js";
import {
  HttpStripeClient,
  StripePriceDirectory,
  StripeRequestError,
  checkStripeBaseUrl,
  formEncode,
  mapSubscription,
  signStripePayload,
  verifyStripeSignature,
} from "./stripe.js";

const SECRET = "whsec_testsecret0001";
const NOW = new Date("2026-12-16T12:00:00.000Z");

describe("the webhook signature", () => {
  const body = JSON.stringify({ id: "evt_1", type: "customer.subscription.updated" });

  it("accepts Stripe's scheme over the raw bytes", () => {
    const v = verifyStripeSignature(body, signStripePayload(body, SECRET, NOW), SECRET, NOW);
    expect(v.valid).toBe(true);
  });

  it("accepts either signature while a secret is rolled", () => {
    const good = signStripePayload(body, SECRET, NOW);
    const t = good.split(",")[0]!;
    const v1 = good.split(",")[1]!;
    expect(verifyStripeSignature(body, `${t},v1=${"0".repeat(64)},${v1}`, SECRET, NOW).valid).toBe(true);
  });

  it("refuses a re-serialised body, another secret, a stale timestamp and a malformed header", () => {
    const sig = signStripePayload(body, SECRET, NOW);
    expect(verifyStripeSignature(`${body} `, sig, SECRET, NOW)).toEqual({ valid: false, reason: "signature_mismatch" });
    expect(verifyStripeSignature(body, sig, "whsec_another000001", NOW)).toEqual({ valid: false, reason: "signature_mismatch" });
    expect(verifyStripeSignature(body, sig, SECRET, new Date(NOW.getTime() + 301_000))).toEqual({ valid: false, reason: "timestamp_outside_tolerance" });
    expect(verifyStripeSignature(body, "v1=abc", SECRET, NOW)).toEqual({ valid: false, reason: "header_malformed" });
    expect(verifyStripeSignature(body, "", SECRET, NOW)).toEqual({ valid: false, reason: "header_malformed" });
  });

  it("refuses a signed body that is not a JSON object", () => {
    expect(verifyStripeSignature("[1]", signStripePayload("[1]", SECRET, NOW), SECRET, NOW)).toEqual({ valid: false, reason: "payload_not_json" });
  });
});

describe("Stripe's wire shapes", () => {
  it("form-encodes nested keys the way Stripe reads them, and the stand-in reads them back", () => {
    const enc = formEncode({ items: [{ price: "price_a" }], metadata: { crm_tenant_id: "t" }, n: 3, skip: null });
    expect(enc).toBe("items%5B0%5D%5Bprice%5D=price_a&metadata%5Bcrm_tenant_id%5D=t&n=3");
    expect(parseStripeForm(enc)).toEqual({ items: { "0": { price: "price_a" } }, metadata: { crm_tenant_id: "t" }, n: "3" });
  });

  it("maps a subscription with an expanded or bare customer, and refuses anything else", () => {
    const raw = {
      object: "subscription",
      id: "sub_1",
      customer: { id: "cus_1" },
      status: "active",
      metadata: { crm_tenant_id: "t" },
      items: { data: [{ id: "si_1", current_period_end: 99, price: { id: "price_1", lookup_key: "k", recurring: { interval: "year" }, metadata: {} } }] },
      current_period_end: null,
      trial_end: null,
    };
    const s = mapSubscription(raw);
    expect(s).toMatchObject({ id: "sub_1", customerId: "cus_1", currentPeriodEnd: 99 });
    expect(s.items[0]).toMatchObject({ id: "si_1", priceId: "price_1", recurringInterval: "year" });
    expect(() => mapSubscription({ object: "invoice" })).toThrow(/subscription/);
  });

  it("allows https anywhere and plain http only on loopback", () => {
    expect(checkStripeBaseUrl("https://api.stripe.com/")).toBe("https://api.stripe.com");
    expect(checkStripeBaseUrl("http://127.0.0.1:4242")).toBe("http://127.0.0.1:4242");
    expect(() => checkStripeBaseUrl("http://stripe.example.com")).toThrow(/loopback/);
    expect(() => checkStripeBaseUrl("not a url")).toThrow(/not a URL/);
  });
});

describe("the HTTP client against the stand-in", () => {
  let server: Server;
  let base: string;
  const model = new FakeStripeModel(() => Math.floor(NOW.getTime() / 1000));

  beforeAll(async () => {
    server = createServer((req, res) => void handleFakeStripe(model, req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("creates a customer and a trial subscription, and reads it back with its CRM line", async () => {
    const stripe = new HttpStripeClient({ apiKey: "sk_test_abcdefgh123", baseUrl: base });
    const prices = new StripePriceDirectory(stripe, ["crossengin_crm_pharma_u10_month"]);
    const priceId = await prices.priceIdFor("crossengin_crm_pharma_u10_month");
    expect(priceId).toBe("price_crossengin_crm_pharma_u10_month");

    const customer = await stripe.createCustomer({ name: "Acme", email: null, metadata: { crm_tenant_id: "t1" }, idempotencyKey: "k-cus" });
    const again = await stripe.createCustomer({ name: "Acme", email: null, metadata: { crm_tenant_id: "t1" }, idempotencyKey: "k-cus" });
    expect(again.id).toBe(customer.id);
    expect((await stripe.searchCustomersByMetadata("crm_tenant_id", "f0000000-0000-4000-8000-000000000001")).length).toBe(0);

    const sub = await stripe.createSubscription({ customerId: customer.id, priceId: priceId!, trialPeriodDays: 30, metadata: { crm_tenant_id: "t1" }, idempotencyKey: "k-sub" });
    expect(sub.status).toBe("trialing");
    expect(sub.trialEnd).toBe(Math.floor(NOW.getTime() / 1000) + 30 * 86_400);
    const back = await stripe.retrieveSubscription(sub.id);
    expect(back.items[0]?.lookupKey).toBe("crossengin_crm_pharma_u10_month");
    expect((await stripe.listSubscriptions(customer.id)).map((s) => s.id)).toEqual([sub.id]);

    await stripe.updateSubscriptionItemPrice({ itemId: back.items[0]!.id, priceId: "price_crossengin_crm_pharma_u25_month", prorationBehavior: "always_invoice", idempotencyKey: "k-up" });
    expect((await stripe.retrieveSubscription(sub.id)).items[0]?.lookupKey).toBe("crossengin_crm_pharma_u25_month");

    const call = model.calls.find((c) => c.path.startsWith("/v1/subscription_items/"));
    expect(call?.params).toMatchObject({ proration_behavior: "always_invoice" });
    expect(call?.idempotencyKey).toBe("k-up");
    const portal = await stripe.createBillingPortalSession({ customerId: customer.id, returnUrl: "https://crm.example/admin/billing" });
    expect(portal.url).toContain(customer.id);
  });

  it("turns a refusal into a StripeRequestError naming the route and never the key", async () => {
    const stripe = new HttpStripeClient({ apiKey: "sk_test_abcdefgh123", baseUrl: base });
    const err = await stripe.retrieveSubscription("sub_missing").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StripeRequestError);
    expect((err as StripeRequestError).status).toBe(404);
    expect((err as Error).message).not.toContain("sk_test");
  });

  it("reports an unreachable Stripe as a request error with no status", async () => {
    model.reachable = false;
    try {
      const stripe = new HttpStripeClient({ apiKey: "sk_test_abcdefgh123", baseUrl: base, timeoutMs: 2000 });
      const err = await stripe.listSubscriptions("cus_x").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StripeRequestError);
      expect((err as StripeRequestError).status).toBeNull();
    } finally {
      model.reachable = true;
    }
  });
});

describe("billing configuration", () => {
  it("is off unless CRM_BILLING says on", () => {
    expect(billingConfigFromEnv({})).toEqual({ enabled: false });
    expect(billingConfigFromEnv({ CRM_BILLING: "off", CRM_STRIPE_WEBHOOK_SECRET: "nonsense" })).toEqual({ enabled: false });
    expect(() => billingConfigFromEnv({ CRM_BILLING: "yes" })).toThrow(BillingConfigError);
  });

  it("needs the webhook secret when on, and refuses a malformed key or base URL at boot", () => {
    expect(() => billingConfigFromEnv({ CRM_BILLING: "on" })).toThrow(/CRM_STRIPE_WEBHOOK_SECRET/);
    expect(() => billingConfigFromEnv({ CRM_BILLING: "on", CRM_STRIPE_WEBHOOK_SECRET: "secret" })).toThrow(/whsec_/);
    // A process that never verifies a webhook (the scheduler) does not need the secret, but a set
    // one is still checked for shape (docs/ADR-0016).
    expect(billingConfigFromEnv({ CRM_BILLING: "on" }, { verifiesWebhooks: false })).toMatchObject({ enabled: true, webhookSecret: null });
    expect(() => billingConfigFromEnv({ CRM_BILLING: "on", CRM_STRIPE_WEBHOOK_SECRET: "secret" }, { verifiesWebhooks: false })).toThrow(/whsec_/);
    expect(() => billingConfigFromEnv({ CRM_BILLING: "on", CRM_STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_API_KEY: "pk_test_123456789" })).toThrow(/sk_/);
    expect(() =>
      billingConfigFromEnv({ CRM_BILLING: "on", CRM_STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_API_BASE_URL: "http://stripe.example.com" }),
    ).toThrow(/loopback/);
    expect(() =>
      billingConfigFromEnv({ CRM_BILLING: "on", CRM_STRIPE_WEBHOOK_SECRET: SECRET, CRM_BILLING_PORTAL_RETURN_URL: "http://crm.example.com" }),
    ).toThrow(/https/);
  });

  it("prefers the CRM's own key over a shared one, and says which", () => {
    const cfg = billingConfigFromEnv({
      CRM_BILLING: "on",
      CRM_STRIPE_WEBHOOK_SECRET: SECRET,
      CRM_STRIPE_API_KEY: "rk_live_restricted01",
      STRIPE_API_KEY: "sk_live_shared000001",
    });
    expect(cfg).toMatchObject({ enabled: true, stripeApiKey: "rk_live_restricted01", stripeApiKeySource: "CRM_STRIPE_API_KEY" });
    const line = formatBillingBootLine(cfg).line;
    expect(line).toContain("CRM_STRIPE_API_KEY");
    expect(line).not.toContain("rk_live");
    expect(line).not.toContain(SECRET);
  });

  it("warns at boot when on with no key, because nothing will be created or moved", () => {
    const cfg = billingConfigFromEnv({ CRM_BILLING: "on", CRM_STRIPE_WEBHOOK_SECRET: SECRET });
    expect(formatBillingBootLine(cfg)).toMatchObject({ level: "warn" });
    expect(formatBillingBootLine({ enabled: false })).toMatchObject({ level: "info" });
  });
});
