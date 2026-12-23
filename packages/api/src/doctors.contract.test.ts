import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, registerFixtureTenant } from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * Doctors by name (0170, docs/ADR-0017) through the real API, as `crm_app`, against a real
 * Postgres: the list scoped to the accounts the caller covers, the search by name in English and
 * Arabic (folded), the territory filter, the lookup that turns ids into names, a withheld name,
 * the freshness every answer carries — and the rule that refuses a decision naming a doctor the
 * mirror does not hold, only once the mirror has synced.
 *
 * Tenant ids derived from the migration number, as 0135's are.
 */
const TENANT = "fb170000-0000-4000-8000-000000000170";
const OTHER = "fb170001-0000-4000-8000-000000000170";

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

const REP = "idp|doctors-rep";
const MANAGER = "idp|doctors-manager";
const OUTSIDER = "idp|doctors-outsider";

describe("doctors, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let ids: { rep: string; patch: string; patch2: string; cycle: string };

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
        for (const table of ["place_location", "call_plan_target", "call_plan", "visit"]) {
          await tx.query(`ALTER TABLE crm.${table} DISABLE TRIGGER USER`);
        }
        for (const table of [
          "place_location", "call_plan_target", "call_plan", "cycle", "visit_product", "visit",
          "account_assignment", "territory_assignment", "account_snapshot", "contact_snapshot", "snapshot_freshness",
        ]) {
          await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [t]);
        }
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1 AND parent_id IS NOT NULL", [t]);
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [t]);
        for (const table of ["place_location", "call_plan_target", "call_plan", "visit"]) {
          await tx.query(`ALTER TABLE crm.${table} ENABLE TRIGGER USER`);
        }
      });
    }
  };

  /** Marks the contact mirror as synced (or failing) for the tenant, as a refresh would. */
  const markSynced = (ok: boolean): Promise<unknown> =>
    sql(
      `INSERT INTO crm.snapshot_freshness (tenant_id, snapshot, last_refresh_at, last_success_at, rows_synced, last_error)
       VALUES ($1, 'contact', now(), CASE WHEN $2 THEN now() END, 0, CASE WHEN $2 THEN NULL ELSE 'boom' END)
       ON CONFLICT (tenant_id, snapshot) DO UPDATE SET
         last_refresh_at = now(),
         last_success_at = CASE WHEN $2 THEN now() ELSE crm.snapshot_freshness.last_success_at END,
         last_error = CASE WHEN $2 THEN NULL ELSE 'boom' END`,
      [TENANT, ok],
    );

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — doctors");
    await registerFixtureTenant(fx, OTHER, "api — doctors, other");
    api = await startApi({ pool: p, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();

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
      const r = await rep(REP, "DOC-R1", "Doctors Rep");
      const m = await rep(MANAGER, "DOC-M1", "Doctors Manager");
      const o = await rep(OUTSIDER, "DOC-O1", "Doctors Outsider");
      const terr = async (code: string, name: string, parent: string | null): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            "INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1, $2, $3, $4) RETURNING id",
            [TENANT, code, name, parent],
          )
        ).rows[0]!.id;
      const region = await terr("DOC-REG", "Cairo region", null);
      const patch = await terr("DOC-P1", "Heliopolis", region);
      const patch2 = await terr("DOC-P2", "Maadi", region);
      const far = await terr("DOC-FAR", "Alexandria", null);
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'manager', '2026-01-01'), ($1, $4, $5, 'primary', '2026-01-01'),
                ($1, $6, $5, 'primary', '2026-01-01'), ($1, $7, $8, 'primary', '2026-01-01')`,
        [TENANT, region, m, patch, r, patch2, far, o],
      );
      await tx.query(
        `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
         VALUES ($1, 'acct_helio', $2, '2026-01-01'), ($1, 'acct_maadi', $3, '2026-01-01'),
                ($1, 'acct_alex', $4, '2026-01-01')`,
        [TENANT, patch, patch2, far],
      );
      await tx.query(
        `INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name)
         VALUES ($1, 'acct_helio', 'Heliopolis Cardiology'), ($1, 'acct_maadi', 'Maadi Clinic'),
                ($1, 'acct_alex', 'Alexandria Hospital')`,
        [TENANT],
      );
      await tx.query(
        `INSERT INTO crm.contact_snapshot (tenant_id, erp_contact_id, erp_account_id, given_name, family_name, title, is_primary, name_withheld)
         VALUES ($1, 'ct_hana', 'acct_helio', 'Hana', 'Saleh', 'Cardiologist', true, false),
                ($1, 'ct_ahmed', 'acct_helio', 'أحمد', 'الشامي', 'استشاري', false, false),
                ($1, 'ct_omar', 'acct_maadi', 'Omar', 'Farouk', NULL, true, false),
                ($1, 'ct_hidden', 'acct_maadi', NULL, NULL, NULL, false, true),
                ($1, 'ct_alex', 'acct_alex', 'Hana', 'Elsewhere', NULL, true, false)`,
        [TENANT],
      );
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on, status)
         VALUES ($1, 'DOC-C1', 'Doctors cycle', CURRENT_DATE - 10, CURRENT_DATE + 20, 'active') RETURNING id`,
        [TENANT],
      );
      return { rep: r, patch, patch2, cycle: rows[0]!.id };
    });
  });

  afterAll(async () => {
    await cleanup();
    await api?.close();
    fx?.release();
    await p?.end();
  });

  it("lists the doctors at the accounts the caller covers, by family name, with their accounts", async () => {
    const res = await call("GET", "/v1/doctors");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const contacts = res.body.data.map((d: { contactId: string }) => d.contactId);
    // Latin names sort before Arabic ones in the database's collation; withheld names last.
    expect(contacts).toEqual(["ct_omar", "ct_hana", "ct_ahmed", "ct_hidden"]);
    expect(contacts).not.toContain("ct_alex");
    expect(res.body.data[1]).toMatchObject({
      contactId: "ct_hana",
      accountId: "acct_helio",
      accountName: "Heliopolis Cardiology",
      givenName: "Hana",
      familyName: "Saleh",
      title: "Cardiologist",
      isPrimary: true,
      nameWithheld: false,
    });
    expect(res.body.data[3]).toMatchObject({ contactId: "ct_hidden", givenName: null, familyName: null, nameWithheld: true });
    expect(res.body.territories.map((t: { name: string }) => t.name)).toEqual(["Heliopolis", "Maadi"]);
    expect(res.body.nextOffset).toBeNull();
  });

  it("says the mirror has never synced, and then how fresh it is", async () => {
    const before = await call("GET", "/v1/doctors");
    expect(before.body.freshness).toMatchObject({ level: "never_synced", lastSuccessAt: null });
    await markSynced(true);
    const after = await call("GET", "/v1/doctors");
    expect(after.body.freshness.level).toBe("fresh");
    expect(typeof after.body.freshness.lastSuccessAt).toBe("string");
  });

  it("finds a doctor by name in English, case-folded, and by several words in either order", async () => {
    const one = await call("GET", "/v1/doctors?q=HANA");
    expect(one.body.data.map((d: { contactId: string }) => d.contactId)).toEqual(["ct_hana"]);
    const two = await call("GET", `/v1/doctors?q=${encodeURIComponent("saleh hana")}`);
    expect(two.body.data.map((d: { contactId: string }) => d.contactId)).toEqual(["ct_hana"]);
    const byTitle = await call("GET", "/v1/doctors?q=cardio");
    expect(byTitle.body.data.map((d: { contactId: string }) => d.contactId)).toEqual(["ct_hana"]);
    const none = await call("GET", "/v1/doctors?q=elsewhere");
    expect(none.body.data).toEqual([]);
  });

  it("finds an Arabic name whatever hamza or diacritics the rep types", async () => {
    for (const q of ["احمد", "أحمد", "أَحْمَد", "الشامى"]) {
      const res = await call("GET", `/v1/doctors?q=${encodeURIComponent(q)}`);
      expect(res.body.data.map((d: { contactId: string }) => d.contactId), q).toEqual(["ct_ahmed"]);
    }
  });

  it("treats LIKE's wildcards in a search as text", async () => {
    const res = await call("GET", `/v1/doctors?q=${encodeURIComponent("%")}`);
    expect(res.body.data).toEqual([]);
    const underscore = await call("GET", `/v1/doctors?q=${encodeURIComponent("ct_")}`);
    expect(underscore.body.data).toEqual([]);
  });

  it("narrows to an account and to a territory, and refuses a territory the caller does not see", async () => {
    const acct = await call("GET", "/v1/doctors?account=acct_maadi");
    expect(acct.body.data.map((d: { contactId: string }) => d.contactId)).toEqual(["ct_omar", "ct_hidden"]);
    const terr = await call("GET", `/v1/doctors?territory=${ids.patch}`);
    expect(terr.body.data.map((d: { contactId: string }) => d.contactId)).toEqual(["ct_hana", "ct_ahmed"]);
    const unseen = await call("GET", `/v1/doctors?territory=${randomUUID()}`);
    expect(unseen.status).toBe(404);
  });

  it("pages with limit and offset", async () => {
    const first = await call("GET", "/v1/doctors?limit=2");
    expect(first.body.data).toHaveLength(2);
    expect(first.body.nextOffset).toBe(2);
    const second = await call("GET", "/v1/doctors?limit=2&offset=2");
    expect(second.body.data.map((d: { contactId: string }) => d.contactId)).toEqual(["ct_ahmed", "ct_hidden"]);
    expect(second.body.nextOffset).toBeNull();
  });

  it("looks up names for ids, and answers one way for 'not in the mirror' and 'not yours'", async () => {
    const res = await call("GET", "/v1/doctors?ids=ct_hana,ct_alex,ct_typo,ct_hana");
    expect(res.status).toBe(200);
    expect(res.body.data.map((d: { contactId: string }) => d.contactId)).toEqual(["ct_hana"]);
    expect(res.body.missing).toEqual(["ct_alex", "ct_typo"]);
    expect(res.body.freshness.level).toBe("fresh");
    const bad = await call("GET", "/v1/doctors?ids=not%20an%20id");
    expect(bad.status).toBe(422);
  });

  it("shows a manager their team's doctors through the territory hierarchy, and an outsider none of them", async () => {
    const manager = await call("GET", "/v1/doctors", { sub: MANAGER });
    expect(manager.body.data.map((d: { contactId: string }) => d.contactId).sort()).toEqual(["ct_ahmed", "ct_hana", "ct_hidden", "ct_omar"]);
    const outsider = await call("GET", "/v1/doctors", { sub: OUTSIDER });
    expect(outsider.body.data.map((d: { contactId: string }) => d.contactId)).toEqual(["ct_alex"]);
    const peek = await call("GET", "/v1/doctors/ct_hana", { sub: OUTSIDER });
    expect(peek.status).toBe(404);
  });

  it("opens one doctor with their territories and the caller's visits to them", async () => {
    const visitId = randomUUID();
    const v = await call("POST", "/v1/visits", {
      body: {
        id: visitId,
        erpAccountId: "acct_helio",
        erpContactId: "ct_hana",
        status: "completed",
        occurredAt: new Date().toISOString(),
        outcome: "successful",
      },
    });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    const res = await call("GET", "/v1/doctors/ct_hana");
    expect(res.status).toBe(200);
    expect(res.body.doctor).toMatchObject({ contactId: "ct_hana", givenName: "Hana", accountName: "Heliopolis Cardiology" });
    expect(res.body.territories.map((t: { name: string }) => t.name)).toEqual(["Heliopolis"]);
    expect(res.body.visits.map((x: { id: string }) => x.id)).toEqual([visitId]);
    expect(res.body.freshness.level).toBe("fresh");
  });

  it("records a visit naming a doctor the mirror does not hold: a visit is a record, not a decision", async () => {
    const res = await call("POST", "/v1/visits", {
      body: {
        id: randomUUID(),
        erpAccountId: "acct_helio",
        erpContactId: "ct_gone_from_erp",
        status: "completed",
        occurredAt: new Date().toISOString(),
        outcome: "successful",
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it("refuses a call-plan target and a practice pin naming an unknown doctor or one at another account, once synced", async () => {
    const plan = await call("POST", "/v1/call-plans", { body: { cycleId: ids.cycle } });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const planId = plan.body.id ?? plan.body.plan?.id;

    const unknown = await call("POST", `/v1/call-plans/${planId}/targets`, {
      body: { erpAccountId: "acct_helio", erpContactId: "ct_typo", targetCalls: 2 },
    });
    expect(unknown.status, JSON.stringify(unknown.body)).toBe(422);
    expect(unknown.body.detail).toMatch(/ct_typo is not a contact the ERP has published to the CRM \(contacts last synced \d{4}-\d{2}-\d{2}/);

    const elsewhere = await call("POST", `/v1/call-plans/${planId}/targets`, {
      body: { erpAccountId: "acct_helio", erpContactId: "ct_omar", targetCalls: 2 },
    });
    expect(elsewhere.status).toBe(422);
    expect(elsewhere.body.detail).toMatch(/ct_omar is at account acct_maadi, not at account acct_helio/);

    const good = await call("POST", `/v1/call-plans/${planId}/targets`, {
      body: { erpAccountId: "acct_helio", erpContactId: "ct_hana", targetCalls: 2 },
    });
    expect(good.status, JSON.stringify(good.body)).toBe(201);

    const pin = await call("PUT", "/v1/places/accounts/acct_helio/location", {
      body: { latitude: 30.05, longitude: 31.24, contactId: "ct_typo" },
    });
    expect(pin.status, JSON.stringify(pin.body)).toBe(422);
    const goodPin = await call("PUT", "/v1/places/accounts/acct_helio/location", {
      body: { latitude: 30.05, longitude: 31.24, contactId: "ct_ahmed" },
    });
    expect(goodPin.status, JSON.stringify(goodPin.body)).toBe(201);
  });

  it("lets a supersede copy a target whose doctor has since left the ERP", async () => {
    // The approved plan named ct_left when the ERP still had it; the copy carries that decision.
    // Built by hand with the plan's own triggers off (a DDL step in its own transaction, as the
    // cleanup does), because the lifecycle that reaches `superseded` is not what is under test.
    await sql("ALTER TABLE crm.call_plan DISABLE TRIGGER USER");
    await sql("ALTER TABLE crm.call_plan_target DISABLE TRIGGER USER");
    const [oldPlan, newPlan] = await withTenantContext(fx, TENANT, async (tx) => {
      // The manager's own plans, so the rep's live plan from the test above is not in the way.
      const manager = (await tx.query<{ id: string }>("SELECT id FROM crm.rep_profile WHERE subject = $1", [MANAGER])).rows[0]!.id;
      const mk = async (rev: number, status: string): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id, revision, status)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [TENANT, ids.cycle, manager, rev, status],
          )
        ).rows[0]!.id;
      const a = await mk(10, "withdrawn");
      const b = await mk(11, "draft");
      await tx.query("UPDATE crm.call_plan SET status = 'superseded', superseded_by = $2 WHERE id = $1", [a, b]);
      await tx.query(
        `INSERT INTO crm.call_plan_target (tenant_id, call_plan_id, erp_account_id, erp_contact_id, target_calls)
         VALUES ($1, $2, 'acct_helio', 'ct_left', 1)`,
        [TENANT, a],
      );
      return [a, b];
    });
    await sql("ALTER TABLE crm.call_plan_target ENABLE TRIGGER USER");
    await sql("ALTER TABLE crm.call_plan ENABLE TRIGGER USER");
    await markSynced(true);
    const copied = await sql<{ n: string }>(
      `INSERT INTO crm.call_plan_target (tenant_id, call_plan_id, erp_account_id, erp_contact_id, target_calls)
       SELECT tenant_id, $2, erp_account_id, erp_contact_id, target_calls FROM crm.call_plan_target WHERE call_plan_id = $1
       RETURNING erp_contact_id::text AS n`,
      [oldPlan, newPlan],
    );
    expect(copied.map((r) => r.n)).toEqual(["ct_left"]);
    // A NEW target naming a doctor the ERP does not have is still refused on that plan.
    await expect(
      sql(
        `INSERT INTO crm.call_plan_target (tenant_id, call_plan_id, erp_account_id, erp_contact_id, target_calls)
         VALUES ($1, $2, 'acct_maadi', 'ct_left_too', 1)`,
        [TENANT, newPlan],
      ),
    ).rejects.toThrow(/named-contact: ct_left_too is not a contact/);
  });

  it("checks nothing while the mirror has never synced, so an upgrade does not stop reps", async () => {
    await sql("DELETE FROM crm.snapshot_freshness WHERE tenant_id = $1 AND snapshot = 'contact'", [TENANT]);
    const verdict = await sql<{ v: string }>("SELECT crm.contact_verdict($1, 'ct_typo', 'acct_helio') AS v", [TENANT]);
    expect(verdict[0]!.v).toBe("unchecked");
    await markSynced(false);
    const failing = await sql<{ v: string }>("SELECT crm.contact_verdict($1, 'ct_typo', 'acct_helio') AS v", [TENANT]);
    expect(failing[0]!.v).toBe("unchecked");
    await markSynced(true);
    const known = await sql<{ v: string }>(
      `SELECT crm.contact_verdict($1, 'ct_typo', 'acct_helio') AS a, crm.contact_verdict($1, 'ct_hana', 'acct_helio') AS b,
              crm.contact_verdict($1, 'ct_hana', 'acct_maadi') AS c, crm.contact_verdict($1, 'ct_hana', NULL) AS d`,
      [TENANT],
    );
    expect(known[0]).toEqual({ a: "not_in_mirror", b: "known", c: "other_account", d: "known" });
  });

  it("is tenant-scoped: another tenant's caller sees none of these doctors", async () => {
    const rows = await sql<{ n: string }>("SELECT count(*)::text AS n FROM crm.contact_snapshot", [], OTHER);
    expect(rows[0]!.n).toBe("0");
  });
});
