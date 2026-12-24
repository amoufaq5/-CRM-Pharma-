import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withAttribution, withTenantContext } from "@crm/db";
import { TENANT_LICENCE as TENANT, registerFixtureTenant, testPool } from "@crm/db/testing";

import { HcpLicenceError, translateSampleError } from "./errors.js";
import {
  amendLicence,
  expiringLicences,
  importLicences,
  licenceEvents,
  licencePolicy,
  licenceStanding,
  listLicences,
  LicenceImportError,
  parseLicenceCsv,
  recordLicence,
  revokeLicence,
  setLicencePolicy,
  warnExpiringLicences,
  type LicenceInput,
} from "./licences.js";
import { disburseSamples, receiveSamples, registerLot, type SampleLot } from "./store.js";

/**
 * The prescriber licence register (0181, docs/ADR-0018), against a real Postgres.
 */
describe("prescriber licences", () => {
  let pool: Pool;
  let client: PoolClient;

  const REP = "cb181000-0000-4000-8000-000000000001";
  const COMPLIANCE = "cb181000-0000-4000-8000-000000000002";
  const STOCKKEEPER = "cb181000-0000-4000-8000-000000000003";
  const TERRITORY = "cb181000-0000-4000-8000-0000000000a1";
  const ACCOUNT = "LIC-ACC-1";
  const DR_ADA = "LIC-CON-ADA";
  const DR_BEN = "LIC-CON-BEN";
  const SIG = "b".repeat(64);
  const WHY = "recorded from the licence copy on file";

  const inTenant = <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> => withTenantContext(client, TENANT, fn);

  const refuses = async (tx: PoolClient, fn: () => Promise<unknown>): Promise<Error> => {
    await tx.query("SAVEPOINT expect_refusal");
    let caught: unknown;
    try {
      await fn();
    } catch (err) {
      caught = err;
    }
    await tx.query("ROLLBACK TO SAVEPOINT expect_refusal");
    if (caught === undefined) throw new Error("expected a refusal, but it was accepted");
    return caught instanceof LicenceImportError ? caught : translateSampleError(caught);
  };

  const requireFor = (tx: PoolClient, requiredFor: "none" | "controlled" | "drug_samples", warnDays = 30): Promise<unknown> =>
    withAttribution(tx, { repProfileId: COMPLIANCE, reason: "fixture: licence policy" }, (a) =>
      setLicencePolicy(a, TENANT, { required_for: requiredFor, warn_days: warnDays }),
    );

  const licence = (over: Partial<LicenceInput> = {}): LicenceInput => ({
    erpContactId: DR_ADA,
    hcpName: "Dr Ada",
    licenceNumber: `DHA-${randomUUID().slice(0, 6)}`,
    issuingAuthority: "Dubai Health Authority",
    country: "AE",
    region: "Dubai",
    specialty: "Cardiology",
    validFrom: "2025-01-01",
    validTo: "2027-12-31",
    documentReference: "scan-0001.pdf",
    ...over,
  });

  const reset = async (): Promise<void> => {
    await inTenant(async (tx) => {
      for (const t of ["crm.sample_transaction", "crm.sample_holding", "crm.hcp_licence", "crm.hcp_licence_event", "crm.hcp_licence_import"]) {
        await tx.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
      }
      try {
        await tx.query("DELETE FROM crm.notification_delivery WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.hcp_licence_event WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.hcp_licence WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.hcp_licence_import WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_transaction WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_holding WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_lot WHERE tenant_id = $1", [TENANT]);
      } finally {
        for (const t of ["crm.sample_transaction", "crm.sample_holding", "crm.hcp_licence", "crm.hcp_licence_event", "crm.hcp_licence_import"]) {
          await tx.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
        }
      }
      await withAttribution(tx, { repProfileId: COMPLIANCE, reason: "fixture: reset licence policy" }, (a) =>
        a.query(`DELETE FROM crm.hcp_licence_policy WHERE tenant_id = $1`, [TENANT]),
      );
    });
  };

  beforeAll(async () => {
    pool = testPool();
    client = await pool.connect();
    await registerFixtureTenant(client, TENANT, "licences — TENANT");
    await client.query("SET ROLE crm_app");
    await inTenant(async (tx) => {
      for (const [id, subject] of [
        [REP, "lic-rep"],
        [COMPLIANCE, "lic-compliance"],
        [STOCKKEEPER, "lic-stock"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name)
           VALUES ($1,$2,$3,$3,$3) ON CONFLICT DO NOTHING`,
          [id, TENANT, subject],
        );
      }
      await tx.query(
        `INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1,$2,'LIC-TERR','Territory') ON CONFLICT DO NOTHING`,
        [TERRITORY, TENANT],
      );
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1,$2,$3,'primary','2025-01-01') ON CONFLICT DO NOTHING`,
        [TENANT, TERRITORY, REP],
      );
      await tx.query(
        `INSERT INTO crm.account_assignment (tenant_id, territory_id, erp_account_id, valid_from)
         VALUES ($1,$2,$3,'2025-01-01') ON CONFLICT DO NOTHING`,
        [TENANT, TERRITORY, ACCOUNT],
      );
      for (const contact of [DR_ADA, DR_BEN]) {
        await tx.query(
          `INSERT INTO crm.contact_snapshot (tenant_id, erp_contact_id, erp_account_id) VALUES ($1,$2,$3)
           ON CONFLICT DO NOTHING`,
          [TENANT, contact, ACCOUNT],
        );
      }
      await tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
         SELECT $1, $2, 'compliance', $3, '2025-01-01'
          WHERE NOT EXISTS (SELECT 1 FROM crm.rep_role WHERE rep_profile_id = $2 AND role = 'compliance')`,
        [TENANT, COMPLIANCE, STOCKKEEPER],
      );
    });
  });

  afterAll(async () => {
    await reset();
    await client?.query("RESET ROLE");
    client?.release();
    await pool?.end();
  });

  beforeEach(reset);

  const stockedLot = async (tx: PoolClient, opts: { controlled?: boolean; kind?: "drug_sample" | "promo_material" } = {}): Promise<SampleLot> => {
    const lot = await registerLot(tx, TENANT, {
      erpItemId: "LIC-ITEM-1",
      lotNumber: `LIC-${randomUUID().slice(0, 8)}`,
      materialKind: opts.kind ?? "drug_sample",
      expiryDate: "2028-12-31",
      controlled: opts.controlled ?? false,
    });
    await receiveSamples(tx, TENANT, {
      id: randomUUID(),
      lotId: lot.id,
      repProfileId: REP,
      quantity: 20,
      occurredAt: new Date("2026-01-10T09:00:00Z"),
      erpWarehouseId: "LIC-WH-1",
      declaredBy: STOCKKEEPER,
      reason: "fixture stock, declared for the test",
    });
    return lot;
  };

  const handOver = (tx: PoolClient, lot: SampleLot, contact: string | null, on = "2026-06-01") =>
    disburseSamples(tx, TENANT, {
      id: randomUUID(),
      lotId: lot.id,
      repProfileId: REP,
      quantity: 1,
      occurredAt: new Date(`${on}T09:00:00Z`),
      erpAccountId: ACCOUNT,
      erpContactId: contact,
      recipientName: "Dr Ada",
      signatureSha256: SIG,
    });

  it("by default no licence is required, so the register is a record and not a gate", async () => {
    await inTenant(async (tx) => {
      expect(await licencePolicy(tx)).toMatchObject({ required_for: "none", warn_days: 30, configured: false });
      const lot = await stockedLot(tx);
      await handOver(tx, lot, DR_BEN);
    });
  });

  it("records a licence with its history, and judges a prescriber's standing on a day", async () => {
    await inTenant(async (tx) => {
      const l = await recordLicence(tx, TENANT, licence({ validFrom: "2025-01-01", validTo: "2026-03-31" }), COMPLIANCE, WHY);
      expect(l).toMatchObject({ erp_contact_id: DR_ADA, country: "AE", source: "manual", valid_to: "2026-03-31" });
      expect((await licenceEvents(tx, l.id)).map((e) => e.kind)).toEqual(["recorded"]);
      expect((await licenceStanding(tx, DR_ADA, "2026-03-01")).standing).toBe("valid");
      expect((await licenceStanding(tx, DR_ADA, "2026-04-01")).standing).toBe("expired");
      expect((await licenceStanding(tx, DR_ADA, "2024-12-01")).standing).toBe("not_yet_valid");
      expect((await licenceStanding(tx, DR_BEN, "2026-03-01")).standing).toBe("absent");
    });
  });

  it("refuses a hand-over to a prescriber whose licence ran out, naming why, and allows a valid one", async () => {
    await inTenant(async (tx) => {
      await requireFor(tx, "drug_samples");
      await recordLicence(tx, TENANT, licence({ validTo: "2026-03-31" }), COMPLIANCE, WHY);
      const lot = await stockedLot(tx);

      const expired = await refuses(tx, () => handOver(tx, lot, DR_ADA, "2026-06-01"));
      expect(expired).toBeInstanceOf(HcpLicenceError);
      expect((expired as HcpLicenceError).code).toBe("expired");
      expect(expired.message).toMatch(/ran out on 2026-03-31/);

      const absent = await refuses(tx, () => handOver(tx, lot, DR_BEN));
      expect((absent as HcpLicenceError).code).toBe("absent");

      const unnamed = await refuses(tx, () => handOver(tx, lot, null));
      expect((unnamed as HcpLicenceError).code).toBe("prescriber_unnamed");

      // Before the licence ran out, the same hand-over is fine.
      await handOver(tx, lot, DR_ADA, "2026-03-15");
      // And a renewal makes the later one fine too.
      await recordLicence(tx, TENANT, licence({ validFrom: "2026-04-01", validTo: "2029-03-31" }), COMPLIANCE, WHY);
      await handOver(tx, lot, DR_ADA, "2026-06-01");
    });
  });

  it("'controlled' asks only for controlled lots; promotional material never needs a licence", async () => {
    await inTenant(async (tx) => {
      await requireFor(tx, "controlled");
      const plain = await stockedLot(tx);
      await handOver(tx, plain, DR_BEN);
      await requireFor(tx, "drug_samples");
      const promo = await stockedLot(tx, { kind: "promo_material" });
      await handOver(tx, promo, DR_BEN);
    });
  });

  it("a revoked licence does not count, and does not change again", async () => {
    await inTenant(async (tx) => {
      await requireFor(tx, "drug_samples");
      const l = await recordLicence(tx, TENANT, licence(), COMPLIANCE, WHY);
      await revokeLicence(tx, TENANT, l.id, COMPLIANCE, "suspended by the authority after a complaint");
      const lot = await stockedLot(tx);
      // Judged on the day of the hand-over: one before the revocation was fine, one today is not.
      await handOver(tx, lot, DR_ADA, "2026-03-01");
      const today = new Date().toISOString().slice(0, 10);
      const refused = await refuses(tx, () => handOver(tx, lot, DR_ADA, today));
      expect((refused as HcpLicenceError).code).toBe("revoked");
      const edit = await refuses(tx, () => amendLicence(tx, TENANT, l.id, { validTo: "2030-01-01" }, COMPLIANCE, WHY));
      expect((edit as HcpLicenceError).code).toBe("revoked");
      expect((await licenceEvents(tx, l.id)).map((e) => e.kind)).toEqual(["recorded", "revoked"]);
    });
  });

  it("an amendment keeps the before and after, and the number and authority do not change", async () => {
    await inTenant(async (tx) => {
      const l = await recordLicence(tx, TENANT, licence({ validTo: "2026-12-31" }), COMPLIANCE, WHY);
      const after = await amendLicence(tx, TENANT, l.id, { validTo: "2028-12-31" }, COMPLIANCE, "renewal letter received");
      expect(after?.valid_to).toBe("2028-12-31");
      const events = await licenceEvents(tx, l.id);
      expect(events[1]).toMatchObject({ kind: "amended", reason: "renewal letter received" });
      expect(events[1]!.before).toMatchObject({ validTo: "2026-12-31" });
      expect(events[1]!.after).toMatchObject({ validTo: "2028-12-31" });
      const identity = await refuses(tx, () =>
        tx.query(`UPDATE crm.hcp_licence SET licence_number = 'OTHER' WHERE id = $1`, [l.id]),
      );
      expect((identity as HcpLicenceError).code).toBe("identity");
      const short = await refuses(tx, () => recordLicence(tx, TENANT, licence(), COMPLIANCE, "short"));
      expect((short as HcpLicenceError).code).toBe("reason");
    });
  });

  it("refuses a licence for a contact the ERP has not published, once contacts have synced", async () => {
    await inTenant(async (tx) => {
      await tx.query(
        `INSERT INTO crm.snapshot_freshness (tenant_id, snapshot, last_success_at) VALUES ($1, 'contact', now())
         ON CONFLICT (tenant_id, snapshot) DO UPDATE SET last_success_at = now()`,
        [TENANT],
      );
      try {
        const unknown = await refuses(tx, () => recordLicence(tx, TENANT, licence({ erpContactId: "LIC-CON-NOBODY" }), COMPLIANCE, WHY));
        expect((unknown as HcpLicenceError).code).toBe("contact");
      } finally {
        await tx.query(`DELETE FROM crm.snapshot_freshness WHERE tenant_id = $1 AND snapshot = 'contact'`, [TENANT]);
      }
    });
  });

  describe("import", () => {
    const CSV = [
      "erp_contact_id,hcp_name,licence_number,issuing_authority,country,region,specialty,valid_from,valid_to,document_reference",
      `${DR_ADA},Dr Ada,DHA-100,Dubai Health Authority,AE,Dubai,Cardiology,2025-01-01,2027-12-31,scan-100.pdf`,
      `${DR_BEN},"Dr Ben, Jr",MOH-200,Ministry of Health,ae,,General practice,2025-06-01,,`,
    ].join("\n");

    it("parses a file, and refuses one with problems whole, naming each line", () => {
      expect(parseLicenceCsv(CSV)).toHaveLength(2);
      expect(parseLicenceCsv(CSV)[1]).toMatchObject({ hcpName: "Dr Ben, Jr", country: "AE", validTo: null });
      try {
        parseLicenceCsv(`erp_contact_id,hcp_name,licence_number,issuing_authority,country,valid_from\n${DR_ADA},,X1,DHA,UAE,2025-13-01`);
        throw new Error("accepted");
      } catch (err) {
        expect(err).toBeInstanceOf(LicenceImportError);
        expect((err as LicenceImportError).problems.map((p) => p.problem)).toEqual([
          "hcp_name is empty",
          'country "UAE" is not a two-letter code',
          'valid_from "2025-13-01" is not a date (YYYY-MM-DD)',
        ]);
      }
    });

    it("imports with a stated reason, all or nothing, and a re-import of the same file changes nothing", async () => {
      await inTenant(async (tx) => {
        const dry = await importLicences(tx, TENANT, CSV, COMPLIANCE, "annual licence list from the medical team", { dryRun: true });
        expect(dry).toMatchObject({ dryRun: true, created: 2, updated: 0, unchanged: 0, importId: null });
        expect(await listLicences(tx)).toHaveLength(0);

        const first = await importLicences(tx, TENANT, CSV, COMPLIANCE, "annual licence list from the medical team");
        expect(first).toMatchObject({ created: 2, updated: 0, unchanged: 0 });
        const { rows } = await tx.query(`SELECT reason, row_count, sha256 FROM crm.hcp_licence_import WHERE id = $1`, [first.importId]);
        expect(rows[0]).toMatchObject({ reason: "annual licence list from the medical team", row_count: 2, sha256: first.sha256 });
        const imported = await listLicences(tx);
        expect(imported.every((l) => l.source === "import" && l.import_id === first.importId)).toBe(true);
        const events = await licenceEvents(tx, imported[0]!.id);
        expect(events[0]).toMatchObject({ kind: "recorded", reason: "annual licence list from the medical team", import_id: first.importId });

        const again = await importLicences(tx, TENANT, CSV, COMPLIANCE, "annual licence list re-sent by mistake");
        expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 2 });

        const renewed = CSV.replace("2027-12-31", "2030-12-31");
        const third = await importLicences(tx, TENANT, renewed, COMPLIANCE, "renewals received from the authority");
        expect(third).toMatchObject({ created: 0, updated: 1, unchanged: 1 });

        // The same number registered to someone else is a mistake in the file: nothing is imported.
        const clash = CSV.replace(`${DR_ADA},Dr Ada,DHA-100`, `${DR_BEN},Dr Ada,DHA-100`);
        const refused = await refuses(tx, () => importLicences(tx, TENANT, clash, COMPLIANCE, "another list from the medical team"));
        expect(refused).toBeInstanceOf(LicenceImportError);
        expect((refused as LicenceImportError).problems[0]!.problem).toMatch(/registered to another prescriber/);
      });
    });

    it("refuses an import with no reason", async () => {
      await inTenant(async (tx) => {
        const refused = await refuses(tx, () => importLicences(tx, TENANT, CSV, COMPLIANCE, " "));
        expect((refused as HcpLicenceError).code).toBe("reason");
      });
    });
  });

  it("warns before a licence runs out — compliance and the account's reps, once per end date", async () => {
    await inTenant(async (tx) => {
      await requireFor(tx, "drug_samples", 30);
      await recordLicence(tx, TENANT, licence({ validTo: "2026-06-20" }), COMPLIANCE, WHY);
      await recordLicence(tx, TENANT, licence({ erpContactId: DR_BEN, hcpName: "Dr Ben", validTo: "2027-06-20" }), COMPLIANCE, WHY);
      const soon = await expiringLicences(tx, "2026-06-01", 30);
      expect(soon.map((l) => [l.erp_contact_id, l.days_left])).toEqual([[DR_ADA, 19]]);
      const r = await warnExpiringLicences(tx, TENANT, "2026-06-01");
      expect(r).toEqual({ expiring: 1, notified: 2 });
      const { rows } = await tx.query(
        `SELECT recipient_rep_profile_id FROM crm.notification WHERE kind = 'hcp_licence_expiring' ORDER BY 1`,
      );
      expect(rows.map((x) => x.recipient_rep_profile_id).sort()).toEqual([REP, COMPLIANCE].sort());
      expect((await warnExpiringLicences(tx, TENANT, "2026-06-02")).notified).toBe(0);
      // A renewal already on the register means nobody is warned about the old one.
      await recordLicence(tx, TENANT, licence({ licenceNumber: "DHA-RENEWED", validFrom: "2026-06-21", validTo: "2029-06-20" }), COMPLIANCE, WHY);
      expect(await expiringLicences(tx, "2026-06-01", 30)).toEqual([]);
    });
  });

  it("keeps a warning's subject open while the licence is still running out, and closes it on renewal (docs/ADR-0023)", async () => {
    await inTenant(async (tx) => {
      // The subject check asks about today, so the licence is dated from today.
      const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const soon = await recordLicence(tx, TENANT, licence({ licenceNumber: "DHA-SOON", validFrom: day(-300), validTo: day(10) }), COMPLIANCE, WHY);
      const open = async (): Promise<boolean> =>
        (await tx.query<{ open: boolean }>("SELECT crm.notification_subject_open('crm.hcp_licence', $1) AS open", [soon.id])).rows[0]!.open;
      expect(await open()).toBe(true);
      await recordLicence(tx, TENANT, licence({ licenceNumber: "DHA-NEXT", validFrom: day(11), validTo: day(1000) }), COMPLIANCE, WHY);
      expect(await open()).toBe(false);
    });
  });
});
