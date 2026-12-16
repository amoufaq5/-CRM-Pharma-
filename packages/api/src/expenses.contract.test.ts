import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  TENANT_API_EXPENSES as TENANT,
  appPool,
  registerFixtureTenant,
  wipeProposals,
  withFixtureAttribution,
} from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * The expense routes docs/ADR-0004 adds, end to end over HTTP: one claim by id, the manager's
 * queue, the categories a rep can claim, who the spend was for, withdrawing an ERP-refused claim
 * and correcting it, the HCP spend report, and the proposed default account map.
 *
 * Its own file and its own tenant, rather than more blocks in `api.contract.test.ts`, because these
 * routes need a compliance user, an administrator and a dead ERP write — fixtures the big suite's
 * shared `beforeEach` would have to grow for everyone.
 */

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(sub: string): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, sub });
  const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

const REP = "e7920000-0000-4000-8000-000000000001";
const MGR = "e7920000-0000-4000-8000-000000000002";
const ADMIN = "e7920000-0000-4000-8000-000000000003";
const AUDITOR = "e7920000-0000-4000-8000-000000000004";
const TERRITORY = "e7920000-0000-4000-8000-000000000011";
const ELSEWHERE = "e7920000-0000-4000-8000-000000000012";
const WHY = "the expense routes suite maps a category for its claims";

describe("expense routes (docs/ADR-0004)", () => {
  let pool: Pool;
  let admin: PoolClient;
  let api: RunningApi;
  let baseUrl = "";

  const inTenant = <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> => withTenantContext(admin, TENANT, fn);

  async function call(
    method: string,
    path: string,
    opts: { body?: unknown; as?: string } = {},
  ): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token(opts.as ?? "idp|xrep")}`,
      "x-tenant-id": TENANT,
    };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text) };
  }

  const clear = async (): Promise<void> => {
    await inTenant(async (tx) => {
      await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.outbox_dead_letter WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1 AND corrects_claim_id IS NOT NULL", [TENANT]);
      await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.expense_account_map WHERE tenant_id = $1", [TENANT]);
      await wipeProposals(tx, TENANT);
    });
  };

  beforeAll(async () => {
    pool = appPool();
    admin = await pool.connect();
    await registerFixtureTenant(admin, TENANT, "api — expenses");
    await inTenant(async (tx) => {
      for (const [id, subject, employee, name] of [
        [REP, "idp|xrep", "E-X-1", "Expense Rep"],
        [MGR, "idp|xmgr", "E-X-2", "Expense Manager"],
        [ADMIN, "idp|xadmin", "E-X-3", "Finance Admin"],
        [AUDITOR, "idp|xaudit", "E-X-4", "Compliance Officer"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name, erp_employee_id)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [id, TENANT, subject, employee, name, `emp-${employee}`],
        );
      }
      for (const [id, code] of [
        [TERRITORY, "XEXP"],
        [ELSEWHERE, "XEXP-2"],
      ] as const) {
        await tx.query(`INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1,$2,$3,$3) ON CONFLICT DO NOTHING`, [
          id,
          TENANT,
          code,
        ]);
      }
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1,$2,$3,'primary','2026-01-01'), ($1,$2,$4,'manager','2026-01-01') ON CONFLICT DO NOTHING`,
        [TENANT, TERRITORY, REP, MGR],
      );
      for (const [account, territory, name] of [
        ["acct_x_clinic", TERRITORY, "Clinic in the territory"],
        ["acct_x_far", ELSEWHERE, "A hospital elsewhere"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
           VALUES ($1,$2,$3,'2026-01-01') ON CONFLICT DO NOTHING`,
          [TENANT, account, territory],
        );
        await tx.query(`INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [
          TENANT,
          account,
          name,
        ]);
      }
      const { rows } = await tx.query("SELECT 1 FROM crm.rep_role WHERE tenant_id = $1", [TENANT]);
      if (rows.length === 0) {
        await tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$4,'2026-01-01'), ($1,$3,'compliance',$4,'2026-01-01')`,
          [TENANT, ADMIN, AUDITOR, MGR],
        );
      }
    });
    await admin.query("SET ROLE crm_app");
    api = await startApi({ pool, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
  });

  beforeEach(clear);

  afterAll(async () => {
    await api.close();
    await admin.query("RESET ROLE");
    admin.release();
    await pool.end();
  });

  const mapCategory = (category = "hcp_meal", code = "6220"): Promise<unknown> =>
    inTenant((tx) =>
      withFixtureAttribution(tx, TENANT, (c) =>
        c.query(
          `INSERT INTO crm.expense_account_map (tenant_id, crm_category, erp_ledger_account_code, is_active)
           VALUES ($1, $2, $3, true)`,
          [TENANT, category, code],
        ),
      ),
    );

  const CLAIM = {
    crmCategory: "hcp_meal",
    amount: "120.50",
    currency: "AED",
    incurredOn: "2026-11-10",
    erpAccountId: "acct_x_clinic",
    erpContactId: "contact_dr_hana",
    hcpName: "  Dr. Hana Saleh  ",
  };

  /** Filed, submitted, approved and posted: its ERP create is queued and nothing else. */
  const posted = async (): Promise<string> => {
    await mapCategory();
    const created = await call("POST", "/v1/expenses", { body: CLAIM });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect((await call("POST", `/v1/expenses/${id}/submit`)).status).toBe(200);
    expect((await call("POST", `/v1/expenses/${id}/approve`, { as: "idp|xmgr" })).status).toBe(200);
    expect((await call("POST", `/v1/expenses/${id}/post`, { as: "idp|xmgr" })).status).toBe(200);
    return id;
  };

  /** A person in the ERP refused the claim's create: the outbox row is dead. */
  const erpRefusesCreate = (id: string): Promise<unknown> =>
    inTenant((tx) =>
      tx.query(
        `UPDATE crm.outbox SET state = 'dead', dead_at = now(), dead_reason = $3
          WHERE tenant_id = $1 AND source_table = 'crm.expense_claim' AND source_id = $2`,
        [TENANT, id, "agent proposal p-1 was rejected in the ERP: not a business expense"],
      ),
    );

  describe("filing a claim", () => {
    it("takes a device-minted id and who the spend was for, and replays a resend onto the same claim", async () => {
      const id = "e7920000-0000-4000-8000-0000000000c1";
      const first = await call("POST", "/v1/expenses", { body: { ...CLAIM, id } });
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({
        id,
        state: "draft",
        erp_account_id: "acct_x_clinic",
        erp_contact_id: "contact_dr_hana",
        hcp_name: "Dr. Hana Saleh",
      });
      const again = await call("POST", "/v1/expenses", { body: { ...CLAIM, id } });
      expect(again.status).toBe(201);
      expect(again.body.id).toBe(id);
      const reused = await call("POST", "/v1/expenses", { body: { ...CLAIM, id, amount: "1.00" } });
      expect(reused.status).toBe(409);
    });

    it("refuses an account outside the rep's territory, and an incoherent professional", async () => {
      const far = await call("POST", "/v1/expenses", { body: { ...CLAIM, erpAccountId: "acct_x_far" } });
      expect(far.status).toBe(403);
      expect(far.body.type).toContain("outside-territory");
      const noName = await call("POST", "/v1/expenses", { body: { ...CLAIM, hcpName: null } });
      expect(noName.status).toBe(422);
    });

    it("lists the categories a rep can claim", async () => {
      await mapCategory("travel", "6210");
      await mapCategory("hcp_meal", "6220");
      const res = await call("GET", "/v1/expense-categories");
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual(["hcp_meal", "travel"]);
    });
  });

  describe("one claim, and the manager's queue", () => {
    it("reads a claim for its owner and their supervisor, and is 404 to anybody else", async () => {
      await mapCategory();
      const created = await call("POST", "/v1/expenses", { body: CLAIM });
      const id = created.body.id as string;
      expect((await call("GET", `/v1/expenses/${id}`)).body).toMatchObject({ id, correctedBy: null });
      expect((await call("GET", `/v1/expenses/${id}`, { as: "idp|xmgr" })).status).toBe(200);
      expect((await call("GET", `/v1/expenses/${id}`, { as: "idp|xaudit" })).status).toBe(404);
    });

    it("gives the manager their team's submitted claims with the rep's name", async () => {
      await mapCategory();
      const created = await call("POST", "/v1/expenses", { body: CLAIM });
      const id = created.body.id as string;
      await call("POST", `/v1/expenses/${id}/submit`);
      const queue = await call("GET", "/v1/team/expenses?state=submitted", { as: "idp|xmgr" });
      expect(queue.status).toBe(200);
      expect(queue.body.data.map((c: { id: string }) => c.id)).toEqual([id]);
      expect(queue.body.data[0].rep_display_name).toBe("Expense Rep");
      expect((await call("GET", "/v1/team/expenses", { as: "idp|xrep" })).body.data).toEqual([]);
      expect((await call("GET", "/v1/team/expenses?state=nonsense", { as: "idp|xmgr" })).status).toBe(422);
    });
  });

  describe("withdrawing a claim the ERP refused, and correcting it", () => {
    it("refuses to withdraw a claim the ERP has not refused", async () => {
      const id = await posted();
      const res = await call("POST", `/v1/expenses/${id}/withdraw`, {
        as: "idp|xmgr",
        body: { reason: "Closing this before the ERP answered." },
      });
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.body)).toContain("waiting for a person in the ERP");
    });

    it("lets a supervisor who is not the claimant close it with a reason, and the rep correct it", async () => {
      const id = await posted();
      await erpRefusesCreate(id);
      const erp = await call("GET", `/v1/expenses/${id}/erp`);
      expect(erp.body.erpApproval).toMatchObject({ stage: "refused_in_erp", step: "create" });

      expect(
        (await call("POST", `/v1/expenses/${id}/withdraw`, { body: { reason: "I am closing my own claim." } })).status,
      ).toBe(403);
      expect(
        (await call("POST", `/v1/expenses/${id}/withdraw`, { as: "idp|xmgr", body: { reason: "short" } })).status,
      ).toBe(422);

      const done = await call("POST", `/v1/expenses/${id}/withdraw`, {
        as: "idp|xmgr",
        body: { reason: "The ERP is right: this was not a business expense." },
      });
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({
        claim: { state: "withdrawn", withdrawn_by: MGR },
        refusedStep: "create",
        abandonedWrites: 1,
        erpRecordLeftIn: "none",
      });

      const after = await call("GET", `/v1/expenses/${id}/erp`);
      expect(after.body.erpApproval).toMatchObject({
        stage: "withdrawn",
        by: MGR,
        reason: "The ERP is right: this was not a business expense.",
      });
      expect(after.body.data.map((r: { state: string }) => r.state)).toEqual(["abandoned"]);

      const fix = await call("POST", "/v1/expenses", { body: { ...CLAIM, amount: "60.25", correctsClaimId: id } });
      expect(fix.status).toBe(201);
      expect(fix.body.corrects_claim_id).toBe(id);
      expect((await call("GET", `/v1/expenses/${id}`)).body.correctedBy).toBe(fix.body.id);
      // Once: a second correction of the same claim is a conflict.
      expect((await call("POST", "/v1/expenses", { body: { ...CLAIM, correctsClaimId: id } })).status).toBe(409);
    });
  });

  describe("the HCP spend report", () => {
    it("is compliance's, sums decided spend per professional, and refuses a bad period", async () => {
      await mapCategory();
      const created = await call("POST", "/v1/expenses", { body: CLAIM });
      const id = created.body.id as string;
      await call("POST", `/v1/expenses/${id}/submit`);
      await call("POST", `/v1/expenses/${id}/approve`, { as: "idp|xmgr" });

      expect((await call("GET", "/v1/reports/hcp-spend?from=2026-11-01&to=2026-11-30")).status).toBe(403);
      const report = await call("GET", "/v1/reports/hcp-spend?from=2026-11-01&to=2026-11-30", { as: "idp|xaudit" });
      expect(report.status).toBe(200);
      expect(report.body.data).toEqual([
        expect.objectContaining({
          erp_contact_id: "contact_dr_hana",
          hcp_name: "Dr. Hana Saleh",
          currency: "AED",
          total: "120.50",
          claims: 1,
          accounts: [{ erp_account_id: "acct_x_clinic", name: "Clinic in the territory" }],
        }),
      ]);
      expect((await call("GET", "/v1/reports/hcp-spend?from=2026-11-30&to=2026-11-01", { as: "idp|xaudit" })).status).toBe(
        422,
      );
      expect((await call("GET", "/v1/reports/hcp-spend?from=2026-11-01", { as: "idp|xaudit" })).status).toBe(422);
    });
  });

  describe("the proposed default account map", () => {
    it("proposes the owner's chart for every unmapped category, claimed ones first, and accepts one through the audited PUT", async () => {
      await mapCategory("travel", "6210");
      // A rep claims in a category nobody mapped.
      expect((await call("POST", "/v1/expenses", { body: { ...CLAIM, crmCategory: "congress" } })).status).toBe(201);

      const before = await call("GET", "/v1/admin/expense-accounts", { as: "idp|xadmin" });
      expect(before.status).toBe(200);
      expect(before.body.unmapped.map((u: { crm_category: string }) => u.crm_category)).toEqual(["congress"]);
      expect(before.body.suggestions[0]).toMatchObject({
        crm_category: "congress",
        erp_ledger_account_code: "6230",
        because: "claimed",
      });
      const codes = Object.fromEntries(
        before.body.suggestions.map((s: { crm_category: string; erp_ledger_account_code: string }) => [
          s.crm_category,
          s.erp_ledger_account_code,
        ]),
      );
      expect(codes).not.toHaveProperty("travel");
      expect(codes).toMatchObject({ hcp_meal: "6220", promotional_material: "6240", other: "6250" });

      const accepted = await call("PUT", "/v1/admin/expense-accounts/congress", {
        as: "idp|xadmin",
        body: { erpLedgerAccountCode: "6230", reason: WHY },
      });
      expect(accepted.status).toBe(200);
      const after = await call("GET", "/v1/admin/expense-accounts", { as: "idp|xadmin" });
      expect(after.body.suggestions.map((s: { crm_category: string }) => s.crm_category)).not.toContain("congress");
      expect((await call("GET", "/v1/admin/expense-accounts")).status).toBe(403);
    });
  });
});
