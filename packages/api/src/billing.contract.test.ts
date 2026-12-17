import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, fixtureApprovers, registerFixtureTenant, TENANT_API_BILLING as TENANT } from "@crm/db/testing";
import { BillingService } from "@crm/billing";
import { FakeStripe, FakeStripeModel } from "@crm/billing/testing";

import { alwaysReachable, isLoginChange } from "./handlers/billing.js";
import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * The CRM bills its own module (0120, docs/ADR-0010), through the real API as `crm_app`: the gate,
 * the webhook, and the three routes. Stripe is the in-memory stand-in; the subscription reaches the
 * CRM the way it does in production, as a signed `customer.subscription.*` event.
 */
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";
const SECRET = "whsec_apibillingtest";
const ADMIN = "fixture-four-eyes-administrator-proposer";
const REP = "idp|billing-rep";
const T0 = new Date("2026-12-16T09:00:00.000Z");

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(sub: string): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, sub });
  const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

describe("the billing gate and routes", () => {
  let pool: Pool;
  let fx: PoolClient;
  let on: RunningApi;
  let off: RunningApi;
  let now = T0;
  const model = new FakeStripeModel(() => Math.floor(now.getTime() / 1000));
  let billing: BillingService;
  let subId = "";

  const call = async (
    api: RunningApi,
    method: string,
    path: string,
    opts: { body?: unknown; sub?: string; raw?: string; headers?: Record<string, string>; anonymous?: boolean } = {},
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = { "x-tenant-id": TENANT, ...(opts.headers ?? {}) };
    if (opts.anonymous !== true) headers["authorization"] = `Bearer ${token(opts.sub ?? ADMIN)}`;
    const payload = opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined);
    if (payload !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`http://127.0.0.1:${String(api.port)}${path}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text) };
  };

  const deliver = async (type = "customer.subscription.updated"): Promise<{ status: number; body: any }> => {
    const e = model.event(subId, type, SECRET);
    return call(on, "POST", "/v1/billing/stripe/webhook", { raw: e.payload, anonymous: true, headers: { "stripe-signature": e.signature } });
  };

  beforeAll(async () => {
    pool = appPool();
    fx = await pool.connect();
    await registerFixtureTenant(fx, TENANT, "api — billing");
    await withTenantContext(fx, TENANT, async (tx) => {
      await fixtureApprovers(tx, TENANT, "administrator");
      await tx.query(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
         VALUES ($1, $2, 'BILL-R1', 'Billing Rep', 'active') ON CONFLICT (tenant_id, subject) DO NOTHING`,
        [TENANT, REP],
      );
    });
    billing = new BillingService({
      pool,
      config: {
        enabled: true,
        webhookSecret: SECRET,
        stripeApiKey: "sk_test_apibilling001",
        stripeApiKeySource: "STRIPE_API_KEY",
        stripeBaseUrl: null,
        portalReturnUrl: "https://crm.example/#/admin/billing",
      },
      stripe: new FakeStripe(model),
      now: () => now,
    });
    const auth = { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS };
    on = await startApi({ pool, auth, billing, onBillingLog: () => undefined });
    off = await startApi({ pool, auth });
  });

  afterAll(async () => {
    await on.close();
    await off.close();
    await withTenantContext(fx, TENANT, async (tx) => {
      await tx.query("DELETE FROM crm.billing_account WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.billing_trial_start WHERE tenant_id = $1", [TENANT]);
    });
    fx.release();
    await pool.end();
  });

  beforeEach(async () => {
    now = T0;
    billing.forget(TENANT);
    await withTenantContext(fx, TENANT, async (tx) => {
      await tx.query("DELETE FROM crm.billing_account WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.billing_trial_start WHERE tenant_id = $1", [TENANT]);
    });
    const customer = model.createCustomer({ name: "billing", email: null, metadata: { erp_tenant_id: TENANT } });
    subId = model.createSubscription({
      customer: customer["id"] as string,
      prices: ["price_crossengin_erp_core_u25_month", "price_crossengin_crm_pharma_u10_month"],
      trialDays: null,
      metadata: { erp_tenant_id: TENANT, tenant_id: TENANT },
    })["id"] as string;
  });

  it("does nothing a deployment did not turn on: no webhook, no gate, and says so", async () => {
    expect(await call(off, "GET", "/v1/billing/status", { sub: REP })).toEqual({
      status: 200,
      body: { configured: false, access: "full", reason: "billing_off" },
    });
    expect((await call(off, "GET", "/v1/admin/billing")).body).toEqual({ configured: false });
    expect((await call(off, "POST", "/v1/billing/stripe/webhook", { anonymous: true, body: {} })).status).toBe(404);
    expect((await call(off, "POST", "/v1/admin/billing/portal")).status).toBe(409);
  });

  it("lets a company in before anything is recorded, because the missing row is the CRM's own state", async () => {
    expect((await call(on, "GET", "/v1/billing/status", { sub: REP })).body).toMatchObject({ configured: true, access: "full", reason: "provisioning" });
    // A write reaches its handler (which refuses the empty body) rather than the gate.
    expect((await call(on, "POST", "/v1/visits", { sub: REP, body: {} })).status).toBe(422);
  });

  it("takes the subscription from a signed webhook carrying both modules, and reads its own line", async () => {
    const r = await deliver();
    expect(r).toEqual({ status: 200, body: { received: true, applied: true, record: "written", status: "active", hasCrmLine: true } });
    const admin = await call(on, "GET", "/v1/admin/billing");
    expect(admin.body).toMatchObject({ access: "full", status: "active", plan: { band: "u10", maxUsers: 10, monthlyUsd: 199 } });
    expect(admin.body.users).toBeGreaterThanOrEqual(3);
  });

  it("refuses a webhook whose signature does not verify", async () => {
    const e = model.event(subId, "customer.subscription.updated", "whsec_somebodyelse01");
    const r = await call(on, "POST", "/v1/billing/stripe/webhook", { raw: e.payload, anonymous: true, headers: { "stripe-signature": e.signature } });
    expect(r.status).toBe(422);
    expect(r.body.type).toBe("https://crm.pharma/errors/validation-failed");
  });

  it("makes a lapsed company read-only for fourteen days, then blocks it — and keeps billing reachable throughout", async () => {
    model.setStatus(subId, "past_due");
    await deliver();

    expect((await call(on, "GET", "/v1/accounts", { sub: REP })).status).toBe(200);
    const refused = await call(on, "POST", "/v1/visits", { sub: REP, body: {} });
    expect(refused.status).toBe(402);
    expect(refused.body).toMatchObject({
      type: "https://crm.pharma/errors/subscription-read-only",
      status: 402,
      billing: { access: "read_only", reason: "lapsed_read_only", status: "past_due", graceEndsAt: new Date(T0.getTime() + 14 * 86_400_000).toISOString() },
    });
    expect(refused.body.detail).toContain("read-only");
    expect((await call(on, "GET", "/v1/billing/status", { sub: REP })).body).toMatchObject({ access: "read_only", status: "past_due" });

    now = new Date(T0.getTime() + 14 * 86_400_000 + 1000);
    const blocked = await call(on, "GET", "/v1/accounts", { sub: REP });
    expect(blocked.status).toBe(402);
    expect(blocked.body).toMatchObject({ type: "https://crm.pharma/errors/subscription-blocked", billing: { access: "blocked", reason: "grace_expired" } });
    // Still reachable: the banner's source, the admin's screen, the session and the notices.
    expect((await call(on, "GET", "/v1/billing/status", { sub: REP })).body).toMatchObject({ access: "blocked", reason: "grace_expired" });
    expect((await call(on, "GET", "/v1/admin/billing")).status).toBe(200);
    expect((await call(on, "GET", "/v1/me", { sub: REP })).status).toBe(200);
    expect((await call(on, "GET", "/v1/notifications", { sub: REP })).status).toBe(200);

    // Paying restores everything at once, by the same webhook.
    model.setStatus(subId, "active");
    await deliver();
    expect((await call(on, "GET", "/v1/accounts", { sub: REP })).status).toBe(200);
  });

  it("blocks a company whose subscription no longer carries the CRM, once the CRM is not adding it", async () => {
    await deliver();
    const sub = model.subscriptions.get(subId)!;
    (sub["items"] as { data: unknown[] }).data.pop();
    now = new Date(T0.getTime() + 1000);
    await deliver();
    // The trial step has not run, so the CRM may still be adding the line: let in.
    expect((await call(on, "GET", "/v1/accounts", { sub: REP })).status).toBe(200);
    await withTenantContext(fx, TENANT, (tx) =>
      tx.query("INSERT INTO crm.billing_trial_start (tenant_id, status, outcome, stripe_customer_id, stripe_subscription_id, started_at) VALUES ($1, 'started', 'new_subscription', 'cus_x', 'sub_x', now())", [TENANT]),
    );
    billing.forget(TENANT);
    expect((await call(on, "GET", "/v1/accounts", { sub: REP })).body).toMatchObject({ billing: { access: "blocked", reason: "crm_not_subscribed" } });
  });

  it("gives an administrator the billing portal, and a rep neither the screen nor the portal", async () => {
    await deliver();
    const portal = await call(on, "POST", "/v1/admin/billing/portal");
    expect(portal.status).toBe(201);
    expect(portal.body.url).toContain(model.subscriptions.get(subId)!["customer"] as string);
    expect((await call(on, "POST", "/v1/admin/billing/portal", { sub: REP })).status).toBe(403);
    expect((await call(on, "GET", "/v1/admin/billing", { sub: REP })).status).toBe(403);
  });
});

describe("what the gate leaves alone and what it recounts", () => {
  it("leaves billing, the session, devices and notices reachable whatever the subscription", () => {
    for (const p of ["/v1/billing/status", "/v1/admin/billing", "/v1/admin/billing/portal", "/v1/auth/sign-out", "/v1/me", "/v1/me/devices/x", "/v1/me/roles", "/v1/notifications/read-all"]) {
      expect(alwaysReachable(p), p).toBe(true);
    }
    for (const p of ["/v1/visits", "/v1/accounts", "/v1/admin/billingx", "/v1/me/notify-address", "/v1/admin/sign-in/reps"]) {
      expect(alwaysReachable(p), p).toBe(false);
    }
  });

  it("recounts after the writes that enable a login, and nothing else", () => {
    expect(isLoginChange("POST", "/v1/admin/sign-in/reps")).toBe(true);
    for (const s of ["enable", "password", "sso-link"]) expect(isLoginChange("POST", `/v1/admin/sign-in/reps/abc/${s}`)).toBe(true);
    expect(isLoginChange("POST", "/v1/admin/sign-in/reps/abc/disable")).toBe(false);
    expect(isLoginChange("GET", "/v1/admin/sign-in/reps")).toBe(false);
  });
});
