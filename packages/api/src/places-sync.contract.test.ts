import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, fixtureApprovers, registerFixtureTenant } from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * Places captured offline (0200, docs/ADR-0020) through the real API, as `crm_app`, against a real
 * Postgres: a batch of pins, pharmacies and links replayed later, decided in order against the
 * register as it is when it arrives; the same batch replayed again; a pin somebody else set
 * meanwhile winning, with the reason the rep is shown; the import reason kept with each pin an
 * import writes; and the administrator's view of a pharmacy's territory.
 *
 * Tenant id derived from the migration number, as 0135's suite does.
 */
const TENANT = "fb200000-0000-4000-8000-000000000200";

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

const REP = "idp|offline-places-rep";
const MANAGER = "idp|offline-places-manager";
const ADMIN = "fixture-four-eyes-administrator-proposer";

const PRACTICE = { latitude: 30.0444, longitude: 31.2357 };
const north = (m: number): { latitude: number; longitude: number } => ({
  latitude: Number((PRACTICE.latitude + m / 111_195).toFixed(6)),
  longitude: PRACTICE.longitude,
});
const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();
const today = (): string => new Date().toISOString().slice(0, 10);

const MY_TABLES = [
  "prescriber_pharmacy_link", "place_location_change", "place_location", "pharmacy_assignment", "pharmacy",
];

describe("places captured offline, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let ids: { rep: string; manager: string; patch: string; other: string };

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; sub?: string } = {},
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token(opts.sub ?? REP)}`,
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
  };

  const sql = <T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> =>
    withTenantContext(fx, TENANT, async (tx) => (await tx.query<T>(text, params)).rows);

  const cleanup = async (): Promise<void> => {
    await withTenantContext(fx, TENANT, async (tx) => {
      for (const table of [...MY_TABLES, "config_change"]) await tx.query(`ALTER TABLE crm.${table} DISABLE TRIGGER USER`);
      for (const table of [...MY_TABLES, "account_assignment", "territory_assignment", "account_snapshot"]) {
        await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [TENANT]);
      }
      await tx.query("DELETE FROM crm.config_change WHERE tenant_id = $1 AND table_name IN ('pharmacy_assignment', 'pharmacy')", [TENANT]);
      await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1 AND kind = 'place_link_redirected'", [TENANT]);
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1 AND parent_id IS NOT NULL", [TENANT]);
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [TENANT]);
      for (const table of [...MY_TABLES, "config_change"]) await tx.query(`ALTER TABLE crm.${table} ENABLE TRIGGER USER`);
    });
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — places captured offline");
    api = await startApi({ pool: p, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();

    ids = await withTenantContext(fx, TENANT, async (tx) => {
      await fixtureApprovers(tx, TENANT, "administrator");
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
      const r = await rep(REP, "OFP-R1", "Offline Rep");
      const m = await rep(MANAGER, "OFP-M1", "Offline Manager");
      const terr = async (code: string, parent: string | null): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            "INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1, $2, $2, $3) RETURNING id",
            [TENANT, code, parent],
          )
        ).rows[0]!.id;
      const region = await terr("OFP-REG", null);
      const patch = await terr("OFP-P1", region);
      const other = await terr("OFP-P2", region);
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'manager', '2026-01-01'), ($1, $4, $5, 'primary', '2026-01-01')`,
        [TENANT, region, m, patch, r],
      );
      const accounts = ["acct_ofp_a", "acct_ofp_b", "acct_ofp_c", "acct_ofp_import"];
      for (const a of accounts) {
        await tx.query(
          "INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from) VALUES ($1, $2, $3, '2026-01-01')",
          [TENANT, a, patch],
        );
        await tx.query("INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name) VALUES ($1, $2, $3)", [
          TENANT,
          a,
          `Clinic ${a.slice(-1).toUpperCase()}`,
        ]);
      }
      return { rep: r, manager: m, patch, other };
    });
  });

  afterAll(async () => {
    await cleanup();
    await api?.close();
    fx?.release();
    await p?.end();
  });

  const pharmacyId = randomUUID();
  const pinA = randomUUID();
  const linkId = randomUUID();
  const pinB = randomUUID();
  let batch: unknown[] = [];

  it("replays a batch in order, each item against the register as it is now; a pin set meanwhile wins", async () => {
    // While the rep was offline, the manager pinned clinic B.
    expect((await call("PUT", "/v1/places/accounts/acct_ofp_b/location", { body: north(1000), sub: MANAGER })).status).toBe(201);

    batch = [
      { kind: "pharmacy", id: pharmacyId, name: "Offline Corner Pharmacy", city: "Cairo", location: { ...north(150), accuracyM: 8 }, capturedAt: hoursAgo(3) },
      { kind: "pin", id: pinA, target: { kind: "account", accountId: "acct_ofp_a" }, location: { ...north(0), accuracyM: 12 }, capturedAt: hoursAgo(3), seen: null },
      { kind: "link", id: linkId, accountId: "acct_ofp_a", pharmacyId, sharePct: 70, validFrom: today(), capturedAt: hoursAgo(3) },
      { kind: "pin", id: pinB, target: { kind: "account", accountId: "acct_ofp_b" }, location: north(20), capturedAt: hoursAgo(3), seen: null },
    ];
    const res = await call("POST", "/v1/sync/places", { body: { items: batch } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ accepted: 3, rejected: 1 });
    expect(res.body.results.map((r: any) => [r.id, r.ok, r.outcome ?? r.type])).toEqual([
      [pharmacyId, true, "added"],
      [pinA, true, "set"],
      [linkId, true, "linked"],
      [pinB, false, "conflict"],
    ]);
    const refused = res.body.results[3].error as string;
    expect(refused).toContain("Offline Manager pinned it on");
    expect(refused).toContain("their pin stands");
    expect(refused).toMatch(/\b\d{3} m from the point you captured/);

    // The device's capture time is the pin's, and the server says when it arrived.
    const place = (await call("GET", "/v1/places/accounts/acct_ofp_a")).body.place;
    expect(place).toMatchObject({ source: "field_capture", latitude: PRACTICE.latitude });
    expect(new Date(place.capturedAt).getTime()).toBeLessThan(Date.now() - 2.5 * 3_600_000);
    expect(new Date(place.receivedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const [row] = await sql<{ id: string }>("SELECT id FROM crm.place_location WHERE erp_account_id = 'acct_ofp_a'");
    expect(row!.id).toBe(pinA);
    expect((await call("GET", "/v1/places/accounts/acct_ofp_b")).body.place.latitude).toBe(north(1000).latitude);
  });

  it("decides the same batch again without writing anything twice", async () => {
    const res = await call("POST", "/v1/sync/places", { body: { items: batch } });
    expect(res.body.results.map((r: any) => r.outcome ?? r.type)).toEqual(["replayed", "set", "replayed", "conflict"]);
    expect(await sql("SELECT 1 FROM crm.pharmacy WHERE id = $1", [pharmacyId])).toHaveLength(1);
    expect(await sql("SELECT 1 FROM crm.prescriber_pharmacy_link WHERE erp_account_id = 'acct_ofp_a'")).toHaveLength(1);
    expect(await sql("SELECT 1 FROM crm.place_location WHERE erp_account_id = 'acct_ofp_a'")).toHaveLength(1);
  });

  it("turns a move proposed offline into a proposal only if the pin is still where the rep saw it", async () => {
    expect((await call("PUT", "/v1/places/accounts/acct_ofp_c/location", { body: PRACTICE })).status).toBe(201);
    const move = randomUUID();
    const proposed = await call("POST", "/v1/sync/places", {
      body: {
        items: [
          {
            kind: "pin", id: move, target: { kind: "account", accountId: "acct_ofp_c" }, location: north(300),
            capturedAt: hoursAgo(1), seen: PRACTICE, reason: "the practice moved to the tower across the road",
          },
        ],
      },
    });
    expect(proposed.body.results[0]).toMatchObject({ ok: true, outcome: "proposed" });
    expect(await sql("SELECT 1 FROM crm.place_location_change WHERE id = $1", [move])).toHaveLength(1);
    // The proposal keeps when the rep captured it, not only when it arrived (0226, docs/ADR-0022).
    const pending = (await call("GET", "/v1/places/accounts/acct_ofp_c")).body.place.pendingChange;
    expect(pending.id).toBe(move);
    expect(new Date(pending.capturedAt).getTime()).toBeLessThan(Date.now() - 0.9 * 3_600_000);
    expect(new Date(pending.proposedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    // A second proposal for a pin the rep saw somewhere it no longer is: refused with why.
    const stale = await call("POST", "/v1/sync/places", {
      body: {
        items: [
          {
            kind: "pin", id: randomUUID(), target: { kind: "account", accountId: "acct_ofp_c" }, location: north(500),
            capturedAt: hoursAgo(1), seen: north(50), reason: "another idea about where the practice is",
          },
        ],
      },
    });
    expect(stale.body.results[0]).toMatchObject({ ok: false, type: "conflict" });
    expect(stale.body.results[0].error).toContain("the pin was moved after you proposed this");
  });

  it("dates a move captured on a fast clock to its arrival, and refuses a direct write from the future", async () => {
    // Clinic B's pin is the manager's; a move proposal from the rep, captured "tomorrow".
    const fast = randomUUID();
    const res = await call("POST", "/v1/sync/places", {
      body: {
        items: [
          {
            kind: "pin", id: fast, target: { kind: "account", accountId: "acct_ofp_b" }, location: north(1400),
            capturedAt: new Date(Date.now() + 86_400_000).toISOString(), seen: north(1000),
            reason: "the clinic is at the far end of the block, not the near one",
          },
        ],
      },
    });
    expect(res.body.results[0], JSON.stringify(res.body)).toMatchObject({ ok: true, outcome: "proposed" });
    const [row] = await sql<{ late: boolean }>(
      "SELECT captured_at <= now() AS late FROM crm.place_location_change WHERE id = $1",
      [fast],
    );
    expect(row!.late).toBe(true);
    // A writer that bypasses the API cannot date a proposal more than five minutes ahead.
    // Clinic A's pin, which has no proposal waiting.
    const [pin] = await sql<{ id: string }>("SELECT id FROM crm.place_location WHERE erp_account_id = 'acct_ofp_a'");
    await expect(
      sql(
        `INSERT INTO crm.place_location_change
           (tenant_id, place_location_id, latitude, longitude, distance_moved_m, reason, proposed_by, captured_at)
         VALUES ($1, $2, 30.05, 31.24, 10, 'written straight to the table', $3, now() + interval '1 hour')`,
        [TENANT, pin!.id, ids.rep],
      ),
    ).rejects.toThrow(/place-change-captured-future/);
    // The refusal is about the future, not about the column: a time two minutes ahead is within the
    // allowance a phone clock gets.
    await withTenantContext(fx, TENANT, async (tx) => {
      await tx.query("SAVEPOINT near");
      await tx.query(
        `INSERT INTO crm.place_location_change
           (tenant_id, place_location_id, latitude, longitude, distance_moved_m, reason, proposed_by, captured_at)
         VALUES ($1, $2, 30.05, 31.24, 10, 'two minutes ahead is a clock, not a lie', $3, now() + interval '2 minutes')`,
        [TENANT, pin!.id, ids.rep],
      );
      await tx.query("ROLLBACK TO SAVEPOINT near");
    });
  });

  it("says which pharmacy a duplicate is when there is exactly one, and why not when there is none to name", async () => {
    // The pharmacy from the first batch is the rep's own pending one: an add of the same name
    // within 75 m names it, so the queued link can move to it.
    const twin = randomUUID();
    const one = await call("POST", "/v1/sync/places", {
      body: { items: [{ kind: "pharmacy", id: twin, name: "Offline Corner Pharmacy", location: north(160), capturedAt: hoursAgo(1) }] },
    });
    expect(one.body.results[0], JSON.stringify(one.body)).toMatchObject({ ok: false, type: "conflict", duplicateOf: pharmacyId });
    // A second, distinct pharmacy of that name nearby makes the match ambiguous: no target, and
    // the sentence says so.
    const second = await call("POST", "/v1/sync/places", {
      body: {
        items: [
          { kind: "pharmacy", id: randomUUID(), name: "Offline Corner Pharmacy", location: north(140), capturedAt: hoursAgo(1), confirmDistinct: true },
        ],
      },
    });
    expect(second.body.results[0], JSON.stringify(second.body)).toMatchObject({ ok: true, outcome: "added" });
    const ambiguous = await call("POST", "/v1/sync/places", {
      body: { items: [{ kind: "pharmacy", id: randomUUID(), name: "Offline Corner Pharmacy", location: north(150), capturedAt: hoursAgo(1) }] },
    });
    expect(ambiguous.body.results[0]).toMatchObject({ ok: false, type: "conflict" });
    expect(ambiguous.body.results[0].duplicateOf).toBeUndefined();
    expect(ambiguous.body.results[0].error).toContain("2 pharmacies of that name are within 75 m");
    // Another rep's pending pharmacy is not one this rep may link to: refused, and not named.
    const others = await call("POST", "/v1/sync/places", {
      body: { items: [{ kind: "pharmacy", id: randomUUID(), name: "Offline Corner Pharmacy", location: north(150), capturedAt: hoursAgo(1) }] },
      sub: MANAGER,
    });
    expect(others.body.results[0]).toMatchObject({ ok: false, type: "conflict" });
    expect(others.body.results[0].duplicateOf).toBeUndefined();
  });

  it("keeps on a link that it was moved from a refused duplicate, shows it on the doctor's page, and tells the rep once (docs/ADR-0026)", async () => {
    const refusedId = randomUUID();
    const moved = randomUUID();
    const reason = "Offline Corner Pharmacy is already in the register 10 m from here";
    const item = {
      kind: "link",
      id: moved,
      accountId: "acct_ofp_c",
      pharmacyId,
      validFrom: today(),
      capturedAt: hoursAgo(1),
      redirectedFrom: { pharmacyId: refusedId, pharmacyName: "Offline Corner Pharmacy", reason },
    };
    const res = await call("POST", "/v1/sync/places", { body: { items: [item] } });
    expect(res.body.results[0], JSON.stringify(res.body)).toMatchObject({ ok: true, outcome: "linked" });
    const links = (await call("GET", "/v1/accounts/acct_ofp_c/pharmacy-links")).body.data;
    expect(links.find((l: any) => l.id === moved)?.redirectedFrom).toEqual({ pharmacyId: refusedId, pharmacyName: "Offline Corner Pharmacy", reason });
    // An ordinary link carries none.
    const plain = (await call("GET", "/v1/accounts/acct_ofp_a/pharmacy-links")).body.data;
    expect(plain.every((l: any) => l.redirectedFrom === null)).toBe(true);

    const told = await sql<{ subject: string; body: string; recipient: string }>(
      "SELECT subject, body, recipient_rep_profile_id::text AS recipient FROM crm.notification WHERE kind = 'place_link_redirected'",
    );
    expect(told).toHaveLength(1);
    expect(told[0]!.recipient).toBe(ids.rep);
    expect(told[0]!.body).toContain(reason);
    expect(told[0]!.body).toContain("Offline Corner Pharmacy");

    // The same item again is a replay: nothing written twice, nobody told twice.
    const again = await call("POST", "/v1/sync/places", { body: { items: [item] } });
    expect(again.body.results[0]).toMatchObject({ ok: true, outcome: "replayed" });
    expect(await sql("SELECT 1 FROM crm.notification WHERE kind = 'place_link_redirected'")).toHaveLength(1);

    // A redirect cannot name the pharmacy it went to, nor a pharmacy that is in the register: the
    // claim would be false, and the link is refused rather than mislabelled.
    const self = await call("POST", "/v1/sync/places", {
      body: { items: [{ ...item, id: randomUUID(), accountId: "acct_ofp_b", redirectedFrom: { ...item.redirectedFrom, pharmacyId } }] },
    });
    expect(self.body.results[0]).toMatchObject({ ok: false });
    const other = randomUUID();
    expect(
      (
        await call("POST", "/v1/sync/places", {
          body: { items: [{ kind: "pharmacy", id: other, name: "Far Away Pharmacy", location: north(5000), capturedAt: hoursAgo(1) }] },
        })
      ).body.results[0],
    ).toMatchObject({ ok: true, outcome: "added" });
    const real = await call("POST", "/v1/sync/places", {
      body: { items: [{ ...item, id: randomUUID(), accountId: "acct_ofp_b", pharmacyId: other, redirectedFrom: { ...item.redirectedFrom, pharmacyId } }] },
    });
    expect(real.body.results[0], JSON.stringify(real.body)).toMatchObject({ ok: false });
    expect(real.body.results[0].error).toContain("is a pharmacy in the register");
    // And it is part of the link's fixed identity.
    await expect(sql("UPDATE crm.prescriber_pharmacy_link SET redirected_reason = 'something else entirely' WHERE id = $1", [moved])).rejects.toThrow(
      /pharmacy-link-fixed/,
    );
  });

  it("accepts a link somebody else recorded meanwhile, and a pin already at the point", async () => {
    const res = await call("POST", "/v1/sync/places", {
      body: {
        items: [
          { kind: "link", id: randomUUID(), accountId: "acct_ofp_a", pharmacyId, validFrom: today(), capturedAt: hoursAgo(1) },
          { kind: "pin", id: randomUUID(), target: { kind: "account", accountId: "acct_ofp_a" }, location: north(0), capturedAt: hoursAgo(1), seen: null },
        ],
      },
    });
    expect(res.body.results.map((r: any) => r.outcome)).toEqual(["already_linked", "already_there"]);
  });

  it("refuses a capture time in the future and an item for a doctor the rep does not cover", async () => {
    const res = await call("POST", "/v1/sync/places", {
      body: {
        items: [
          { kind: "pin", id: randomUUID(), target: { kind: "account", accountId: "acct_not_mine" }, location: north(0), capturedAt: hoursAgo(1), seen: null },
        ],
      },
    });
    expect(res.body.results[0]).toMatchObject({ ok: false, type: "not_found" });
    await expect(
      sql(
        `INSERT INTO crm.place_location (tenant_id, place_kind, erp_account_id, latitude, longitude, source, captured_by, captured_at)
         VALUES ($1, 'account', 'acct_ofp_import', 30, 31, 'field_capture', $2, now() + interval '1 hour')`,
        [TENANT, ids.rep],
      ),
    ).rejects.toThrow(/place-location-captured-future/);
  });

  it("keeps the reason an import was run with every pin it writes, and shows it in the history", async () => {
    const reason = "the clinics list the regional office sent on Monday";
    const res = await call("POST", "/v1/admin/places/import", {
      body: { csv: `erp_account_id,latitude,longitude\nacct_ofp_import,30.05,31.24`, reason },
      sub: ADMIN,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data[0].outcome).toBe("pinned");
    const place = (await call("GET", "/v1/places/accounts/acct_ofp_import")).body.place;
    expect(place).toMatchObject({ source: "import", importReason: reason });
    await expect(
      sql(
        `INSERT INTO crm.place_location (tenant_id, place_kind, erp_account_id, latitude, longitude, source, captured_by)
         VALUES ($1, 'account', 'acct_ofp_import_2', 30, 31, 'import', $2)`,
        [TENANT, ids.rep],
      ),
    ).rejects.toThrow(/place-location-import-reason/);
    await expect(
      sql("UPDATE crm.place_location SET import_reason = 'rewriting why it was imported' WHERE erp_account_id = 'acct_ofp_import'"),
    ).rejects.toThrow(/place-location/);
  });

  it("lets an administrator correct a pharmacy and set its territory, with the reason kept", async () => {
    expect((await call("GET", `/v1/admin/pharmacies/${pharmacyId}/territory`)).status).toBe(403);
    const before = await call("GET", `/v1/admin/pharmacies/${pharmacyId}/territory`, { sub: ADMIN });
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.territories.map((t: any) => t.code)).toEqual(["OFP-P1", "OFP-P2", "OFP-REG"]);
    expect(before.body.assignments).toEqual([]);

    // A correction says why (0226, docs/ADR-0022): without a reason it is refused and nothing moves.
    const unexplained = await call("PATCH", `/v1/admin/pharmacies/${pharmacyId}`, {
      body: { name: "Offline Corner Pharmacy (Korba)" },
      sub: ADMIN,
    });
    expect(unexplained.status, JSON.stringify(unexplained.body)).toBe(422);
    expect(unexplained.body.errors).toMatchObject({ reason: "Required" });
    const patched = await call("PATCH", `/v1/admin/pharmacies/${pharmacyId}`, {
      body: { name: "Offline Corner Pharmacy (Korba)", phone: "+20 2 2418 0000", reason: "the owner renamed the shop after the Korba move" },
      sub: ADMIN,
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.pharmacy).toMatchObject({ name: "Offline Corner Pharmacy (Korba)", phone: "+20 2 2418 0000" });
    const corrections = await call("GET", `/v1/admin/pharmacies/${pharmacyId}/corrections`, { sub: ADMIN });
    expect(corrections.status, JSON.stringify(corrections.body)).toBe(200);
    expect(corrections.body.data).toHaveLength(1);
    expect(corrections.body.data[0]).toMatchObject({ reason: "the owner renamed the shop after the Korba move" });
    expect(corrections.body.data[0].changes.map((c: any) => c.field).sort()).toEqual(["name", "phone"]);
    expect(corrections.body.data[0].changes.find((c: any) => c.field === "name")).toMatchObject({
      from: "Offline Corner Pharmacy",
      to: "Offline Corner Pharmacy (Korba)",
    });
    expect((await call("GET", `/v1/admin/pharmacies/${pharmacyId}/corrections`)).status).toBe(403);

    const put = await call("PUT", `/v1/admin/pharmacies/${pharmacyId}/territory`, {
      body: { territoryId: ids.other, validFrom: today(), reason: "Korba moved to the second patch this quarter" },
      sub: ADMIN,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const after = (await call("GET", `/v1/admin/pharmacies/${pharmacyId}/territory`, { sub: ADMIN })).body;
    expect(after.assignments).toHaveLength(1);
    expect(after.assignments[0]).toMatchObject({ territoryCode: "OFP-P2", reason: "Korba moved to the second patch this quarter" });
  });
});
