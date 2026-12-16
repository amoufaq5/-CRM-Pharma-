import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, registerFixtureTenant, wipeProposals, withFixtureAttribution } from "@crm/db/testing";

import type { JwksKey } from "./jwt.js";
import { startApi, type RunningApi } from "./server.js";

/**
 * `GET /v1/admin/reps` against a real Postgres, through the real server.
 *
 * Its own suite and its own tenants rather than another block in `api.contract.test.ts`: the
 * route is new, and a fixture that only needs reps, grants and addresses should not have to
 * carry that file's whole world (and its cleanup order) to say so.
 */
const TENANT = "8c333333-3333-4333-8333-333333333333";
const OTHER = "8d444444-4444-4444-8444-444444444444";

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

describe("GET /v1/admin/reps", () => {
  let pool: Pool;
  let admin: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let adminRep = "";
  let plainRep = "";
  let suspendedRep = "";
  let otherTenantRep = "";

  async function wipe(tenant: string): Promise<void> {
    await withTenantContext(admin, tenant, async (tx) => {
      await tx.query("ALTER TABLE crm.rep_role DISABLE TRIGGER USER");
      await tx.query("DELETE FROM crm.rep_role WHERE tenant_id = $1", [tenant]);
      await tx.query("ALTER TABLE crm.rep_role ENABLE TRIGGER USER");
      await wipeProposals(tx, tenant);
      await tx.query("DELETE FROM crm.rep_notify_address WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1", [tenant]);
    });
  }

  beforeAll(async () => {
    pool = appPool();
    admin = await pool.connect();
    await registerFixtureTenant(admin, TENANT, "directory — TENANT");
    await registerFixtureTenant(admin, OTHER, "directory — OTHER");
    await admin.query("SET ROLE crm_app");
    api = await startApi({ pool, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
  });

  afterAll(async () => {
    await wipe(TENANT);
    await wipe(OTHER);
    await api.close();
    await admin.query("RESET ROLE");
    admin.release();
    await pool.end();
  });

  beforeEach(async () => {
    await wipe(TENANT);
    await wipe(OTHER);
    await withTenantContext(admin, TENANT, async (tx) => {
      const reps = await tx.query<{ id: string }>(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
         VALUES ($1,'dir|admin','D1','Amal Admin','active'),
                ($1,'dir|plain','D2','Bilal Rep','active'),
                ($1,'dir|gone','D3','Carim Suspended','suspended')
         RETURNING id`,
        [TENANT],
      );
      [adminRep, plainRep, suspendedRep] = reps.rows.map((r) => r.id) as [string, string, string];
      // The administrator is appointed by somebody else — 0023 refuses a self-grant — and the
      // suspended rep holds a grant, so the test can show that a grant on a suspended profile
      // is not in force today.
      await tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
         VALUES ($1,$2,'administrator',$3,CURRENT_DATE), ($1,$3,'compliance',$2,CURRENT_DATE)`,
        [TENANT, adminRep, plainRep],
      );
      await tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
         VALUES ($1,$2,'administrator',$3,CURRENT_DATE)`,
        [TENANT, suspendedRep, adminRep],
      );
      await withFixtureAttribution(tx, TENANT, (inner) =>
        inner.query(
          `INSERT INTO crm.rep_notify_address (tenant_id, rep_profile_id, address)
           VALUES ($1,$2,'bilal@example.test')`,
          [TENANT, plainRep],
        ),
      );
    });
    await withTenantContext(admin, OTHER, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name)
         VALUES ($1,'dir|other','O1','Other Tenant Rep') RETURNING id`,
        [OTHER],
      );
      otherTenantRep = r.rows[0]!.id;
    });
  });

  async function call(path: string, sub: string, tenant = TENANT): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${token(sub)}`, "x-tenant-id": tenant },
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text) };
  }

  it("refuses a rep without the administrator role", async () => {
    const res = await call("/v1/admin/reps", "dir|plain");
    expect(res.status).toBe(403);
    expect(res.body.type).toContain("forbidden");
  });

  it("lists the tenant's active reps with today's roles and their notification address", async () => {
    const res = await call("/v1/admin/reps", "dir|admin");
    expect(res.status).toBe(200);
    const rows = res.body.data as Array<Record<string, unknown>>;
    // By name. The fixture's own author (who signed the address above, as 0061 requires) is a
    // rep of this tenant too, and is listed like anybody else.
    expect(rows.map((r) => r["display_name"])).toEqual(["A Fixture Administrator", "Amal Admin", "Bilal Rep"]);
    expect(rows.some((r) => r["rep_profile_id"] === suspendedRep)).toBe(false);
    const amal = rows.find((r) => r["rep_profile_id"] === adminRep)!;
    expect(amal["roles"]).toEqual(["administrator"]);
    expect(amal["notify_address"]).toBeNull();
    expect(amal["notify_address_updated_at"]).toBeNull();
    const bilal = rows.find((r) => r["rep_profile_id"] === plainRep)!;
    expect(bilal["roles"]).toEqual(["compliance"]);
    expect(bilal["notify_address"]).toBe("bilal@example.test");
    expect(String(bilal["notify_address_updated_at"])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // The ERP's guess is not a destination and never appears beside one.
    expect(JSON.stringify(res.body)).not.toContain("work_email_hint");
    expect(JSON.stringify(res.body)).not.toContain("suggestion");
  });

  it("includes suspended reps on request, with no grant in force", async () => {
    const res = await call("/v1/admin/reps?includeInactive=true", "dir|admin");
    expect(res.status).toBe(200);
    const carim = (res.body.data as Array<Record<string, unknown>>).find((r) => r["rep_profile_id"] === suspendedRep);
    expect(carim).toBeDefined();
    expect(carim!["status"]).toBe("suspended");
    // `crm.rep_roles` is the predicate authorisation uses, and it counts nothing for a
    // suspended profile — the directory must say what the API would act on.
    expect(carim!["roles"]).toEqual([]);
  });

  it("reads a withdrawn address as null, the same answer as never set", async () => {
    await withTenantContext(admin, TENANT, (tx) =>
      withFixtureAttribution(tx, TENANT, (inner) =>
        inner.query("UPDATE crm.rep_notify_address SET address = NULL WHERE tenant_id = $1 AND rep_profile_id = $2", [
          TENANT,
          plainRep,
        ]),
      ),
    );
    const res = await call("/v1/admin/reps", "dir|admin");
    const bilal = (res.body.data as Array<Record<string, unknown>>).find((r) => r["rep_profile_id"] === plainRep)!;
    expect(bilal["notify_address"]).toBeNull();
    // The row is still there, so when it last changed is still known.
    expect(bilal["notify_address_updated_at"]).not.toBeNull();
  });

  it("never reaches another tenant", async () => {
    const res = await call("/v1/admin/reps?includeInactive=true", "dir|admin");
    expect(JSON.stringify(res.body)).not.toContain(otherTenantRep);
    expect(JSON.stringify(res.body)).not.toContain("Other Tenant Rep");
  });
});
