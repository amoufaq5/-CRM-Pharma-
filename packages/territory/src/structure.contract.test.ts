import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { ConfigFourEyesError, withAttribution, withTenantContext } from "@crm/db";
import {
  TENANT_ORGANISATION as TENANT,
  TENANT_ORGANISATION_OTHER as FRESH,
  fixtureAuthor,
  registerFixtureTenant,
  testPool,
  wipeProposals,
  withFourEyes,
} from "@crm/db/testing";

import { OverlappingAssignmentError, TerritoryCycleError } from "./errors.js";
import { OrganisationRefusalError } from "./organisation-errors.js";
import { visibleTerritoryIds } from "./store.js";
import {
  addLineProduct,
  closeNode,
  createNode,
  createSalesLine,
  endAssignment,
  importOrganisation,
  listSalesLines,
  moveNode,
  nodeDetail,
  organisationLevels,
  organisationTree,
  placeAccount,
  placeRep,
  setOrganisationLevels,
} from "./structure.js";

/**
 * The sales organisation built from the app (0130–0133, docs/ADR-0012), against Postgres.
 *
 * Each test's fixture is written in ITS OWN transaction, before the test's, which is the shape
 * that matters: the bootstrap exemption covers writes in the transaction that staffed the tenant
 * first, and every test here is about what happens to a tenant past that point.
 */
describe("the sales organisation", () => {
  let p: Pool;
  let c: PoolClient;
  let author = "";
  let rep1 = "";
  let rep2 = "";
  let manager = "";
  let lineCardio = "";
  let gulf = "";
  let auh = "";
  let dxb = "";

  const asAuthor = <T>(tenant: string, fn: (tx: PoolClient) => Promise<T>): Promise<T> =>
    withTenantContext(c, tenant, async (tx) => {
      const who = await fixtureAuthor(tx, tenant);
      return withAttribution(tx, { repProfileId: who, reason: "building the organisation under test" }, fn);
    });

  async function wipe(tenant: string): Promise<void> {
    await withTenantContext(c, tenant, async (tx) => {
      await wipeProposals(tx, tenant);
      await tx.query("DELETE FROM crm.territory_move WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.account_assignment WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.territory_assignment WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.sales_line_product WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.sales_line WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.organisation_settings WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.product_snapshot WHERE tenant_id = $1", [tenant]);
    });
  }

  beforeAll(async () => {
    p = testPool();
    c = await p.connect();
    await registerFixtureTenant(c, TENANT, "organisation — TENANT");
    await registerFixtureTenant(c, FRESH, "organisation — FRESH");
    await c.query("SET ROLE crm_app");
    for (const t of [TENANT, FRESH]) {
      await withTenantContext(c, t, async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name)
           VALUES ($1,'org-rep1','E-101','Rep One'), ($1,'org-rep2','E-102','Rep Two'), ($1,'org-mgr','E-103','Manager')
           ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name
           RETURNING id`,
          [t],
        );
        if (t === TENANT) [rep1, rep2, manager] = rows.map((r) => r.id) as [string, string, string];
        if (t === TENANT) author = await fixtureAuthor(tx, t);
      });
    }
  });

  afterAll(async () => {
    await wipe(TENANT);
    await wipe(FRESH);
    await c.query("RESET ROLE");
    c.release();
    await p.end();
  });

  beforeEach(async () => {
    await wipe(TENANT);
    await wipe(FRESH);
    await asAuthor(TENANT, async (tx) => {
      lineCardio = (await createSalesLine(tx, TENANT, { code: "CARDIO", nameEn: "Cardiology", nameAr: "القلب" })).id;
      gulf = (await createNode(tx, TENANT, { code: "GULF", name: "Gulf", salesLineId: lineCardio })).id;
      auh = (await createNode(tx, TENANT, { code: "AUH", name: "Abu Dhabi", parentId: gulf })).id;
      dxb = (await createNode(tx, TENANT, { code: "DXB", name: "Dubai", parentId: gulf })).id;
      await placeRep(tx, TENANT, { territoryId: auh, repProfileId: rep1, role: "primary", validFrom: "2026-01-01" });
      await placeRep(tx, TENANT, { territoryId: dxb, repProfileId: rep2, role: "primary", validFrom: "2026-01-01" });
      // A manager in the transaction that staffs the tenant first: the bootstrap, single-signature.
      await placeRep(tx, TENANT, { territoryId: gulf, repProfileId: manager, role: "manager", validFrom: "2026-01-01" });
      await placeAccount(tx, TENANT, { erpAccountId: "acct_dxb", territoryId: dxb, validFrom: "2026-01-01" });
    });
  });

  it("reads the tree with depth, managers and headcount, and inherits a root's line", async () => {
    const tree = await withTenantContext(c, TENANT, (tx) => organisationTree(tx, TENANT, "2026-03-01"));
    const byCode = new Map(tree.nodes.map((n) => [n.code, n]));
    expect(byCode.get("GULF")).toMatchObject({ depth: 0, headcount: 2, primaryReps: 0, salesLineId: lineCardio });
    expect(byCode.get("GULF")!.managers.map((m) => m.displayName)).toEqual(["Manager"]);
    expect(byCode.get("AUH")).toMatchObject({ depth: 1, parentId: gulf, headcount: 1, primaryReps: 1, salesLineId: lineCardio });
    expect(byCode.get("DXB")).toMatchObject({ accounts: 1 });
    expect(tree.levels).toMatchObject({ en: ["Region", "District", "Territory"], named: false });
  });

  it("names its own levels and refuses an empty one", async () => {
    await asAuthor(TENANT, (tx) => setOrganisationLevels(tx, TENANT, { en: ["Area", "Patch"], ar: ["المنطقة", "الرقعة"] }));
    const levels = await withTenantContext(c, TENANT, (tx) => organisationLevels(tx, TENANT));
    expect(levels).toEqual({ en: ["Area", "Patch"], ar: ["المنطقة", "الرقعة"], named: true });
    await expect(
      asAuthor(TENANT, (tx) => setOrganisationLevels(tx, TENANT, { en: ["Area", " "], ar: ["المنطقة", "الرقعة"] })),
    ).rejects.toBeInstanceOf(OrganisationRefusalError);
  });

  it("dates a move, and asks a second person to move a staffed node", async () => {
    const north = await asAuthor(TENANT, async (tx) =>
      (await createNode(tx, TENANT, { code: "NORTH", name: "North", salesLineId: lineCardio })).id,
    );
    await expect(
      asAuthor(TENANT, (tx) => moveNode(tx, TENANT, { territoryId: auh, toParentId: north, effectiveFrom: "2026-07-01" })),
    ).rejects.toBeInstanceOf(ConfigFourEyesError);

    await withTenantContext(c, TENANT, (tx) =>
      withFourEyes(
        tx,
        TENANT,
        {
          tableName: "organisation_move",
          rowKey: { territory_id: auh },
          changes: { to_parent_id: north, effective_from: "2026-07-01" },
          role: "sales_operations",
        },
        async (t) => {
          await moveNode(t, TENANT, { territoryId: auh, toParentId: north, effectiveFrom: "2026-07-01" });
          // An act authorised by four-eyes still spends its proposal: re-check it was stamped.
          const { rows } = await t.query("SELECT 1 FROM crm.config_proposal WHERE table_name = 'organisation_move' AND applied_at IS NOT NULL");
          expect(rows).toHaveLength(1);
        },
      ),
    );

    const [before, after] = await withTenantContext(c, TENANT, async (tx) => [
      await organisationTree(tx, TENANT, "2026-06-30"),
      await organisationTree(tx, TENANT, "2026-07-01"),
    ]);
    expect(before.nodes.find((n) => n.code === "AUH")!.parentId).toBe(gulf);
    expect(before.nodes.find((n) => n.code === "AUH")!.scheduledMoves).toEqual([
      { toParentId: north, effectiveFrom: "2026-07-01" },
    ]);
    expect(after.nodes.find((n) => n.code === "AUH")!.parentId).toBe(north);
    expect(after.nodes.find((n) => n.code === "GULF")!.headcount).toBe(1);

    // The manager's reach follows the date: AUH before the move, not after it.
    const [seenBefore, seenAfter] = await withTenantContext(c, TENANT, async (tx) => [
      await visibleTerritoryIds(tx, manager, "2026-06-30"),
      await visibleTerritoryIds(tx, manager, "2026-07-01"),
    ]);
    expect(seenBefore).toContain(auh);
    expect(seenAfter).not.toContain(auh);

    const detail = await withTenantContext(c, TENANT, (tx) => nodeDetail(tx, TENANT, auh));
    expect(detail.moves).toEqual([
      expect.objectContaining({ fromParentId: gulf, toParentId: north, effectiveFrom: "2026-07-01" }),
    ]);
    expect(detail.history.some((h) => h.tableName === "territory_move" && h.proposalId !== null)).toBe(true);
  });

  it("refuses a cycle by name, before asking anybody to approve it", async () => {
    await expect(
      asAuthor(TENANT, (tx) => moveNode(tx, TENANT, { territoryId: gulf, toParentId: auh, effectiveFrom: "2026-05-01" })),
    ).rejects.toBeInstanceOf(TerritoryCycleError);
  });

  it("moves an empty node on one signature", async () => {
    const north = await asAuthor(TENANT, async (tx) => {
      const n = (await createNode(tx, TENANT, { code: "NORTH", name: "North", salesLineId: lineCardio })).id;
      return n;
    });
    const spare = await asAuthor(TENANT, async (tx) => (await createNode(tx, TENANT, { code: "SPARE", name: "Spare", parentId: north })).id);
    const moved = await asAuthor(TENANT, (tx) =>
      moveNode(tx, TENANT, { territoryId: spare, toParentId: gulf, effectiveFrom: "2026-01-01" }),
    );
    expect(moved).toMatchObject({ fromParentId: north, toParentId: gulf });
    // Effective on a past date, so the projection moved too.
    const { rows } = await withTenantContext(c, TENANT, (tx) =>
      tx.query<{ parent_id: string }>("SELECT parent_id FROM crm.territory WHERE id = $1", [spare]),
    );
    expect(rows[0]!.parent_id).toBe(gulf);
  });

  it("refuses to close an occupied node, and closes one moving its people with approval", async () => {
    await expect(asAuthor(TENANT, (tx) => closeNode(tx, { territoryId: dxb, closedOn: "2026-06-01" }))).rejects.toMatchObject({
      code: "territory-close-occupied",
    });
    await expect(
      asAuthor(TENANT, (tx) => closeNode(tx, { territoryId: dxb, closedOn: "2026-06-01", moveTo: auh })),
    ).rejects.toBeInstanceOf(ConfigFourEyesError);

    const result = await withTenantContext(c, TENANT, (tx) =>
      withFourEyes(
        tx,
        TENANT,
        {
          tableName: "organisation_closure",
          rowKey: { territory_id: dxb },
          changes: { closed_on: "2026-06-01", move_to: auh },
          role: "sales_operations",
        },
        (t) => closeNode(t, { territoryId: dxb, closedOn: "2026-06-01", moveTo: auh }),
      ),
    );
    expect(result).toMatchObject({ assignmentsMoved: 1, accountsMoved: 1, childrenMoved: 0 });
    const tree = await withTenantContext(c, TENANT, (tx) => organisationTree(tx, TENANT, "2026-06-01"));
    expect(tree.nodes.find((n) => n.code === "DXB")).toMatchObject({ closedOn: "2026-06-01", headcount: 0, accounts: 0 });
    expect(tree.nodes.find((n) => n.code === "AUH")).toMatchObject({ primaryReps: 2, accounts: 1 });

    // A closure is final: nothing more can be placed there.
    await expect(
      asAuthor(TENANT, (tx) => placeRep(tx, TENANT, { territoryId: dxb, repProfileId: rep1, role: "secondary", validFrom: "2026-07-01" })),
    ).rejects.toBeInstanceOf(OrganisationRefusalError);
  });

  it("asks a second person to grant a manager, but ends one on a single signature", async () => {
    await expect(
      asAuthor(TENANT, (tx) =>
        placeRep(tx, TENANT, { territoryId: auh, repProfileId: rep2, role: "manager", validFrom: "2026-02-01" }),
      ),
    ).rejects.toBeInstanceOf(ConfigFourEyesError);
    const placed = await withTenantContext(c, TENANT, (tx) =>
      withFourEyes(
        tx,
        TENANT,
        {
          tableName: "organisation_manager",
          rowKey: { territory_id: auh, rep_profile_id: rep2 },
          changes: { valid_from: "2026-02-01", valid_to: null },
          role: "sales_operations",
        },
        (t) => placeRep(t, TENANT, { territoryId: auh, repProfileId: rep2, role: "manager", validFrom: "2026-02-01" }),
      ),
    );
    const ended = await asAuthor(TENANT, (tx) => endAssignment(tx, TENANT, { assignmentId: placed.id, endOn: "2026-09-01" }));
    expect(ended.validTo).toBe("2026-09-01");
  });

  it("refuses an overlapping manager on its merits rather than sending it for approval", async () => {
    // The manager on GULF from the fixture, again from a later date: an overlap, which must be
    // said now rather than discovered by whoever approves it.
    await expect(
      asAuthor(TENANT, (tx) =>
        placeRep(tx, TENANT, { territoryId: gulf, repProfileId: manager, role: "manager", validFrom: "2026-12-01" }),
      ),
    ).rejects.toBeInstanceOf(OverlappingAssignmentError);
  });

  it("refuses an unattributed write once the organisation is managed from the app", async () => {
    await expect(
      withTenantContext(c, TENANT, (tx) =>
        tx.query("UPDATE crm.territory SET name = 'Sneaky' WHERE id = $1", [auh]),
      ),
    ).rejects.toThrow(/organisation-unattributed/);
    expect(author).not.toBe("");
  });

  it("keeps a tree in one line and places an account once per line", async () => {
    const resp = await asAuthor(TENANT, (tx) => createSalesLine(tx, TENANT, { code: "RESP", nameEn: "Respiratory", nameAr: "الجهاز التنفسي" }));
    await expect(
      asAuthor(TENANT, (tx) => createNode(tx, TENANT, { code: "X1", name: "X", parentId: gulf, salesLineId: resp.id })),
    ).rejects.toMatchObject({ code: "sales-line-per-tree" });
    const respRoot = await asAuthor(TENANT, async (tx) => (await createNode(tx, TENANT, { code: "RGULF", name: "Resp Gulf", salesLineId: resp.id })).id);
    await expect(
      asAuthor(TENANT, (tx) => moveNode(tx, TENANT, { territoryId: respRoot, toParentId: gulf, effectiveFrom: "2026-03-01" })),
    ).rejects.toMatchObject({ code: "territory-move-across-lines" });

    // The same doctor in both forces at once, and moved within one force without leaving the other.
    await asAuthor(TENANT, async (tx) => {
      await placeAccount(tx, TENANT, { erpAccountId: "acct_dr", territoryId: auh, validFrom: "2026-01-01" });
      await placeAccount(tx, TENANT, { erpAccountId: "acct_dr", territoryId: respRoot, validFrom: "2026-01-01" });
      const moved = await placeAccount(tx, TENANT, { erpAccountId: "acct_dr", territoryId: dxb, validFrom: "2026-04-01" });
      expect(moved.closedPreviousId).not.toBeNull();
    });
    const { rows } = await withTenantContext(c, TENANT, (tx) =>
      tx.query<{ territory_id: string }>(
        "SELECT territory_id FROM crm.account_assignment WHERE erp_account_id = 'acct_dr' AND valid_to IS NULL ORDER BY territory_id",
      ),
    );
    expect(rows.map((r) => r.territory_id).sort()).toEqual([dxb, respRoot].sort());
    // Placing it again from a date its current placement already starts on is refused by name.
    await expect(
      asAuthor(TENANT, (tx) => placeAccount(tx, TENANT, { erpAccountId: "acct_dr", territoryId: auh, validFrom: "2026-04-01" })),
    ).rejects.toMatchObject({ code: "account-placement-overlaps", message: expect.stringContaining("DXB from 2026-04-01") });
  });

  it("restricts a rep's catalogue to their line once the line lists products", async () => {
    await withTenantContext(c, TENANT, async (tx) => {
      await tx.query(
        "INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name) VALUES ($1,'item_a','A','Alpha'), ($1,'item_b','B','Beta')",
        [TENANT],
      );
    });
    const restricted = async (): Promise<{ r: boolean; items: string[] }> =>
      withTenantContext(c, TENANT, async (tx) => {
        const a = await tx.query<{ r: boolean }>("SELECT crm.rep_catalogue_restricted($1, '2026-03-01') AS r", [rep1]);
        const b = await tx.query<{ erp_item_id: string }>("SELECT erp_item_id FROM crm.rep_line_item_ids($1, '2026-03-01')", [rep1]);
        return { r: a.rows[0]!.r, items: b.rows.map((x) => x.erp_item_id) };
      });
    expect(await restricted()).toEqual({ r: false, items: [] });
    await asAuthor(TENANT, (tx) => addLineProduct(tx, TENANT, { salesLineId: lineCardio, erpItemId: "item_a", validFrom: "2026-01-01" }));
    expect(await restricted()).toEqual({ r: true, items: ["item_a"] });
    const lines = await withTenantContext(c, TENANT, (tx) => listSalesLines(tx, TENANT));
    expect(lines.find((l) => l.code === "CARDIO")).toMatchObject({ rootIds: [gulf], products: [expect.objectContaining({ erpItemId: "item_a", name: "Alpha" })] });
  });

  describe("the import", () => {
    const FILE = [
      "record,territory,name,parent,line,employee,account,role,valid_from,valid_to",
      "node,NAUH,Abu Dhabi,NGULF,,,,,,",
      "node,NGULF,Gulf region,,,,,,,",
      "rep,NAUH,,,,E-101,,primary,2026-01-01,",
      "rep,NGULF,,,,E-103,,manager,2026-01-01,",
      "account,NAUH,,,,,acct_1,,2026-01-01,",
      "",
    ].join("\n");

    it("rehearses a file without writing it, then builds a tenant's first structure on one signature", async () => {
      const dry = await asAuthor(FRESH, (tx) => importOrganisation(tx, FRESH, FILE, { dryRun: true }));
      expect(dry).toMatchObject({ applied: false, nodesCreated: 2, assignmentsCreated: 2, accountsPlaced: 1, problems: [] });
      const none = await withTenantContext(c, FRESH, (tx) => tx.query("SELECT 1 FROM crm.territory"));
      expect(none.rows).toHaveLength(0);

      const real = await asAuthor(FRESH, (tx) => importOrganisation(tx, FRESH, FILE, { dryRun: false }));
      expect(real).toMatchObject({ applied: true, nodesCreated: 2, assignmentsCreated: 2, accountsPlaced: 1 });
      const again = await asAuthor(FRESH, (tx) => importOrganisation(tx, FRESH, FILE, { dryRun: true }));
      expect(again).toMatchObject({ nodesCreated: 0, assignmentsCreated: 0, accountsPlaced: 0, unchanged: 5, problems: [] });
    });

    it("reports every bad row by line and writes nothing", async () => {
      const bad = [
        "record,territory,name,parent,line,employee,account,role,valid_from,valid_to",
        "node,NGULF,Gulf region,,,,,,,",
        "rep,NGULF,,,,E-999,,primary,2026-01-01,",
        "rep,NGULF,,,,E-101,,boss,2026-01-01,",
        "account,NOPE,,,,,acct_1,,2026-01-01,",
      ].join("\n");
      const report = await asAuthor(FRESH, (tx) => importOrganisation(tx, FRESH, bad, { dryRun: false }));
      expect(report.applied).toBe(false);
      expect(report.problems.map((x) => x.line)).toEqual([3, 4, 5]);
      const none = await withTenantContext(c, FRESH, (tx) => tx.query("SELECT 1 FROM crm.territory"));
      expect(none.rows).toHaveLength(0);
    });

    it("refuses to re-parent an existing node from a file", async () => {
      const file = [
        "record,territory,name,parent,line,employee,account,role,valid_from,valid_to",
        "node,AUH,Abu Dhabi,DXB,,,,,,",
      ].join("\n");
      const report = await asAuthor(TENANT, (tx) => importOrganisation(tx, TENANT, file, { dryRun: true }));
      expect(report.problems).toEqual([{ line: 2, message: expect.stringMatching(/dated move/) }]);
    });
  });
});
