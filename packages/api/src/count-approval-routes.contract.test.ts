import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withAttribution, withTenantContext } from "@crm/db";
import { appPool, fixtureApprovers, registerFixtureTenant, TENANT_API_COUNT_APPROVAL as TENANT } from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * A count's difference waiting for a manager, and the prescriber licence register, through the
 * real API as `crm_app` against a real Postgres — docs/ADR-0018.
 */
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

const ADMIN = "fixture-four-eyes-administrator-proposer";
const REP = "idp|ca-rep";
const MANAGER = "idp|ca-manager";
const PEER = "idp|ca-peer";
const ACCOUNT = "acct_ca";
const DOCTOR = "contact_ca_1";
const SIG = "c".repeat(64);
const WHY = "recorded from the licence copy on file";

const OWN_TABLES = [
  "rep_absence", "hcp_licence_event", "hcp_licence", "hcp_licence_import", "hcp_licence_policy",
  "count_approval_policy", "sample_count_adjustment", "sample_count_line", "outbox",
  "notification_delivery", "notification", "sample_transaction", "sample_count", "sample_holding", "sample_lot",
  "rep_stock_location", "account_assignment", "territory_assignment", "contact_snapshot", "company_calendar",
];
const SILENCED = [
  "rep_absence", "hcp_licence_event", "hcp_licence", "hcp_licence_import", "hcp_licence_policy", "count_approval_policy",
  "sample_count_adjustment", "sample_count", "sample_count_line", "sample_transaction", "sample_holding",
  "sample_lot", "rep_stock_location", "company_calendar",
];

describe("count approval and the licence register, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let ids: { rep: string; manager: string; peer: string };

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; sub?: string } = {},
  ): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token(opts.sub ?? ADMIN)}`,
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
      for (const table of SILENCED) await tx.query(`ALTER TABLE crm.${table} DISABLE TRIGGER USER`);
      for (const table of OWN_TABLES) await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [TENANT]);
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1 AND parent_id IS NOT NULL", [TENANT]);
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [TENANT]);
      for (const table of SILENCED) await tx.query(`ALTER TABLE crm.${table} ENABLE TRIGGER USER`);
    });
  };

  /** Twenty in the rep's bag, declared by the administrator. */
  const stockLot = async (): Promise<string> => {
    const [lot] = await sql<{ id: string }>(
      `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind)
       VALUES ($1, 'item_ca', $2, '2028-12-31', 'drug_sample') RETURNING id`,
      [TENANT, `CA-${randomUUID().slice(0, 8)}`],
    );
    // Written as the ledger accepts a declared receipt (0082): the route also checks the ERP's
    // warehouse list, which this suite does not run an ERP for.
    await sql(
      `INSERT INTO crm.sample_transaction
         (id, tenant_id, lot_id, rep_profile_id, kind, quantity, erp_warehouse_id, occurred_at, declared_by, reason)
       VALUES (gen_random_uuid(), $1, $2, $3, 'receipt', 20, 'wh_ca', '2026-02-01T09:00:00Z', $4, 'fixture stock, declared for the test')`,
      [TENANT, lot!.id, ids.rep, ids.manager],
    );
    return lot!.id;
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — count approval");
    api = await startApi({
      pool: p,
      auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS },
      onError: (e) => console.error("count-approval-routes.contract: internal error", e),
    });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();
    const admins = await withTenantContext(fx, TENANT, (tx) => fixtureApprovers(tx, TENANT, "administrator"));
    ids = await withTenantContext(fx, TENANT, async (tx) => {
      const rep = async (sub: string, num: string): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
             VALUES ($1, $2, $3, $2, 'active')
             ON CONFLICT (tenant_id, subject) DO UPDATE SET status = 'active'
             RETURNING id`,
            [TENANT, sub, num],
          )
        ).rows[0]!.id;
      const r = await rep(REP, "CA-R1");
      const m = await rep(MANAGER, "CA-M1");
      const peer = await rep(PEER, "CA-P1");
      const terr = async (code: string, parent: string | null): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            "INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1, $2, $2, $3) RETURNING id",
            [TENANT, code, parent],
          )
        ).rows[0]!.id;
      const region = await terr("CA-REG", null);
      const patch = await terr("CA-P1", region);
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'manager', '2026-01-01'), ($1, $4, $5, 'primary', '2026-01-01')`,
        [TENANT, region, m, patch, r],
      );
      await tx.query(
        "INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from) VALUES ($1, $2, $3, '2026-01-01')",
        [TENANT, ACCOUNT, patch],
      );
      await tx.query(
        "INSERT INTO crm.contact_snapshot (tenant_id, erp_contact_id, erp_account_id) VALUES ($1, $2, $3)",
        [TENANT, DOCTOR, ACCOUNT],
      );
      await withAttribution(tx, { repProfileId: admins.proposer, reason: "fixture: the rep's ERP custody location" }, (a) =>
        a.query("INSERT INTO crm.rep_stock_location (tenant_id, rep_profile_id, erp_warehouse_id) VALUES ($1, $2, 'loc_ca_rep')", [
          TENANT,
          r,
        ]),
      );
      return { rep: r, manager: m, peer };
    });
  });

  afterAll(async () => {
    await cleanup();
    await api?.close();
    fx?.release();
    await p?.end();
  });

  it("a count with a difference waits; the rep is refused as approver; the supervisor's approval reaches the ERP outbox", async () => {
    const lotId = await stockLot();
    const count = await call("POST", "/v1/samples/counts", { sub: REP, body: { countedAt: new Date().toISOString() } });
    expect(count.status).toBe(201);
    const countId = count.body.id as string;
    await call("POST", `/v1/samples/counts/${countId}/lines`, { sub: REP, body: { lotId, countedQuantity: 17 } });

    const committed = await call("POST", `/v1/samples/counts/${countId}/commit`, { sub: REP, body: {} });
    expect(committed.status).toBe(200);
    expect(committed.body).toMatchObject({ status: "awaiting_approval", adjustments: 0 });
    const adjustmentId = committed.body.adjustmentId as string;

    // The manager sees it in their queue, the peer does not.
    const queue = await call("GET", "/v1/team/samples/count-adjustments", { sub: MANAGER });
    expect(queue.body.data.map((q: { id: string }) => q.id)).toEqual([adjustmentId]);
    expect((await call("GET", "/v1/team/samples/count-adjustments", { sub: PEER })).body.data).toEqual([]);

    // The rep is refused by name.
    const own = await call("POST", `/v1/team/samples/count-adjustments/${adjustmentId}/approve`, { sub: REP, body: {} });
    expect(own.status).toBe(403);
    expect(own.body.errors).toEqual({ approval: "four_eyes" });
    const outsider = await call("POST", `/v1/team/samples/count-adjustments/${adjustmentId}/approve`, { sub: PEER, body: {} });
    expect(outsider.status).toBe(403);
    expect(outsider.body.errors).toEqual({ approval: "not_approver" });

    const detail = await call("GET", `/v1/samples/count-adjustments/${adjustmentId}`, { sub: MANAGER });
    expect(detail.body).toMatchObject({ status: "pending", mayDecide: true });

    const approved = await call("POST", `/v1/team/samples/count-adjustments/${adjustmentId}/approve`, {
      sub: MANAGER,
      body: { note: "matches the van check" },
    });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: "approved", decided_as: "supervisor", adjustments: 1 });
    expect(approved.body.erp).toEqual([{ applicable: true, enqueued: true, deadLettered: false, unmirroredReason: null }]);

    const outbox = await sql<{ operation: string; payload: Record<string, unknown> }>(
      `SELECT operation, payload FROM crm.outbox WHERE source_table = 'crm.sample_transaction'
          AND payload->>'movement_type' = 'adjustment'`,
    );
    expect(outbox).toHaveLength(1);
    // Signed: the count found three fewer, at the rep's own ERP custody location.
    expect(outbox[0]!.payload).toMatchObject({ movement_type: "adjustment", quantity: -3, warehouse_id: "loc_ca_rep" });

    const holdings = await call("GET", "/v1/samples/holdings", { sub: REP });
    expect(holdings.body.data.find((h: { lot_id: string }) => h.lot_id === lotId).quantity_on_hand).toBe("17.000");
  });

  it("a rejection sends the count back to the rep with the reason", async () => {
    const lotId = await stockLot();
    const count = await call("POST", "/v1/samples/counts", { sub: REP, body: { countedAt: new Date().toISOString() } });
    const countId = count.body.id as string;
    await call("POST", `/v1/samples/counts/${countId}/lines`, { sub: REP, body: { lotId, countedQuantity: 15 } });
    const { body } = await call("POST", `/v1/samples/counts/${countId}/commit`, { sub: REP, body: {} });
    const rejected = await call("POST", `/v1/team/samples/count-adjustments/${body.adjustmentId}/reject`, {
      sub: MANAGER,
      body: { reason: "count the second shelf again" },
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({ status: "rejected", rejection_reason: "count the second shelf again" });
    const mine = await call("GET", "/v1/samples/count-adjustments?status=rejected", { sub: REP });
    expect(mine.body.data.map((a: { id: string }) => a.id)).toContain(body.adjustmentId);
    await call("POST", `/v1/samples/counts/${countId}/cancel`, { sub: REP, body: {} });
  });

  it("only an administrator sets the thresholds; letting more through takes two of them (docs/ADR-0023)", async () => {
    expect((await call("GET", "/v1/admin/samples/count-approval-policy", { sub: REP })).status).toBe(403);
    const before = (await call("GET", "/v1/admin/samples/count-approval-policy")).body;

    // Raising the threshold lets differences through with nobody looking: proposed, not written.
    const raise = await call("PUT", "/v1/admin/samples/count-approval-policy", {
      body: { autoApproveUnits: 2, controlledAlways: true, escalateAfterHours: 24, reason: "small differences are noise" },
    });
    expect(raise.status).toBe(202);
    expect(raise.body).toMatchObject({ table_name: "count_approval_policy", four_eyes_columns: ["auto_approve_units"], decision: null });
    expect((await call("GET", "/v1/admin/samples/count-approval-policy")).body).toEqual(before);

    // The proposer cannot approve their own proposal.
    const self = await call("POST", `/v1/admin/four-eyes/${raise.body.id}/approve`, { body: { reason: "approving my own change" } });
    expect(self.status).toBe(409);
    expect(self.body.detail).toMatch(/four-eyes-same-person|same person|somebody else/i);
    expect((await call("GET", "/v1/admin/samples/count-approval-policy")).body).toEqual(before);

    // A second administrator approves, and the whole policy as proposed is written.
    const approved = await call("POST", `/v1/admin/four-eyes/${raise.body.id}/approve`, {
      sub: "fixture-four-eyes-administrator-approver",
      body: { reason: "agreed: two units is noise" },
    });
    expect(approved.status).toBe(200);
    const after = (await call("GET", "/v1/admin/samples/count-approval-policy")).body;
    expect(after).toMatchObject({ auto_approve_units: "2.000", controlled_always: true, escalate_after_hours: 24, configured: true });

    // Lowering it makes more counts wait, which is safe: one signature, written at once.
    const lower = await call("PUT", "/v1/admin/samples/count-approval-policy", {
      body: { autoApproveUnits: 1, controlledAlways: true, escalateAfterHours: 12, reason: "tighter after the audit" },
    });
    expect(lower.status).toBe(200);
    expect(lower.body).toMatchObject({ auto_approve_units: "1.000", escalate_after_hours: 12 });

    // Turning the controlled check off lets a short controlled lot through: proposed again.
    const off = await call("PUT", "/v1/admin/samples/count-approval-policy", {
      body: { autoApproveUnits: 1, controlledAlways: false, escalateAfterHours: 12, reason: "controlled lots counted separately" },
    });
    expect(off.status).toBe(202);
    expect(off.body.four_eyes_columns).toEqual(["controlled_always"]);
    expect(
      (await call("POST", `/v1/admin/four-eyes/${off.body.id}/withdraw`, { body: { reason: "not needed after all" } })).status,
    ).toBe(200);
  });

  it("approving a proposal the policy has moved under asks the approver to confirm what is in force now (docs/ADR-0025)", async () => {
    // From the policy the test above left: 1 unit, controlled always, 12 hours.
    const raise = await call("PUT", "/v1/admin/samples/count-approval-policy", {
      body: { autoApproveUnits: 3, controlledAlways: true, escalateAfterHours: 12, reason: "three units is a miscount" },
    });
    expect(raise.status).toBe(202);
    expect(raise.body.drift).toEqual({});
    // Meanwhile the escalation period is shortened, which takes one signature.
    const shorter = await call("PUT", "/v1/admin/samples/count-approval-policy", {
      body: { autoApproveUnits: 1, controlledAlways: true, escalateAfterHours: 6, reason: "escalate within half a day" },
    });
    expect(shorter.status).toBe(200);

    const listed = await call("GET", "/v1/admin/four-eyes", { sub: "fixture-four-eyes-administrator-approver" });
    const mine = listed.body.data.find((x: { id: string }) => x.id === raise.body.id);
    expect(mine.drift).toEqual({ escalate_after_hours: { atProposal: 12, now: 6, proposed: 12 } });

    const blind = await call("POST", `/v1/admin/four-eyes/${raise.body.id}/approve`, {
      sub: "fixture-four-eyes-administrator-approver",
      body: { reason: "agreed: three units is a miscount" },
    });
    expect(blind.status).toBe(409);
    expect(blind.body.detail).toMatch(/changed since it was made: escalate_after_hours \(12 when proposed, 6 now, 12 proposed\)/);
    expect((await call("GET", "/v1/admin/samples/count-approval-policy")).body).toMatchObject({ escalate_after_hours: 6 });

    const confirmed = await call("POST", `/v1/admin/four-eyes/${raise.body.id}/approve`, {
      sub: "fixture-four-eyes-administrator-approver",
      body: { reason: "agreed, and twelve hours is what we settled on", confirmChangedSince: { escalate_after_hours: 6 } },
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.proposal.confirmed_drift).toEqual({ escalate_after_hours: { atProposal: 12, now: 6, proposed: 12 } });
    expect((await call("GET", "/v1/admin/samples/count-approval-policy")).body).toMatchObject({
      auto_approve_units: "3.000",
      escalate_after_hours: 12,
    });
  });

  it("an administrator sets the company's time zone, and the absence form is told it (docs/ADR-0025)", async () => {
    expect((await call("GET", "/v1/admin/company-calendar", { sub: REP })).status).toBe(403);
    expect((await call("GET", "/v1/admin/company-calendar")).body).toEqual({ time_zone: "UTC", configured: false });
    expect((await call("PUT", "/v1/admin/company-calendar", { sub: REP, body: { timeZone: "Asia/Riyadh", reason: WHY } })).status).toBe(403);
    const bad = await call("PUT", "/v1/admin/company-calendar", { body: { timeZone: "Mars/Olympus", reason: WHY } });
    expect(bad.status).toBe(422);
    expect(bad.body.detail).toMatch(/not a time zone/);
    const set = await call("PUT", "/v1/admin/company-calendar", { body: { timeZone: "Asia/Riyadh", reason: WHY } });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ time_zone: "Asia/Riyadh", configured: true });
    expect((await call("GET", "/v1/absences/people", { sub: REP })).body.timeZone).toBe("Asia/Riyadh");
    // A form giving days and times at once is refused before the database is asked.
    const mixed = await call("POST", "/v1/absences", {
      sub: REP,
      body: { startsOn: "2027-03-01", endsOn: "2027-03-01", startsAt: "2027-03-01T09:00", endsAt: "2027-03-01T10:00", reason: "both" },
    });
    expect(mixed.status).toBe(422);
    const part = await call("POST", "/v1/absences", {
      sub: REP,
      body: { startsAt: "2027-03-01T09:00", endsAt: "2027-03-01T12:30", reason: "a training morning" },
    });
    expect(part.status).toBe(201);
    expect(part.body).toMatchObject({ starts_at: "2027-03-01T06:00:00Z", ends_at: "2027-03-01T09:30:00Z", time_zone: "Asia/Riyadh", all_day: false });
    expect((await call("POST", `/v1/absences/${part.body.id}/cancel`, { sub: REP, body: { reason: "done with the test" } })).status).toBe(200);
  });

  it("a disbursement is refused for an expired licence and allowed for a valid one", async () => {
    const policy = await call("PUT", "/v1/admin/hcp-licences/policy", {
      body: { requiredFor: "drug_samples", warnDays: 30, reason: "inspection requires a licence on every hand-over" },
    });
    expect(policy.status).toBe(200);
    const recorded = await call("POST", "/v1/admin/hcp-licences", {
      body: {
        erpContactId: DOCTOR,
        hcpName: "Dr Carla",
        licenceNumber: "DHA-CA-1",
        issuingAuthority: "Dubai Health Authority",
        country: "ae",
        region: "Dubai",
        validFrom: "2024-01-01",
        validTo: "2026-03-31",
        reason: WHY,
      },
    });
    expect(recorded.status).toBe(201);
    expect((await call("POST", "/v1/admin/hcp-licences", { sub: REP, body: {} })).status).toBe(403);

    const lotId = await stockLot();
    const handOver = (on: string) =>
      call("POST", "/v1/samples/disbursements", {
        sub: REP,
        body: {
          id: randomUUID(),
          lotId,
          quantity: 1,
          occurredAt: `${on}T09:00:00.000Z`,
          erpAccountId: ACCOUNT,
          erpContactId: DOCTOR,
          recipientName: "Dr Carla",
          signatureSha256: SIG,
        },
      });
    const refused = await handOver("2026-05-01");
    expect(refused.status).toBe(409);
    expect(refused.body.type).toBe("https://crm.pharma/errors/licence-invalid");
    expect(refused.body.errors).toEqual({ licence: "expired" });

    const standing = await call("GET", `/v1/hcp-licences?contact=${DOCTOR}&on=2026-05-01`, { sub: REP });
    expect(standing.body.standing).toMatchObject({ standing: "expired", valid_to: "2026-03-31" });

    const csv = [
      "erp_contact_id,hcp_name,licence_number,issuing_authority,country,valid_from,valid_to",
      `${DOCTOR},Dr Carla,DHA-CA-1,Dubai Health Authority,AE,2024-01-01,2029-03-31`,
    ].join("\n");
    const imported = await call("POST", "/v1/admin/hcp-licences/import", {
      body: { csv, reason: "renewals received from the authority" },
    });
    expect(imported.status).toBe(201);
    expect(imported.body).toMatchObject({ created: 0, updated: 1, unchanged: 0 });
    expect((await handOver("2026-05-01")).status).toBe(201);

    const bad = await call("POST", "/v1/admin/hcp-licences/import", {
      body: { csv: "erp_contact_id,hcp_name\nx,y", reason: "a broken file from the medical team" },
    });
    expect(bad.status).toBe(422);
  });
});
