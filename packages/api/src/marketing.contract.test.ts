import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { notifyPendingMarketingApprovals } from "@crm/notify";
import {
  appPool,
  fixtureApprovers,
  registerFixtureTenant,
  TENANT_MARKETING as TENANT,
  TENANT_MARKETING_OTHER as OTHER,
} from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * Marketing requests, adoption stages, the doctor's cost card and the acquisition report through
 * the real API, as `crm_app`, against a real Postgres — docs/ADR-0015.
 *
 * Every figure asserted below is worked out by hand in the comment beside it, from the fixture: a
 * report that agrees with itself proves nothing, so the numbers are the ones a reader can check.
 */
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";
const WHY = "an administrator configuring marketing in the suite";

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(sub: string): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, sub });
  const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

const ADMIN = "fixture-four-eyes-administrator-proposer";
const REP = "idp|mkt-rep";
const MANAGER = "idp|mkt-manager";
const MARKETER = "idp|mkt-marketer";
const OUTSIDER = "idp|mkt-outsider";

const ACCOUNT = "acct_mkt";
const DOCTOR = "contact_mkt_1";
const DOCTOR_2 = "contact_mkt_2";
const DOCTOR_3 = "contact_mkt_3";
const ITEM = "item_mkt_a";
const ITEM_UNCOSTED = "item_mkt_b";

/** Tables this suite writes, in the order a delete must take them, and the ones whose triggers refuse it. */
const OWN_TABLES = [
  "rep_absence", "hcp_adoption_event", "adoption_stage", "marketing_all_away_episode", "marketing_request", "marketing_budget", "marketing_fx_rate",
  "marketing_approver", "marketing_policy", "notification_delivery", "notification",
  "sample_transaction", "sample_lot", "expense_claim",
  "call_plan_product", "call_plan_target", "call_plan", "cycle",
  "account_assignment", "territory_assignment", "product_snapshot",
  "exchange_rate_snapshot", "currency_snapshot",
];
const SILENCED = [
  "rep_absence", "hcp_adoption_event", "adoption_stage", "marketing_all_away_episode", "marketing_request", "marketing_budget", "marketing_fx_rate",
  "marketing_approver", "marketing_policy", "sample_transaction", "sample_lot", "expense_claim", "call_plan",
  "call_plan_target", "call_plan_product",
  "config_change",
];

describe("marketing requests, adoption stages and cost per doctor, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let ids: { rep: string; manager: string; marketer: string; outsider: string };

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; sub?: string; tenant?: string } = {},
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token(opts.sub ?? ADMIN)}`,
      "x-tenant-id": opts.tenant ?? TENANT,
    };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text) };
  };

  const sql = <T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> =>
    withTenantContext(fx, TENANT, async (tx) => (await tx.query<T>(text, params)).rows);

  const cleanup = async (): Promise<void> => {
    for (const t of [TENANT, OTHER]) {
      await withTenantContext(fx, t, async (tx) => {
        for (const table of SILENCED) await tx.query(`ALTER TABLE crm.${table} DISABLE TRIGGER USER`);
        for (const table of OWN_TABLES) await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [t]);
        await tx.query(
          `DELETE FROM crm.config_change WHERE tenant_id = $1
              AND table_name IN ('marketing_policy', 'marketing_approver', 'marketing_fx_rate', 'marketing_budget', 'adoption_stage')`,
          [t],
        );
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1 AND parent_id IS NOT NULL", [t]);
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [t]);
        for (const table of SILENCED) await tx.query(`ALTER TABLE crm.${table} ENABLE TRIGGER USER`);
      });
    }
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — marketing");
    await registerFixtureTenant(fx, OTHER, "api — marketing, other");
    // A 500 says nothing in its body; the cause is printed so a failure here names it.
    api = await startApi({
      pool: p,
      auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS },
      onError: (e) => console.error("marketing.contract: internal error", e),
    });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();
    await withTenantContext(fx, TENANT, (tx) => fixtureApprovers(tx, TENANT, "administrator"));

    ids = await withTenantContext(fx, TENANT, async (tx) => {
      const rep = async (sub: string, num: string, name: string): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
             VALUES ($1, $2, $3, $4, 'active')
             ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name
             RETURNING id`,
            [TENANT, sub, num, name],
          )
        ).rows[0]!.id;
      const r = await rep(REP, "MKT-R1", "Marketing Rep");
      const m = await rep(MANAGER, "MKT-M1", "Marketing Manager");
      const k = await rep(MARKETER, "MKT-K1", "Marketing Approver");
      const o = await rep(OUTSIDER, "MKT-O1", "Marketing Outsider");
      const terr = async (code: string, parent: string | null): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            "INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1, $2, $2, $3) RETURNING id",
            [TENANT, code, parent],
          )
        ).rows[0]!.id;
      const region = await terr("MKT-REG", null);
      const patch = await terr("MKT-P1", region);
      const away = await terr("MKT-P2", null);
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'manager', '2026-01-01'), ($1, $4, $5, 'primary', '2026-01-01'),
                ($1, $6, $7, 'primary', '2026-01-01')`,
        [TENANT, region, m, patch, r, away, o],
      );
      await tx.query(
        "INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from) VALUES ($1, $2, $3, '2026-01-01')",
        [TENANT, ACCOUNT, patch],
      );
      await tx.query(
        `INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name, standard_cost, currency)
         VALUES ($1, $2, 'MKT-A', 'Product A', 2.5000, 'USD'), ($1, $3, 'MKT-B', 'Product B', NULL, NULL)`,
        [TENANT, ITEM, ITEM_UNCOSTED],
      );

      // A call plan, approved, naming two doctors for product A — the acquisition report's targets.
      // Written with its rules off: submission and approval are 0015's subject, not this suite's.
      const cycle = (
        await tx.query<{ id: string }>(
          `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on)
           VALUES ($1, 'MKT-C1', 'Cycle', '2026-10-01', '2026-12-31') RETURNING id`,
          [TENANT],
        )
      ).rows[0]!.id;
      await tx.query("ALTER TABLE crm.call_plan DISABLE TRIGGER USER");
      const plan = (
        await tx.query<{ id: string }>(
          `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id, status, submitted_by, submitted_at, approved_by, approved_at)
           VALUES ($1, $2, $3, 'approved', $3, now(), $4, now()) RETURNING id`,
          [TENANT, cycle, r, m],
        )
      ).rows[0]!.id;
      await tx.query("ALTER TABLE crm.call_plan_target DISABLE TRIGGER USER");
      await tx.query("ALTER TABLE crm.call_plan_product DISABLE TRIGGER USER");
      await tx.query(
        `INSERT INTO crm.call_plan_target (tenant_id, call_plan_id, erp_account_id, erp_contact_id, target_calls)
         VALUES ($1, $2, $3, $4, 3), ($1, $2, $3, $5, 3)`,
        [TENANT, plan, ACCOUNT, DOCTOR, DOCTOR_2],
      );
      await tx.query(
        "INSERT INTO crm.call_plan_product (tenant_id, call_plan_id, erp_item_id, position) VALUES ($1, $2, $3, 1)",
        [TENANT, plan, ITEM],
      );

      // Two disbursements to the doctor (product A at 2.50 each, product B with no standard cost)
      // and one approved expense claim naming the doctor, 100 EUR. Written with the ledger rules
      // off: custody and claim workflow are 0017's and 0079's subject.
      await tx.query("ALTER TABLE crm.sample_lot DISABLE TRIGGER USER");
      await tx.query("ALTER TABLE crm.sample_transaction DISABLE TRIGGER USER");
      await tx.query("ALTER TABLE crm.expense_claim DISABLE TRIGGER USER");
      const lot = async (item: string, n: string): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, material_kind)
             VALUES ($1, $2, $3, 'promo_material') RETURNING id`,
            [TENANT, item, n],
          )
        ).rows[0]!.id;
      const lotA = await lot(ITEM, "MKT-L1");
      const lotB = await lot(ITEM_UNCOSTED, "MKT-L2");
      for (const [l, qty, at] of [
        [lotA, 4, "2026-11-05T10:00:00Z"],
        [lotB, 2, "2026-11-06T10:00:00Z"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, erp_account_id,
                                              erp_contact_id, recipient_name, signature_sha256, occurred_at)
           VALUES (gen_random_uuid(), $1, $2, $3, 'disbursement', $4, $5, $6, 'Dr One', $7, $8)`,
          [TENANT, l, r, qty, ACCOUNT, DOCTOR, "0".repeat(64), at],
        );
      }
      await tx.query(
        `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on,
                                        erp_ledger_account_code, state, submitted_at, approved_at, approved_by,
                                        erp_account_id, erp_contact_id, hcp_name)
         VALUES ($1, $2, 'meals', 100.00, 'EUR', '2026-11-07', '6000', 'approved', now(), now(), $3, $4, $5, 'Dr One')`,
        [TENANT, r, m, ACCOUNT, DOCTOR],
      );
      return { rep: r, manager: m, marketer: k, outsider: o };
    });
    // Back on in a transaction of their own: a deferred reference on `crm.call_plan` leaves trigger
    // events pending in the seeding one, and a table with pending events cannot be altered.
    await withTenantContext(fx, TENANT, async (tx) => {
      for (const t of ["call_plan", "call_plan_target", "call_plan_product", "sample_lot", "sample_transaction", "expense_claim"]) {
        await tx.query(`ALTER TABLE crm.${t} ENABLE TRIGGER USER`);
      }
    });
  });

  afterAll(async () => {
    await cleanup();
    await api.close();
    fx.release();
    await p.end();
  });

  const fileBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    erpAccountId: ACCOUNT,
    erpContactId: DOCTOR,
    hcpName: "Dr One",
    erpItemId: ITEM,
    requestType: "congress_sponsorship",
    plannedOn: "2026-11-15",
    estimatedCost: "2000.00",
    currency: "USD",
    justification: "the regional cardiology congress, registration and two nights",
    ...over,
  });

  it("refuses a report before a reporting currency is chosen, and lets only an administrator configure", async () => {
    const early = await call("GET", "/v1/reports/acquisition?from=2026-10-01&to=2026-12-31", { sub: REP });
    expect(early.status).toBe(409);
    expect(early.body.detail).toMatch(/reporting currency/);

    const policy = {
      reportingCurrency: "USD",
      requireManagerApproval: true,
      requireMarketingApproval: true,
      marketingApprovalThreshold: "1000.00",
      requireBudget: false,
      hcpAnnualCap: "2500.00",
      reason: WHY,
    };
    expect((await call("PUT", "/v1/admin/marketing/policy", { sub: REP, body: policy })).status).toBe(403);
    const set = await call("PUT", "/v1/admin/marketing/policy", { body: policy });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ reportingCurrency: "USD", hcpAnnualCap: "2500.00", configured: true });

    expect((await call("PUT", `/v1/admin/marketing/approvers/${ids.marketer}`, { body: { active: true, reason: WHY } })).status).toBe(204);
    expect(
      (
        await call("PUT", "/v1/admin/marketing/fx-rates", {
          body: { fromCurrency: "EUR", toCurrency: "USD", validFrom: "2026-01-01", rate: "1.1", reason: WHY },
        })
      ).status,
    ).toBe(204);
    // A rep is not a budget manager; the marketing approver is.
    const budgetBody = {
      erpItemId: ITEM,
      periodStart: "2026-01-01",
      periodEnd: "2026-12-31",
      amount: "3000.00",
      currency: "USD",
      reason: "the product's marketing budget for the year",
    };
    expect((await call("POST", "/v1/admin/marketing/budgets", { sub: REP, body: budgetBody })).status).toBe(403);
    expect((await call("POST", "/v1/admin/marketing/budgets", { sub: MARKETER, body: budgetBody })).status).toBe(201);

    // The change is attributed (0061): the configuration log names who and why.
    const logged = await sql<{ n: string }>(
      "SELECT count(*)::text AS n FROM crm.config_change WHERE table_name IN ('marketing_policy', 'marketing_approver', 'marketing_fx_rate', 'marketing_budget')",
    );
    expect(Number(logged[0]!.n)).toBeGreaterThanOrEqual(4);
  });

  let requestA = "";
  let requestC = "";

  it("files a request, refuses self-approval and the wrong approvers, and approves in order", async () => {
    const filed = await call("POST", "/v1/marketing/requests", { sub: REP, body: fileBody() });
    expect(filed.status).toBe(201);
    requestA = filed.body.id;
    // 2000.00 is above the 1000.00 threshold, so both steps; the manager's first.
    expect(filed.body).toMatchObject({ state: "submitted", requiredSteps: ["manager", "marketing"], pendingStep: "manager" });
    expect(filed.body.tovCategory).toBe("event_registration");

    // The manager is told; the approver is not yet.
    const told = await sql<{ recipient_rep_profile_id: string }>(
      "SELECT recipient_rep_profile_id FROM crm.notification WHERE kind = 'marketing_request_awaiting_decision'",
    );
    expect(told.map((t) => t.recipient_rep_profile_id)).toEqual([ids.manager]);

    const self = await call("POST", `/v1/marketing/requests/${requestA}/approve`, { sub: REP, body: {} });
    expect(self.status).toBe(403);
    expect(self.body.detail).toMatch(/rep who filed it/);
    expect((await call("POST", `/v1/marketing/requests/${requestA}/approve`, { sub: OUTSIDER, body: {} })).status).toBe(403);
    const early = await call("POST", `/v1/marketing/requests/${requestA}/approve`, { sub: MARKETER, body: {} });
    expect(early.status).toBe(403);
    expect(early.body.detail).toMatch(/requester's manager/);

    const queue = await call("GET", "/v1/marketing/queue", { sub: MANAGER });
    expect(queue.body.data.map((r: { id: string }) => r.id)).toEqual([requestA]);

    const mgr = await call("POST", `/v1/marketing/requests/${requestA}/approve`, { sub: MANAGER, body: { note: "worth it" } });
    expect(mgr.status).toBe(200);
    expect(mgr.body).toMatchObject({ state: "submitted", pendingStep: "marketing", manager: { by: ids.manager, note: "worth it" } });
    const again = await call("POST", `/v1/marketing/requests/${requestA}/approve`, { sub: MANAGER, body: {} });
    expect(again.status).toBe(403);

    const mkt = await call("POST", `/v1/marketing/requests/${requestA}/approve`, { sub: MARKETER, body: {} });
    expect(mkt.status).toBe(200);
    expect(mkt.body).toMatchObject({ state: "approved", pendingStep: null, marketing: { by: ids.marketer } });

    const decided = await sql<{ recipient_rep_profile_id: string; severity: string }>(
      "SELECT recipient_rep_profile_id, severity FROM crm.notification WHERE kind = 'marketing_request_decided'",
    );
    expect(decided).toEqual([{ recipient_rep_profile_id: ids.rep, severity: "info" }]);

    // The database holds four eyes whatever writes it, not only the route.
    await expect(
      sql("UPDATE crm.marketing_request SET state = 'submitted' WHERE id = $1", [requestA]),
    ).rejects.toThrow(/marketing-request-transition/);
  });

  it("never lets one person sign both steps", async () => {
    // The manager becomes a marketing approver too; on a request they approved as manager, the
    // marketing step is still not theirs to sign.
    expect((await call("PUT", `/v1/admin/marketing/approvers/${ids.manager}`, { body: { active: true, reason: WHY } })).status).toBe(204);
    const filed = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_2, hcpName: "Dr Two", erpItemId: ITEM_UNCOSTED, estimatedCost: "1200.00", plannedOn: "2026-12-01", requestType: "cme_meeting" }),
    });
    expect(filed.status).toBe(201);
    expect((await call("POST", `/v1/marketing/requests/${filed.body.id}/approve`, { sub: MANAGER, body: {} })).status).toBe(200);
    const twice = await call("POST", `/v1/marketing/requests/${filed.body.id}/approve`, { sub: MANAGER, body: {} });
    expect(twice.status).toBe(403);
    expect(twice.body.detail).toMatch(/one signature twice/);
    // Not in their queue either.
    expect((await call("GET", "/v1/marketing/queue", { sub: MANAGER })).body.data).toEqual([]);
    // And the database refuses it whatever writes it.
    await expect(
      sql("UPDATE crm.marketing_request SET marketing_decided_by = manager_decided_by, marketing_decided_at = now() WHERE id = $1", [
        filed.body.id,
      ]),
    ).rejects.toThrow(/four_eyes_marketing/);
    expect((await call("POST", `/v1/marketing/requests/${filed.body.id}/cancel`, { sub: REP, body: { reason: "not needed after all" } })).status).toBe(200);
    expect((await call("PUT", `/v1/admin/marketing/approvers/${ids.manager}`, { body: { active: false, reason: WHY } })).status).toBe(204);
  });

  it("refuses a request the budget cannot hold, naming what is left", async () => {
    // Budget 3000.00 USD; request A commits 2000.00; 1500 EUR at 1.1 is 1650.00 → 3650.00 > 3000.00.
    const over = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ estimatedCost: "1500.00", currency: "EUR", plannedOn: "2026-11-20", requestType: "speaker_programme" }),
    });
    expect(over.status).toBe(409);
    expect(over.body.detail).toBe(
      "marketing budget exceeded: the product budget has 1000.00 USD left of 3000.00 and this asks for 1650.00",
    );
    expect(await sql("SELECT 1 FROM crm.marketing_request WHERE estimated_cost = 1500.00")).toHaveLength(0);

    const budgets = await call("GET", "/v1/marketing/budgets", { sub: MARKETER });
    expect(budgets.body.data[0]).toMatchObject({ amount: "3000.00", committed: "2000.00", remaining: "1000.00" });
    expect((await call("GET", "/v1/marketing/budgets", { sub: REP })).status).toBe(403);
  });

  it("refuses a request above the doctor's annual cap", async () => {
    // Cap 2500.00 USD. The doctor has request A (2000.00) and the expense claim (100 EUR = 110.00):
    // 2110.00. Another 500.00 (under the threshold, so manager-only) makes 2610.00 > 2500.00.
    const capped = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpItemId: ITEM_UNCOSTED, estimatedCost: "500.00", plannedOn: "2026-11-25", requestType: "materials" }),
    });
    expect(capped.status).toBe(409);
    expect(capped.body.detail).toMatch(/2610\.00 USD, above the company's annual cap of 2500\.00/);

    const fits = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpItemId: ITEM_UNCOSTED, estimatedCost: "300.00", plannedOn: "2026-11-25", requestType: "materials" }),
    });
    expect(fits.status).toBe(201);
    expect(fits.body.requiredSteps).toEqual(["manager"]);
    requestC = fits.body.id;
  });

  it("refuses with a reason, and records the actual cost of an approved request", async () => {
    const short = await call("POST", `/v1/marketing/requests/${requestC}/refuse`, { sub: MANAGER, body: { reason: "no" } });
    expect(short.status).toBe(422);
    const refused = await call("POST", `/v1/marketing/requests/${requestC}/refuse`, {
      sub: MANAGER,
      body: { reason: "materials come from the brand team this quarter" },
    });
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ state: "refused", refusal: { by: ids.manager, step: "manager" } });
    const tooLate = await call("POST", `/v1/marketing/requests/${requestC}/actual`, {
      sub: REP,
      body: { actualCost: "10.00", currency: "USD", actualOn: "2026-11-25" },
    });
    expect(tooLate.status).toBe(409);

    expect((await call("POST", `/v1/marketing/requests/${requestA}/actual`, { sub: OUTSIDER, body: { actualCost: "1.00", currency: "USD", actualOn: "2026-11-16" } })).status).toBe(404);
    const future = await call("POST", `/v1/marketing/requests/${requestA}/actual`, {
      sub: REP,
      body: { actualCost: "1800.00", currency: "USD", actualOn: "2099-01-01" },
    });
    expect(future.status).toBe(422);
    const done = await call("POST", `/v1/marketing/requests/${requestA}/actual`, {
      sub: REP,
      body: { actualCost: "1800.00", currency: "USD", actualOn: "2026-11-16", reference: "INV-2026-114" },
    });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ state: "completed", actual: { cost: "1800.00", currency: "USD", on: "2026-11-16" } });

    const mine = await call("GET", "/v1/marketing/requests", { sub: REP });
    expect(mine.body.data.map((r: { state: string }) => r.state).sort()).toEqual(["cancelled", "completed", "refused"]);
  });

  it("records adoption stages with history, and refuses what does not belong", async () => {
    const stages = await call("GET", "/v1/marketing/stages", { sub: REP });
    expect(stages.body.custom).toBe(false);
    expect(stages.body.stages.map((s: { code: string }) => s.code)).toEqual(["not_aware", "aware", "trial", "occasional", "regular", "lost"]);
    expect(stages.body.stages.filter((s: { converted: boolean }) => s.converted).map((s: { code: string }) => s.code)).toEqual(["regular"]);

    const set = (sub: string, contact: string, code: string, on: string): Promise<{ status: number; body: any }> =>
      call("POST", `/v1/hcps/${contact}/stages`, {
        sub,
        body: { erpAccountId: ACCOUNT, hcpName: "Dr One", erpItemId: ITEM, stageCode: code, effectiveOn: on, reason: "seen at the visit" },
      });
    expect((await set(REP, DOCTOR, "aware", "2026-10-01")).status).toBe(201);
    expect((await set(REP, DOCTOR, "trial", "2026-10-20")).status).toBe(201);
    const regular = await set(REP, DOCTOR, "regular", "2026-11-10");
    expect(regular.status).toBe(201);
    expect(regular.body).toMatchObject({ converted: true, stageCode: "regular" });
    // A doctor first seen already prescribing: converted, but with no start to measure from.
    expect((await set(REP, DOCTOR_3, "regular", "2026-11-12")).status).toBe(201);

    expect((await set(REP, DOCTOR, "loyal", "2026-11-11")).status).toBe(422);
    expect((await set(REP, DOCTOR, "lost", "2099-01-01")).status).toBe(422);
    expect((await set(OUTSIDER, DOCTOR, "lost", "2026-11-11")).status).toBe(403);

    const page = await call("GET", `/v1/hcps/${DOCTOR}`, { sub: MANAGER });
    expect(page.status).toBe(200);
    expect(page.body.history.map((e: { stageCode: string }) => e.stageCode)).toEqual(["aware", "trial", "regular"]);
    expect(page.body.current).toHaveLength(1);
    expect(page.body.current[0]).toMatchObject({ stageCode: "regular", erpItemId: ITEM });
    expect(page.body.requests.map((r: { id: string }) => r.id).sort()).toEqual([requestA, requestC].sort());

    const outsiderView = await call("GET", `/v1/hcps/${DOCTOR}`, { sub: OUTSIDER });
    expect(outsiderView.body.history).toEqual([]);
    expect(outsiderView.body.requests).toEqual([]);

    // An event is a record: it is not edited.
    await expect(sql("UPDATE crm.hcp_adoption_event SET reason = 'changed later'")).rejects.toThrow();
  });

  it("totals what the doctor cost, by source, in the reporting currency", async () => {
    const card = await call("GET", `/v1/hcps/${DOCTOR}/cost?from=2026-01-01&to=2026-12-31`, { sub: REP });
    expect(card.status).toBe(200);
    // Samples: 4 × 2.50 = 10.00 (product B has no standard cost: one uncosted line of 2).
    // Expenses: 100 EUR × 1.1 = 110.00. Marketing: request A's actual, 1800.00 (the refused one
    // counts nothing). Total 1920.00.
    expect(card.body.totals).toEqual({ samples: "10.00", expenses: "110.00", marketing: "1800.00", total: "1920.00" });
    expect(card.body.uncosted).toEqual({ lines: 1, quantity: 2 });
    expect(card.body.unconverted).toEqual([]);
    expect(card.body.committed).toMatchObject({ requests: 0, estimate: "0.00" });
    expect(card.body.currency).toBe("USD");

    // The outsider supervises nobody who spent anything on this doctor.
    const theirs = await call("GET", `/v1/hcps/${DOCTOR}/cost?from=2026-01-01&to=2026-12-31`, { sub: OUTSIDER });
    expect(theirs.body.totals.total).toBe("0.00");
    expect((await call("GET", `/v1/hcps/${DOCTOR}/cost?scope=tenant`, { sub: REP })).status).toBe(403);
  });

  it("reports targeted, converted, spend and acquisition cost, checked by hand", async () => {
    const r = await call("GET", "/v1/reports/acquisition?from=2026-10-01&to=2026-12-31", { sub: MANAGER });
    expect(r.status).toBe(200);
    // Targeted pairs: (Dr One, A) and (Dr Two, A) — two doctors, one product. Converted: Dr One
    // (regular on 11-10, in the period). Rate 1/2. Product spend on targeted pairs: samples of A
    // 10.00 + request A 1800.00 = 1810.00; product B's uncosted sample is no targeted pair's.
    // Other spend: the expense claim naming Dr One, 110.00. CAC = 1810.00 / 1; with other
    // spend 1920.00. Days to conversion: aware on 10-01 to regular on 11-10 = 40.
    expect(r.body.totals).toMatchObject({
      targetedPairs: 2,
      targetedDoctors: 2,
      convertedPairs: 1,
      convertedDoctors: 1,
      conversionRate: "0.5000",
      productSpend: "1810.00",
      otherSpend: "110.00",
      totalSpend: "1920.00",
      cac: "1810.00",
      cacTotal: "1920.00",
      avgDaysToConversion: "40.0",
      conversionsWithoutStart: 0,
    });
    // Dr Three converted with no plan naming them: reported beside the figures, not in them.
    expect(r.body.convertedNotTargeted).toBe(1);
    expect(r.body.byRep).toHaveLength(1);
    expect(r.body.byRep[0]).toMatchObject({ key: ids.rep, label: "Marketing Rep", productSpend: "1810.00", cac: "1810.00" });
    expect(r.body.byTerritory[0]).toMatchObject({ label: "MKT-P1", targetedPairs: 2, convertedPairs: 1 });
    expect(r.body.byProduct[0]).toMatchObject({ key: ITEM, label: "Product A", productSpend: "1810.00", otherSpend: null, cacTotal: null });
    expect(r.body.definitions.cac).toMatch(/Product spend ÷ converted pairs/);

    const csv = await call("GET", "/v1/reports/acquisition?from=2026-10-01&to=2026-12-31&format=csv", { sub: MANAGER });
    expect(csv.body.filename).toBe("acquisition-2026-10-01-2026-12-31.csv");
    const lines = (csv.body.csv as string).trim().split("\n");
    expect(lines[0]).toMatch(/^section,key,label,targeted_pairs/);
    expect(lines[1]).toBe("total,total,Total,2,2,1,1,0.5000,1810.00,110.00,1920.00,1810.00,1920.00,40.0,0");

    expect((await call("GET", "/v1/reports/acquisition?from=2026-10-01&to=2026-12-31&scope=tenant", { sub: REP })).status).toBe(403);
    const wide = await call("GET", "/v1/reports/acquisition?from=2026-10-01&to=2026-12-31&scope=tenant", { sub: MARKETER });
    expect(wide.body.totals.productSpend).toBe("1810.00");
  });

  // ---- docs/ADR-0019 -----------------------------------------------------------------------------

  it("costs a sample at the cost recorded when it was handed over, and names what is at today's cost", async () => {
    // Only the cost snapshot's trigger on: custody rules are 0017's subject. Product A costs 2.50
    // when this sample of 2 is handed over; then the ERP's cost moves to 3.00.
    await withTenantContext(fx, TENANT, async (tx) => {
      await tx.query("ALTER TABLE crm.sample_transaction DISABLE TRIGGER USER");
      await tx.query("ALTER TABLE crm.sample_transaction ENABLE TRIGGER sample_transaction_cost_snapshot");
      const lot = (await tx.query<{ id: string }>("SELECT id FROM crm.sample_lot WHERE lot_number = 'MKT-L1'")).rows[0]!.id;
      await tx.query(
        `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, erp_account_id,
                                            erp_contact_id, recipient_name, signature_sha256, occurred_at, unit_cost, unit_cost_currency)
         VALUES ('00000000-0000-4000-8000-000000000019', $1, $2, $3, 'disbursement', 2, $4, $5, 'Dr One', $6, '2026-11-08T10:00:00Z', 99, 'XXX')`,
        [TENANT, lot, ids.rep, ACCOUNT, DOCTOR, "0".repeat(64)],
      );
    });
    await withTenantContext(fx, TENANT, (tx) => tx.query("ALTER TABLE crm.sample_transaction ENABLE TRIGGER USER"));
    // The caller's 99 XXX is replaced by what the mirror said: 2.50 USD.
    expect(await sql("SELECT unit_cost::text, unit_cost_currency FROM crm.sample_transaction WHERE id = '00000000-0000-4000-8000-000000000019'"))
      .toEqual([{ unit_cost: "2.5000", unit_cost_currency: "USD" }]);
    await sql("UPDATE crm.product_snapshot SET standard_cost = 3.0000 WHERE erp_item_id = $1", [ITEM]);

    const card = await call("GET", `/v1/hcps/${DOCTOR}/cost?from=2026-01-01&to=2026-12-31`, { sub: REP });
    expect(card.status).toBe(200);
    // The fixture's sample of 4 has no recorded cost (written before 0190 in effect): 4 × 3.00 =
    // 12.00, today's cost, and named. The new sample keeps 2 × 2.50 = 5.00. Samples 17.00.
    expect(card.body.totals.samples).toBe("17.00");
    expect(card.body.costedAtCurrentCost).toEqual({ lines: 1, amount: "12.00" });
    const bases = card.body.lines
      .filter((l: { source: string; costBasis: string | null }) => l.source === "sample" && l.costBasis !== null)
      .map((l: { amount: string; costBasis: string }) => `${l.amount}:${l.costBasis}`)
      .sort();
    expect(bases).toEqual(["12.00:current", "5.00:at_disbursement"]);

    const report = await call("GET", "/v1/reports/acquisition?from=2026-10-01&to=2026-12-31", { sub: MANAGER });
    expect(report.body.costedAtCurrentCost).toEqual({ lines: 1, amount: "12.00" });
    expect(report.body.totals.productSpend).toBe("1817.00");

    // A non-disbursement keeps no cost whatever the caller sends.
    await withTenantContext(fx, TENANT, async (tx) => {
      await tx.query("ALTER TABLE crm.sample_transaction DISABLE TRIGGER USER");
      await tx.query("ALTER TABLE crm.sample_transaction ENABLE TRIGGER sample_transaction_cost_snapshot");
      const lot = (await tx.query<{ id: string }>("SELECT id FROM crm.sample_lot WHERE lot_number = 'MKT-L1'")).rows[0]!.id;
      await tx.query(
        `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at, unit_cost, unit_cost_currency)
         VALUES ('00000000-0000-4000-8000-000000000020', $1, $2, $3, 'adjustment_in', 1, 'count', now(), 5, 'USD')`,
        [TENANT, lot, ids.rep],
      );
    });
    await withTenantContext(fx, TENANT, (tx) => tx.query("ALTER TABLE crm.sample_transaction ENABLE TRIGGER USER"));
    expect(await sql("SELECT unit_cost FROM crm.sample_transaction WHERE id = '00000000-0000-4000-8000-000000000020'")).toEqual([{ unit_cost: null }]);
  });

  it("judges the threshold at the planned date's ERP rate, or the latest for a date in the future, and says so", async () => {
    // Before the mirror holds a rate, an AED request cannot even be filed here: the doctor's cap
    // is kept in USD and an amount it cannot add up is refused (0146).
    const blind = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_2, hcpName: "Dr Two", erpItemId: ITEM_UNCOSTED, estimatedCost: "3000.00", currency: "AED", plannedOn: "2026-11-20", requestType: "materials" }),
    });
    expect(blind.status).toBe(409);
    expect(blind.body.detail).toMatch(/no exchange rate from AED/);

    // The ERP's rates arrive through the mirror: AED→USD 0.2700 from 2026-11-01 and 0.2723 from
    // 2026-12-01; EUR→USD 1.0800 from 2026-11-01, beside the company's own 1.1 from 2026-01-01.
    await sql(
      `INSERT INTO crm.currency_snapshot (tenant_id, erp_currency_id, code) VALUES ($1, 'cur_aed', 'AED'), ($1, 'cur_usd', 'USD'), ($1, 'cur_eur', 'EUR')`,
      [TENANT],
    );
    await sql(
      `INSERT INTO crm.exchange_rate_snapshot (tenant_id, erp_exchange_rate_id, from_currency_id, to_currency_id, rate_type, rate_date, rate, source)
       VALUES ($1, 'fx_1', 'cur_aed', 'cur_usd', 'spot', '2026-11-01', 0.27, 'central_bank'),
              ($1, 'fx_2', 'cur_aed', 'cur_usd', 'spot', '2026-12-01', 0.2723, 'central_bank'),
              ($1, 'fx_3', 'cur_eur', 'cur_usd', 'spot', '2026-11-01', 1.08, 'ecb')`,
      [TENANT],
    );

    // Planned 2026-11-20: the nearest earlier ERP rate, of 11-01. 3000 × 0.27 = 810.00 < 1000.00,
    // so the manager alone — today's rate (0.2723) would have said 816.90, the same answer here,
    // but from the wrong day.
    const past = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_2, hcpName: "Dr Two", erpItemId: ITEM_UNCOSTED, estimatedCost: "3000.00", currency: "AED", plannedOn: "2026-11-20", requestType: "materials" }),
    });
    expect(past.status).toBe(201);
    expect(past.body.requiredSteps).toEqual(["manager"]);
    expect(past.body.threshold).toEqual({
      estimate: "810.00", rate: "0.2700000000", rateOn: "2026-11-01", source: "erp", plannedInFuture: false, nearestEarlier: true, basis: null,
    });

    // Planned in the future: the latest rate there is, of 12-01, and the request says so.
    const ahead = new Date(Date.now() + 200 * 86_400_000).toISOString().slice(0, 10);
    const future = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_2, hcpName: "Dr Two", erpItemId: ITEM_UNCOSTED, estimatedCost: "3700.00", currency: "AED", plannedOn: ahead, requestType: "materials" }),
    });
    expect(future.status).toBe(201);
    // 3700 × 0.2723 = 1007.51 ≥ 1000.00: marketing signs too.
    expect(future.body.requiredSteps).toEqual(["manager", "marketing"]);
    expect(future.body.threshold).toMatchObject({ estimate: "1007.51", rateOn: "2026-12-01", source: "erp", plannedInFuture: true, nearestEarlier: true });

    // The stamp is frozen with the request.
    await expect(sql("UPDATE crm.marketing_request SET threshold_rate = 1 WHERE id = $1", [future.body.id])).rejects.toThrow(/marketing-request-frozen/);

    // The ERP's EUR rate, newer than the company's, now converts the 100 EUR claim of 11-07: 108.00.
    const card = await call("GET", `/v1/hcps/${DOCTOR}/cost?from=2026-01-01&to=2026-12-31`, { sub: REP });
    expect(card.body.totals.expenses).toBe("108.00");
    // Before 11-01 the company's own rate is the only one: an amount dated 2026-10-15 is at 1.1.
    expect(await sql("SELECT rate::text, source, rate_on::text FROM crm.fx_quote('EUR', 'USD', '2026-10-15')"))
      .toEqual([{ rate: "1.1000000000", source: "company", rate_on: "2026-01-01" }]);
    expect(await sql("SELECT round(rate, 6)::text AS rate, source FROM crm.fx_quote('USD', 'AED', '2026-12-05')"))
      .toEqual([{ rate: "3.672420", source: "erp" }]);
    expect(await sql("SELECT * FROM crm.fx_quote('JPY', 'USD', '2026-12-05')")).toEqual([]);
  });

  it("keeps each budget in its own currency and totals them converted into the reporting currency", async () => {
    const eur = await call("POST", "/v1/admin/marketing/budgets", {
      sub: MARKETER,
      body: { erpItemId: ITEM_UNCOSTED, periodStart: "2026-10-01", periodEnd: "2026-12-31", amount: "1000.00", currency: "EUR", reason: "product B in the last quarter" },
    });
    expect(eur.status).toBe(201);
    const list = await call("GET", "/v1/marketing/budgets", { sub: MARKETER });
    expect(list.status).toBe(200);
    const b = list.body.data.find((x: { id: string }) => x.id === eur.body.id);
    // Kept in EUR. The AED request under it has no direct rate into EUR, so it converts through USD
    // (0231, docs/ADR-0023): AED→USD 0.27 and EUR→USD 1.08 both quoted on 11-01, so 0.25 a dirham,
    // and the 3000 AED request of 11-20 commits 750.00 EUR. Shown in USD at the rate for the
    // period's end or today if earlier — the ERP's 1.08 of 11-01: 1000.00 × 1.08 = 1080.00.
    expect(b).toMatchObject({ amount: "1000.00", currency: "EUR", committed: "750.00", unconvertible: [] });
    expect(b.reporting).toMatchObject({ currency: "USD", rate: "1.0800000000", rateOn: "2026-11-01", source: "erp", amount: "1080.00", committed: "810.00", remaining: "270.00" });
    const usd = list.body.data.find((x: { currency: string }) => x.currency === "USD");
    expect(usd.reporting).toMatchObject({ source: "same", amount: "3000.00", committed: "1800.00", remaining: "1200.00" });
    // 3000.00 + 1080.00 = 4080.00; committed 1800.00 + 810.00 = 2610.00; left 1470.00.
    expect(list.body.totals).toEqual({ currency: "USD", amount: "4080.00", committed: "2610.00", remaining: "1470.00", budgets: 2, unconverted: [] });

    // A budget no rate converts is left out of the totals, by name.
    const sek = await call("POST", "/v1/admin/marketing/budgets", {
      sub: MARKETER,
      body: { erpItemId: ITEM_UNCOSTED, territoryId: null, periodStart: "2027-01-01", periodEnd: "2027-03-31", amount: "500.00", currency: "SEK", reason: "a budget in a currency nobody rates" },
    });
    expect(sek.status).toBe(201);
    const after = await call("GET", "/v1/marketing/budgets", { sub: MARKETER });
    expect(after.body.totals.unconverted).toEqual([{ currency: "SEK", amount: "500.00", budgets: 1 }]);
    expect(after.body.totals.amount).toBe("4080.00");
  });

  it("converts a pair with no direct rate through a third currency on one date, and records both legs (docs/ADR-0023)", async () => {
    await sql(
      `INSERT INTO crm.currency_snapshot (tenant_id, erp_currency_id, code) VALUES ($1, 'cur_gbp', 'GBP'), ($1, 'cur_sar', 'SAR'), ($1, 'cur_kwd', 'KWD')`,
      [TENANT],
    );
    await sql(
      `INSERT INTO crm.exchange_rate_snapshot (tenant_id, erp_exchange_rate_id, from_currency_id, to_currency_id, rate_type, rate_date, rate, source)
       VALUES ($1, 'fx_t1', 'cur_gbp', 'cur_usd', 'spot', '2026-12-01', 1.25, 'central_bank'),
              ($1, 'fx_t2', 'cur_gbp', 'cur_eur', 'spot', '2026-12-01', 1.15, 'central_bank'),
              ($1, 'fx_t3', 'cur_sar', 'cur_usd', 'spot', '2026-12-01', 0.2667, 'central_bank'),
              ($1, 'fx_t4', 'cur_sar', 'cur_eur', 'spot', '2026-12-01', 0.245, 'central_bank'),
              ($1, 'fx_t5', 'cur_kwd', 'cur_eur', 'spot', '2026-11-01', 3.0, 'central_bank')`,
      [TENANT],
    );

    // AED→EUR asked on 12-05: AED→USD has 12-01 (0.2723) and 11-01 (0.27), EUR→USD only 11-01
    // (1.08) and the company's 01-01. The latest date BOTH legs were quoted is 11-01, so
    // 0.27 / 1.08 = 0.25 — never 0.2723 / 1.08, which combines two days' rates.
    const [aedEur] = await sql("SELECT rate::text, source, rate_on::text, via, legs FROM crm.fx_quote('AED', 'EUR', '2026-12-05')");
    expect(aedEur).toMatchObject({ rate: "0.2500000000", source: "triangulated", rate_on: "2026-11-01", via: "USD" });
    expect(aedEur!.legs).toMatchObject([
      { from: "AED", to: "USD", rate: "0.2700000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
      { from: "USD", to: "EUR", inverse: true, source: "erp", rateOn: "2026-11-01" },
    ]);

    // GBP→SAR has two paths on 12-01. With no functional currency, USD comes first:
    // 1.25 / 0.2667, at numeric precision, rounded to ten places.
    expect(await sql("SELECT rate::text, via FROM crm.fx_quote('GBP', 'SAR', '2026-12-05')")).toEqual([
      { rate: "4.6869141357", via: "USD" },
    ]);
    // The company names EUR as its functional currency: EUR is tried first. 1.15 / 0.245.
    const policy = {
      reportingCurrency: "USD",
      requireManagerApproval: true,
      requireMarketingApproval: true,
      marketingApprovalThreshold: "1000.00",
      requireBudget: false,
      hcpAnnualCap: "2500.00",
      reason: WHY,
    };
    const eur = await call("PUT", "/v1/admin/marketing/policy", { body: { ...policy, functionalCurrency: "EUR" } });
    expect(eur.status).toBe(200);
    expect(eur.body).toMatchObject({ functionalCurrency: "EUR" });
    expect(await sql("SELECT rate::text, via FROM crm.fx_quote('GBP', 'SAR', '2026-12-05')")).toEqual([
      { rate: "4.6938775510", via: "EUR" },
    ]);
    // Omitting it leaves it; null removes it.
    expect((await call("PUT", "/v1/admin/marketing/policy", { body: policy })).body).toMatchObject({ functionalCurrency: "EUR" });
    expect((await call("PUT", "/v1/admin/marketing/policy", { body: { ...policy, functionalCurrency: null } })).body)
      .toMatchObject({ functionalCurrency: null });

    // A pair with no path at all stays unconverted: nothing rates the yen.
    expect(await sql("SELECT * FROM crm.fx_quote('JPY', 'SAR', '2026-12-05')")).toEqual([]);

    // A request in KWD, whose threshold is judged in USD: no KWD→USD rate, so through EUR on 11-01,
    // 3.0 × 1.08 = 3.24. 50 KWD = 162.00 USD, and the stamp carries both legs, frozen.
    const kwd = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_2, hcpName: "Dr Two", erpItemId: ITEM_UNCOSTED, estimatedCost: "50.00", currency: "KWD", plannedOn: "2026-11-20", requestType: "materials" }),
    });
    expect(kwd.status).toBe(201);
    expect(kwd.body.threshold).toMatchObject({ estimate: "162.00", rate: "3.2400000000", rateOn: "2026-11-01", source: "triangulated" });
    expect(kwd.body.threshold.basis).toMatchObject([
      { from: "KWD", to: "EUR", rate: "3.0000000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
      { from: "EUR", to: "USD", rate: "1.0800000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
    ]);
    await expect(sql("UPDATE crm.marketing_request SET threshold_rate_basis = NULL WHERE id = $1", [kwd.body.id])).rejects.toThrow(/marketing-request-frozen/);
  });

  it("converts through two intermediate currencies when one is not enough, and every total names how (docs/ADR-0026)", async () => {
    // OMR is rated only into QAR, and QAR only into EUR. The company keeps QAR as its functional
    // currency, so the candidates for OMR→USD are QAR and EUR: neither alone reaches USD from OMR,
    // both in turn do, all three legs quoted on 11-01: 9.5 × 0.25 × 1.08 = 2.565.
    await sql("INSERT INTO crm.currency_snapshot (tenant_id, erp_currency_id, code) VALUES ($1, 'cur_omr', 'OMR'), ($1, 'cur_qar', 'QAR')", [TENANT]);
    await sql(
      `INSERT INTO crm.exchange_rate_snapshot (tenant_id, erp_exchange_rate_id, from_currency_id, to_currency_id, rate_type, rate_date, rate, source)
       VALUES ($1, 'fx_h1', 'cur_omr', 'cur_qar', 'spot', '2026-11-01', 9.5, 'central_bank'),
              ($1, 'fx_h2', 'cur_qar', 'cur_eur', 'spot', '2026-11-01', 0.25, 'central_bank')`,
      [TENANT],
    );
    expect(await sql("SELECT * FROM crm.fx_quote('OMR', 'USD', '2026-11-20')")).toEqual([]);
    const policy = {
      reportingCurrency: "USD",
      requireManagerApproval: true,
      requireMarketingApproval: true,
      marketingApprovalThreshold: "1000.00",
      requireBudget: false,
      hcpAnnualCap: "2500.00",
      reason: WHY,
    };
    expect((await call("PUT", "/v1/admin/marketing/policy", { body: { ...policy, functionalCurrency: "QAR" } })).status).toBe(200);

    const [omr] = await sql<{ rate: string; source: string; rate_on: string; via: string; legs: unknown[] }>(
      "SELECT rate::text, source, rate_on::text, via, legs FROM crm.fx_quote('OMR', 'USD', '2026-11-20')",
    );
    expect(omr).toMatchObject({ rate: "2.5650000000", source: "triangulated", rate_on: "2026-11-01", via: "QAR,EUR" });
    expect(omr!.legs).toMatchObject([
      { from: "OMR", to: "QAR", rate: "9.5000000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
      { from: "QAR", to: "EUR", rate: "0.2500000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
      { from: "EUR", to: "USD", rate: "1.0800000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
    ]);
    // One intermediate is still preferred where it reaches: OMR→EUR goes through QAR alone.
    expect(await sql("SELECT rate::text, via FROM crm.fx_quote('OMR', 'EUR', '2026-11-20')")).toEqual([{ rate: "2.3750000000", via: "QAR" }]);
    // And a two-hop rate is reversible, through the same currencies the other way.
    expect(await sql("SELECT via FROM crm.fx_quote('USD', 'OMR', '2026-11-20')")).toEqual([{ via: "EUR,QAR" }]);

    // A request in OMR: the threshold stamp carries all three legs, and the check accepts them.
    const filed = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_2, hcpName: "Dr Two", estimatedCost: "100.00", currency: "OMR", plannedOn: "2026-11-20", requestType: "materials" }),
    });
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);
    expect(filed.body.threshold).toMatchObject({ estimate: "256.50", rate: "2.5650000000", source: "triangulated" });
    expect(filed.body.threshold.basis).toHaveLength(3);
    const id = filed.body.id as string;

    // Where it leaves Dr Two against the cap, with the basis of every conversion in the total.
    const cap = await call("GET", `/v1/marketing/requests/${id}/cap`, { sub: REP });
    expect(cap.status, JSON.stringify(cap.body)).toBe(200);
    expect(cap.body.standing).toMatchObject({ year: 2026, cap: "2500.00", currency: "USD", over: false, unconvertible: [], includesThisRequest: true });
    expect(cap.body.standing.triangulated).toMatchObject({ lines: 2, converted: "418.50" });
    expect(cap.body.standing.triangulated.conversions).toEqual([
      expect.objectContaining({ currency: "KWD", via: "EUR", rate: "3.2400000000", amount: "50.00", converted: "162.00", lines: 1 }),
      expect.objectContaining({ currency: "OMR", via: "QAR,EUR", rate: "2.5650000000", amount: "100.00", converted: "256.50", lines: 1 }),
    ]);
    expect(cap.body.standing.triangulated.conversions[1].legs).toHaveLength(3);
    // The breakdown is for those who may see the request: nobody else learns of it.
    expect((await call("GET", `/v1/marketing/requests/${id}/cap`, { sub: OUTSIDER })).status).toBe(404);
    expect((await call("GET", `/v1/marketing/requests/01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9e01/cap`, { sub: REP })).status).toBe(404);

    // Approved and not yet spent: the cost card's pending estimate names its triangulated part.
    expect((await call("POST", `/v1/marketing/requests/${id}/approve`, { sub: MANAGER, body: {} })).status).toBe(200);
    const pending = await call("GET", `/v1/hcps/${DOCTOR_2}/cost?from=2026-01-01&to=2026-12-31`, { sub: REP });
    expect(pending.body.committed).toMatchObject({ requests: 1, estimate: "256.50" });
    expect(pending.body.committed.triangulated).toMatchObject({ lines: 1, converted: "256.50" });
    expect(pending.body.committed.triangulated.conversions[0]).toMatchObject({ currency: "OMR", via: "QAR,EUR" });

    // Spent: the card's total and the acquisition report's spend name it, with the rate's legs.
    expect(
      (await call("POST", `/v1/marketing/requests/${id}/actual`, { sub: REP, body: { actualCost: "100.00", currency: "OMR", actualOn: "2026-11-21" } })).status,
    ).toBe(200);
    const card = await call("GET", `/v1/hcps/${DOCTOR_2}/cost?from=2026-01-01&to=2026-12-31`, { sub: REP });
    expect(card.body.committed.triangulated).toBeNull();
    expect(card.body.triangulated.conversions).toEqual([expect.objectContaining({ currency: "OMR", via: "QAR,EUR", converted: "256.50", rateOn: "2026-11-01" })]);
    const report = await call("GET", "/v1/reports/acquisition?from=2026-10-01&to=2026-12-31", { sub: MANAGER });
    expect(report.status).toBe(200);
    expect(report.body.triangulated.conversions).toEqual(
      expect.arrayContaining([expect.objectContaining({ currency: "OMR", via: "QAR,EUR", converted: "256.50" })]),
    );
    // A doctor whose spend was all in direct rates has no breakdown to show.
    const plain = await call("GET", `/v1/hcps/${DOCTOR}/cost?from=2026-01-01&to=2026-12-31`, { sub: REP });
    expect(plain.body.triangulated).toBeNull();

    expect((await call("PUT", "/v1/admin/marketing/policy", { body: { ...policy, functionalCurrency: null } })).status).toBe(200);
  });

  it("lets an administrator replace the stage list, keeping exactly one converted stage", async () => {
    const stages = [
      { code: "unaware", sortOrder: 1, nameEn: "Unaware", nameAr: "غير مدرك", converted: false, lost: false },
      { code: "prescriber", sortOrder: 2, nameEn: "Prescriber", nameAr: "واصف", converted: true, lost: false },
      { code: "champion", sortOrder: 3, nameEn: "Champion", nameAr: "مناصر", converted: true, lost: false },
    ];
    const two = await call("PUT", "/v1/admin/marketing/stages", { body: { stages, reason: WHY } });
    expect(two.status).toBe(422);
    const ok = await call("PUT", "/v1/admin/marketing/stages", {
      body: { stages: stages.map((s) => (s.code === "champion" ? { ...s, converted: false } : s)), reason: WHY },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ custom: true });
    expect(ok.body.stages.map((s: { code: string }) => s.code)).toEqual(["unaware", "prescriber", "champion"]);
  });

  it("passes a request to an absent manager's marketing delegate, and back to the manager when everybody is away (docs/ADR-0025)", async () => {
    // UTC: the company has set no time zone, so the times below are read as UTC.
    const hhmm = (offsetMinutes: number): string => new Date(Date.now() + offsetMinutes * 60_000).toISOString().slice(0, 16);
    const filed = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_3, hcpName: "Dr Three", erpItemId: ITEM_UNCOSTED, estimatedCost: "50.00", plannedOn: "2026-12-10", requestType: "materials" }),
    });
    expect(filed.status).toBe(201);
    expect(filed.body.requiredSteps).toEqual(["manager"]);
    const id = filed.body.id as string;

    // The manager is away for this afternoon, naming the marketer as default delegate and the
    // outsider for marketing approvals: the marketing kind wins.
    const away = await call("POST", "/v1/absences", {
      sub: MANAGER,
      body: {
        startsAt: hhmm(-60),
        endsAt: hhmm(120),
        delegateRepProfileId: ids.marketer,
        marketingDelegateRepProfileId: ids.outsider,
        reason: "dentist this afternoon",
      },
    });
    expect(away.status).toBe(201);
    expect(away.body.absence ?? away.body).toMatchObject({ all_day: false, time_zone: "UTC" });

    const refusedAway = await call("POST", `/v1/marketing/requests/${id}/approve`, { sub: MANAGER, body: {} });
    expect(refusedAway.status).toBe(403);
    expect(refusedAway.body.detail).toMatch(/recorded as away until/);
    expect((await call("GET", "/v1/marketing/queue", { sub: MANAGER })).body.data).toEqual([]);
    // The default delegate is not the marketing one, so the marketer is not asked.
    expect((await call("GET", "/v1/marketing/queue", { sub: MARKETER })).body.data.map((r: { id: string }) => r.id)).not.toContain(id);

    // Every request waiting on the manager passes to the delegate, this one among them.
    const queue = await call("GET", "/v1/marketing/queue", { sub: OUTSIDER });
    expect(queue.body.data.find((r: { id: string }) => r.id === id)).toMatchObject({
      id,
      queueStanding: "delegate",
      queueOnBehalfOfName: "Marketing Manager",
      queueAway: false,
    });
    const told = await sql<{ body: string }>(
      `SELECT body FROM crm.notification
        WHERE kind = 'marketing_request_awaiting_decision' AND recipient_rep_profile_id = $1 AND payload->>'marketingRequestId' = $2`,
      [ids.outsider, id],
    );
    expect(told).toHaveLength(1);
    expect(told[0]!.body).toMatch(/Marketing Manager is away and named you/);
    expect((await call("GET", `/v1/marketing/requests/${id}`, { sub: OUTSIDER })).status).toBe(200);

    const decided = await call("POST", `/v1/marketing/requests/${id}/approve`, { sub: OUTSIDER, body: { note: "for the manager" } });
    expect(decided.status).toBe(200);
    expect(decided.body).toMatchObject({
      state: "approved",
      manager: { by: ids.outsider, for: ids.manager, forName: "Marketing Manager", note: "for the manager" },
    });
    // Still readable by whoever decided it.
    expect((await call("GET", `/v1/marketing/requests/${id}`, { sub: OUTSIDER })).status).toBe(200);
    // The row says on whose behalf, and the database holds that it was a real delegation.
    await expect(
      sql("UPDATE crm.marketing_request SET manager_decided_for = NULL WHERE id = $1", [id]),
    ).rejects.toThrow(/marketing-request/);

    // Everybody who could decide is away (the outsider too): the manager is asked after all.
    const second = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_3, hcpName: "Dr Three", erpItemId: ITEM_UNCOSTED, estimatedCost: "40.00", plannedOn: "2026-12-11", requestType: "materials" }),
    });
    expect(second.status).toBe(201);
    expect(
      (await call("POST", "/v1/absences", { sub: OUTSIDER, body: { startsAt: hhmm(-30), endsAt: hhmm(90), reason: "training course" } })).status,
    ).toBe(201);
    const floor = await call("GET", "/v1/marketing/queue", { sub: MANAGER });
    expect(floor.body.data.find((r: { id: string }) => r.id === second.body.id)).toMatchObject({
      queueStanding: "supervisor",
      queueAway: true,
    });

    // 0280 (docs/ADR-0028): the administrators are told, once for this episode of everybody away.
    const adminNotices = (): Promise<{ recipient: string; dedup_key: string; body: string }[]> =>
      sql(
        `SELECT recipient_rep_profile_id::text AS recipient, dedup_key, body FROM crm.notification
          WHERE kind = 'marketing_deciders_all_away' AND payload->>'marketingRequestId' = $1 ORDER BY created_at, id`,
        [second.body.id],
      );
    const admins = (await sql<{ id: string }>("SELECT rep_profile_id::text AS id FROM crm.role_holders('administrator')")).map((a) => a.id);
    const firstEpisode = await adminNotices();
    expect(admins.length).toBeGreaterThan(0);
    expect(firstEpisode.map((n) => n.recipient).sort()).toEqual([...admins].sort());
    expect(firstEpisode[0]!.body).toMatch(/Marketing Rep asks for 40\.00 USD .* recorded as away until .*requester's manager/);
    const episodes = (): Promise<{ ended: boolean }[]> =>
      // 0310 (docs/ADR-0031): an episode carries its planned end from the moment it opens, so "ended"
      // is an end that has passed, not an end that is set.
      sql("SELECT (ended_at IS NOT NULL AND ended_at <= clock_timestamp()) AS ended FROM crm.marketing_all_away_episode WHERE marketing_request_id = $1 ORDER BY started_at", [
        second.body.id,
      ]);
    expect(await episodes()).toEqual([{ ended: false }]);
    // A second sweep tells nobody again.
    await withTenantContext(fx, TENANT, (tx) => notifyPendingMarketingApprovals(tx, TENANT));
    expect(await adminNotices()).toHaveLength(firstEpisode.length);
    // The outsider comes back: the episode ends. Away again: a new episode, told again.
    const outsiderAbsence = (
      await sql<{ id: string }>("SELECT id FROM crm.rep_absence WHERE rep_profile_id = $1 AND cancelled_at IS NULL", [ids.outsider])
    )[0]!.id;
    expect(
      (await call("POST", `/v1/absences/${outsiderAbsence}/cancel`, { sub: OUTSIDER, body: { reason: "back early" } })).status,
    ).toBe(200);
    expect(await episodes()).toEqual([{ ended: true }]);
    expect(
      (await call("POST", "/v1/absences", { sub: OUTSIDER, body: { startsAt: hhmm(-20), endsAt: hhmm(90), reason: "training course again" } })).status,
    ).toBe(201);
    expect(await episodes()).toEqual([{ ended: true }, { ended: false }]);
    expect(await adminNotices()).toHaveLength(firstEpisode.length * 2);
    const byManager = await call("POST", `/v1/marketing/requests/${second.body.id}/approve`, { sub: MANAGER, body: {} });
    expect(byManager.status).toBe(200);
    expect(byManager.body.manager).toMatchObject({ by: ids.manager, for: null });
  });

  it("ends an all-away episode at the moment somebody can decide again, not at the next sweep (docs/ADR-0031)", async () => {
    const at = (offsetMinutes: number): Date => new Date(Math.floor(Date.now() / 60_000) * 60_000 + offsetMinutes * 60_000);
    const hhmm = (offsetMinutes: number): string => at(offsetMinutes).toISOString().slice(0, 16);
    const sweep = (asOf?: Date): Promise<unknown> =>
      withTenantContext(fx, TENANT, (tx) => notifyPendingMarketingApprovals(tx, TENANT, asOf === undefined ? {} : { asOf }));
    // Whatever the previous test left away comes back first.
    await sql(
      `UPDATE crm.rep_absence SET cancelled_at = now(), cancelled_by = rep_profile_id, cancel_reason = 'suite reset'
        WHERE cancelled_at IS NULL AND rep_profile_id = ANY ($1::uuid[])`,
      [[ids.manager, ids.outsider, ids.marketer]],
    );
    const filed = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_3, hcpName: "Dr Three", erpItemId: ITEM_UNCOSTED, estimatedCost: "5.00", plannedOn: "2026-12-12", requestType: "materials" }),
    });
    expect(filed.status).toBe(201);
    const id: string = filed.body.id;
    const episodes = (): Promise<{ started: string; ended: string | null; over: boolean }[]> =>
      sql(
        `SELECT started_at::text AS started, ended_at::text AS ended, (ended_at IS NOT NULL AND ended_at <= clock_timestamp()) AS over
           FROM crm.marketing_all_away_episode WHERE marketing_request_id = $1 ORDER BY started_at`,
        [id],
      );
    const adminNotices = async (): Promise<number> =>
      (await sql("SELECT 1 FROM crm.notification WHERE kind = 'marketing_deciders_all_away' AND payload->>'marketingRequestId' = $1", [id])).length;
    const absenceEnd = async (absenceId: string): Promise<string> =>
      (await sql<{ e: string }>("SELECT ends_at::text AS e FROM crm.rep_absence WHERE id = $1", [absenceId]))[0]!.e;
    const record = async (sub: string, body: Record<string, unknown>): Promise<string> => {
      const r = await call("POST", "/v1/absences", { sub, body });
      expect(r.status).toBe(201);
      return (r.body.absence ?? r.body).id as string;
    };

    // The manager is away for two hours naming the outsider for marketing; the outsider is away for
    // the next twenty minutes. Everybody who could decide is away: one episode, planned to end when
    // the outsider is back.
    await record(MANAGER, { startsAt: hhmm(-10), endsAt: hhmm(120), marketingDelegateRepProfileId: ids.outsider, reason: "away for the afternoon" });
    const first = await record(OUTSIDER, { startsAt: hhmm(-10), endsAt: hhmm(20), reason: "a short appointment" });
    const told = await adminNotices();
    expect(told).toBeGreaterThan(0);
    let e = await episodes();
    expect(e).toHaveLength(1);
    expect(e[0]!.ended).toBe(await absenceEnd(first));
    expect(e[0]!.over).toBe(false);

    // An absence that starts the moment the first ends is the same spell: the planned end moves with
    // it at once (the trigger on the absence), and nobody is told again.
    const second = await record(OUTSIDER, { startsAt: hhmm(20), endsAt: hhmm(40), reason: "and straight into a meeting" });
    e = await episodes();
    expect(e).toHaveLength(1);
    expect(e[0]!.ended).toBe(await absenceEnd(second));
    await sweep(at(30));
    expect(await episodes()).toHaveLength(1);
    expect(await adminNotices()).toBe(told);

    // A return recorded by a write that is not the route (here, straight to the row) ends the
    // episode in that write's own transaction, at that moment.
    const before = (await sql<{ t: string }>("SELECT clock_timestamp()::text AS t"))[0]!.t;
    await sql("UPDATE crm.rep_absence SET cancelled_at = now(), cancelled_by = rep_profile_id, cancel_reason = 'back early' WHERE id = $1", [first]);
    e = await episodes();
    expect(e).toHaveLength(1);
    expect(e[0]!.over).toBe(true);
    expect(Date.parse(e[0]!.ended!)).toBeGreaterThanOrEqual(Date.parse(before));
    expect(Date.parse(e[0]!.ended!)).toBeLessThan(Date.parse(await absenceEnd(second)));
    // The delegate decides now; nobody else is told.
    expect((await call("GET", "/v1/marketing/queue", { sub: OUTSIDER })).body.data.map((r: { id: string }) => r.id)).toContain(id);

    // Away again for ten minutes: a new spell, told again. Its end is the end of that absence.
    const third = await record(OUTSIDER, { startsAt: hhmm(0), endsAt: hhmm(10), reason: "one more call" });
    e = await episodes();
    expect(e).toHaveLength(2);
    expect(e[1]!.ended).toBe(await absenceEnd(third));
    expect(await adminNotices()).toBe(told * 2);

    // The outsider comes back at +10 and leaves again at +20 (the absence recorded earlier). No
    // sweep runs in between. A sweep at +30 finds the second spell over at +10, exactly, and opens a
    // third, told again: the return between two sweeps is not lost.
    await sweep(at(30));
    e = await episodes();
    expect(e).toHaveLength(3);
    expect(e[1]!.ended).toBe(await absenceEnd(third));
    expect(Date.parse(e[2]!.started)).toBe(at(30).getTime());
    expect(e[2]!.ended).toBe(await absenceEnd(second));
    expect(await adminNotices()).toBe(told * 3);
    // Past the end of that one too, the manager still away but the outsider back: no fourth.
    await sweep(at(45));
    expect(await episodes()).toHaveLength(3);
    expect(await adminNotices()).toBe(told * 3);

    // The marketing step: the only approver away, with nobody named. An administrator granting the
    // role to somebody present ends the episode through the approver write itself.
    await sql(
      `UPDATE crm.rep_absence SET cancelled_at = now(), cancelled_by = rep_profile_id, cancel_reason = 'suite reset'
        WHERE cancelled_at IS NULL AND rep_profile_id = ANY ($1::uuid[])`,
      [[ids.manager, ids.outsider]],
    );
    // Every request needs the marketing step while this runs; the policy is put back afterwards.
    const policy = {
      reportingCurrency: "USD",
      requireManagerApproval: true,
      requireMarketingApproval: true,
      marketingApprovalThreshold: "1000.00",
      requireBudget: false,
      hcpAnnualCap: "2500.00",
      reason: WHY,
    };
    expect((await call("PUT", "/v1/admin/marketing/policy", { body: { ...policy, marketingApprovalThreshold: "1.00" } })).status).toBe(200);
    const big = await call("POST", "/v1/marketing/requests", {
      sub: REP,
      body: fileBody({ erpContactId: DOCTOR_3, hcpName: "Dr Three", erpItemId: ITEM_UNCOSTED, estimatedCost: "5.00", plannedOn: "2026-12-14", requestType: "materials" }),
    });
    expect((await call("PUT", "/v1/admin/marketing/policy", { body: policy })).status).toBe(200);
    expect(big.status).toBe(201);
    expect(big.body.requiredSteps).toEqual(["manager", "marketing"]);
    expect((await call("POST", `/v1/marketing/requests/${big.body.id}/approve`, { sub: MANAGER, body: {} })).status).toBe(200);
    const approvers = (await sql<{ id: string }>("SELECT rep_profile_id::text AS id FROM crm.marketing_approver WHERE active")).map((a) => a.id);
    expect(approvers).toEqual([ids.marketer]);
    await record(MARKETER, { startsAt: hhmm(-5), endsAt: hhmm(240), reason: "a congress abroad" });
    const marketingEpisode = async (): Promise<boolean[]> =>
      (
        await sql<{ over: boolean }>(
          `SELECT (ended_at IS NOT NULL AND ended_at <= clock_timestamp()) AS over FROM crm.marketing_all_away_episode
            WHERE marketing_request_id = $1 AND step = 'marketing' ORDER BY started_at`,
          [big.body.id],
        )
      ).map((r) => r.over);
    expect(await marketingEpisode()).toEqual([false]);
    expect((await call("PUT", `/v1/admin/marketing/approvers/${ids.outsider}`, { body: { active: true, reason: WHY } })).status).toBe(204);
    expect(await marketingEpisode()).toEqual([true]);
    expect((await call("PUT", `/v1/admin/marketing/approvers/${ids.outsider}`, { body: { active: false, reason: WHY } })).status).toBe(204);
    await sql(
      `UPDATE crm.rep_absence SET cancelled_at = now(), cancelled_by = rep_profile_id, cancel_reason = 'suite reset'
        WHERE cancelled_at IS NULL AND rep_profile_id = $1`,
      [ids.marketer],
    );
  });

  it("keeps one company's marketing out of another's", async () => {
    const seen = await withTenantContext(fx, OTHER, async (tx) =>
      (await tx.query("SELECT 1 FROM crm.marketing_request UNION ALL SELECT 1 FROM crm.hcp_adoption_event")).rows,
    );
    expect(seen).toEqual([]);
  });
});
