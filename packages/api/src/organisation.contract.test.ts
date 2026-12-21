import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  appPool,
  fixtureApprovers,
  registerFixtureTenant,
  TENANT_API_ORGANISATION as TENANT,
  wipeProposals,
} from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * The sales organisation built through the real API, as `crm_app`, against Postgres
 * (0130–0133, docs/ADR-0012). One story, in order: a tenant's first structure from a file on one
 * signature, then the changes that take two people — a staffed move, a closure, a manager and a
 * second import — each proposed with a 202 and applied by somebody else's approval.
 */
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";
const WHY = "sales operations reorganising the field force";

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(sub: string): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, sub });
  const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

const OPS_A = "fixture-four-eyes-sales_operations-proposer";
const OPS_B = "fixture-four-eyes-sales_operations-approver";
const ADMIN = "idp|org-admin";
const REP = "idp|org-rep";

describe("the sales organisation, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; sub?: string } = {},
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token(opts.sub ?? OPS_A)}`,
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
  const approve = (id: string): Promise<{ status: number; body: any }> =>
    call("POST", `/v1/admin/four-eyes/${id}/approve`, { sub: OPS_B, body: { reason: "checked against the reorganisation plan" } });

  const cleanup = async (): Promise<void> => {
    await withTenantContext(fx, TENANT, async (tx) => {
      await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [TENANT]);
      await wipeProposals(tx, TENANT);
      for (const table of ["territory_move", "account_assignment", "territory_assignment", "territory", "sales_line_product", "sales_line", "organisation_settings", "product_snapshot"]) {
        await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [TENANT]);
      }
    });
  };

  const tree = async (on?: string): Promise<Map<string, any>> => {
    const res = await call("GET", `/v1/admin/organisation${on === undefined ? "" : `?on=${on}`}`);
    expect(res.status).toBe(200);
    return new Map(res.body.nodes.map((n: any) => [n.code, n]));
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — organisation");
    api = await startApi({ pool: p, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();
    await withTenantContext(fx, TENANT, async (tx) => {
      const { proposer } = await fixtureApprovers(tx, TENANT, "sales_operations");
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
      await rep(REP, "E-201", "Rep One");
      await rep("idp|org-rep2", "E-202", "Rep Two");
      await rep("idp|org-mgr", "E-203", "Area Manager");
      const admin = await rep(ADMIN, "E-299", "An Administrator");
      await tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
         SELECT $1, $2, 'administrator', $3, CURRENT_DATE - 1, 'a fixture administrator who may read the tree'
          WHERE NOT EXISTS (SELECT 1 FROM crm.rep_role WHERE tenant_id = $1 AND rep_profile_id = $2 AND role = 'administrator')`,
        [TENANT, admin, proposer],
      );
      await tx.query(
        `INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name)
         VALUES ($1, 'item_statin', 'STA', 'Statin'), ($1, 'item_inhaler', 'INH', 'Inhaler')`,
        [TENANT],
      );
    });
  });

  afterAll(async () => {
    await api.close();
    await cleanup();
    fx.release();
    await p.end();
  });

  it("builds, reorganises and audits the field force", async () => {
    // A line, then the tenant's first structure from a file: rehearsed, then applied on one signature.
    const line = await call("POST", "/v1/admin/organisation/lines", {
      body: { code: "CARDIO", nameEn: "Cardiology", nameAr: "القلب", reason: WHY },
    });
    expect(line.status).toBe(201);
    const csv = [
      "record,territory,name,parent,line,employee,account,role,valid_from,valid_to",
      "node,GULF,Gulf,,CARDIO,,,,,",
      "node,AUH,Abu Dhabi,GULF,,,,,,",
      "node,DXB,Dubai,GULF,,,,,,",
      "rep,AUH,,,,E-201,,primary,2026-01-01,",
      "rep,DXB,,,,E-202,,primary,2026-01-01,",
      "rep,GULF,,,,E-203,,manager,2026-01-01,",
      "account,DXB,,,,,acct_clinic,,2026-01-01,",
    ].join("\n");
    const dry = await call("POST", "/v1/admin/organisation/import", { body: { csv, dryRun: true, reason: WHY } });
    expect(dry).toMatchObject({ status: 200, body: { applied: false, nodesCreated: 3, assignmentsCreated: 3, problems: [] } });
    const applied = await call("POST", "/v1/admin/organisation/import", { body: { csv, dryRun: false, reason: WHY } });
    expect(applied).toMatchObject({ status: 201, body: { applied: true, nodesCreated: 3, accountsPlaced: 1 } });

    let nodes = await tree("2026-03-01");
    expect(nodes.get("GULF")).toMatchObject({ depth: 0, headcount: 2 });
    expect(nodes.get("GULF").managers[0].displayName).toBe("Area Manager");

    // Who may: an administrator reads and cannot write; a rep can do neither.
    expect((await call("GET", "/v1/admin/organisation", { sub: ADMIN })).status).toBe(200);
    expect((await call("POST", "/v1/admin/organisation/nodes", { sub: ADMIN, body: { code: "X", name: "X", reason: WHY } })).status).toBe(403);
    expect((await call("GET", "/v1/admin/organisation", { sub: REP })).status).toBe(403);

    const north = await call("POST", "/v1/admin/organisation/nodes", {
      body: { code: "NORTH", name: "North", salesLineId: line.body.id, reason: WHY },
    });
    expect(north.status).toBe(201);
    const [gulf, auh, dxb] = ["GULF", "AUH", "DXB"].map((c) => nodes.get(c).id);

    // A cycle is refused by name, before anybody is asked.
    const cycle = await call("POST", `/v1/admin/organisation/nodes/${gulf}/move`, {
      body: { toParentId: auh, effectiveFrom: "2026-05-01", reason: WHY },
    });
    expect(cycle.status).toBe(422);
    expect(cycle.body.detail).toMatch(/cycle/);

    // Moving a staffed node is proposed; the proposer cannot approve it; a colleague can.
    const move = await call("POST", `/v1/admin/organisation/nodes/${auh}/move`, {
      body: { toParentId: north.body.id, effectiveFrom: "2026-07-01", reason: WHY },
    });
    expect(move.status).toBe(202);
    expect(move.body.proposal).toMatchObject({ table_name: "organisation_move", role: "sales_operations" });
    expect((await call("POST", `/v1/admin/four-eyes/${move.body.proposal.id}/approve`, { body: { reason: "approving my own change" } })).status).toBe(409);
    expect((await approve(move.body.proposal.id)).status).toBe(200);
    expect((await tree("2026-06-30")).get("AUH").parentId).toBe(gulf);
    expect((await tree("2026-07-01")).get("AUH").parentId).toBe(north.body.id);

    // Closing an occupied node names what to do; closing it into AUH takes two people.
    const occupied = await call("POST", `/v1/admin/organisation/nodes/${dxb}/close`, { body: { closedOn: "2026-06-01", reason: WHY } });
    expect(occupied.status).toBe(409);
    expect(occupied.body.detail).toMatch(/territory-close-occupied/);
    const close = await call("POST", `/v1/admin/organisation/nodes/${dxb}/close`, {
      body: { closedOn: "2026-06-01", moveTo: auh, reason: WHY },
    });
    expect(close.status).toBe(202);
    const closed = await approve(close.body.proposal.id);
    expect(closed.body.applied).toMatchObject({ assignmentsMoved: 1, accountsMoved: 1 });
    nodes = await tree("2026-06-01");
    expect(nodes.get("DXB").closedOn).toBe("2026-06-01");
    expect(nodes.get("AUH")).toMatchObject({ primaryReps: 2, accounts: 1 });

    // A manager takes two people; a primary rep does not.
    const reps = await call("GET", "/v1/admin/organisation/reps?q=Rep%20Two");
    const rep2 = reps.body.data[0].id;
    const mgr = await call("POST", `/v1/admin/organisation/nodes/${north.body.id}/people`, {
      body: { repProfileId: rep2, role: "manager", validFrom: "2026-07-01", reason: WHY },
    });
    expect(mgr.status).toBe(202);
    expect((await approve(mgr.body.proposal.id)).status).toBe(200);
    const secondary = await call("POST", `/v1/admin/organisation/nodes/${north.body.id}/people`, {
      body: { repProfileId: rep2, role: "secondary", validFrom: "2026-08-01", reason: WHY },
    });
    expect(secondary.status).toBe(201);

    // Accounts and the line's products: a rep in a line that lists products sees only those.
    expect(
      (await call("POST", `/v1/admin/organisation/nodes/${auh}/accounts`, { body: { erpAccountId: "acct_pharmacy", validFrom: "2026-02-01", reason: WHY } })).status,
    ).toBe(201);
    expect((await call("GET", "/v1/products", { sub: REP })).body.data).toHaveLength(2);
    expect(
      (await call("POST", `/v1/admin/organisation/lines/${line.body.id}/products`, { body: { erpItemId: "item_statin", validFrom: "2026-01-01", reason: WHY } })).status,
    ).toBe(201);
    expect((await call("GET", "/v1/products", { sub: REP })).body.data.map((x: any) => x.erp_item_id)).toEqual(["item_statin"]);

    // Past the first structure an applied import is proposed whole; a manager row is counted, not refused.
    const later = [
      "record,territory,name,parent,line,employee,account,role,valid_from,valid_to",
      "node,AUH,Abu Dhabi City,NORTH,,,,,,",
      "rep,AUH,,,,E-202,,manager,2026-09-01,",
    ].join("\n");
    const rehearsed = await call("POST", "/v1/admin/organisation/import", { body: { csv: later, dryRun: true, reason: WHY } });
    expect(rehearsed.body).toMatchObject({ nodesRenamed: 1, needingApproval: 1, problems: [] });
    const proposedImport = await call("POST", "/v1/admin/organisation/import", { body: { csv: later, dryRun: false, reason: WHY } });
    expect(proposedImport.status).toBe(202);
    expect(proposedImport.body.proposal.table_name).toBe("organisation_import");
    const approvals = await call("GET", "/v1/admin/organisation/approvals");
    expect(approvals.body.data.find((x: any) => x.id === proposedImport.body.proposal.id).changes.csv).toBeUndefined();
    expect((await approve(proposedImport.body.proposal.id)).status).toBe(200);
    expect((await tree("2026-09-01")).get("AUH")).toMatchObject({ name: "Abu Dhabi City" });

    // Levels, and the history of a node naming who changed it and under which proposal.
    expect(
      (await call("PUT", "/v1/admin/organisation/levels", { body: { en: ["Region", "Patch"], ar: ["الإقليم", "الرقعة"], reason: WHY } })).status,
    ).toBe(200);
    expect((await call("GET", "/v1/admin/organisation/levels")).body).toMatchObject({ en: ["Region", "Patch"], named: true });
    const detail = await call("GET", `/v1/admin/organisation/nodes/${auh}`);
    expect(detail.body.history.some((h: any) => h.tableName === "territory_move" && h.proposalId === move.body.proposal.id)).toBe(true);
  });
});
