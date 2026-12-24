import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withAttribution, withTenantContext } from "@crm/db";
import { TENANT_SAMPLE_CUSTODY as TENANT, registerFixtureTenant, testPool, withFourEyes } from "@crm/db/testing";
import { inbox } from "@crm/notify";

import { submitCount } from "./count-approval.js";
import { ControlledUnitsError, IncompleteRecordError, InsufficientHoldingError, SampleIssueError } from "./errors.js";
import { enqueueErpMirror } from "./erp-mirror.js";
import { pollIssues, reconcileAll, type StockMovementReader } from "./issue-poll.js";
import {
  confirmIssue,
  disputeIssue,
  getIssue,
  ingestLocationMovements,
  issuesFor,
  nameIssueLot,
  parseIssueReason,
  resolveIssue,
  teamIssues,
  type ErpStockMovementRow,
} from "./issues.js";
import { compareRep, reconcileRep, setStockLocation, stockLocationFor, stockLocations, teamReconciliation } from "./reconcile.js";
import {
  acceptTransfer,
  commitCount,
  countUnits,
  disburseSamples,
  getLot,
  holdingsFor,
  openCount,
  receiveSamples,
  recordCountLine,
  recordCountUnits,
  registerLot,
  returnToWarehouse,
  transferOut,
  writeOff,
} from "./store.js";
import { unitHistory, unitsFor } from "./units.js";

/**
 * ADR-0005 against a real Postgres: stock reaches a rep only as an ERP issue they confirm,
 * a controlled lot is accountable unit by unit, and the CRM's ledger is compared with what
 * the ERP issued and received back.
 */
describe("custody that starts in the ERP", () => {
  let pool: Pool;
  let client: PoolClient;

  const REP = "f8791000-0000-4000-8000-000000000001";
  const MANAGER = "f8792000-0000-4000-8000-000000000002";
  const COLLEAGUE = "f8793000-0000-4000-8000-000000000003";
  const TERRITORY = "f8794000-0000-4000-8000-000000000004";
  const LOCATION = "REP-LOC-ADA";
  const DEPOT = "DEPOT-1";
  const ITEM = "ITEM-PAIN-10";
  const SIG = "b".repeat(64);
  const DAY = (d: string): Date => new Date(`${d}T09:00:00Z`);
  const NOW = DAY("2026-11-02");

  const inTenant = <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> => withTenantContext(client, TENANT, fn);

  const refuses = async (tx: PoolClient, fn: () => Promise<unknown>): Promise<Error> => {
    await tx.query("SAVEPOINT expect_refusal");
    let caught: unknown;
    try {
      await fn();
      // The unit rule is checked at commit; ask for it now, inside the savepoint.
      await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
    } catch (err) {
      caught = err;
    }
    await tx.query("ROLLBACK TO SAVEPOINT expect_refusal");
    await tx.query("SET CONSTRAINTS ALL DEFERRED");
    if (caught === undefined) throw new Error("expected a refusal, but it was accepted");
    return caught as Error;
  };

  const GUARDED = [
    "crm.sample_transaction",
    "crm.sample_holding",
    "crm.sample_issue",
    "crm.sample_unit",
    "crm.sample_unit_movement",
    "crm.sample_reconciliation",
    "crm.rep_stock_location",
  ];

  const reset = async (): Promise<void> => {
    await inTenant(async (tx) => {
      for (const t of GUARDED) await tx.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
      try {
        for (const t of [
          "crm.notification_delivery",
          "crm.notification",
          "crm.outbox",
          "crm.sample_movement_unmirrored",
          "crm.sample_poll_watermark",
          "crm.hcp_reference",
          "crm.product_snapshot",
          "crm.warehouse_snapshot",
          "crm.sample_reconciliation",
          "crm.sample_count_unit",
          "crm.sample_unit_movement",
          "crm.sample_count_line",
          "crm.sample_transaction",
          "crm.sample_count",
          "crm.sample_issue",
          "crm.sample_unit",
          "crm.sample_holding",
          "crm.sample_lot",
          "crm.sample_erp_movement",
          "crm.rep_stock_location",
        ]) {
          await tx.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [TENANT]);
        }
      } finally {
        for (const t of GUARDED) await tx.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
      }
      await tx.query("UPDATE crm.rep_profile SET erp_employee_id = NULL WHERE tenant_id = $1", [TENANT]);
    });
  };

  beforeAll(async () => {
    pool = testPool();
    client = await pool.connect();
    await registerFixtureTenant(client, TENANT, "sample — custody issues");
    await client.query("SET ROLE crm_app");
    await inTenant(async (tx) => {
      for (const [id, subject, number] of [
        [REP, "ci-rep", "CI-1"],
        [MANAGER, "ci-manager", "CI-2"],
        [COLLEAGUE, "ci-colleague", "CI-3"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name)
           VALUES ($1,$2,$3,$4,$3) ON CONFLICT DO NOTHING`,
          [id, TENANT, subject, number],
        );
      }
      await tx.query(
        `INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1,$2,'CI-T','T') ON CONFLICT DO NOTHING`,
        [TERRITORY, TENANT],
      );
      for (const [rep, role] of [
        [REP, "primary"],
        [COLLEAGUE, "primary"],
        [MANAGER, "manager"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
           VALUES ($1,$2,$3,$4,'2026-01-01') ON CONFLICT DO NOTHING`,
          [TENANT, TERRITORY, rep, role],
        );
      }
      await tx.query(
        `INSERT INTO crm.account_assignment (tenant_id, territory_id, erp_account_id, valid_from)
         VALUES ($1,$2,'CI-ACC-1','2026-01-01') ON CONFLICT DO NOTHING`,
        [TENANT, TERRITORY],
      );
      // 0180 (docs/ADR-0018): a count's difference now waits for a manager unless the company
      // lets it through. This suite is about what a commit writes, not about who approves it, so
      // the company lets every difference through; the approval is count-approval.contract.test.ts.
      // Letting differences through takes two administrators since 0230 (docs/ADR-0023), so the
      // fixture goes the whole way round with `withFourEyes`.
      await withFourEyes(
        tx,
        TENANT,
        {
          tableName: "count_approval_policy",
          rowKey: { tenant_id: TENANT },
          changes: { auto_approve_units: 1000000, controlled_always: false },
          role: "administrator",
        },
        (a) =>
          a.query(
            `INSERT INTO crm.count_approval_policy (tenant_id, auto_approve_units, controlled_always)
             VALUES ($1, 1000000, false) ON CONFLICT (tenant_id) DO NOTHING`,
            [TENANT],
          ),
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

  const locate = (tx: PoolClient, rep = REP, location = LOCATION): Promise<void> =>
    withAttribution(tx, { repProfileId: MANAGER, reason: "assign the rep's stock location" }, (a) =>
      setStockLocation(a, TENANT, rep, location),
    );

  const knownItemLot = (tx: PoolClient, controlled = false): Promise<unknown> =>
    registerLot(tx, TENANT, {
      erpItemId: ITEM,
      lotNumber: `SEED-${randomUUID().slice(0, 6)}`,
      materialKind: "drug_sample",
      expiryDate: "2027-12-31",
      controlled,
    });

  const issued = (overrides: Partial<ErpStockMovementRow> = {}): ErpStockMovementRow => ({
    id: `sm-${randomUUID().slice(0, 12)}`,
    warehouse_id: LOCATION,
    item_id: ITEM,
    movement_type: "transfer_in",
    quantity: "12",
    reference: `ISS-${randomUUID().slice(0, 8)}`,
    reason: "lot:L-4411 exp:2027-06-30",
    occurred_at: "2026-11-01T08:00:00Z",
    ...overrides,
  });

  const ingest = (tx: PoolClient, movements: readonly ErpStockMovementRow[], sources = new Map<string, string>()) =>
    ingestLocationMovements(tx, TENANT, { repProfileId: REP, erpLocationId: LOCATION, movements, sources, now: NOW });

  const onHand = async (tx: PoolClient, lotId: string, rep = REP): Promise<string> =>
    (await holdingsFor(tx, rep, { includeEmpty: true })).find((h) => h.lot_id === lotId)?.quantity_on_hand ?? "absent";

  /** Ingests one issue of the known item and confirms it; returns the issue. */
  const confirmedIssue = async (tx: PoolClient, qty = "12", serials?: string[]) => {
    const m = issued({ quantity: qty });
    await ingest(tx, [m], new Map([[m.reference!, DEPOT]]));
    const [issue] = await issuesFor(tx, REP, { openOnly: true });
    await confirmIssue(tx, TENANT, {
      issueId: issue!.id,
      repProfileId: REP,
      transactionId: randomUUID(),
      occurredAt: DAY("2026-11-01"),
      ...(serials === undefined ? {} : { serials }),
    });
    return (await getIssue(tx, issue!.id))!;
  };

  // ---- docs/ADR-0009: the ERP's movement says what moved ------------------------------------

  /** The ERP's item tracking, as the product snapshot carries it once the sync has run. */
  const track = (tx: PoolClient, tracking: string | null, expiryTracked: boolean | null, item = ITEM): Promise<unknown> =>
    tx.query(
      `INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name, tracking, expiry_tracked)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, erp_item_id) DO UPDATE SET tracking = EXCLUDED.tracking, expiry_tracked = EXCLUDED.expiry_tracked`,
      [TENANT, item, `SKU-${item}`, `SKU-${item}`, tracking, expiryTracked],
    );

  const custodyLocation = (tx: PoolClient, warehouse: string, employee: string): Promise<unknown> =>
    tx.query(
      `INSERT INTO crm.warehouse_snapshot (tenant_id, erp_warehouse_id, code, name, warehouse_type, status, custodian_employee_id)
       VALUES ($1, $2, $3, $4, 'field_custody', 'active', $5)`,
      [TENANT, warehouse, warehouse, warehouse, employee],
    );

  const linkEmployee = (tx: PoolClient, rep: string, employee: string): Promise<unknown> =>
    tx.query("UPDATE crm.rep_profile SET erp_employee_id = $2 WHERE id = $1", [rep, employee]);

  describe("ADR-0009: an issue takes what the ERP movement says", () => {
    it("takes the lot and expiry from the movement's own fields, and ignores the reason convention then", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        await track(tx, "lot", true);
        const m = issued({ lot_number: "L-STRUCT", expiry_date: "2027-09-30", reason: "lot:L-OTHER exp:2028-01-01" });
        await ingest(tx, [m], new Map([[m.reference!, DEPOT]]));
        const [issue] = await issuesFor(tx, REP);
        expect(issue).toMatchObject({
          status: "awaiting_receipt",
          lot_number: "L-STRUCT",
          expiry_date: "2027-09-30",
          lot_source: "movement",
          erp_tracking: "lot",
        });
      });
    });

    it("falls back to the legacy reason only for a movement that names no lot, and says so", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        const m = issued();
        await ingest(tx, [m]);
        const [issue] = await issuesFor(tx, REP);
        expect(issue).toMatchObject({ lot_number: "L-4411", lot_source: "reason" });
      });
    });

    it("waits for a manager when a drug sample's new lot has no expiry because the ERP does not track one", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        await track(tx, "lot", false);
        await ingest(tx, [issued({ lot_number: "L-NOEXP", reason: null })]);
        const [issue] = await issuesFor(tx, REP);
        expect(issue!.status).toBe("awaiting_lot");
      });
    });

    it("breaks a tie between disagreeing lots with the ERP's tracking", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, false);
        await knownItemLot(tx, true);
        await track(tx, "serial", true);
        const m = issued({
          quantity: "2",
          lot_number: "L-TIE",
          expiry_date: "2027-09-30",
          serial_numbers: ["T-1", "T-2"],
        });
        await ingest(tx, [m]);
        const [issue] = await issuesFor(tx, REP);
        expect(issue).toMatchObject({ status: "awaiting_receipt", controlled: true });
      });
    });

    it("pairs an arrival with the depot by the transfer_out it names, and counts it", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        const m = issued({ transfer_out_movement_id: "sm-depot-out-1", reference: "shared-ref" });
        const result = await ingestLocationMovements(tx, TENANT, {
          repProfileId: REP,
          erpLocationId: LOCATION,
          movements: [m],
          // A reference match that would point at a DIFFERENT depot: the link must win.
          sources: new Map([["shared-ref", "WRONG-DEPOT"]]),
          linkedSources: new Map([["sm-depot-out-1", DEPOT]]),
          now: NOW,
        });
        expect(result).toMatchObject({ recorded: 1, pairedByLink: 1, pairedByReference: 0 });
        const [issue] = await issuesFor(tx, REP);
        expect(issue).toMatchObject({ source_erp_warehouse_id: DEPOT, source_pairing: "link" });
      });
    });

    it("never makes an issue of the CRM's own mirror arriving at the location", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        const result = await ingest(tx, [issued({ id: `crm-sm-${randomUUID()}-in` })]);
        expect(result.recorded).toBe(0);
        expect(result.newMovements).toBe(1);
        expect(await issuesFor(tx, REP)).toHaveLength(0);
      });
    });
  });

  describe("ADR-0009: serials the warehouse issued", () => {
    const serialIssue = async (tx: PoolClient): Promise<string> => {
      await knownItemLot(tx, true);
      await track(tx, "serial", true);
      const m = issued({
        quantity: "3",
        lot_number: "L-SER",
        expiry_date: "2027-09-30",
        serial_numbers: ["S-3", "S-1", "S-2"],
      });
      await ingest(tx, [m], new Map([[m.reference!, DEPOT]]));
      const [issue] = await issuesFor(tx, REP, { openOnly: true });
      expect(issue).toMatchObject({ controlled: true, issued_serials: ["S-3", "S-1", "S-2"] });
      return issue!.id;
    };

    it("confirms the issued units without the rep typing a serial", async () => {
      await inTenant(async (tx) => {
        const issueId = await serialIssue(tx);
        const { receipt } = await confirmIssue(tx, TENANT, {
          issueId,
          repProfileId: REP,
          transactionId: randomUUID(),
          occurredAt: DAY("2026-11-01"),
        });
        const units = await unitsFor(tx, { repProfileId: REP });
        expect(units.map((u) => u.serial).sort()).toEqual(["S-1", "S-2", "S-3"]);
        expect(receipt.quantity).toBe("3.000");
      });
    });

    it("refuses a confirmation naming other serials, and points to wrong_serials", async () => {
      await inTenant(async (tx) => {
        const issueId = await serialIssue(tx);
        const err = await refuses(tx, () =>
          confirmIssue(tx, TENANT, {
            issueId,
            repProfileId: REP,
            transactionId: randomUUID(),
            occurredAt: DAY("2026-11-01"),
            serials: ["S-1", "S-2", "S-9"],
          }),
        );
        expect(err).toBeInstanceOf(ControlledUnitsError);
        expect(err.message).toContain("wrong_serials");
      });
    });

    it("lets the rep report the serials that came, and a manager's acceptance receives those units", async () => {
      await inTenant(async (tx) => {
        const issueId = await serialIssue(tx);
        await disputeIssue(tx, TENANT, {
          issueId,
          repProfileId: REP,
          discrepancyId: randomUUID(),
          kind: "wrong_serials",
          receivedQuantity: 3,
          observedSerials: ["S-1", "S-2", "S-7"],
          note: "S-3 is missing and S-7 is in the box",
          occurredAt: DAY("2026-11-01"),
        });
        expect(await getIssue(tx, issueId)).toMatchObject({ status: "disputed", observed_serials: ["S-1", "S-2", "S-7"] });
        await resolveIssue(tx, TENANT, {
          issueId,
          resolverRepProfileId: MANAGER,
          resolution: "accept_reported",
          note: "the box held S-7",
          transactionId: randomUUID(),
          occurredAt: DAY("2026-11-02"),
        });
        const units = await unitsFor(tx, { repProfileId: REP });
        expect(units.map((u) => u.serial).sort()).toEqual(["S-1", "S-2", "S-7"]);
      });
    });

    it("refuses a wrong_serials report whose serials do not match the count received", async () => {
      await inTenant(async (tx) => {
        const issueId = await serialIssue(tx);
        const err = await refuses(tx, () =>
          disputeIssue(tx, TENANT, {
            issueId,
            repProfileId: REP,
            discrepancyId: randomUUID(),
            kind: "wrong_serials",
            receivedQuantity: 3,
            observedSerials: ["S-1"],
            note: "short list",
            occurredAt: DAY("2026-11-01"),
          }),
        );
        expect(err).toBeInstanceOf(ControlledUnitsError);
      });
    });

    it("keeps the issued serials frozen", async () => {
      await inTenant(async (tx) => {
        const issueId = await serialIssue(tx);
        const err = await refuses(tx, () =>
          tx.query("UPDATE crm.sample_issue SET issued_serials = ARRAY['X','Y','Z'] WHERE id = $1", [issueId]),
        );
        expect(err.message).toContain("cannot be edited");
      });
    });
  });

  describe("ADR-0009: the poll reads only what is new", () => {
    const reader = (rows: ErpStockMovementRow[], seen: (Date | null | undefined)[]): StockMovementReader => ({
      async movementsAt(_t, _w, since) {
        seen.push(since);
        const from = since ?? null;
        return {
          rows: rows.filter((r) => from === null || new Date(String(r.created_at)) >= from),
          incremental: from !== null,
        };
      },
      async movement(_t, id) {
        return id === "sm-out-1"
          ? { id, warehouse_id: DEPOT, item_id: ITEM, movement_type: "transfer_out", quantity: "12", reference: null, reason: null, occurred_at: "2026-11-01T08:00:00Z" }
          : null;
      },
      async movementsByReference() {
        return [];
      },
    });

    it("keeps a watermark per location and asks from it, less the overlap, the next time", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        await knownItemLot(tx);
        const seen: (Date | null | undefined)[] = [];
        const first = issued({ created_at: "2026-11-01T08:00:00.000Z", transfer_out_movement_id: "sm-out-1" });
        const rows = [first];
        const r1 = await pollIssues(tx, TENANT, reader(rows, seen), NOW);
        expect(r1).toMatchObject({ locations: 1, fullReads: 1, incrementalReads: 0, issuesCreated: 1, pairedByLink: 1 });
        expect(seen[0]).toBeNull();
        const { rows: wm } = await tx.query<{ created_at_watermark: Date; last_mode: string }>(
          "SELECT created_at_watermark, last_mode FROM crm.sample_poll_watermark",
        );
        expect(wm[0]!.created_at_watermark.toISOString()).toBe("2026-11-01T08:00:00.000Z");

        rows.push(issued({ created_at: "2026-11-01T09:30:00.000Z" }));
        const r2 = await pollIssues(tx, TENANT, reader(rows, seen), NOW);
        expect(seen[1]!.toISOString()).toBe("2026-11-01T07:50:00.000Z");
        expect(r2).toMatchObject({ incrementalReads: 1, fullReads: 0, movementsRead: 2, newMovements: 1, issuesCreated: 1 });
        const { rows: wm2 } = await tx.query<{ created_at_watermark: Date; last_mode: string }>(
          "SELECT created_at_watermark, last_mode FROM crm.sample_poll_watermark",
        );
        expect(wm2[0]).toMatchObject({ last_mode: "incremental" });
        expect(wm2[0]!.created_at_watermark.toISOString()).toBe("2026-11-01T09:30:00.000Z");
      });
    });
  });

  describe("ADR-0009: a rep's custody location comes from the ERP", () => {
    it("resolves the location from the rep's ERP employee, and lets an override win but reports the disagreement", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await custodyLocation(tx, "CUST-ADA", "EMP-ADA");
        expect(await stockLocationFor(tx, REP)).toMatchObject({
          erp_warehouse_id: "CUST-ADA",
          source: "erp",
          override_id: null,
        });
        await locate(tx, REP, "HAND-SET");
        expect(await stockLocationFor(tx, REP)).toMatchObject({
          erp_warehouse_id: "HAND-SET",
          source: "override",
          erp_resolved_id: "CUST-ADA",
        });
        expect((await stockLocations(tx)).map((l) => l.rep_profile_id)).toEqual([REP]);
        const findings = await compareRep(tx, REP, "HAND-SET", NOW);
        expect(findings.find((f) => f.kind === "location_disagrees")).toMatchObject({
          override_location_id: "HAND-SET",
          erp_location_id: "CUST-ADA",
        });
      });
    });
  });

  describe("ADR-0009: custody exits are mirrored at the rep's location", () => {
    it("mirrors a disbursement under a stable pseudonym, never the prescriber's name", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await custodyLocation(tx, LOCATION, "EMP-ADA");
        await track(tx, "lot", true);
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const lot = (await getLot(tx, issue.lot_id!))!;
        const give = async () => {
          const row = await disburseSamples(tx, TENANT, {
            id: randomUUID(),
            lotId: lot.id,
            repProfileId: REP,
            quantity: 2,
            occurredAt: DAY("2026-11-01"),
            erpAccountId: "CI-ACC-1",
            erpContactId: "CONTACT-7",
            recipientName: "Dr Ada Example",
            signatureSha256: SIG,
          });
          return { row, mirror: await enqueueErpMirror(tx, TENANT, row, lot) };
        };
        const a = await give();
        const b = await give();
        expect(a.mirror).toMatchObject({ applicable: true, enqueued: true });
        const { rows } = await tx.query<{ payload: Record<string, unknown> }>(
          "SELECT payload FROM crm.outbox WHERE source_id = ANY($1::uuid[]) ORDER BY created_at",
          [[a.row.id, b.row.id]],
        );
        expect(rows).toHaveLength(2);
        const [p1, p2] = rows.map((r) => r.payload);
        expect(p1).toMatchObject({
          movement_type: "sample_disbursement",
          warehouse_id: LOCATION,
          responsible_employee_id: "EMP-ADA",
          lot_number: lot.lot_number,
          expiry_date: lot.expiry_date,
        });
        expect(String(p1!["recipient_reference"])).toMatch(/^crm:hcp:[0-9a-f-]{36}$/);
        expect(p2!["recipient_reference"]).toBe(p1!["recipient_reference"]);
        expect(JSON.stringify(p1)).not.toContain("Ada");
        expect(JSON.stringify(p1)).not.toContain("CONTACT-7");
      });
    });

    it("does not mirror a replayed disbursement recorded before mirroring existed", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await custodyLocation(tx, LOCATION, "EMP-ADA");
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const lot = (await getLot(tx, issue.lot_id!))!;
        const row = await disburseSamples(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 1,
          occurredAt: DAY("2026-11-01"),
          erpAccountId: "CI-ACC-1",
          recipientName: "Dr Old",
          signatureSha256: SIG,
        });
        await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
        await tx.query("ALTER TABLE crm.sample_transaction DISABLE TRIGGER USER");
        await tx.query("UPDATE crm.sample_transaction SET recorded_at = now() - interval '1 day' WHERE id = $1", [row.id]);
        await tx.query("ALTER TABLE crm.sample_transaction ENABLE TRIGGER USER");
        expect((await enqueueErpMirror(tx, TENANT, row, lot)).applicable).toBe(false);
      });
    });

    it("records an unwitnessed destruction as not mirrored, and the reconciliation says so", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await custodyLocation(tx, LOCATION, "EMP-ADA");
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const lot = (await getLot(tx, issue.lot_id!))!;
        const row = await writeOff(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 1,
          occurredAt: DAY("2026-11-01"),
          kind: "destruction",
          reason: "crushed in the car",
        });
        expect(await enqueueErpMirror(tx, TENANT, row, lot)).toMatchObject({ unmirroredReason: "no_witness" });
        const findings = await compareRep(tx, REP, LOCATION, NOW);
        expect(findings.find((f) => f.kind === "exit_not_mirrored")).toMatchObject({
          subject_id: row.id,
          unmirrored_reason: "no_witness",
        });
      });
    });

    it("names an expiry write-off at a custody location rather than inventing a witness for the ERP (docs/ADR-0016)", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await custodyLocation(tx, LOCATION, "EMP-ADA");
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const lot = (await getLot(tx, issue.lot_id!))!;
        const row = await writeOff(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 1,
          occurredAt: DAY("2026-11-01"),
          kind: "expiry_writeoff",
          reason: "expired in the bag",
        });
        expect(await enqueueErpMirror(tx, TENANT, row, lot)).toMatchObject({ enqueued: false, unmirroredReason: "unwitnessed_write_off" });
        const findings = await compareRep(tx, REP, LOCATION, NOW);
        const named = findings.find((f) => f.kind === "exit_not_mirrored" && f.subject_id === row.id);
        expect(named).toMatchObject({ unmirrored_reason: "unwitnessed_write_off" });
        expect(named?.detail).toContain("destroy it witnessed or return it");
      });
    });

    it("mirrors a promotional write-off as a negative ERP adjustment and reconciles it (docs/ADR-0019)", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await custodyLocation(tx, LOCATION, "EMP-ADA");
        const lot = await registerLot(tx, TENANT, {
          erpItemId: "ITEM-LEAFLET",
          lotNumber: `PROMO-${randomUUID().slice(0, 6)}`,
          materialKind: "promo_material",
          expiryDate: "2026-10-31",
        });
        await receiveSamples(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 20,
          occurredAt: DAY("2026-09-01"),
          erpWarehouseId: DEPOT,
          declaredBy: MANAGER,
          reason: "fixture leaflets, declared for the test",
        });
        const row = await writeOff(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 5,
          occurredAt: DAY("2026-11-01"),
          kind: "expiry_writeoff",
          reason: "leaflets past their date",
        });
        expect(await enqueueErpMirror(tx, TENANT, row, lot)).toMatchObject({ enqueued: true, unmirroredReason: null });
        const { rows: outbox } = await tx.query<{ target_record_id: string; payload: Record<string, unknown> }>(
          "SELECT target_record_id, payload FROM crm.outbox WHERE tenant_id = $1 AND source_id = $2",
          [TENANT, row.id],
        );
        expect(outbox).toHaveLength(1);
        expect(outbox[0]!.payload).toMatchObject({
          movement_type: "adjustment",
          quantity: -5,
          warehouse_id: LOCATION,
          item_id: "ITEM-LEAFLET",
        });
        expect(outbox[0]!.payload).not.toHaveProperty("lot_number");

        // Still on its way: nothing to report.
        expect((await compareRep(tx, REP, LOCATION, NOW)).filter((f) => f.kind === "write_off_differs")).toHaveLength(0);

        // The ERP recorded the CRM's adjustment, but for 7 units rather than 5.
        await ingest(tx, [
          {
            id: outbox[0]!.target_record_id,
            warehouse_id: LOCATION,
            item_id: "ITEM-LEAFLET",
            movement_type: "adjustment",
            quantity: "-7",
            reference: row.id,
            reason: null,
            occurred_at: "2026-11-01T09:00:00Z",
          },
          // An adjustment the ERP made itself (a count) is not the CRM's write-off.
          {
            id: `sm-${randomUUID().slice(0, 12)}`,
            warehouse_id: LOCATION,
            item_id: "ITEM-LEAFLET",
            movement_type: "adjustment",
            quantity: "-3",
            reference: null,
            reason: "stock count",
            occurred_at: "2026-11-01T10:00:00Z",
          },
        ]);
        const differs = (await compareRep(tx, REP, LOCATION, NOW)).filter((f) => f.kind === "write_off_differs");
        expect(differs).toHaveLength(1);
        expect(differs[0]).toMatchObject({ erp_item_id: "ITEM-LEAFLET", erp_quantity: "7.000", crm_quantity: "5.000" });
        expect(differs[0]!.detail).toContain("written off");
      });
    });

    it("mirrors a witnessed destruction with both people's ERP employees", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await linkEmployee(tx, COLLEAGUE, "EMP-COL");
        await custodyLocation(tx, LOCATION, "EMP-ADA");
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const lot = (await getLot(tx, issue.lot_id!))!;
        const row = await writeOff(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 1,
          occurredAt: DAY("2026-11-01"),
          kind: "destruction",
          reason: "damaged",
          witnessRepProfileId: COLLEAGUE,
        });
        expect(row.witness_rep_profile_id).toBe(COLLEAGUE);
        expect((await enqueueErpMirror(tx, TENANT, row, lot)).enqueued).toBe(true);
        const { rows } = await tx.query<{ payload: Record<string, unknown> }>(
          "SELECT payload FROM crm.outbox WHERE source_id = $1",
          [row.id],
        );
        expect(rows[0]!.payload).toMatchObject({
          movement_type: "destruction",
          responsible_employee_id: "EMP-ADA",
          witness_employee_id: "EMP-COL",
        });
      });
    });

    it("mirrors an accepted transfer between two reps' locations as a linked pair", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await linkEmployee(tx, COLLEAGUE, "EMP-COL");
        await custodyLocation(tx, LOCATION, "EMP-ADA");
        await custodyLocation(tx, "CUST-COL", "EMP-COL");
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const lot = (await getLot(tx, issue.lot_id!))!;
        const out = await transferOut(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 3,
          occurredAt: DAY("2026-11-01"),
          toRepProfileId: COLLEAGUE,
        });
        const accepted = await acceptTransfer(tx, TENANT, {
          id: randomUUID(),
          transferOf: out.id,
          repProfileId: COLLEAGUE,
          occurredAt: DAY("2026-11-02"),
        });
        expect((await enqueueErpMirror(tx, TENANT, accepted, lot)).applicable).toBe(true);
        const { rows } = await tx.query<{ target_record_id: string; payload: Record<string, unknown> }>(
          "SELECT target_record_id, payload FROM crm.outbox WHERE source_id = $1 ORDER BY target_record_id DESC",
          [accepted.id],
        );
        expect(rows.map((r) => [r.payload["warehouse_id"], r.payload["movement_type"]])).toEqual([
          [LOCATION, "transfer_out"],
          ["CUST-COL", "transfer_in"],
        ]);
        expect(rows[1]!.payload["transfer_out_movement_id"]).toBe(rows[0]!.target_record_id);
        expect(rows[0]!.payload["destination_warehouse_id"]).toBe("CUST-COL");
      });
    });
  });

  describe("ADR-0009: the reconciliation explains a difference", () => {
    it("carries the ERP's shortfall in fields on a stock_insufficient refusal", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        const lot = (await knownItemLot(tx)) as { id: string };
        const row = await receiveSamples(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 4,
          occurredAt: DAY("2026-11-01"),
          erpWarehouseId: DEPOT,
          declaredBy: MANAGER,
          reason: "probe",
        });
        await enqueueErpMirror(tx, TENANT, row, (await getLot(tx, lot.id))!);
        const shortfall = {
          itemId: ITEM,
          sku: "SKU-PAIN",
          warehouseId: DEPOT,
          warehouseCode: "D1",
          available: "1.000",
          requested: "4.000",
          lotNumber: "L-9",
        };
        await tx.query(
          `UPDATE crm.outbox SET state = 'dead', dead_at = now(), dead_reason = 'stock_insufficient: short',
                  dead_facts = $2::jsonb WHERE source_id = $1`,
          [row.id, JSON.stringify({ shortfall })],
        );
        const f = (await compareRep(tx, REP, LOCATION, NOW)).find((x) => x.kind === "erp_refused_stock_insufficient");
        expect(f).toMatchObject({ shortfall, erp_item_id: ITEM });
        expect(f!.detail).toContain("D1 holds 1.000 of SKU-PAIN (lot L-9)");
      });
    });

    it("names any other stock refusal by its code", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        const lot = (await knownItemLot(tx)) as { id: string };
        const row = await receiveSamples(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 4,
          occurredAt: DAY("2026-11-01"),
          erpWarehouseId: DEPOT,
          declaredBy: MANAGER,
          reason: "probe",
        });
        await enqueueErpMirror(tx, TENANT, row, (await getLot(tx, lot.id))!);
        await tx.query(
          `UPDATE crm.outbox SET state = 'dead', dead_at = now(),
                  dead_reason = 'stock_lot_required: the ERP tracks this item by lot and the movement named no lot'
            WHERE source_id = $1`,
          [row.id],
        );
        const f = (await compareRep(tx, REP, LOCATION, NOW)).find((x) => x.kind === "erp_refused_stock_movement");
        expect(f).toMatchObject({ refusal_code: "stock_lot_required" });
      });
    });

    it("compares the ERP's disbursements at the location with what the CRM mirrored there", async () => {
      await inTenant(async (tx) => {
        await linkEmployee(tx, REP, "EMP-ADA");
        await custodyLocation(tx, LOCATION, "EMP-ADA");
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const lot = (await getLot(tx, issue.lot_id!))!;
        const row = await disburseSamples(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 2,
          occurredAt: DAY("2026-11-01"),
          erpAccountId: "CI-ACC-1",
          recipientName: "Dr Example",
          signatureSha256: SIG,
        });
        await enqueueErpMirror(tx, TENANT, row, lot);
        // On its way: no finding yet.
        expect((await compareRep(tx, REP, LOCATION, NOW)).map((f) => f.kind)).not.toContain("disbursement_differs");
        // The ERP records it, and also a disbursement the CRM never made.
        await ingest(tx, [
          { ...issued(), id: `crm-sm-${row.id}`, movement_type: "sample_disbursement", quantity: "2", item_id: ITEM },
          { ...issued(), id: "sm-erp-disb", movement_type: "sample_disbursement", quantity: "5", item_id: ITEM },
        ]);
        const f = (await compareRep(tx, REP, LOCATION, NOW)).find((x) => x.kind === "disbursement_differs");
        expect(f).toMatchObject({ erp_quantity: "7.000", crm_quantity: "2.000", pending_quantity: "0" });
      });
    });

    it("reports a lot whose controlled flag disagrees with its item's ERP tracking", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        await track(tx, "lot", true);
        const issue = await confirmedIssue(tx, "2", ["U-1", "U-2"]);
        const findings = await compareRep(tx, REP, LOCATION, NOW);
        expect(findings.find((f) => f.kind === "tracking_disagrees")).toMatchObject({
          subject_id: issue.lot_id,
          erp_tracking: "lot",
          controlled: true,
        });
      });
    });
  });

  describe("the reason convention", () => {
    it("reads the lot and expiry a warehouse writes into StockMovement.reason", () => {
      expect(parseIssueReason("issue to rep lot:L-4411 exp:2027-06-30")).toEqual({
        lotNumber: "L-4411",
        expiryDate: "2027-06-30",
      });
      expect(parseIssueReason("LOT=AB/12 EXPIRY=2028-01-31")).toEqual({ lotNumber: "AB/12", expiryDate: "2028-01-31" });
    });

    it("refuses half of it, or a date that does not exist", () => {
      expect(parseIssueReason("lot:L-1")).toBeNull();
      expect(parseIssueReason("exp:2027-01-01")).toBeNull();
      expect(parseIssueReason("lot:L-1 exp:2027-02-30")).toBeNull();
      expect(parseIssueReason(null)).toBeNull();
    });
  });

  describe("an issue is what the ERP moved into the rep's location", () => {
    it("records an arrival as an issue awaiting receipt, and tells the rep", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        const m = issued();
        const result = await ingest(tx, [m], new Map([[m.reference!, DEPOT]]));
        expect(result).toEqual({
          recorded: 1,
          newMovements: 1,
          awaitingReceipt: 1,
          awaitingLot: 0,
          pairedByLink: 0,
          pairedByReference: 1,
        });
        const [issue] = await issuesFor(tx, REP);
        expect(issue).toMatchObject({
          status: "awaiting_receipt",
          quantity: "12.000",
          lot_number: "L-4411",
          expiry_date: "2027-06-30",
          source_erp_warehouse_id: DEPOT,
        });
        // A new lot of a known item inherits what the item is.
        const lot = await getLot(tx, issue!.lot_id!);
        expect(lot).toMatchObject({ material_kind: "drug_sample", controlled: false });
        // Nothing is in the bag until the rep says it arrived.
        expect(await onHand(tx, issue!.lot_id!)).toBe("absent");
        const notices = await inbox(tx, REP);
        expect(notices.map((n) => n.kind)).toContain("sample_issue_awaiting_receipt");
      });
    });

    it("is idempotent, so a poll may overlap the last one", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        const m = issued();
        await ingest(tx, [m]);
        expect(await ingest(tx, [m])).toEqual({
          recorded: 0,
          newMovements: 0,
          awaitingReceipt: 0,
          awaitingLot: 0,
          pairedByLink: 0,
          pairedByReference: 0,
        });
        expect(await issuesFor(tx, REP)).toHaveLength(1);
      });
    });

    it("makes no issue of a departure, or of stock that arrived some other way", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        const r = await ingest(tx, [issued({ movement_type: "transfer_out" }), issued({ movement_type: "adjustment" })]);
        expect(r.recorded).toBe(0);
      });
    });

    it("waits for a manager when the movement names no lot, or an item the CRM has never seen", async () => {
      await inTenant(async (tx) => {
        await ingest(tx, [issued({ reason: "monthly allocation" }), issued({ item_id: "NEW-ITEM" })]);
        const issues = await issuesFor(tx, REP);
        expect(issues.map((i) => i.status)).toEqual(["awaiting_lot", "awaiting_lot"]);
        expect(issues.every((i) => i.lot_note !== null)).toBe(true);
      });
    });

    it("lets a manager name the lot, which is when the rep is told", async () => {
      await inTenant(async (tx) => {
        await ingest(tx, [issued({ item_id: "NEW-ITEM", reason: "allocation" })]);
        const [issue] = await issuesFor(tx, REP);
        const err = await refuses(tx, () =>
          nameIssueLot(tx, TENANT, {
            issueId: issue!.id,
            actorRepProfileId: REP,
            lotNumber: "N-1",
            expiryDate: "2027-09-30",
            materialKind: "drug_sample",
            controlled: true,
          }),
        );
        expect(err).toBeInstanceOf(SampleIssueError);
        const named = await nameIssueLot(tx, TENANT, {
          issueId: issue!.id,
          actorRepProfileId: MANAGER,
          lotNumber: "N-1",
          expiryDate: "2027-09-30",
          materialKind: "drug_sample",
          controlled: true,
        });
        expect(named).toMatchObject({ status: "awaiting_receipt", lot_number: "N-1", controlled: true });
        expect((await inbox(tx, REP)).map((n) => n.kind)).toContain("sample_issue_awaiting_receipt");
      });
    });
  });

  describe("a receipt confirms an issue — a rep never declares stock", () => {
    it("puts exactly what was issued in the bag, and does not write it back to the ERP", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        expect(issue.status).toBe("received");
        expect(await onHand(tx, issue.lot_id!)).toBe("12.000");
        const { rows } = await tx.query("SELECT issue_id FROM crm.sample_transaction WHERE kind = 'receipt'");
        expect(rows).toEqual([{ issue_id: issue.id }]);
        const lot = (await getLot(tx, issue.lot_id!))!;
        const receipt = (await tx.query("SELECT id FROM crm.sample_transaction WHERE issue_id = $1", [issue.id])).rows[0];
        const { getTransaction } = await import("./store.js");
        const mirror = await enqueueErpMirror(tx, TENANT, (await getTransaction(tx, receipt.id))!, lot);
        expect(mirror.applicable).toBe(false);
      });
    });

    it("answers a replayed confirmation with the receipt already there", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const again = await confirmIssue(tx, TENANT, {
          issueId: issue.id,
          repProfileId: REP,
          transactionId: randomUUID(),
          occurredAt: DAY("2026-11-01"),
        });
        expect(again.receipt.issue_id).toBe(issue.id);
        expect(await onHand(tx, issue.lot_id!)).toBe("12.000");
      });
    });

    it("refuses a confirmation by a rep the issue was not made to", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        await ingest(tx, [issued()]);
        const [issue] = await issuesFor(tx, REP);
        const err = await refuses(tx, () =>
          confirmIssue(tx, TENANT, {
            issueId: issue!.id,
            repProfileId: COLLEAGUE,
            transactionId: randomUUID(),
            occurredAt: DAY("2026-11-01"),
          }),
        );
        expect(err).toBeInstanceOf(SampleIssueError);
      });
    });

    it("refuses, in the database, a receipt that names no issue and no declarer", async () => {
      await inTenant(async (tx) => {
        const lot = (await knownItemLot(tx)) as { id: string };
        const err = await refuses(tx, () =>
          tx.query(
            `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, erp_warehouse_id, occurred_at)
             VALUES ($1,$2,$3,$4,'receipt',5,'WH','2026-11-01T08:00:00Z')`,
            [randomUUID(), TENANT, lot.id, REP],
          ),
        );
        expect(err.message).toMatch(/sample_tx_receipt_provenance/);
      });
    });

    it("refuses a rep declaring stock into their own bag", async () => {
      await inTenant(async (tx) => {
        const lot = (await knownItemLot(tx)) as { id: string };
        const err = await refuses(tx, () =>
          receiveSamples(tx, TENANT, {
            id: randomUUID(),
            lotId: lot.id,
            repProfileId: REP,
            quantity: 5,
            occurredAt: DAY("2026-11-01"),
            erpWarehouseId: "WH",
            declaredBy: REP,
            reason: "I found some in the car",
          }),
        );
        expect(err).toBeInstanceOf(IncompleteRecordError);
      });
    });

    it("accepts the audited exception: somebody else declares it, with a reason", async () => {
      await inTenant(async (tx) => {
        const lot = (await knownItemLot(tx)) as { id: string };
        const r = await receiveSamples(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 5,
          occurredAt: DAY("2026-11-01"),
          erpWarehouseId: "WH",
          declaredBy: MANAGER,
          reason: "stock handed over at the sales meeting, ERP transfer to follow",
        });
        expect(r).toMatchObject({ declared_by: MANAGER, issue_id: null });
      });
    });

    it("refuses a receipt of more than was issued, even against the issue", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        await ingest(tx, [issued()]);
        const [issue] = await issuesFor(tx, REP);
        const err = await refuses(tx, () =>
          receiveSamples(tx, TENANT, {
            id: randomUUID(),
            lotId: issue!.lot_id!,
            repProfileId: REP,
            quantity: 13,
            occurredAt: DAY("2026-11-01"),
            erpWarehouseId: DEPOT,
            issueId: issue!.id,
          }),
        );
        expect(err).toBeInstanceOf(SampleIssueError);
      });
    });
  });

  describe("a difference goes to a manager", () => {
    const disputed = async (tx: PoolClient) => {
      await knownItemLot(tx);
      await ingest(tx, [issued()]);
      const [issue] = await issuesFor(tx, REP);
      await disputeIssue(tx, TENANT, {
        issueId: issue!.id,
        repProfileId: REP,
        discrepancyId: randomUUID(),
        kind: "short",
        receivedQuantity: 10,
        note: "two packs missing from the carton",
        occurredAt: DAY("2026-11-01"),
      });
      return (await getIssue(tx, issue!.id))!;
    };

    it("records nothing in the bag, and tells the rep's supervisors", async () => {
      await inTenant(async (tx) => {
        const issue = await disputed(tx);
        expect(issue).toMatchObject({ status: "disputed", discrepancy_received_quantity: "10.000" });
        expect(await onHand(tx, issue.lot_id!)).toBe("absent");
        expect((await inbox(tx, MANAGER)).map((n) => n.kind)).toContain("sample_issue_disputed");
        expect((await teamIssues(tx, MANAGER)).map((i) => i.id)).toContain(issue.id);
      });
    });

    it("refuses a resolution by the rep who reported it", async () => {
      await inTenant(async (tx) => {
        const issue = await disputed(tx);
        const err = await refuses(tx, () =>
          resolveIssue(tx, TENANT, {
            issueId: issue.id,
            resolverRepProfileId: REP,
            resolution: "accept_reported",
            note: "agreed",
            transactionId: randomUUID(),
            occurredAt: DAY("2026-11-02"),
          }),
        );
        expect(err).toBeInstanceOf(SampleIssueError);
      });
    });

    it.each([
      ["accept_reported", "10.000"],
      ["confirm_issued", "12.000"],
      ["nothing_received", "absent"],
    ] as const)("resolves %s into the matching receipt", async (resolution, expected) => {
      await inTenant(async (tx) => {
        const issue = await disputed(tx);
        const { issue: resolved } = await resolveIssue(tx, TENANT, {
          issueId: issue.id,
          resolverRepProfileId: MANAGER,
          resolution,
          note: "checked the carton photo",
          transactionId: randomUUID(),
          occurredAt: DAY("2026-11-02"),
        });
        expect(resolved.status).toBe("resolved");
        expect(await onHand(tx, issue.lot_id!)).toBe(expected);
      });
    });

    it("accepts a wrong-lot report into the lot the rep actually holds", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        await ingest(tx, [issued()]);
        const [issue] = await issuesFor(tx, REP);
        await disputeIssue(tx, TENANT, {
          issueId: issue!.id,
          repProfileId: REP,
          discrepancyId: randomUUID(),
          kind: "wrong_lot",
          receivedQuantity: 12,
          observedLotNumber: "L-9000",
          observedExpiryDate: "2027-03-31",
          note: "the packs say L-9000",
          occurredAt: DAY("2026-11-01"),
        });
        const { receipt } = await resolveIssue(tx, TENANT, {
          issueId: issue!.id,
          resolverRepProfileId: MANAGER,
          resolution: "accept_reported",
          note: "confirmed with the depot",
          transactionId: randomUUID(),
          occurredAt: DAY("2026-11-02"),
        });
        const lot = (await getLot(tx, receipt!.lot_id))!;
        expect(lot).toMatchObject({ lot_number: "L-9000", expiry_date: "2027-03-31" });
      });
    });
  });

  describe("controlled lots are accountable unit by unit", () => {
    const serials = (n: number, prefix = "SN"): string[] =>
      Array.from({ length: n }, (_, i) => `${prefix}-${String(i + 1).padStart(4, "0")}`);

    it("refuses to receive a controlled issue without naming every unit", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        await ingest(tx, [issued({ quantity: "3" })]);
        const [issue] = await issuesFor(tx, REP);
        expect(issue!.controlled).toBe(true);
        for (const s of [undefined, serials(2), ["A", "A", "B"]]) {
          const err = await refuses(tx, () =>
            confirmIssue(tx, TENANT, {
              issueId: issue!.id,
              repProfileId: REP,
              transactionId: randomUUID(),
              occurredAt: DAY("2026-11-01"),
              ...(s === undefined ? {} : { serials: s }),
            }),
          );
          expect(err).toBeInstanceOf(ControlledUnitsError);
        }
      });
    });

    it("follows each unit from receipt to a prescriber, with who answered for it", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        const issue = await confirmedIssue(tx, "3", serials(3));
        expect((await unitsFor(tx, { repProfileId: REP })).map((u) => [u.serial, u.status])).toEqual([
          ["SN-0001", "held"],
          ["SN-0002", "held"],
          ["SN-0003", "held"],
        ]);
        await disburseSamples(tx, TENANT, {
          id: randomUUID(),
          lotId: issue.lot_id!,
          repProfileId: REP,
          quantity: 1,
          occurredAt: DAY("2026-11-02"),
          erpAccountId: "CI-ACC-1",
          recipientName: "Dr Salma",
          signatureSha256: SIG,
          serials: ["SN-0002"],
        });
        const unit = (await unitsFor(tx, { lotId: issue.lot_id! })).find((u) => u.serial === "SN-0002")!;
        expect(unit.status).toBe("disbursed");
        const history = await unitHistory(tx, unit.id);
        expect(history.map((h) => [h.kind, h.to_status, h.accountable_rep_profile_id])).toEqual([
          ["receipt", "held", REP],
          ["disbursement", "disbursed", REP],
        ]);
        expect(history[1]!.recipient_name).toBe("Dr Salma");
        expect(await onHand(tx, issue.lot_id!)).toBe("2.000");
      });
    });

    it("reads typed serials without their stray whitespace, and never folds their case (docs/ADR-0016)", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        // A pasted newline and a non-breaking space are not part of a label.
        const issue = await confirmedIssue(tx, "2", [" SN-0001\n", "SN-0002\u00A0"]);
        expect((await unitsFor(tx, { lotId: issue.lot_id! })).map((u) => u.serial).sort()).toEqual(["SN-0001", "SN-0002"]);

        // A serial that matches a unit only when case is ignored is named, not taken.
        const near = await refuses(tx, () =>
          disburseSamples(tx, TENANT, {
            id: randomUUID(),
            lotId: issue.lot_id!,
            repProfileId: REP,
            quantity: 1,
            occurredAt: DAY("2026-11-02"),
            erpAccountId: "CI-ACC-1",
            recipientName: "Dr Salma",
            signatureSha256: SIG,
            serials: ["sn-0002"],
          }),
        );
        expect(near).toBeInstanceOf(ControlledUnitsError);
        expect((near as Error).message).toContain("SN-0002, which differs only in case");

        // Two serials in one movement differing only in case, or with a space inside, are refused.
        for (const pair of [["SN-0001", "sn-0001"], ["SN 0001", "SN-0002"]]) {
          const err = await refuses(tx, () =>
            disburseSamples(tx, TENANT, {
              id: randomUUID(),
              lotId: issue.lot_id!,
              repProfileId: REP,
              quantity: 2,
              occurredAt: DAY("2026-11-02"),
              erpAccountId: "CI-ACC-1",
              recipientName: "Dr Salma",
              signatureSha256: SIG,
              serials: pair,
            }),
          );
          expect(err).toBeInstanceOf(ControlledUnitsError);
        }

        // The database refuses a second unit on the lot whose serial differs only in case (0152).
        await tx.query("SAVEPOINT case_unit");
        const raw = await tx
          .query("INSERT INTO crm.sample_unit (tenant_id, lot_id, serial) VALUES ($1, $2, 'sn-0001')", [TENANT, issue.lot_id])
          .then(() => null, (e: unknown) => e as { code?: string; message?: string });
        await tx.query("ROLLBACK TO SAVEPOINT case_unit");
        expect(raw?.code).toBe("23514");
        expect(raw?.message).toContain("sample-unit-serial-case:");
      });
    });

    it("refuses to hand over a unit the rep does not hold", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        const issue = await confirmedIssue(tx, "2", serials(2));
        const err = await refuses(tx, () =>
          disburseSamples(tx, TENANT, {
            id: randomUUID(),
            lotId: issue.lot_id!,
            repProfileId: REP,
            quantity: 1,
            occurredAt: DAY("2026-11-02"),
            erpAccountId: "CI-ACC-1",
            recipientName: "Dr Salma",
            signatureSha256: SIG,
            serials: ["SN-9999"],
          }),
        );
        expect(err).toBeInstanceOf(ControlledUnitsError);
      });
    });

    it("moves the units with a transfer, and the acceptance carries them without re-entry", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        const issue = await confirmedIssue(tx, "2", serials(2));
        const out = await transferOut(tx, TENANT, {
          id: randomUUID(),
          lotId: issue.lot_id!,
          repProfileId: REP,
          quantity: 1,
          occurredAt: DAY("2026-11-02"),
          toRepProfileId: COLLEAGUE,
          serials: ["SN-0001"],
        });
        expect((await unitsFor(tx, { status: "in_transit" })).map((u) => u.serial)).toEqual(["SN-0001"]);
        await acceptTransfer(tx, TENANT, {
          id: randomUUID(),
          transferOf: out.id,
          repProfileId: COLLEAGUE,
          occurredAt: DAY("2026-11-03"),
        });
        await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
        expect((await unitsFor(tx, { repProfileId: COLLEAGUE })).map((u) => [u.serial, u.status])).toEqual([
          ["SN-0001", "held"],
        ]);
        await tx.query("SET CONSTRAINTS ALL DEFERRED");
      });
    });

    it("needs a second person to witness a destruction", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        const issue = await confirmedIssue(tx, "1", serials(1));
        const base = {
          id: randomUUID(),
          lotId: issue.lot_id!,
          repProfileId: REP,
          quantity: 1,
          occurredAt: DAY("2026-11-02"),
          kind: "destruction" as const,
          reason: "damaged in transit",
          serials: ["SN-0001"],
        };
        expect(await refuses(tx, () => writeOff(tx, TENANT, base))).toBeInstanceOf(ControlledUnitsError);
        await writeOff(tx, TENANT, { ...base, id: randomUUID(), witnessRepProfileId: MANAGER });
        const [unit] = await unitsFor(tx, { lotId: issue.lot_id! });
        expect(unit!.status).toBe("destroyed");
        const [, destroyed] = await unitHistory(tx, unit!.id);
        expect(destroyed!.witness_rep_profile_id).toBe(MANAGER);
      });
    });

    it("refuses, at commit, a controlled movement written past the store with no units named", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        const issue = await confirmedIssue(tx, "2", serials(2));
        const err = await refuses(tx, () =>
          tx.query(
            `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at)
             VALUES ($1,$2,$3,$4,'adjustment_out',1,'manual','2026-11-02T08:00:00Z')`,
            [randomUUID(), TENANT, issue.lot_id, REP],
          ),
        );
        // Two checks can catch it — the movement's own unit count, and every holding of the lot
        // against its units — and whichever fires first names the lot as controlled.
        expect(err.message).toMatch(/controlled lot/);
      });
    });

    it("counts by serial: a unit not seen leaves custody as missing, and a stranger serial is refused", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx, true);
        const issue = await confirmedIssue(tx, "3", serials(3));
        const count = await openCount(tx, TENANT, { repProfileId: REP, countedBy: REP, countedAt: DAY("2026-11-03") });
        expect(
          await refuses(tx, () => recordCountLine(tx, TENANT, { countId: count.id, lotId: issue.lot_id!, countedQuantity: 3 })),
        ).toBeInstanceOf(ControlledUnitsError);
        expect(
          await refuses(tx, () =>
            recordCountUnits(tx, TENANT, { countId: count.id, lotId: issue.lot_id!, serials: ["SN-0001", "SN-7777"] }),
          ),
        ).toBeInstanceOf(ControlledUnitsError);
        const seen = await recordCountUnits(tx, TENANT, {
          countId: count.id,
          lotId: issue.lot_id!,
          serials: ["SN-0001", "SN-0003"],
        });
        expect(seen).toEqual({ lot_id: issue.lot_id, seen: 2, accountable: 3 });
        expect((await countUnits(tx, count.id)).map((u) => u.serial)).toEqual(["SN-0001", "SN-0003"]);
        expect(await commitCount(tx, count.id)).toBe(1);
        await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
        await tx.query("SET CONSTRAINTS ALL DEFERRED");
        const units = await unitsFor(tx, { lotId: issue.lot_id! });
        expect(units.map((u) => [u.serial, u.status])).toEqual([
          ["SN-0001", "held"],
          ["SN-0002", "missing"],
          ["SN-0003", "held"],
        ]);
        expect(await onHand(tx, issue.lot_id!)).toBe("2.000");
      });
    });
  });

  describe("comparing the ledger with the ERP", () => {
    it("is clean when what the ERP issued is what the rep confirmed", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        await knownItemLot(tx);
        await confirmedIssue(tx);
        expect(await compareRep(tx, REP, LOCATION, NOW)).toEqual([]);
      });
    });

    describe("an approved count's adjustment (docs/ADR-0023 §3)", () => {
      /** Counts 9 of the 12 a confirmed issue put in the bag, commits it, and returns the mirror. */
      const countedShort = async (tx: PoolClient) => {
        await locate(tx);
        await knownItemLot(tx);
        const issue = await confirmedIssue(tx);
        const count = await openCount(tx, TENANT, { repProfileId: REP, countedBy: REP, countedAt: DAY("2026-11-02") });
        await recordCountLine(tx, TENANT, { countId: count.id, lotId: issue.lot_id!, countedQuantity: 9 });
        const submitted = await submitCount(tx, TENANT, count.id, REP);
        expect(submitted).toMatchObject({ status: "committed", adjustments: 1 });
        expect(submitted.mirrors[0]).toMatchObject({ enqueued: true });
        const { rows } = await tx.query<{ target_record_id: string; source_id: string; payload: Record<string, unknown> }>(
          `SELECT o.target_record_id, o.source_id, o.payload FROM crm.outbox o
             JOIN crm.sample_transaction t ON t.id = o.source_id
            WHERE t.count_id = $1`,
          [count.id],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]!.payload).toMatchObject({ movement_type: "adjustment", quantity: -3, warehouse_id: LOCATION });
        return rows[0]!;
      };
      const readBack = (id: string, quantity: string): ErpStockMovementRow => ({
        id,
        warehouse_id: LOCATION,
        item_id: ITEM,
        movement_type: "adjustment",
        quantity,
        reference: null,
        reason: null,
        occurred_at: "2026-11-02T09:00:00Z",
      });
      const kinds = async (tx: PoolClient) => (await compareRep(tx, REP, LOCATION, NOW)).map((f) => f.kind);

      it("is not a difference once the ERP recorded it, and not one while it is on its way", async () => {
        await inTenant(async (tx) => {
          const mirror = await countedShort(tx);
          expect(await kinds(tx)).toEqual([]);
          await ingest(tx, [readBack(mirror.target_record_id, "-3")]);
          expect(await kinds(tx)).toEqual([]);
        });
      });

      it("reports the ERP recording a different quantity as its own line, not as a write-off", async () => {
        await inTenant(async (tx) => {
          const mirror = await countedShort(tx);
          await ingest(tx, [readBack(mirror.target_record_id, "-4")]);
          const findings = await compareRep(tx, REP, LOCATION, NOW);
          expect(findings.map((f) => f.kind)).toEqual(["count_adjustment_differs"]);
          expect(findings[0]).toMatchObject({ erp_item_id: ITEM, erp_quantity: "-4.000", crm_quantity: "-3.000" });
        });
      });

      it("reports a dead-lettered adjustment by name rather than as a silent difference", async () => {
        await inTenant(async (tx) => {
          const mirror = await countedShort(tx);
          await tx.query(
            `UPDATE crm.outbox SET state = 'dead', dead_at = now(),
                    dead_reason = 'stock_lot_required: the ERP tracks this item by lot and the movement named no lot'
              WHERE target_record_id = $1`,
            [mirror.target_record_id],
          );
          const findings = await compareRep(tx, REP, LOCATION, NOW);
          expect(findings.map((f) => f.kind)).toEqual(["count_adjustment_not_delivered"]);
          expect(findings[0]).toMatchObject({
            erp_item_id: ITEM,
            transaction_id: mirror.source_id,
            refusal_code: "stock_lot_required",
          });
          expect(findings[0]!.detail).toContain("3.000 missing");
        });
      });
    });

    it("does not call a pending issue a difference, until it has waited too long", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        await knownItemLot(tx);
        const m = issued();
        await ingest(tx, [m], new Map([[m.reference!, DEPOT]]));
        expect(await compareRep(tx, REP, LOCATION, NOW)).toEqual([]);
        const late = await compareRep(tx, REP, LOCATION, DAY("2026-11-09"));
        expect(late.map((f) => f.kind)).toEqual(["issue_unconfirmed"]);
      });
    });

    it("reports the shortfall a resolution established, which the ERP still counts", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        await knownItemLot(tx);
        const m = issued();
        await ingest(tx, [m], new Map([[m.reference!, DEPOT]]));
        const [issue] = await issuesFor(tx, REP);
        await disputeIssue(tx, TENANT, {
          issueId: issue!.id,
          repProfileId: REP,
          discrepancyId: randomUUID(),
          kind: "short",
          receivedQuantity: 10,
          note: "two short",
          occurredAt: DAY("2026-11-01"),
        });
        await resolveIssue(tx, TENANT, {
          issueId: issue!.id,
          resolverRepProfileId: MANAGER,
          resolution: "accept_reported",
          note: "the depot will correct it",
          transactionId: randomUUID(),
          occurredAt: DAY("2026-11-02"),
        });
        const findings = await compareRep(tx, REP, LOCATION, NOW);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ kind: "balance_differs", erp_quantity: "12.000", crm_quantity: "10.000" });
      });
    });

    it("reports an ERP refusal of a return for want of stock, and a declared receipt", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        const lot = (await knownItemLot(tx)) as { id: string };
        await receiveSamples(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 4,
          occurredAt: DAY("2026-11-01"),
          erpWarehouseId: DEPOT,
          declaredBy: MANAGER,
          reason: "handed over before the ERP transfer existed",
        });
        const ret = await returnToWarehouse(tx, TENANT, {
          id: randomUUID(),
          lotId: lot.id,
          repProfileId: REP,
          quantity: 4,
          occurredAt: DAY("2026-11-02"),
          erpWarehouseId: DEPOT,
        });
        const mirror = await enqueueErpMirror(tx, TENANT, ret, (await getLot(tx, lot.id))!, { repLocationId: LOCATION });
        expect(mirror.applicable).toBe(true);
        const { rows: halves } = await tx.query<{ target_record_id: string }>(
          "SELECT target_record_id FROM crm.outbox WHERE source_id = $1 ORDER BY target_record_id",
          [ret.id],
        );
        expect(halves.map((h) => h.target_record_id)).toEqual([`crm-sm-${ret.id}-in`, `crm-sm-${ret.id}-out`]);
        // The relay's classification of the ERP's 422, as `outcome.ts` writes it.
        await tx.query(
          `UPDATE crm.outbox SET state = 'dead', dead_at = now(),
                  dead_reason = 'stock_insufficient: this write would take an item''s on-hand quantity below zero'
            WHERE target_record_id = $1`,
          [`crm-sm-${ret.id}-out`],
        );
        const kinds = (await compareRep(tx, REP, LOCATION, NOW)).map((f) => f.kind).sort();
        // No `balance_differs` (0105, docs/ADR-0009): the balance compares only what the ERP itself
        // put at the location with what the rep received against it, and the return's mirror is the
        // CRM's own write — its refusal is the finding, and it says exactly what is wrong.
        expect(kinds).toEqual(["declared_receipt", "erp_refused_stock_insufficient"]);
      });
    });

    it("tells the supervisors once per set of differences, and a clean run closes it", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        await knownItemLot(tx);
        await ingest(tx, [issued({ reference: "UNPAIRED-1" })]);
        const first = await reconcileRep(tx, TENANT, REP, LOCATION, NOW);
        const again = await reconcileRep(tx, TENANT, REP, LOCATION, NOW);
        expect([first.notified, again.notified]).toEqual([true, false]);
        const notice = (await inbox(tx, MANAGER)).find((n) => n.kind === "sample_reconciliation_difference")!;
        expect(notice).toBeDefined();
        const [run] = await teamReconciliation(tx, MANAGER);
        expect(run!.findings.map((f) => f.kind)).toEqual(["issue_unpaired"]);

        const [issue] = await issuesFor(tx, REP);
        await confirmIssue(tx, TENANT, {
          issueId: issue!.id,
          repProfileId: REP,
          transactionId: randomUUID(),
          occurredAt: DAY("2026-11-01"),
        });
        const clean = await reconcileRep(tx, TENANT, REP, LOCATION, NOW);
        expect(clean.differences).toBe(0);
        const { rows } = await tx.query<{ open: boolean }>(
          "SELECT crm.notification_subject_open('crm.sample_reconciliation', $1) AS open",
          [first.runId],
        );
        expect(rows[0]!.open).toBe(false);
      });
    });

    it("does not call a run notified when the rep has nobody to tell", async () => {
      await inTenant(async (tx) => {
        // MANAGER holds the territory's manager role and answers to nobody, so a difference at a
        // location of theirs has no supervisor to reach. The run still records it.
        const MGR_LOCATION = "REP-LOC-MGR";
        await locate(tx, MANAGER, MGR_LOCATION);
        await knownItemLot(tx);
        await ingest(tx, [issued({ warehouse_id: MGR_LOCATION, reference: "UNPAIRED-MGR" })]);
        const run = await reconcileRep(tx, TENANT, MANAGER, MGR_LOCATION, NOW);
        expect(run.differences).toBeGreaterThan(0);
        expect(run.notified).toBe(false);
        const { rows } = await tx.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM crm.notification WHERE kind = 'sample_reconciliation_difference' AND subject_id = $1",
          [run.runId],
        );
        expect(rows[0]!.n).toBe(0);
      });
    });
  });

  describe("the poll", () => {
    it("reads each location, pairs each arrival with the depot's departure, and survives one failing", async () => {
      await inTenant(async (tx) => {
        await locate(tx);
        await locate(tx, COLLEAGUE, "REP-LOC-BROKEN");
        await knownItemLot(tx);
        const arrival = issued({ reference: "ISS-PAIR" });
        const reader: StockMovementReader = {
          movementsAt: async (_t, wh) => {
            if (wh === "REP-LOC-BROKEN") throw new Error("the ERP answered 503");
            return [arrival, issued({ movement_type: "transfer_out", reference: "RET-1" })];
          },
          movementsByReference: async (_t, ref) =>
            ref === "ISS-PAIR"
              ? [{ ...arrival, id: "sm-depot", warehouse_id: DEPOT, movement_type: "transfer_out" }, arrival]
              : [],
        };
        const report = await pollIssues(tx, TENANT, reader, NOW);
        expect(report).toMatchObject({ locations: 2, issuesCreated: 1, movementsRead: 2 });
        expect(report.failed.map((f) => f.repProfileId)).toEqual([COLLEAGUE]);
        const [issue] = await issuesFor(tx, REP);
        expect(issue!.source_erp_warehouse_id).toBe(DEPOT);
        const recon = await reconcileAll(tx, TENANT, NOW);
        expect(recon.reps).toBe(2);
      });
    });
  });

  describe("only confirmed stock can be handed out", () => {
    it("refuses a disbursement of an issue that has not been confirmed", async () => {
      await inTenant(async (tx) => {
        await knownItemLot(tx);
        await ingest(tx, [issued()]);
        const [issue] = await issuesFor(tx, REP);
        const err = await refuses(tx, () =>
          disburseSamples(tx, TENANT, {
            id: randomUUID(),
            lotId: issue!.lot_id!,
            repProfileId: REP,
            quantity: 1,
            occurredAt: DAY("2026-11-02"),
            erpAccountId: "CI-ACC-1",
            recipientName: "Dr Salma",
            signatureSha256: SIG,
          }),
        );
        expect(err).toBeInstanceOf(InsufficientHoldingError);
      });
    });
  });
});
