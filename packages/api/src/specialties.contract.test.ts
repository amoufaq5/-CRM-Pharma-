import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, fixtureApprovers, registerFixtureTenant } from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * A doctor's specialty (0226, docs/ADR-0022) through the real API, as `crm_app`, against a real
 * Postgres: the company's own list in English and Arabic, kept by an administrator with a reason;
 * a doctor filed under an entry by compliance or an administrator, with who did it and why; the
 * doctor list showing it, searching it and filtering by it; and the refusals — a rep cannot file,
 * a retired entry takes no new doctors, a contact the mirror does not hold cannot be filed, and
 * another company's entry is invisible.
 *
 * Tenant ids derived from the migration number, as 0135's are.
 */
const TENANT = "fb226000-0000-4000-8000-000000000226";
const OTHER = "fb226001-0000-4000-8000-000000000226";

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

const REP = "idp|specialty-rep";
const ADMIN = "fixture-four-eyes-administrator-proposer";
const KEEPER = "idp|specialty-compliance";

describe("a doctor's specialty, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; sub?: string; tenant?: string } = {},
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token(opts.sub ?? REP)}`,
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
        await tx.query("ALTER TABLE crm.config_change DISABLE TRIGGER USER");
        await tx.query(
          "DELETE FROM crm.config_change WHERE tenant_id = $1 AND table_name IN ('doctor_specialty', 'contact_specialty')",
          [t],
        );
        await tx.query("ALTER TABLE crm.config_change ENABLE TRIGGER USER");
        for (const table of [
          "contact_specialty", "doctor_specialty", "account_assignment", "territory_assignment", "account_snapshot",
          "contact_snapshot",
        ]) {
          await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [t]);
        }
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [t]);
      });
    }
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — doctor specialty");
    await registerFixtureTenant(fx, OTHER, "api — doctor specialty, other");
    api = await startApi({ pool: p, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();

    await withTenantContext(fx, TENANT, async (tx) => {
      const admins = await fixtureApprovers(tx, TENANT, "administrator");
      const { rows: k } = await tx.query<{ id: string }>(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
         VALUES ($1, $2, 'SPC-C1', 'Compliance Officer', 'active')
         ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name
         RETURNING id`,
        [TENANT, KEEPER],
      );
      await tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
         SELECT $1, $2, 'compliance', $3, CURRENT_DATE - 1, 'keeps the doctors'' specialties for medical affairs'
          WHERE NOT EXISTS (SELECT 1 FROM crm.rep_role WHERE tenant_id = $1 AND rep_profile_id = $2 AND role = 'compliance')`,
        [TENANT, k[0]!.id, admins.proposer],
      );
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
         VALUES ($1, $2, 'SPC-R1', 'Specialty Rep', 'active')
         ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name
         RETURNING id`,
        [TENANT, REP],
      );
      const rep = rows[0]!.id;
      const { rows: t } = await tx.query<{ id: string }>(
        "INSERT INTO crm.territory (tenant_id, code, name) VALUES ($1, 'SPC-P1', 'Heliopolis') RETURNING id",
        [TENANT],
      );
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'primary', '2026-01-01')`,
        [TENANT, t[0]!.id, rep],
      );
      await tx.query(
        "INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from) VALUES ($1, 'acct_spc', $2, '2026-01-01')",
        [TENANT, t[0]!.id],
      );
      await tx.query("INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name) VALUES ($1, 'acct_spc', 'Heliopolis Clinic')", [TENANT]);
      await tx.query(
        `INSERT INTO crm.contact_snapshot (tenant_id, erp_contact_id, erp_account_id, given_name, family_name, title, is_primary, name_withheld)
         VALUES ($1, 'ct_heart', 'acct_spc', 'Hana', 'Saleh', 'Consultant', true, false),
                ($1, 'ct_skin', 'acct_spc', 'Omar', 'Farouk', 'Specialist', false, false),
                ($1, 'ct_none', 'acct_spc', 'Laila', 'Nabil', 'Head of department', false, false)`,
        [TENANT],
      );
    });
  });

  afterAll(async () => {
    await cleanup();
    await api?.close();
    fx?.release();
    await p?.end();
  });

  const REASON = "the medical affairs list for this year";
  let cardio = "";
  let derm = "";

  it("keeps the company's list in two languages, by an administrator with a reason", async () => {
    expect((await call("GET", "/v1/specialties")).body.data).toEqual([]);
    expect((await call("POST", "/v1/admin/specialties/starter", { body: { reason: REASON } })).status).toBe(403);
    expect((await call("POST", "/v1/admin/specialties/starter", { body: {}, sub: ADMIN })).status).toBe(422);
    const starter = await call("POST", "/v1/admin/specialties/starter", { body: { reason: REASON }, sub: ADMIN });
    expect(starter.status, JSON.stringify(starter.body)).toBe(200);
    expect(starter.body.added.length).toBeGreaterThan(10);
    // Loading again adds nothing: what the company has is kept, renamed entries included.
    expect((await call("POST", "/v1/admin/specialties/starter", { body: { reason: REASON }, sub: ADMIN })).body.added).toEqual([]);

    const list = (await call("GET", "/v1/specialties")).body.data;
    const byCode = new Map(list.map((s: any) => [s.code, s]));
    expect(byCode.get("CARDIO")).toMatchObject({ nameEn: "Cardiology", active: true });
    expect((byCode.get("CARDIO") as any).nameAr).toMatch(/[\u0600-\u06FF]/);
    cardio = (byCode.get("CARDIO") as any).id;
    derm = (byCode.get("DERM") as any).id;

    // A code is the company's own, once.
    const dup = await call("POST", "/v1/admin/specialties", {
      body: { code: "CARDIO", nameEn: "Cardiology again", nameAr: "أمراض القلب", reason: REASON },
      sub: ADMIN,
    });
    expect(dup.status, JSON.stringify(dup.body)).toBe(409);
    const own = await call("POST", "/v1/admin/specialties", {
      body: { code: "TROP", nameEn: "Tropical medicine", nameAr: "طب المناطق الحارة", reason: REASON },
      sub: ADMIN,
    });
    expect(own.status, JSON.stringify(own.body)).toBe(201);

    // Every change to the list is in the configuration log with its author and reason.
    const logged = await sql<{ reason: string; action: string }>(
      "SELECT reason, action FROM crm.config_change WHERE table_name = 'doctor_specialty' AND row_key->>'id' = $1",
      [own.body.specialty.id],
    );
    expect(logged).toEqual([{ reason: REASON, action: "created" }]);

    // Another company sees none of it: the list is the company's own, under row security.
    expect(await sql("SELECT 1 FROM crm.doctor_specialty", [], OTHER)).toEqual([]);
  });

  it("files a doctor by compliance or an administrator, with who and why, and refuses a rep", async () => {
    expect((await call("PUT", "/v1/doctors/ct_heart/specialty", { body: { specialtyId: cardio, reason: REASON } })).status).toBe(403);
    const filed = await call("PUT", "/v1/doctors/ct_heart/specialty", {
      body: { specialtyId: cardio, reason: "board certificate seen at the March visit" },
      sub: KEEPER,
    });
    expect(filed.status, JSON.stringify(filed.body)).toBe(200);
    expect(filed.body.specialty).toMatchObject({ code: "CARDIO", reason: "board certificate seen at the March visit", setBy: "Compliance Officer" });
    expect(
      (await call("PUT", "/v1/doctors/ct_skin/specialty", { body: { specialtyId: derm, reason: "dermatology clinic on the door" }, sub: ADMIN }))
        .status,
    ).toBe(200);

    // A contact the mirror does not hold, and an entry of the list that does not exist.
    expect(
      (await call("PUT", "/v1/doctors/ct_ghost/specialty", { body: { specialtyId: cardio, reason: REASON }, sub: KEEPER })).status,
    ).toBe(404);
    expect(
      (
        await call("PUT", "/v1/doctors/ct_none/specialty", {
          body: { specialtyId: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9e01", reason: REASON },
          sub: KEEPER,
        })
      ).status,
    ).toBe(404);
  });

  it("shows it on the list, searches it, and filters by it — falling back to the title when unset", async () => {
    const all = (await call("GET", "/v1/doctors")).body.data;
    const heart = all.find((d: any) => d.contactId === "ct_heart");
    const none = all.find((d: any) => d.contactId === "ct_none");
    expect(heart.specialty).toMatchObject({ code: "CARDIO", nameEn: "Cardiology" });
    expect(none.specialty).toBeNull();
    expect(none.title).toBe("Head of department");

    const filtered = (await call("GET", `/v1/doctors?specialty=${cardio}`)).body.data.map((d: any) => d.contactId);
    expect(filtered).toEqual(["ct_heart"]);
    const unfiled = (await call("GET", "/v1/doctors?specialty=none")).body.data.map((d: any) => d.contactId);
    expect(unfiled).toEqual(["ct_none"]);
    const searched = (await call("GET", `/v1/doctors?q=${encodeURIComponent("cardiology")}`)).body.data.map((d: any) => d.contactId);
    expect(searched).toEqual(["ct_heart"]);
    expect((await call("GET", "/v1/doctors?specialty=01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9e01")).status).toBe(404);

    const detail = (await call("GET", "/v1/doctors/ct_heart")).body;
    expect(detail.specialty).toMatchObject({ code: "CARDIO", reason: "board certificate seen at the March visit" });
    expect(detail.canSetSpecialty).toBe(false);
  });

  it("retires an entry: doctors filed keep it, no new doctor may be filed under it, and a filing can be cleared", async () => {
    const retired = await call("PATCH", `/v1/admin/specialties/${derm}`, { body: { active: false, reason: "merged into skin and aesthetics" }, sub: ADMIN });
    expect(retired.status, JSON.stringify(retired.body)).toBe(200);
    expect((await call("GET", "/v1/specialties")).body.data.map((s: any) => s.id)).not.toContain(derm);
    expect((await call("GET", "/v1/specialties?includeRetired=true")).body.data.map((s: any) => s.id)).toContain(derm);
    // Kept on the doctor already filed, and refused for a new one.
    const skin = (await call("GET", "/v1/doctors")).body.data.find((d: any) => d.contactId === "ct_skin");
    expect(skin.specialty).toMatchObject({ code: "DERM", active: false });
    const refused = await call("PUT", "/v1/doctors/ct_none/specialty", { body: { specialtyId: derm, reason: REASON }, sub: KEEPER });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);

    const cleared = await call("PUT", "/v1/doctors/ct_heart/specialty", { body: { specialtyId: null, reason: "certificate expired, not renewed" }, sub: KEEPER });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.specialty).toBeNull();
    const history = await sql<{ reason: string }>(
      "SELECT reason FROM crm.config_change WHERE table_name = 'contact_specialty' AND row_key->>'erp_contact_id' = 'ct_heart' ORDER BY changed_at",
    );
    expect(history.map((h) => h.reason)).toEqual(["board certificate seen at the March visit", "certificate expired, not renewed"]);
    // A code is fixed once given: renaming is a name, not a code.
    await expect(sql("UPDATE crm.doctor_specialty SET code = 'CARDIO2' WHERE id = $1", [cardio])).rejects.toThrow(/doctor-specialty-code-fixed/);
  });
});
