import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  appPool,
  fixtureApprovers,
  registerFixtureTenant,
  TENANT_BILLING as TENANT,
  TENANT_BILLING_BAND as BAND,
  TENANT_BILLING_ERP as ERP,
  TENANT_BILLING_OTHER as OTHER,
} from "@crm/db/testing";

import { snapshotOf, type BillingSnapshot } from "./access.js";
import type { BillingConfig } from "./config.js";
import { FakeStripe, FakeStripeModel } from "./fake-stripe.js";
import { FreeMonthKeeper } from "./free-month.js";
import { BandReconciler } from "./reconcile.js";
import { BillingPortalUnavailableError, BillingService } from "./service.js";
import { countBillableUsers, readBillingAccount, readFreeMonth, readTrialStep, recordSnapshot } from "./store.js";
import { mapSubscription, signStripePayload, StripePriceDirectory } from "./stripe.js";
import { freeMonthApplies, TrialStarter, TRIAL_RETRY_BASE_MS } from "./trial.js";
import { TRIAL_STUCK_AFTER_ATTEMPTS, TRIAL_STUCK_REPEAT_ATTEMPTS, trialStuckNoticeDue } from "./notices.js";

/**
 * The CRM's billing against a real Postgres (0120), as `crm_app`, with Stripe replaced by the
 * in-memory stand-in. Everything here is what the accepted model says and nothing more: the CRM reads
 * only its own `crm_pharma` line of the company's one subscription, a lapsed company reads for
 * fourteen days, a new company gets a 30-day trial, and going over the band moves it up at once and
 * tells the administrators — refusing nobody.
 */

const SECRET = "whsec_contracttest01";
const T0 = new Date("2026-12-16T09:00:00.000Z");

describe("CRM billing", () => {
  let pool: Pool;
  let client: PoolClient;
  let now = T0;
  const clock = (): Date => now;
  let model: FakeStripeModel;
  let stripe: FakeStripe;

  const inTenant = <T>(tenant: string, fn: (tx: PoolClient) => Promise<T>): Promise<T> => withTenantContext(client, tenant, fn);

  const config = (over: Partial<BillingConfig> = {}): BillingConfig => ({
    enabled: true,
    webhookSecret: SECRET,
    stripeApiKey: "sk_test_contract0001",
    stripeApiKeySource: "STRIPE_API_KEY",
    stripeBaseUrl: null,
    portalReturnUrl: "https://crm.example/#/admin/billing",
    ...over,
  });
  const service = (over: Partial<BillingConfig> = {}, withStripe = true): BillingService =>
    new BillingService({ pool, config: config(over), stripe: withStripe ? stripe : null, now: clock });

  /** Active people who can sign in: a subject the CRM did not mint counts while the profile is active. */
  async function setUsers(tenant: string, n: number): Promise<void> {
    await inTenant(tenant, async (tx) => {
      await tx.query("UPDATE crm.rep_profile SET status = 'suspended' WHERE tenant_id = $1 AND subject LIKE 'billing-user-%'", [tenant]);
      for (let i = 1; i <= n; i += 1) {
        await tx.query(
          `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
           VALUES ($1, $2, $2, $2, 'active')
           ON CONFLICT (tenant_id, subject) DO UPDATE SET status = 'active'`,
          [tenant, `billing-user-${String(i)}`],
        );
      }
    });
  }
  const users = (tenant: string): Promise<number> => inTenant(tenant, (tx) => countBillableUsers(tx));

  async function wipe(tenant: string): Promise<void> {
    await inTenant(tenant, async (tx) => {
      await tx.query("DELETE FROM crm.billing_account WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.billing_trial_start WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.billing_free_month WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1 AND kind IN ('billing_band_changed', 'billing_trial_stuck')", [tenant]);
      await tx.query("UPDATE crm.rep_profile SET status = 'suspended' WHERE tenant_id = $1 AND subject LIKE 'billing-user-%'", [tenant]);
    });
  }

  /** A company's subscription as Stripe would hold it, with the given lines, recorded as the CRM saw it. */
  function subscribe(tenant: string, lines: readonly string[], opts: { trialDays?: number | null; metadataKey?: string; periodStartedDaysAgo?: number } = {}): string {
    const customer = model.createCustomer({ name: tenant, email: null, metadata: { erp_tenant_id: tenant } });
    const s = model.createSubscription({
      customer: customer["id"] as string,
      prices: lines.map((k) => `price_${k}`),
      trialDays: opts.trialDays ?? null,
      metadata: { [opts.metadataKey ?? "erp_tenant_id"]: tenant },
      ...(opts.periodStartedDaysAgo !== undefined ? { periodStartSeconds: Math.floor(now.getTime() / 1000) - opts.periodStartedDaysAgo * 86_400 } : {}),
    });
    return s["id"] as string;
  }
  const snapshotFromModel = (tenant: string, subId: string): BillingSnapshot => snapshotOf(tenant, mapSubscription(model.view(subId)), now);
  const record = (tenant: string, snap: BillingSnapshot) => inTenant(tenant, (tx) => recordSnapshot(tx, snap));
  const account = (tenant: string) => inTenant(tenant, (tx) => readBillingAccount(tx, tenant));
  const notices = (tenant: string) =>
    inTenant(tenant, async (tx) => {
      const { rows } = await tx.query<{ recipient: string; subject: string; dedup_key: string }>(
        `SELECT recipient_rep_profile_id::text AS recipient, subject, dedup_key FROM crm.notification
          WHERE tenant_id = $1 AND kind = 'billing_band_changed' ORDER BY created_at, id`,
        [tenant],
      );
      return rows;
    });

  beforeAll(async () => {
    pool = appPool();
    client = await pool.connect();
    for (const [t, n] of [
      [TENANT, "billing — company"],
      [ERP, "billing — ERP customer"],
      [BAND, "billing — band"],
      [OTHER, "billing — bystander"],
    ] as const) {
      await registerFixtureTenant(client, t, n);
    }
    for (const t of [TENANT, ERP, BAND]) await inTenant(t, (tx) => fixtureApprovers(tx, t, "administrator"));
  });

  afterAll(async () => {
    for (const t of [TENANT, ERP, BAND, OTHER]) await wipe(t);
    client.release();
    await pool.end();
  });

  beforeEach(async () => {
    now = T0;
    model = new FakeStripeModel(() => Math.floor(now.getTime() / 1000));
    stripe = new FakeStripe(model);
    for (const t of [TENANT, ERP, BAND, OTHER]) await wipe(t);
  });

  describe("the migration", () => {
    it("puts both tables under forced row-level security, with a disposition each", async () => {
      const { rows } = await client.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
          WHERE relnamespace = 'crm'::regnamespace AND relname IN ('billing_account', 'billing_free_month', 'billing_trial_start') ORDER BY relname`,
      );
      expect(rows).toEqual([
        { relname: "billing_account", relrowsecurity: true, relforcerowsecurity: true },
        { relname: "billing_free_month", relrowsecurity: true, relforcerowsecurity: true },
        { relname: "billing_trial_start", relrowsecurity: true, relforcerowsecurity: true },
      ]);
      const { rows: dispo } = await client.query<{ table_name: string; disposition: string }>(
        `SELECT table_name, disposition FROM crm.data_disposition
          WHERE table_name IN ('billing_account', 'billing_free_month', 'billing_trial_start') ORDER BY table_name`,
      );
      expect(dispo).toEqual([
        { table_name: "billing_account", disposition: "erase" },
        { table_name: "billing_free_month", disposition: "erase" },
        { table_name: "billing_trial_start", disposition: "erase" },
      ]);
    });

    it("composes its names onto the shared lists rather than restating them", async () => {
      const { rows } = await client.query<{ kinds: string[]; jobs: string[] }>(
        "SELECT crm.notification_kinds() AS kinds, crm.scheduled_jobs() AS jobs",
      );
      expect(rows[0]!.kinds).toContain("billing_band_changed");
      expect(rows[0]!.kinds).toContain("billing_trial_stuck");
      expect(rows[0]!.kinds).toContain("erp_tenant_standing_changed");
      expect(rows[0]!.jobs).toEqual(expect.arrayContaining(["billing_trial", "billing_reconcile"]));
    });

    it("refuses a half-recorded line, a cap that disagrees with its band, and a lapse on a healthy status", async () => {
      const base = { ...snapshotOf(TENANT, mapSubscription(model.view(subscribe(TENANT, ["crossengin_crm_pharma_u10_month"]))), now) };
      await record(TENANT, base);
      const attempt = (sql: string) => inTenant(TENANT, (tx) => tx.query(sql, [TENANT]));
      await expect(attempt("UPDATE crm.billing_account SET crm_band = NULL WHERE tenant_id = $1")).rejects.toThrow(/billing_account_line_is_whole/);
      await expect(attempt("UPDATE crm.billing_account SET crm_max_users = 11 WHERE tenant_id = $1")).rejects.toThrow(/billing_account_cap_matches_band/);
      await expect(attempt("UPDATE crm.billing_account SET lapsed_at = now() WHERE tenant_id = $1")).rejects.toThrow(/billing_account_lapse_is_a_lapsed_status/);
    });

    it("confines a company's billing to that company", async () => {
      await record(TENANT, snapshotFromModel(TENANT, subscribe(TENANT, ["crossengin_crm_pharma_u10_month"])));
      expect(await account(TENANT)).not.toBeNull();
      const leak = await inTenant(OTHER, (tx) => tx.query("SELECT count(*)::int AS n FROM crm.billing_account"));
      expect(leak.rows[0]).toEqual({ n: 0 });
    });
  });

  describe("who is counted", () => {
    it("counts enabled logins that can sign in, and not a disabled one or a profile with no way in", async () => {
      const base = await users(TENANT);
      await setUsers(TENANT, 3);
      expect(await users(TENANT)).toBe(base + 3);
      await inTenant(TENANT, (tx) => tx.query("UPDATE crm.rep_profile SET status = 'suspended' WHERE tenant_id = $1 AND subject = 'billing-user-3'", [TENANT]));
      expect(await users(TENANT)).toBe(base + 2);

      // A profile the CRM minted counts only once it has a password login (or an SSO identity).
      const minted = await inTenant(TENANT, async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
           VALUES ($1, 'crm:billing-minted', 'BILL-MINT', 'Minted', 'active')
           ON CONFLICT (tenant_id, subject) DO UPDATE SET status = 'active' RETURNING id`,
          [TENANT],
        );
        return rows[0]!.id;
      });
      expect(await users(TENANT)).toBe(base + 2);
      await inTenant(TENANT, (tx) =>
        tx.query(`INSERT INTO crm.rep_login (tenant_id, rep_profile_id, email) VALUES ($1, $2, 'minted@billing.test') ON CONFLICT DO NOTHING`, [TENANT, minted]),
      );
      expect(await users(TENANT)).toBe(base + 3);
      await inTenant(TENANT, async (tx) => {
        await tx.query("DELETE FROM crm.rep_login WHERE tenant_id = $1 AND rep_profile_id = $2", [TENANT, minted]);
        await tx.query("UPDATE crm.rep_profile SET status = 'suspended' WHERE id = $1", [minted]);
      });
    });
  });

  describe("recording what Stripe says", () => {
    it("refuses an event older than the row, since Stripe does not promise order", async () => {
      const sub = subscribe(TENANT, ["crossengin_crm_pharma_u10_month"]);
      const newer = snapshotFromModel(TENANT, sub);
      expect(await record(TENANT, newer)).toBe("written");
      model.setStatus(sub, "past_due");
      const older = { ...snapshotFromModel(TENANT, sub), observedAt: new Date(now.getTime() - 60_000).toISOString() };
      expect(await record(TENANT, older)).toBe("older_than_stored");
      expect((await account(TENANT))?.status).toBe("active");
    });

    it("keeps the earliest lapse while the company stays lapsed, and clears it when it pays", async () => {
      const sub = subscribe(TENANT, ["crossengin_crm_pharma_u10_month"]);
      model.setStatus(sub, "past_due");
      await record(TENANT, snapshotFromModel(TENANT, sub));
      const first = (await account(TENANT))!.lapsedAt;
      now = new Date(T0.getTime() + 3 * 86_400_000);
      model.setStatus(sub, "unpaid");
      expect(await record(TENANT, snapshotFromModel(TENANT, sub))).toBe("written");
      expect((await account(TENANT))!.lapsedAt).toBe(first);
      model.setStatus(sub, "active");
      now = new Date(T0.getTime() + 4 * 86_400_000);
      await record(TENANT, snapshotFromModel(TENANT, sub));
      expect((await account(TENANT))!.lapsedAt).toBeNull();
    });

    it("does not read a replaced subscription's cancellation as a lapse of its successor", async () => {
      const old = subscribe(TENANT, ["crossengin_crm_pharma_u10_month"]);
      now = new Date(T0.getTime() + 60_000);
      const current = subscribe(TENANT, ["crossengin_crm_pharma_u25_month"]);
      await record(TENANT, snapshotFromModel(TENANT, current));
      model.setStatus(old, "canceled");
      now = new Date(T0.getTime() + 120_000);
      expect(await record(TENANT, snapshotFromModel(TENANT, old))).toBe("superseded_subscription");
      expect(await account(TENANT)).toMatchObject({ stripeSubscriptionId: current, status: "active", lapsedAt: null });
    });
  });

  describe("the webhook", () => {
    it("records a subscription carrying both ERP and CRM lines, and reads only the CRM's", async () => {
      const sub = subscribe(ERP, ["crossengin_erp_core_u50_month", "crossengin_crm_pharma_u25_month"]);
      const { payload, signature } = model.event(sub, "customer.subscription.updated", SECRET);
      const r = await service().ingest(payload, signature);
      expect(r).toMatchObject({ ok: true, applied: true, tenantId: ERP, status: "active", hasCrmLine: true, record: "written" });
      expect((await account(ERP))?.crmLine).toMatchObject({ band: "u25", maxUsers: 25, interval: "month" });
    });

    it("answers a company this CRM does not serve, a disagreement and a bad signature without recording anything", async () => {
      const stranger = subscribe("c0ffee00-0000-4000-8000-000000000999", ["crossengin_erp_core_u10_month"]);
      const e1 = model.event(stranger, "customer.subscription.updated", SECRET);
      expect(await service().ingest(e1.payload, e1.signature)).toEqual({ ok: true, applied: false, why: "not_a_crm_company" });

      const sub = subscribe(TENANT, ["crossengin_crm_pharma_u10_month"]);
      (model.subscriptions.get(sub)!["metadata"] as Record<string, string>)["crm_tenant_id"] = OTHER;
      const e2 = model.event(sub, "customer.subscription.updated", SECRET);
      expect(await service().ingest(e2.payload, e2.signature)).toEqual({ ok: true, applied: false, why: "company_ids_disagree" });

      const e3 = model.event(sub, "customer.subscription.updated", "whsec_someoneelse001");
      expect(await service().ingest(e3.payload, e3.signature)).toEqual({ ok: false, reason: "signature_mismatch" });

      const invoice = JSON.stringify({ id: "evt_x", type: "invoice.paid", created: 1, data: { object: {} } });
      expect(await service().ingest(invoice, signStripePayload(invoice, SECRET, now))).toEqual({ ok: true, applied: false, why: "not_a_subscription_event" });
      expect(await account(TENANT)).toBeNull();
    });

    it("forgets the cached answer for the company it changes", async () => {
      const svc = service();
      const sub = subscribe(TENANT, ["crossengin_crm_pharma_u10_month"]);
      await record(TENANT, snapshotFromModel(TENANT, sub));
      expect((await svc.access(TENANT)).access).toBe("full");
      model.setStatus(sub, "past_due");
      now = new Date(T0.getTime() + 1000);
      const e = model.event(sub, "customer.subscription.updated", SECRET);
      await svc.ingest(e.payload, e.signature);
      expect(await svc.access(TENANT)).toMatchObject({ access: "read_only", reason: "lapsed_read_only" });
      now = new Date(T0.getTime() + 15 * 86_400_000);
      svc.forget(TENANT);
      expect(await svc.access(TENANT)).toMatchObject({ access: "blocked", reason: "grace_expired" });
    });
  });

  describe("the trial", () => {
    const starter = (withStripe = true) =>
      new TrialStarter({
        pool,
        stripe: withStripe ? stripe : null,
        prices: withStripe ? new StripePriceDirectory(stripe, [], clock) : null,
        now: clock,
      });

    it("gives a new company a 30-day trial of the 10-user band, on one customer and one subscription", async () => {
      const a = await starter().run(TENANT);
      expect(a).toMatchObject({ outcome: "started", how: "new_subscription" });
      expect(model.customers.size).toBe(1);
      expect(model.subscriptions.size).toBe(1);
      const sub = [...model.subscriptions.values()][0]!;
      expect(sub["status"]).toBe("trialing");
      expect(sub["metadata"]).toEqual({ crm_tenant_id: TENANT, erp_tenant_id: TENANT, tenant_id: TENANT });
      expect([...model.customers.values()][0]!["metadata"]).toEqual({ crm_tenant_id: TENANT, erp_tenant_id: TENANT });
      const acct = await account(TENANT);
      expect(acct).toMatchObject({ status: "trialing", crmLine: { band: "u10", maxUsers: 10, interval: "month" } });
      expect(acct!.trialEnd).toBe(new Date(T0.getTime() + 30 * 86_400_000).toISOString());
      expect(await starter().run(TENANT)).toEqual({ outcome: "already_done", status: "started" });
      expect(model.subscriptions.size).toBe(1);
    });

    it("adds the CRM line to a company's existing ERP subscription rather than making a second", async () => {
      const sub = subscribe(ERP, ["crossengin_erp_core_u25_year"]);
      const a = await starter().run(ERP);
      expect(a).toMatchObject({ outcome: "started", how: "added_to_subscription", subscriptionId: sub });
      expect(model.subscriptions.size).toBe(1);
      expect(model.customers.size).toBe(1);
      const lookupKeys = mapSubscription(model.view(sub)).items.map((i) => i.lookupKey);
      // The ERP's interval decides the CRM's: one invoice per period for the company.
      expect(lookupKeys).toEqual(["crossengin_erp_core_u25_year", "crossengin_crm_pharma_u10_year"]);
      expect([...model.customers.values()][0]!["metadata"]).toMatchObject({ erp_tenant_id: ERP, crm_tenant_id: ERP });
      expect((await readTrialStepOf(ERP))?.outcome).toBe("added_to_subscription");
    });

    it("adds the line to a TRIALING subscription unprorated and without a free month: the trial covers it", async () => {
      const sub = subscribe(ERP, ["crossengin_erp_core_u10_month"], { trialDays: 20 });
      const a = await starter().run(ERP);
      expect(a).toMatchObject({ outcome: "started", how: "added_to_subscription", subscriptionId: sub, trialEnd: new Date(T0.getTime() + 20 * 86_400_000).toISOString() });
      const add = model.calls.find((c) => c.path === "/v1/subscription_items");
      expect(add?.params).toMatchObject({ prorationBehavior: "none" });
      expect((add?.params as { couponIds?: unknown }).couponIds).toBeUndefined();
      expect(await inTenant(ERP, (tx) => readFreeMonth(tx, ERP))).toBeNull();
      expect(model.coupons.size).toBe(0);
      expect(freeMonthApplies("trialing")).toBe(false);
      expect(freeMonthApplies("active")).toBe(true);
    });

    it("adopts a subscription that already carries the CRM line", async () => {
      const sub = subscribe(TENANT, ["crossengin_erp_core_u10_month", "crossengin_crm_pharma_u50_month"]);
      expect(await starter().run(TENANT)).toEqual({ outcome: "adopted", subscriptionId: sub });
      expect(model.calls.some((c) => c.path === "/v1/subscription_items")).toBe(false);
      expect((await account(TENANT))?.crmLine?.band).toBe("u50");
    });

    it("keeps provisioning out of Stripe's availability: a failure is retried with backoff and lands once", async () => {
      model.reachable = false;
      const first = await starter().run(TENANT);
      expect(first).toMatchObject({ outcome: "failed" });
      let step = await readTrialStepOf(TENANT);
      expect(step).toMatchObject({ status: "pending", attempts: 1 });
      expect(step!.lastError).toMatch(/could not be reached/);
      expect(Date.parse(step!.nextAttemptAt)).toBe(T0.getTime() + TRIAL_RETRY_BASE_MS);
      // The company is not refused while its line is being made.
      expect(await service().access(TENANT)).toMatchObject({ access: "full", reason: "provisioning" });

      expect(await starter().run(TENANT)).toMatchObject({ outcome: "not_due" });
      model.reachable = true;
      now = new Date(T0.getTime() + TRIAL_RETRY_BASE_MS + 1);
      expect(await starter().run(TENANT)).toMatchObject({ outcome: "started", how: "new_subscription" });
      step = await readTrialStepOf(TENANT);
      expect(step).toMatchObject({ status: "started", attempts: 1, lastError: null });
      expect(model.customers.size).toBe(1);
      expect(model.subscriptions.size).toBe(1);
    });

    it("tells the administrators when the trial step keeps failing, once at the threshold and not on every retry (docs/ADR-0016)", async () => {
      model.reachable = false;
      const stuck = async (): Promise<{ recipient: string; dedup_key: string; body: string }[]> =>
        inTenant(TENANT, async (tx) => {
          const { rows } = await tx.query<{ recipient: string; dedup_key: string; body: string }>(
            `SELECT recipient_rep_profile_id::text AS recipient, dedup_key, body FROM crm.notification
              WHERE tenant_id = $1 AND kind = 'billing_trial_stuck' ORDER BY created_at, id`,
            [TENANT],
          );
          return rows;
        });
      for (let attempt = 1; attempt <= TRIAL_STUCK_AFTER_ATTEMPTS + 1; attempt += 1) {
        const step = await readTrialStepOf(TENANT);
        if (step !== null) now = new Date(Date.parse(step.nextAttemptAt) + 1);
        expect(await starter().run(TENANT)).toMatchObject({ outcome: "failed" });
        if (attempt === TRIAL_STUCK_AFTER_ATTEMPTS - 1) expect(await stuck()).toEqual([]);
      }
      const raised = await stuck();
      // Every administrator once, at the threshold; the attempt after it adds nothing.
      expect(raised.length).toBeGreaterThan(0);
      expect(new Set(raised.map((r) => r.dedup_key))).toEqual(new Set([`billing-trial-stuck:${String(TRIAL_STUCK_AFTER_ATTEMPTS)}`]));
      expect(raised[0]!.body).toMatch(/could not be reached/);
      expect(trialStuckNoticeDue(TRIAL_STUCK_AFTER_ATTEMPTS + TRIAL_STUCK_REPEAT_ATTEMPTS)).toBe(true);
      expect(trialStuckNoticeDue(TRIAL_STUCK_AFTER_ATTEMPTS + 1)).toBe(false);
      model.reachable = true;
    });

    it("creates nothing with no Stripe key, and says so without counting it as a failure", async () => {
      expect(await starter(false).run(TENANT)).toEqual({ outcome: "not_configured" });
      expect(await readTrialStepOf(TENANT)).toMatchObject({ status: "pending", attempts: 0 });
      expect(model.calls).toEqual([]);
    });

    const readTrialStepOf = (tenant: string) => inTenant(tenant, (tx) => readTrialStep(tx, tenant));
  });

  describe("the band", () => {
    const reconciler = (withStripe = true, downgradeLeadMs?: number) =>
      new BandReconciler({
        pool,
        stripe: withStripe ? stripe : null,
        prices: withStripe ? new StripePriceDirectory(stripe, [], clock) : null,
        now: clock,
        ...(downgradeLeadMs !== undefined ? { downgradeLeadMs } : {}),
      });

    /** A company on u10 with exactly `n` counted users (the two fixture administrators included). */
    async function companyWith(n: number, status: "active" | "trialing" = "active", band = "u10"): Promise<string> {
      const sub = subscribe(BAND, ["crossengin_erp_core_u10_month", `crossengin_crm_pharma_${band}_month`], { trialDays: status === "trialing" ? 30 : null });
      await record(BAND, snapshotFromModel(BAND, sub));
      await setUsers(BAND, 0);
      const fixed = await users(BAND);
      await setUsers(BAND, n - fixed);
      expect(await users(BAND)).toBe(n);
      return sub;
    }

    it("leaves a company within its band alone", async () => {
      await companyWith(10);
      expect(await reconciler().reconcile(BAND)).toMatchObject({ outcome: "within_band", users: 10, band: "u10", target: "u10" });
      expect(model.calls.some((c) => c.path.startsWith("/v1/subscription_items/"))).toBe(false);
    });

    it("moves the line up at once, prorated, when the eleventh login is enabled — and tells each administrator once", async () => {
      const sub = await companyWith(11);
      const r = await reconciler().reconcile(BAND);
      expect(r).toMatchObject({ outcome: "moved_up", users: 11, band: "u10", target: "u25", notified: 2 });
      const move = model.calls.find((c) => c.path.startsWith("/v1/subscription_items/"));
      expect(move?.params).toMatchObject({ priceId: "price_crossengin_crm_pharma_u25_month", prorationBehavior: "always_invoice" });
      expect(mapSubscription(model.view(sub)).items.map((i) => i.lookupKey)).toEqual(["crossengin_erp_core_u10_month", "crossengin_crm_pharma_u25_month"]);
      // Read back at once, so the next count is against the new band without waiting for a webhook.
      expect((await account(BAND))?.crmLine).toMatchObject({ band: "u25", maxUsers: 25 });
      const sent = await notices(BAND);
      expect(sent).toHaveLength(2);
      expect(sent[0]!.subject).toBe("The CRM plan moved up to the 25-user band");
      // A second pass is within the new band and raises nothing.
      expect(await reconciler().reconcile(BAND)).toMatchObject({ outcome: "within_band", band: "u25" });
      expect(await notices(BAND)).toHaveLength(2);
    });

    it("refuses nobody during a trial: the company is told, and the line moves at conversion", async () => {
      await companyWith(12, "trialing");
      expect(await reconciler().reconcile(BAND)).toMatchObject({ outcome: "over_trial_cap", notified: 2 });
      expect(model.calls.some((c) => c.path.startsWith("/v1/subscription_items/"))).toBe(false);
      expect((await reconciler().reconcile(BAND)).notified).toBe(0);
    });

    it("moves nothing with no Stripe key, and tells the administrators why", async () => {
      await companyWith(11);
      expect(await reconciler(false).reconcile(BAND)).toMatchObject({ outcome: "move_up_not_configured", notified: 2 });
      expect(model.calls).toEqual([]);
    });

    it("waits for renewal to move down, then moves the next period's price without proration", async () => {
      const sub = await companyWith(5, "active", "u25");
      expect(await reconciler().reconcile(BAND)).toMatchObject({ outcome: "downgrade_waits", band: "u25", target: "u10" });
      const periodEnd = Number(model.subscriptions.get(sub)!["current_period_end"]) * 1000;
      now = new Date(periodEnd - 3_600_000);
      expect(await reconciler().reconcile(BAND)).toMatchObject({ outcome: "moved_down", target: "u10" });
      const move = model.calls.find((c) => c.path.startsWith("/v1/subscription_items/"));
      expect(move?.params).toMatchObject({ priceId: "price_crossengin_crm_pharma_u10_month", prorationBehavior: "none" });
    });

    it("does not move a lapsed company, which owes money first", async () => {
      const sub = await companyWith(11);
      model.setStatus(sub, "past_due");
      now = new Date(T0.getTime() + 1000);
      await record(BAND, snapshotFromModel(BAND, sub));
      expect(await reconciler().reconcile(BAND)).toMatchObject({ outcome: "lapsed_not_moved" });
    });
  });

  describe("the free first month for a company that already pays (0121, docs/ADR-0011)", () => {
    const DAY_MS = 86_400_000;
    const prices = () => new StripePriceDirectory(stripe, [], clock);
    const starter = () => new TrialStarter({ pool, stripe, prices: prices(), now: clock });
    const keeper = () => new FreeMonthKeeper({ pool, stripe, now: clock });
    const reconciler = () => new BandReconciler({ pool, stripe, prices: prices(), now: clock });
    const freeMonth = (tenant: string) => inTenant(tenant, (tx) => readFreeMonth(tx, tenant));
    const sec = (d: Date): number => Math.floor(d.getTime() / 1000);
    const invoicesOf = (sub: string) => [...model.invoices.values()].filter((i) => i["subscription"] === sub);
    type Line = { amount: number; description: string; discount_amounts: { amount: number }[]; metadata: Record<string, string> };
    const lines = (inv: Record<string, unknown>): Line[] => (inv["lines"] as { data: Line[] }).data;
    const net = (l: Line): number => l.amount - l.discount_amounts.reduce((a, d) => a + d.amount, 0);
    const crmItem = (sub: string) => mapSubscription(model.view(sub)).items.find((i) => i.lookupKey?.startsWith("crossengin_crm_pharma_"))!;

    /** The ERP sold the company ERP Core long ago; its period started `daysAgo` days before T0. */
    async function payingCompany(interval: "month" | "year", daysAgo: number): Promise<string> {
      const sub = subscribe(ERP, [`crossengin_erp_core_u25_${interval}`], { periodStartedDaysAgo: daysAgo });
      await setUsers(ERP, 0);
      return sub;
    }

    it("ANNUAL: nothing invoiced for 30 days but a $0 receipt; then the rest of the year at the band's price", async () => {
      const sub = await payingCompany("year", 200);
      const a = await starter().run(ERP);
      expect(a).toMatchObject({ outcome: "started", how: "added_to_subscription", subscriptionId: sub, trialEnd: new Date(T0.getTime() + 30 * DAY_MS).toISOString() });

      // The item is added unprorated, carrying the restricted coupon as its own discount.
      const add = model.calls.find((c) => c.path === "/v1/subscription_items");
      expect(add?.params).toMatchObject({ prorationBehavior: "none", couponIds: ["crossengin_crm_pharma_first_month_free"], metadata: { crossengin_free_month: "item" } });
      expect(model.coupons.get("crossengin_crm_pharma_first_month_free")).toMatchObject({
        percent_off: 100,
        duration: "forever",
        applies_to: { products: ["crossengin_crm_pharma"] },
        name: "First month of the Pharma CRM free",
      });
      const item = crmItem(sub);
      expect(item.lookupKey).toBe("crossengin_crm_pharma_u10_year");
      expect(item.discounts.map((d) => d.couponId)).toEqual(["crossengin_crm_pharma_first_month_free"]);
      expect(invoicesOf(sub)).toEqual([]);
      expect(await freeMonth(ERP)).toMatchObject({ status: "granted", itemId: item.id, interval: "year", freeUntil: new Date(T0.getTime() + 30 * DAY_MS).toISOString() });
      expect((await account(ERP))?.crmLine).toMatchObject({ band: "u10", interval: "year" });
      expect(await service().access(ERP)).toMatchObject({ access: "full", reason: "subscribed" });

      // The receipt: the company's first CRM invoice, $0, naming the thirty days.
      expect(await keeper().run(ERP)).toMatchObject({ outcome: "receipt_issued" });
      const [receipt] = invoicesOf(sub);
      expect(receipt).toMatchObject({ status: "paid", total: 0, metadata: { crossengin_module: "crm_pharma", crossengin_free_month: "receipt" } });
      expect(lines(receipt!).map((l) => [l.amount, l.description])).toEqual([[0, "Pharma CRM, up to 10 users — first month free, 2026-12-16 to 2027-01-15"]]);
      expect(await keeper().run(ERP)).toMatchObject({ outcome: "not_due" });
      now = new Date(T0.getTime() + 29 * DAY_MS);
      expect(await keeper().run(ERP)).toMatchObject({ outcome: "not_due" });
      expect(invoicesOf(sub)).toHaveLength(1);

      // Thirty days on: the discount goes, and the rest of the year is invoiced at u10's annual price.
      now = new Date(T0.getTime() + 30 * DAY_MS);
      const settled = await keeper().run(ERP);
      const s = model.subscriptions.get(sub)!;
      const ps = s["current_period_start"] as number;
      const pe = s["current_period_end"] as number;
      const expected = Math.round((199_000 * (pe - sec(now))) / (pe - ps));
      expect(settled).toMatchObject({ outcome: "settled", cents: expected });
      expect(expected).toBeGreaterThan(0);
      expect(crmItem(sub).discounts).toEqual([]);
      const charge = invoicesOf(sub)[1]!;
      expect(charge).toMatchObject({ status: "paid", total: expected, metadata: { crossengin_free_month: "charge" } });
      expect(lines(charge)[0]!.description).toBe(`Pharma CRM, up to 10 users — 2027-01-15 to ${new Date(pe * 1000).toISOString().slice(0, 10)}, after the first month free`);
      expect(await freeMonth(ERP)).toMatchObject({ status: "settled", chargedCents: expected, chargeInvoiceId: charge["id"] });
      expect(await keeper().run(ERP)).toEqual({ outcome: "none" });
      expect(invoicesOf(sub)).toHaveLength(2);

      // The renewal is ordinary: a full year of the CRM, undiscounted, beside the ERP's line.
      now = new Date(pe * 1000);
      const [renewal] = model.renewDue();
      expect(lines(renewal!).map((l) => [l.description.split(" (")[0], net(l)])).toEqual([
        ["1 × ERP Core", 399_000],
        ["1 × Pharma CRM", 199_000],
      ]);
    });

    it("a band move INSIDE the free month charges nothing and does not end it; the month's end charges the band reached", async () => {
      const sub = await payingCompany("year", 200);
      await starter().run(ERP);
      await keeper().run(ERP);
      now = new Date(T0.getTime() + 10 * DAY_MS);
      await setUsers(ERP, 0);
      const fixed = await users(ERP);
      await setUsers(ERP, 11 - fixed);
      const r = await reconciler().reconcile(ERP);
      expect(r).toMatchObject({ outcome: "moved_up", band: "u10", target: "u25", notified: 2 });
      expect(r.detail).toMatch(/free month/);
      const move = model.calls.find((c) => c.path.startsWith("/v1/subscription_items/"));
      expect(move?.params).toMatchObject({ priceId: "price_crossengin_crm_pharma_u25_year", prorationBehavior: "none" });
      expect(move?.idempotencyKey).toMatch(/-free-month$/);
      expect(invoicesOf(sub)).toHaveLength(1); // still only the $0 receipt
      expect(crmItem(sub).discounts.map((d) => d.couponId)).toEqual(["crossengin_crm_pharma_first_month_free"]);
      expect(await freeMonth(ERP)).toMatchObject({ status: "granted", chargedCents: null });
      const [notice] = await notices(ERP);
      expect(notice!.subject).toBe("The CRM plan moved up to the 25-user band");

      now = new Date(T0.getTime() + 30 * DAY_MS);
      const s = model.subscriptions.get(sub)!;
      const ps = s["current_period_start"] as number;
      const pe = s["current_period_end"] as number;
      const expected = Math.round((399_000 * (pe - sec(now))) / (pe - ps));
      expect(await keeper().run(ERP)).toMatchObject({ outcome: "settled", cents: expected });
      expect(lines(invoicesOf(sub)[1]!)[0]!.description).toMatch(/^Pharma CRM, up to 25 users — 2027-01-15 to /);

      // After it, a move is prorated and invoiced at once like every other.
      await setUsers(ERP, 0);
      await setUsers(ERP, 26 - (await users(ERP)));
      now = new Date(T0.getTime() + 40 * DAY_MS);
      const after = await reconciler().reconcile(ERP);
      expect(after).toMatchObject({ outcome: "moved_up", target: "u50", detail: null });
      expect(model.calls.filter((c) => c.path.startsWith("/v1/subscription_items/")).at(-1)?.params).toMatchObject({ prorationBehavior: "always_invoice" });
    });

    it("MONTHLY too: the renewal inside the thirty days bills the CRM $0, then the rest of that month is invoiced", async () => {
      // Renews on 2026-12-25, nine days in: under the old rule the CRM would have been free nine days.
      const sub = await payingCompany("month", 21);
      expect(await starter().run(ERP)).toMatchObject({ outcome: "started", trialEnd: new Date(T0.getTime() + 30 * DAY_MS).toISOString() });
      expect(await freeMonth(ERP)).toMatchObject({ status: "granted", interval: "month" });
      await keeper().run(ERP);
      now = new Date(Number(model.subscriptions.get(sub)!["current_period_end"]) * 1000);
      const [renewal] = model.renewDue();
      expect(lines(renewal!).map((l) => [l.description.split(" (")[0], l.amount, net(l)])).toEqual([
        ["1 × ERP Core", 39_900, 39_900],
        ["1 × Pharma CRM", 19_900, 0],
      ]);
      now = new Date(T0.getTime() + 30 * DAY_MS);
      const s = model.subscriptions.get(sub)!;
      const ps = s["current_period_start"] as number;
      const pe = s["current_period_end"] as number;
      const expected = Math.round((19_900 * (pe - sec(now))) / (pe - ps));
      expect(await keeper().run(ERP)).toMatchObject({ outcome: "settled", cents: expected });
      // 25 Dec to 25 Jan is 31 days, of which the ten after 15 Jan are charged.
      expect(expected).toBe(Math.round((19_900 * 10) / 31));
      now = new Date(pe * 1000);
      const [next] = model.renewDue();
      expect(lines(next!).map((l) => net(l))).toEqual([39_900, 19_900]);
    });

    it("ends with nothing invoiced when the subscription is canceled during the month", async () => {
      const sub = await payingCompany("year", 100);
      await starter().run(ERP);
      await keeper().run(ERP);
      model.setStatus(sub, "canceled");
      now = new Date(T0.getTime() + 30 * DAY_MS);
      expect(await keeper().run(ERP)).toMatchObject({ outcome: "ended", reason: "the subscription is canceled" });
      expect(invoicesOf(sub)).toHaveLength(1);
      expect(await freeMonth(ERP)).toMatchObject({ status: "ended", settlementNote: "the subscription is canceled" });
    });

    it("refuses a coupon under its id that is not 100% off the CRM alone, and adds nothing", async () => {
      await payingCompany("year", 200);
      model.createCoupon({ id: "crossengin_crm_pharma_first_month_free", name: "x", percent_off: 100, duration: "forever" });
      const a = await starter().run(ERP);
      expect(a).toMatchObject({ outcome: "failed" });
      expect(a.outcome === "failed" ? a.reason : "").toMatch(/not restricted to the product crossengin_crm_pharma/);
      expect(model.calls.some((c) => c.path === "/v1/subscription_items")).toBe(false);
      expect(await freeMonth(ERP)).toMatchObject({ status: "promised" });
      expect((await service().summary(ERP)).freeMonth).toBeNull();
    });

    it("finishes an attempt that added the item and stopped before writing it down, dating the month from the item", async () => {
      const sub = await payingCompany("year", 200);
      const flaky = new FakeStripe(model);
      let fail = true;
      const original = flaky.retrieveSubscription.bind(flaky);
      flaky.retrieveSubscription = (id: string) => {
        if (fail) {
          fail = false;
          return Promise.reject(new Error("the connection dropped after Stripe added the item"));
        }
        return original(id);
      };
      const s1 = new TrialStarter({ pool, stripe: flaky, prices: prices(), now: clock });
      expect(await s1.run(ERP)).toMatchObject({ outcome: "failed" });
      expect(await freeMonth(ERP)).toMatchObject({ status: "promised" });
      expect(crmItem(sub)).toBeDefined();
      now = new Date(T0.getTime() + 2 * TRIAL_RETRY_BASE_MS);
      expect(await s1.run(ERP)).toMatchObject({ outcome: "started", how: "added_to_subscription", trialEnd: new Date(T0.getTime() + 30 * DAY_MS).toISOString() });
      expect(await freeMonth(ERP)).toMatchObject({ status: "granted", itemId: crmItem(sub).id, grantedAt: T0.toISOString() });
      expect(model.calls.filter((c) => c.path === "/v1/subscription_items")).toHaveLength(1);
    });

    it("tells the administrator the month and its end, then what was invoiced after it", async () => {
      await payingCompany("year", 200);
      await starter().run(ERP);
      let s = await service().summary(ERP);
      expect(s.freeMonth).toMatchObject({ open: true, status: "granted", freeUntil: new Date(T0.getTime() + 30 * DAY_MS).toISOString(), chargedCents: null });
      now = new Date(T0.getTime() + 30 * DAY_MS);
      await keeper().run(ERP);
      s = await service().summary(ERP);
      expect(s.freeMonth).toMatchObject({ open: false, status: "settled" });
      expect(s.freeMonth?.chargedCents).toBeGreaterThan(0);
    });
  });

  describe("the summary and the portal", () => {
    it("tells an administrator the plan, the band, the count against the cap and the trial end", async () => {
      await new TrialStarter({ pool, stripe, prices: new StripePriceDirectory(stripe, [], clock), now: clock }).run(TENANT);
      const s = await service().summary(TENANT);
      expect(s).toMatchObject({
        configured: true,
        access: "full",
        reason: "subscribed",
        status: "trialing",
        plan: { module: "crm_pharma", band: "u10", interval: "month", maxUsers: 10, monthlyUsd: 199 },
        trialEnd: new Date(T0.getTime() + 30 * 86_400_000).toISOString(),
        portalAvailable: true,
        stripeConfigured: true,
      });
      expect(s.users).toBe(await users(TENANT));
    });

    it("opens the billing portal for the company's customer, and refuses by name when it cannot", async () => {
      await new TrialStarter({ pool, stripe, prices: new StripePriceDirectory(stripe, [], clock), now: clock }).run(TENANT);
      const customer = [...model.customers.keys()][0]!;
      expect((await service().portal(TENANT)).url).toContain(customer);
      await expect(service({ portalReturnUrl: null }).portal(TENANT)).rejects.toThrow(BillingPortalUnavailableError);
      await expect(service({}, false).portal(TENANT)).rejects.toThrow(/no Stripe key/);
      await expect(service().portal(OTHER)).rejects.toThrow(/no Stripe customer yet/);
    });
  });
});
