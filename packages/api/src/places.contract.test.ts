import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, fixtureApprovers, registerFixtureTenant } from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * Places (0135–0137, docs/ADR-0013) through the real API, as `crm_app`, against a real Postgres:
 * the four-eyed pin, the check-in verdict, the pharmacy register and its dedupe, the nearby
 * search, the doctor ↔ pharmacy links and the territory scoping every read carries.
 *
 * Tenant ids derived from the migration number, as 0092–0094's are, so another slice adding a
 * suite at the same time cannot pick the same one.
 */
const TENANT = "fb135000-0000-4000-8000-000000000135";
const OTHER = "fb135001-0000-4000-8000-000000000135";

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

const REP = "idp|places-rep";
const MANAGER = "idp|places-manager";
const OUTSIDER = "idp|places-outsider";
const ADMIN = "fixture-four-eyes-administrator-proposer";

// A practice in Cairo, and points measured from it.
const PRACTICE = { latitude: 30.0444, longitude: 31.2357 };
const north = (m: number): { latitude: number; longitude: number } => ({
  latitude: Number((PRACTICE.latitude + m / 111_195).toFixed(6)),
  longitude: PRACTICE.longitude,
});

const MY_TABLES = [
  "visit_place_check", "prescriber_pharmacy_link", "place_location_change", "place_location",
  "pharmacy_assignment", "pharmacy", "place_policy",
];

describe("places, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let ids: { rep: string; manager: string; outsider: string; patch: string; patch2: string };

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

  const visit = async (accountId: string, checkin: unknown, status = "completed"): Promise<string> => {
    const id = randomUUID();
    const res = await call("POST", "/v1/visits", {
      body: {
        id,
        erpAccountId: accountId,
        status,
        occurredAt: new Date().toISOString(),
        ...(status === "completed" ? { outcome: "successful" } : {}),
        checkin,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return id;
  };

  const cleanup = async (): Promise<void> => {
    for (const t of [TENANT, OTHER]) {
      await withTenantContext(fx, t, async (tx) => {
        for (const table of [...MY_TABLES, "visit", "visit_product", "config_change"]) {
          await tx.query(`ALTER TABLE crm.${table} DISABLE TRIGGER USER`);
        }
        for (const table of [...MY_TABLES, "visit_product", "visit", "account_assignment", "territory_assignment", "account_snapshot"]) {
          await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [t]);
        }
        await tx.query(
          "DELETE FROM crm.config_change WHERE tenant_id = $1 AND table_name IN ('place_policy', 'pharmacy_assignment')",
          [t],
        );
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1 AND parent_id IS NOT NULL", [t]);
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [t]);
        for (const table of [...MY_TABLES, "visit", "visit_product", "config_change"]) {
          await tx.query(`ALTER TABLE crm.${table} ENABLE TRIGGER USER`);
        }
      });
    }
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — places");
    await registerFixtureTenant(fx, OTHER, "api — places, other");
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
      const r = await rep(REP, "PLC-R1", "Places Rep");
      const m = await rep(MANAGER, "PLC-M1", "Places Manager");
      const o = await rep(OUTSIDER, "PLC-O1", "Places Outsider");
      const terr = async (code: string, parent: string | null): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            "INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1, $2, $2, $3) RETURNING id",
            [TENANT, code, parent],
          )
        ).rows[0]!.id;
      const region = await terr("PLC-REG", null);
      const patch = await terr("PLC-P1", region);
      const patch2 = await terr("PLC-P2", null);
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'manager', '2026-01-01'), ($1, $4, $5, 'primary', '2026-01-01'),
                ($1, $6, $7, 'primary', '2026-01-01')`,
        [TENANT, region, m, patch, r, patch2, o],
      );
      await tx.query(
        `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
         VALUES ($1, 'acct_heliopolis', $2, '2026-01-01'), ($1, 'acct_unpinned', $2, '2026-01-01'),
                ($1, 'acct_elsewhere', $3, '2026-01-01')`,
        [TENANT, patch, patch2],
      );
      await tx.query(
        `INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name)
         VALUES ($1, 'acct_heliopolis', 'Heliopolis Cardiology'), ($1, 'acct_unpinned', 'Unpinned Clinic'),
                ($1, 'acct_elsewhere', 'Elsewhere Clinic')`,
        [TENANT],
      );
      return { rep: r, manager: m, outsider: o, patch, patch2 };
    });
  });

  afterAll(async () => {
    await cleanup();
    await api?.close();
    fx?.release();
    await p?.end();
  });

  // ---- pins ---------------------------------------------------------------------------------

  let changeId = "";

  it("pins a practice the first time, and makes every later move a proposal", async () => {
    const first = await call("PUT", "/v1/places/accounts/acct_heliopolis/location", {
      body: { ...PRACTICE, accuracyM: 12, address: "12 Baghdad St, Heliopolis" },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.outcome).toBe("set");
    expect(first.body.place).toMatchObject({ kind: "account", erpAccountId: "acct_heliopolis", latitude: 30.0444, source: "field_capture", moved: false });

    const again = await call("PUT", "/v1/places/accounts/acct_heliopolis/location", { body: PRACTICE });
    expect(again.status).toBe(409);

    const unexplained = await call("PUT", "/v1/places/accounts/acct_heliopolis/location", { body: north(400) });
    expect(unexplained.status).toBe(422);

    const proposed = await call("PUT", "/v1/places/accounts/acct_heliopolis/location", {
      body: { ...north(400), reason: "the clinic moved to the new tower across the square" },
    });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(202);
    expect(proposed.body.outcome).toBe("proposed");
    // Not moved yet.
    expect(proposed.body.place.latitude).toBe(30.0444);
    expect(proposed.body.place.pendingChange.distanceMovedM).toBeGreaterThan(390);
    expect(proposed.body.place.pendingChange.distanceMovedM).toBeLessThan(410);
    changeId = proposed.body.place.pendingChange.id;

    const second = await call("PUT", "/v1/places/accounts/acct_heliopolis/location", {
      body: { ...north(500), reason: "and another idea about where it is" },
    });
    expect(second.status).toBe(409);
  });

  it("does not let a rep pin a doctor they do not cover", async () => {
    const res = await call("PUT", "/v1/places/accounts/acct_heliopolis/location", { body: PRACTICE, sub: OUTSIDER });
    expect(res.status).toBe(404);
    expect((await call("GET", "/v1/places/accounts/acct_heliopolis", { sub: OUTSIDER })).status).toBe(404);
  });

  it("refuses a move straight in the database, whoever asks", async () => {
    await expect(
      sql("UPDATE crm.place_location SET latitude = 31 WHERE erp_account_id = 'acct_heliopolis'"),
    ).rejects.toThrow(/place-location-needs-approval/);
    await expect(sql("DELETE FROM crm.place_location WHERE erp_account_id = 'acct_heliopolis'")).rejects.toThrow(
      /place-location-not-deletable/,
    );
  });

  // ---- the verdict --------------------------------------------------------------------------

  let nearVisit = "";
  let unpinnedVisit = "";

  it("measures a check-in against the pin and flags, never refuses", async () => {
    nearVisit = await visit("acct_heliopolis", { ...north(60), accuracyM: 15 });
    const far = await visit("acct_heliopolis", { ...north(2500), accuracyM: 20 });
    const fuzzy = await visit("acct_heliopolis", { ...north(250), accuracyM: 900 });
    const blind = await visit("acct_heliopolis", null);

    const verdict = async (id: string): Promise<any> => (await call("GET", `/v1/visits/${id}/place-check`)).body.check;
    expect(await verdict(nearVisit)).toMatchObject({ verdict: "near", frozen: true, farThresholdM: 300, maxAccuracyM: 150 });
    expect((await verdict(nearVisit)).distanceM).toBeGreaterThan(50);
    expect(await verdict(far)).toMatchObject({ verdict: "far_from_place" });
    expect(await verdict(fuzzy)).toMatchObject({ verdict: "low_accuracy" });
    expect(await verdict(blind)).toMatchObject({ verdict: "no_checkin", distanceM: null });
  });

  it("measures a visit to an unpinned doctor once the doctor is pinned", async () => {
    unpinnedVisit = await visit("acct_unpinned", { ...north(0), accuracyM: 10 });
    const before = (await call("GET", `/v1/visits/${unpinnedVisit}/place-check`)).body.check;
    expect(before).toMatchObject({ verdict: "no_place", frozen: false });

    expect((await call("PUT", "/v1/places/accounts/acct_unpinned/location", { body: north(30) })).status).toBe(201);
    const after = (await call("GET", `/v1/visits/${unpinnedVisit}/place-check`)).body.check;
    expect(after).toMatchObject({ verdict: "near", frozen: true });
  });

  it("lets only someone who supervises the proposer decide a moved pin, and keeps the old verdicts", async () => {
    expect((await call("POST", `/v1/place-changes/${changeId}/approve`, { body: {} })).status).toBe(403);
    expect((await call("POST", `/v1/place-changes/${changeId}/approve`, { body: {}, sub: OUTSIDER })).status).toBe(403);

    const queue = await call("GET", "/v1/team/place-changes", { sub: MANAGER });
    expect(queue.body.data.map((c: any) => c.id)).toContain(changeId);
    expect(queue.body.data.find((c: any) => c.id === changeId).placeName).toBe("Heliopolis Cardiology");
    expect((await call("GET", "/v1/team/place-changes", { sub: OUTSIDER })).body.data).toEqual([]);

    const ok = await call("POST", `/v1/place-changes/${changeId}/approve`, { body: {}, sub: MANAGER });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.change).toMatchObject({ status: "approved", decidedBy: { id: ids.manager } });

    const place = (await call("GET", "/v1/places/accounts/acct_heliopolis")).body.place;
    expect(place).toMatchObject({ latitude: north(400).latitude, moved: true, pendingChange: null });
    // The approval moved the pin once and is spent.
    const [c] = await sql<{ applied_at: Date | null }>("SELECT applied_at FROM crm.place_location_change WHERE id = $1", [changeId]);
    expect(c!.applied_at).not.toBeNull();
    // A finished visit measured against the old pin keeps what a review already read.
    const kept = (await call("GET", `/v1/visits/${nearVisit}/place-check`)).body.check;
    expect(kept).toMatchObject({ verdict: "near", place: { latitude: 30.0444 } });

    expect((await call("POST", `/v1/place-changes/${changeId}/reject`, { body: { reason: "too late" }, sub: MANAGER })).status).toBe(409);
  });

  it("refuses removing a frozen verdict, and lets it follow its visit when the visit itself goes", async () => {
    const gone = await visit("acct_heliopolis", { ...north(400), accuracyM: 10 });
    await expect(
      withTenantContext(fx, TENANT, (tx) => tx.query("DELETE FROM crm.visit_place_check WHERE visit_id = $1", [gone])),
    ).rejects.toThrow(/visit-place-check-frozen/);
    await expect(
      withTenantContext(fx, TENANT, (tx) => tx.query("UPDATE crm.visit_place_check SET distance_m = 1 WHERE visit_id = $1", [gone])),
    ).rejects.toThrow(/visit-place-check-frozen/);
    // A tenant's erasure removes the visit past 0013's guard; the verdict does not outlive it.
    await withTenantContext(fx, TENANT, async (tx) => {
      await tx.query("ALTER TABLE crm.visit DISABLE TRIGGER visit_reject_delete_when_final");
      await tx.query("DELETE FROM crm.visit WHERE id = $1", [gone]);
      await tx.query("ALTER TABLE crm.visit ENABLE TRIGGER visit_reject_delete_when_final");
    });
    expect(await sql("SELECT 1 FROM crm.visit_place_check WHERE visit_id = $1", [gone])).toEqual([]);
  });

  it("shows a manager the team's flags and a per-rep summary, and nobody else's", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const team = await call("GET", `/v1/team/place-checks?from=${today}&to=${today}`, { sub: MANAGER });
    expect(team.status).toBe(200);
    const verdicts = team.body.data.map((c: any) => c.verdict).sort();
    expect(verdicts).toEqual(["far_from_place", "low_accuracy", "no_checkin"]);
    expect(team.body.data[0].accountName).toBe("Heliopolis Cardiology");

    const near = await call("GET", `/v1/team/place-checks?from=${today}&to=${today}&verdict=near`, { sub: MANAGER });
    expect(near.body.data).toHaveLength(2);

    const summary = await call("GET", `/v1/reports/place-checks?from=${today}&to=${today}&scope=team`, { sub: MANAGER });
    const row = summary.body.data.find((r: any) => r.repProfileId === ids.rep);
    expect(row).toMatchObject({ visits: 5, near: 2, farFromPlace: 1, lowAccuracy: 1, noCheckin: 1, noPlace: 0 });

    expect(
      (await call("GET", `/v1/team/place-checks?from=${today}&to=${today}&repId=${ids.rep}`, { sub: OUTSIDER })).status,
    ).toBe(404);
    expect((await call("GET", `/v1/team/place-checks?from=${today}&to=${today}`, { sub: OUTSIDER })).body.data).toEqual([]);
    expect((await call("GET", `/v1/visits/${nearVisit}/place-check`, { sub: OUTSIDER })).status).toBe(404);
  });

  // ---- the register ---------------------------------------------------------------------------

  const pharmacies: Record<string, string> = {};

  it("imports the register with dedupe by licence, then by a namesake nearby", async () => {
    const csv = [
      "name,licence_number,chain,city,latitude,longitude,territory",
      `Nile Pharmacy,EG-PH-1001,Nile,Cairo,30.0450,31.2360,PLC-P1`,
      `"Seif Pharmacy, Korba",EG-PH-1002,Seif,Cairo,30.0500,31.2400,`,
      `Far Pharmacy,EG-PH-1003,,Cairo,30.1000,31.3000,`,
      `Nile Pharmacy,EG-PH-1001,Nile,Cairo,,,`,
      `NILE pharmacy,,,Cairo,30.04505,31.23605,`,
      `,EG-PH-9,,,,,`,
    ].join("\n");
    expect((await call("POST", "/v1/admin/pharmacies/import", { body: { csv, reason: "the regulator's list" } })).status).toBe(403);
    const res = await call("POST", "/v1/admin/pharmacies/import", {
      body: { csv, reason: "the regulator's list for the Cairo region" },
      sub: ADMIN,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.map((r: any) => r.outcome)).toEqual([
      "added", "added", "added", "matched", "duplicate_suspected", "invalid",
    ]);
    pharmacies["nile"] = res.body.data[0].id;
    pharmacies["seif"] = res.body.data[1].id;
    pharmacies["far"] = res.body.data[2].id;
    const nile = await call("GET", `/v1/pharmacies/${pharmacies["nile"]}`);
    expect(nile.body.pharmacy).toMatchObject({ name: "Nile Pharmacy", status: "active", territoryCode: "PLC-P1", mine: true });
    expect(nile.body.place).toMatchObject({ kind: "pharmacy", source: "import" });
  });

  it("keeps a rep's addition pending until somebody who supervises them confirms it", async () => {
    const id = randomUUID();
    const body = { id, name: "Corner Pharmacy", city: "Cairo", location: { ...north(150), accuracyM: 10 } };
    const added = await call("POST", "/v1/pharmacies", { body });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.pharmacy).toMatchObject({ status: "pending", source: "field" });
    expect((await call("POST", "/v1/pharmacies", { body })).status).toBe(200);

    // Seen by the rep who added it and their manager; not by a peer.
    expect((await call("GET", `/v1/pharmacies/${id}`, { sub: OUTSIDER })).status).toBe(404);
    const decidable = await call("GET", "/v1/pharmacies?status=decidable", { sub: MANAGER });
    expect(decidable.body.data.map((x: any) => x.id)).toEqual([id]);

    expect((await call("POST", `/v1/pharmacies/${id}/approve`, { body: {} })).status).toBe(403);
    expect((await call("POST", `/v1/pharmacies/${id}/reject`, { body: {}, sub: MANAGER })).status).toBe(422);
    const ok = await call("POST", `/v1/pharmacies/${id}/approve`, { body: {}, sub: MANAGER });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.pharmacy.status).toBe("active");
    pharmacies["corner"] = id;
  });

  it("refuses a licence already in the register, and a namesake standing next door", async () => {
    const dupe = await call("POST", "/v1/pharmacies", {
      body: { id: randomUUID(), name: "Another name", licenceNumber: "EG-PH-1001" },
    });
    expect(dupe.status).toBe(409);
    expect(dupe.body.detail).toContain(pharmacies["nile"]);

    const twin = { id: randomUUID(), name: "nile-pharmacy", location: { latitude: 30.04502, longitude: 31.23602 } };
    expect((await call("POST", "/v1/pharmacies", { body: twin })).status).toBe(409);
    const distinct = await call("POST", "/v1/pharmacies", { body: { ...twin, confirmDistinct: true } });
    expect(distinct.status).toBe(201);
  });

  it("finds pharmacies near a doctor or a point, nearest first, within the radius", async () => {
    const fromDoctor = await call("GET", "/v1/pharmacies/nearby?accountId=acct_unpinned&radiusKm=2");
    expect(fromDoctor.status, JSON.stringify(fromDoctor.body)).toBe(200);
    const names = fromDoctor.body.data.map((x: any) => x.name);
    expect(names).not.toContain("Far Pharmacy");
    expect(names).toContain("Seif Pharmacy, Korba");
    const distances = fromDoctor.body.data.map((x: any) => x.distanceM);
    expect([...distances].sort((a: number, b: number) => a - b)).toEqual(distances);

    const wide = await call("GET", `/v1/pharmacies/nearby?lat=${PRACTICE.latitude}&lng=${PRACTICE.longitude}&radiusKm=20`);
    expect(wide.body.data.map((x: any) => x.name)).toContain("Far Pharmacy");

    // A doctor with no pin cannot be searched from; the caller is told to search from where they stand.
    expect((await call("GET", "/v1/pharmacies/nearby?accountId=acct_elsewhere", { sub: OUTSIDER })).status).toBe(409);
    expect((await call("GET", "/v1/pharmacies/nearby?accountId=acct_unpinned", { sub: OUTSIDER })).status).toBe(404);
  });

  // ---- links --------------------------------------------------------------------------------

  let linkId = "";

  it("links a doctor to the pharmacies that dispense for them, dated and never overlapping", async () => {
    linkId = randomUUID();
    const body = { id: linkId, pharmacyId: pharmacies["nile"], sharePct: 60, note: "most scripts go here" };
    const made = await call("POST", "/v1/accounts/acct_heliopolis/pharmacy-links", { body });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await call("POST", "/v1/accounts/acct_heliopolis/pharmacy-links", { body })).status).toBe(200);
    expect(
      (await call("POST", "/v1/accounts/acct_heliopolis/pharmacy-links", { body: { ...body, id: randomUUID() } })).status,
    ).toBe(409);
    expect(
      (await call("POST", "/v1/accounts/acct_heliopolis/pharmacy-links", { body: { id: randomUUID(), pharmacyId: pharmacies["seif"], sharePct: 30 } })).status,
    ).toBe(201);
    expect(
      (await call("POST", "/v1/accounts/acct_heliopolis/pharmacy-links", { body: { ...body, id: randomUUID() }, sub: OUTSIDER })).status,
    ).toBe(404);

    const near = await call("GET", "/v1/pharmacies/nearby?accountId=acct_heliopolis&radiusKm=3");
    expect(near.body.data.find((x: any) => x.id === pharmacies["nile"]).linked).toBe(true);
    expect(near.body.data.find((x: any) => x.id === pharmacies["corner"]).linked).toBe(false);
  });

  it("reports pharmacies per doctor and doctors per pharmacy over the accounts each caller covers", async () => {
    const mine = await call("GET", "/v1/reports/pharmacy-links");
    expect(mine.body.byDoctor).toHaveLength(1);
    expect(mine.body.byDoctor[0].pharmacies.map((x: any) => x.name)).toEqual(["Nile Pharmacy", "Seif Pharmacy, Korba"]);
    expect(mine.body.byPharmacy.map((x: any) => x.doctors)).toEqual([1, 1]);
    expect(mine.body.doctorsWithoutLinks).toBe(1);

    const team = await call("GET", "/v1/reports/pharmacy-links", { sub: MANAGER });
    expect(team.body.byDoctor).toHaveLength(1);
    const other = await call("GET", "/v1/reports/pharmacy-links", { sub: OUTSIDER });
    expect(other.body.byDoctor).toEqual([]);

    const doctors = await call("GET", `/v1/pharmacies/${pharmacies["nile"]}`, { sub: OUTSIDER });
    expect(doctors.status).toBe(200);
    expect(doctors.body.doctors).toEqual([]);
    expect((await call("GET", `/v1/pharmacies/${pharmacies["nile"]}`)).body.doctors.map((d: any) => d.accountName)).toEqual([
      "Heliopolis Cardiology",
    ]);
  });

  it("ends a link with a date and keeps it in the history", async () => {
    const ended = await call("POST", `/v1/pharmacy-links/${linkId}/end`, { body: {} });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.link.validTo).not.toBeNull();
    expect((await call("POST", `/v1/pharmacy-links/${linkId}/end`, { body: {} })).status).toBe(409);
    const history = await call("GET", "/v1/accounts/acct_heliopolis/pharmacy-links?history=true");
    expect(history.body.data.map((l: any) => l.id)).toContain(linkId);
    await expect(sql("DELETE FROM crm.prescriber_pharmacy_link WHERE id = $1", [linkId])).rejects.toThrow(
      /pharmacy-link-not-deletable/,
    );
  });

  // ---- policy and isolation ------------------------------------------------------------------

  it("lets an administrator set the thresholds, attributed, and measures new visits by them", async () => {
    expect((await call("PUT", "/v1/admin/place-policy", { body: { farThresholdM: 100, maxAccuracyM: 50, reason: "tighter for the audit" } })).status).toBe(403);
    const set = await call("PUT", "/v1/admin/place-policy", {
      body: { farThresholdM: 50, maxAccuracyM: 50, reason: "compliance asked for a tighter radius" },
      sub: ADMIN,
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body).toMatchObject({ farThresholdM: 50, maxAccuracyM: 50, isDefault: false });
    expect((await call("GET", "/v1/place-policy")).body.farThresholdM).toBe(50);

    const v = await visit("acct_unpinned", { ...north(130), accuracyM: 5 });
    expect((await call("GET", `/v1/visits/${v}/place-check`)).body.check).toMatchObject({ verdict: "far_from_place", farThresholdM: 50 });

    const log = await sql<{ n: string }>("SELECT count(*) AS n FROM crm.config_change WHERE table_name = 'place_policy'");
    expect(Number(log[0]!.n)).toBeGreaterThanOrEqual(1);
  });

  it("shows another tenant nothing", async () => {
    const count = await sql<{ n: string }>(
      "SELECT (SELECT count(*) FROM crm.pharmacy) + (SELECT count(*) FROM crm.place_location) + (SELECT count(*) FROM crm.visit_place_check) AS n",
      [],
      OTHER,
    );
    expect(Number(count[0]!.n)).toBe(0);
  });
});
