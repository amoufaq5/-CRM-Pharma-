import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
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
  "hcp_adoption_event", "adoption_stage", "marketing_request", "marketing_budget", "marketing_fx_rate",
  "marketing_approver", "marketing_policy", "notification_delivery", "notification",
  "sample_transaction", "sample_lot", "expense_claim",
  "call_plan_product", "call_plan_target", "call_plan", "cycle",
  "account_assignment", "territory_assignment", "product_snapshot",
];
const SILENCED = [
  "hcp_adoption_event", "adoption_stage", "marketing_request", "marketing_budget", "marketing_fx_rate",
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

  it("keeps one company's marketing out of another's", async () => {
    const seen = await withTenantContext(fx, OTHER, async (tx) =>
      (await tx.query("SELECT 1 FROM crm.marketing_request UNION ALL SELECT 1 FROM crm.hcp_adoption_event")).rows,
    );
    expect(seen).toEqual([]);
  });
});
