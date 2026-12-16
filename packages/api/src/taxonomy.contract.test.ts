import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  appPool,
  fixtureApprovers,
  registerFixtureTenant,
  TENANT_TAXONOMY as TENANT,
  TENANT_TAXONOMY_OTHER as OTHER,
} from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * The therapeutic taxonomy (0094) and the ERP connection's admin view (0092, 0093) through the
 * real API, as `crm_app`, against a real Postgres — docs/ADR-0004.
 */
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";
const WHY = "an administrator organising the portfolio in the suite";

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(sub: string): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, sub });
  const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

const AGENT = "a0940000-0000-4000-8000-0000000000c1";
const NEXT = "a0940000-0000-4000-8000-0000000000c2";

describe("the therapeutic taxonomy and the ERP connection, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let adminSub = "";
  let ids: { rep: string; manager: string; outsider: string; plan: string; region: string; patch: string };

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; sub?: string; tenant?: string } = {},
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token(opts.sub ?? adminSub)}`,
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

  const sql = <T extends Record<string, unknown>>(text: string, params: unknown[] = [], tenant = TENANT): Promise<T[]> =>
    withTenantContext(fx, tenant, async (tx) => (await tx.query<T>(text, params)).rows);

  const cleanup = async (): Promise<void> => {
    for (const t of [TENANT, OTHER]) {
      await withTenantContext(fx, t, async (tx) => {
        for (const table of ["visit", "visit_product", "call_plan", "call_plan_product", "product_classification", "therapeutic_class", "therapeutic_area", "config_change", "erp_agent_rotation_event"]) {
          await tx.query(`ALTER TABLE crm.${table} DISABLE TRIGGER USER`);
        }
        for (const table of [
          "visit_product", "visit", "call_plan_product", "call_plan", "cycle",
          "product_classification", "therapeutic_class", "therapeutic_area", "product_snapshot",
          "territory_assignment", "erp_agent_rotation_event",
        ]) {
          await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [t]);
        }
        await tx.query(
          "DELETE FROM crm.config_change WHERE tenant_id = $1 AND table_name IN ('therapeutic_area', 'therapeutic_class', 'product_classification')",
          [t],
        );
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1 AND parent_id IS NOT NULL", [t]);
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.erp_service_principal WHERE tenant_id = $1", [t]);
        for (const table of ["visit", "visit_product", "call_plan", "call_plan_product", "product_classification", "therapeutic_class", "therapeutic_area", "config_change", "erp_agent_rotation_event"]) {
          await tx.query(`ALTER TABLE crm.${table} ENABLE TRIGGER USER`);
        }
      });
    }
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — taxonomy");
    await registerFixtureTenant(fx, OTHER, "api — taxonomy, other");
    api = await startApi({ pool: p, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();

    const admins = await withTenantContext(fx, TENANT, (tx) => fixtureApprovers(tx, TENANT, "administrator"));
    adminSub = "fixture-four-eyes-administrator-proposer";
    void admins;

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
      const r = await rep("idp|tax-rep", "TAX-R1", "Taxonomy Rep");
      const m = await rep("idp|tax-manager", "TAX-M1", "Taxonomy Manager");
      const o = await rep("idp|tax-outsider", "TAX-O1", "Taxonomy Outsider");
      const region = (
        await tx.query<{ id: string }>(
          "INSERT INTO crm.territory (tenant_id, code, name) VALUES ($1, 'TAX-REG', 'Region') RETURNING id",
          [TENANT],
        )
      ).rows[0]!.id;
      const patch = (
        await tx.query<{ id: string }>(
          "INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1, 'TAX-P1', 'Patch', $2) RETURNING id",
          [TENANT, region],
        )
      ).rows[0]!.id;
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'manager', '2026-01-01'), ($1, $4, $5, 'primary', '2026-01-01')`,
        [TENANT, region, m, patch, r],
      );
      await tx.query(
        `INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name)
         VALUES ($1, 'item_atorva', 'ATV-10', 'Atorvastatin 10mg'),
                ($1, 'item_rosu', 'RSV-5', 'Rosuvastatin 5mg'),
                ($1, 'item_metf', 'MTF-500', 'Metformin 500mg'),
                ($1, 'item_vitd', 'VTD-1000', 'Vitamin D 1000IU')`,
        [TENANT],
      );
      const cycle = (
        await tx.query<{ id: string }>(
          `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on)
           VALUES ($1, 'TAX-C1', 'Cycle', '2026-01-01', '2026-12-31') RETURNING id`,
          [TENANT],
        )
      ).rows[0]!.id;
      const plan = (
        await tx.query<{ id: string }>(
          "INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id) VALUES ($1, $2, $3) RETURNING id",
          [TENANT, cycle, r],
        )
      ).rows[0]!.id;
      await tx.query(
        `INSERT INTO crm.call_plan_product (tenant_id, call_plan_id, erp_item_id, position)
         VALUES ($1, $2, 'item_metf', 1), ($1, $2, 'item_atorva', 2), ($1, $2, 'item_rosu', 3), ($1, $2, 'item_vitd', 4)`,
        [TENANT, plan],
      );
      // Completed visits, written with the visit rules off: their territory and finality checks
      // are 0013's subject, not this suite's.
      await tx.query("ALTER TABLE crm.visit DISABLE TRIGGER USER");
      await tx.query("ALTER TABLE crm.visit_product DISABLE TRIGGER USER");
      const visit = async (repId: string, at: string, items: Array<[string, string]>): Promise<void> => {
        const id = (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.visit (id, tenant_id, rep_profile_id, erp_account_id, status, occurred_at)
             VALUES (gen_random_uuid(), $1, $2, 'acct_tax', 'completed', $3) RETURNING id`,
            [TENANT, repId, at],
          )
        ).rows[0]!.id;
        let pos = 1;
        for (const [item, reaction] of items) {
          await tx.query(
            "INSERT INTO crm.visit_product (tenant_id, visit_id, erp_item_id, position, reaction) VALUES ($1, $2, $3, $4, $5)",
            [TENANT, id, item, pos++, reaction],
          );
        }
      };
      await visit(r, "2026-06-02T09:00:00Z", [["item_atorva", "positive"], ["item_metf", "neutral"]]);
      await visit(r, "2026-06-03T09:00:00Z", [["item_rosu", "negative"], ["item_vitd", "positive"]]);
      await visit(m, "2026-06-04T09:00:00Z", [["item_atorva", "positive"]]);
      await visit(o, "2026-06-05T09:00:00Z", [["item_atorva", "positive"]]);
      await tx.query("ALTER TABLE crm.visit ENABLE TRIGGER USER");
      await tx.query("ALTER TABLE crm.visit_product ENABLE TRIGGER USER");
      return { rep: r, manager: m, outsider: o, plan, region, patch };
    });
  });

  afterAll(async () => {
    await cleanup();
    await api.close();
    fx.release();
    await p.end();
  });

  let cardio = "";
  let diabetes = "";
  let statins = "";
  let biguanides = "";

  beforeEach(() => undefined);

  it("lets an administrator build areas and classes, and refuses a rep", async () => {
    const refused = await call("POST", "/v1/admin/taxonomy/areas", {
      sub: "idp|tax-rep",
      body: { code: "CARDIO", nameEn: "Cardiovascular", nameAr: "أمراض القلب والأوعية الدموية", reason: WHY },
    });
    expect(refused.status).toBe(403);

    const a = await call("POST", "/v1/admin/taxonomy/areas", {
      body: { code: "CARDIO", nameEn: "Cardiovascular", nameAr: "أمراض القلب والأوعية الدموية", reason: WHY },
    });
    expect(a.status).toBe(201);
    cardio = a.body.id;
    const d = await call("POST", "/v1/admin/taxonomy/areas", {
      body: { code: "DIAB", nameEn: "Diabetes", nameAr: "السكري", reason: WHY },
    });
    diabetes = d.body.id;

    const dup = await call("POST", "/v1/admin/taxonomy/areas", {
      body: { code: "CARDIO", nameEn: "Again", nameAr: "مرة أخرى", reason: WHY },
    });
    expect(dup.status).toBe(409);
    expect(dup.body.detail).toMatch(/already used/);

    const badCode = await call("POST", "/v1/admin/taxonomy/areas", {
      body: { code: "cardio", nameEn: "x", nameAr: "س", reason: WHY },
    });
    expect(badCode.status).toBe(422);
    const noReason = await call("POST", "/v1/admin/taxonomy/areas", {
      body: { code: "RESP", nameEn: "Respiratory", nameAr: "الجهاز التنفسي" },
    });
    expect(noReason.status).toBe(422);

    statins = (
      await call("POST", "/v1/admin/taxonomy/classes", {
        body: { areaId: cardio, code: "C10-STATIN", nameEn: "Statins", nameAr: "الستاتينات", reason: WHY },
      })
    ).body.id;
    biguanides = (
      await call("POST", "/v1/admin/taxonomy/classes", {
        body: { areaId: diabetes, code: "A10-BIG", nameEn: "Biguanides", nameAr: "البيغوانيدات", reason: WHY },
      })
    ).body.id;
    expect(statins).toMatch(/^[0-9a-f-]{36}$/);

    const missingArea = await call("POST", "/v1/admin/taxonomy/classes", {
      body: { areaId: "a0940000-0000-4000-8000-0000000000ff", code: "X1", nameEn: "x", nameAr: "س", reason: WHY },
    });
    expect(missingArea.status).toBe(404);
  });

  it("files products under classes, attributed, and refuses an item the ERP mirror has never held", async () => {
    for (const [item, klass] of [["item_atorva", statins], ["item_rosu", statins], ["item_metf", biguanides]] as const) {
      const r = await call("PUT", `/v1/admin/taxonomy/products/${item}`, { body: { classId: klass, reason: WHY } });
      expect(r.status).toBe(200);
    }
    const ghost = await call("PUT", "/v1/admin/taxonomy/products/item_ghost", { body: { classId: statins, reason: WHY } });
    expect(ghost.status).toBe(404);
    expect(ghost.body.detail).toMatch(/ERP mirror/);

    // 0061 logged each filing with its author and reason.
    const log = await sql<{ n: string }>(
      "SELECT count(*) AS n FROM crm.config_change WHERE table_name = 'product_classification' AND reason = $1",
      [WHY],
    );
    expect(Number(log[0]!.n)).toBe(3);

    const tree = await call("GET", "/v1/taxonomy", { sub: "idp|tax-rep" });
    expect(tree.status).toBe(200);
    const cv = tree.body.areas.find((a: any) => a.code === "CARDIO");
    expect(cv.products).toBe(2);
    expect(cv.classes[0]).toMatchObject({ code: "C10-STATIN", products: 2, nameAr: "الستاتينات" });
    expect(tree.body.unclassified).toBe(1);

    const left = await call("GET", "/v1/taxonomy/products?unclassified=true", { sub: "idp|tax-rep" });
    expect(left.body.data.map((x: any) => x.erpItemId)).toEqual(["item_vitd"]);
    const byArea = await call("GET", `/v1/taxonomy/products?areaId=${cardio}`, { sub: "idp|tax-rep" });
    expect(byArea.body.data.map((x: any) => x.erpItemId).sort()).toEqual(["item_atorva", "item_rosu"]);
  });

  it("reports a call plan's emphasis by area, in detailing order", async () => {
    const r = await call("GET", `/v1/call-plans/${ids.plan}/emphasis`, { sub: "idp|tax-rep" });
    expect(r.status).toBe(200);
    expect(r.body.products.map((x: any) => x.code)).toEqual(["DIAB", "CARDIO", "CARDIO", null]);
    expect(r.body.areas).toEqual([
      expect.objectContaining({ code: "DIAB", products: 1, firstPosition: 1, share: 0.25 }),
      expect.objectContaining({ code: "CARDIO", products: 2, firstPosition: 2, share: 0.5 }),
      expect.objectContaining({ code: null, products: 1, firstPosition: 4, share: 0.25 }),
    ]);
    // Supervision is the plan's own rule: the manager may read it, an outsider may not.
    expect((await call("GET", `/v1/call-plans/${ids.plan}/emphasis`, { sub: "idp|tax-manager" })).status).toBe(200);
    expect((await call("GET", `/v1/call-plans/${ids.plan}/emphasis`, { sub: "idp|tax-outsider" })).status).toBe(404);
  });

  it("reports completed detailing by area — own, and for a manager's team", async () => {
    const own = await call("GET", "/v1/reports/detailing-by-area?from=2026-06-01&to=2026-06-30", { sub: "idp|tax-rep" });
    expect(own.status).toBe(200);
    const by = Object.fromEntries(own.body.data.map((x: any) => [x.code ?? "-", x]));
    expect(by["CARDIO"]).toMatchObject({ details: 2, visits: 2, positive: 1, negative: 1 });
    expect(by["DIAB"]).toMatchObject({ details: 1 });
    expect(by["-"]).toMatchObject({ details: 1, positive: 1 });

    const team = await call("GET", "/v1/reports/detailing-by-area?from=2026-06-01&to=2026-06-30&scope=team", {
      sub: "idp|tax-manager",
    });
    const tby = Object.fromEntries(team.body.data.map((x: any) => [x.code ?? "-", x]));
    // The manager's own visit and the rep's two; never the outsider's.
    expect(tby["CARDIO"]).toMatchObject({ details: 3, visits: 3 });

    const backwards = await call("GET", "/v1/reports/detailing-by-area?from=2026-07-01&to=2026-06-01");
    expect(backwards.status).toBe(422);
  });

  it("retires an area, refuses a class filed under it, and keeps the products' history", async () => {
    const retire = await call("PATCH", `/v1/admin/taxonomy/areas/${diabetes}`, { body: { active: false, reason: WHY } });
    expect(retire.status).toBe(200);
    expect(retire.body.active).toBe(false);
    const filed = await call("POST", "/v1/admin/taxonomy/classes", {
      body: { areaId: diabetes, code: "A10-SU", nameEn: "Sulfonylureas", nameAr: "السلفونيل يوريا", reason: WHY },
    });
    expect(filed.status).toBe(409);
    expect(filed.body.detail).toMatch(/retired therapeutic area/);
    // A rename of a class under the retired area is NOT a filing, so it is allowed.
    const rename = await call("PATCH", `/v1/admin/taxonomy/classes/${biguanides}`, {
      body: { nameEn: "Biguanides (metformin)", reason: WHY },
    });
    expect(rename.status).toBe(200);
    // Retiring the class, then filing a product under it, is refused by the database.
    await call("PATCH", `/v1/admin/taxonomy/classes/${biguanides}`, { body: { active: false, reason: WHY } });
    const intoRetired = await call("PUT", "/v1/admin/taxonomy/products/item_vitd", {
      body: { classId: biguanides, reason: WHY },
    });
    expect(intoRetired.status).toBe(409);
    // Unfiling is an ordinary amendment, not a delete.
    const unfile = await call("PUT", "/v1/admin/taxonomy/products/item_metf", { body: { classId: null, reason: WHY } });
    expect(unfile.status).toBe(200);
    const rows = await sql<{ class_id: string | null }>(
      "SELECT class_id FROM crm.product_classification WHERE erp_item_id = 'item_metf'",
    );
    expect(rows).toEqual([{ class_id: null }]);
  });

  it("shows another tenant nothing of this one's taxonomy", async () => {
    const res = await call("GET", `/v1/taxonomy/products?areaId=${cardio}`, { tenant: OTHER, sub: "idp|nobody" });
    // No rep in the other tenant: the principal is refused before any read.
    expect([401, 403]).toContain(res.status);
    const rows = await sql("SELECT 1 FROM crm.therapeutic_area", [], OTHER);
    expect(rows).toEqual([]);
  });

  describe("the ERP connection's admin view (0092, 0093)", () => {
    it("shows the principal and walks a rotation through the API, refusing a switch the scheduler has not verified", async () => {
      await sql("INSERT INTO crm.erp_service_principal (tenant_id, agent_id) VALUES ($1, $2)", [TENANT, AGENT]);

      expect((await call("GET", "/v1/admin/erp-connection", { sub: "idp|tax-rep" })).status).toBe(403);
      const view = await call("GET", "/v1/admin/erp-connection");
      expect(view.status).toBe(200);
      expect(view.body.principal).toMatchObject({ credential: "agent_key", agentId: AGENT, nextAgentId: null });
      expect(view.body.standing).toBeNull();

      const stage = await call("POST", "/v1/admin/erp-connection/rotation", { body: { agentId: NEXT, reason: WHY } });
      expect(stage.status).toBe(202);
      const early = await call("POST", "/v1/admin/erp-connection/rotation/switch", { body: { agentId: NEXT, reason: WHY } });
      expect(early.status).toBe(409);
      expect(early.body.detail).toMatch(/not yet confirmed/);

      // What the scheduler would record after presenting the NEXT key to GET /v1/agent/self.
      await sql("SELECT crm.record_next_erp_agent_check($1, $2, $3, NULL)", [TENANT, NEXT, ["erp_viewer"]]);
      const switched = await call("POST", "/v1/admin/erp-connection/rotation/switch", { body: { agentId: NEXT, reason: WHY } });
      expect(switched.status).toBe(200);

      const after = await call("GET", "/v1/admin/erp-connection");
      expect(after.body.principal).toMatchObject({ agentId: NEXT, previousAgentId: AGENT, currentConfirmedAt: null });
      expect(after.body.rotation.map((e: any) => e.event)).toEqual(["switched", "verified", "staged"]);

      const nothing = await call("DELETE", "/v1/admin/erp-connection/rotation", { body: { reason: WHY } });
      expect(nothing.status).toBe(404);
    });
  });
});
