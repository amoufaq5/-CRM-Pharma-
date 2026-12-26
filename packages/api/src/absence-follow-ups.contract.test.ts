import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, registerFixtureTenant, TENANT_API_ABSENCE_FOLLOW_UPS as TENANT, withFixtureAttribution } from "@crm/db/testing";

import { approveClaim, ExpenseDeciderError } from "@crm/expense";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * Expense claims routed by the absence calendar, "nobody for this kind", and a person's own time
 * zone, through the real API as `crm_app` against a real Postgres — docs/ADR-0028.
 *
 * REP files claims; MANAGER supervises REP; DELEGATE and OUTSIDER supervise nobody.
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

const REP = "idp|af-rep";
const MANAGER = "idp|af-manager";
const DELEGATE = "idp|af-delegate";
const OUTSIDER = "idp|af-outsider";

const OWN_TABLES = [
  "rep_calendar_change", "rep_calendar", "rep_absence", "outbox", "notification_delivery", "notification",
  "attachment_access", "attachment_blob", "attachment", "expense_claim",
  "expense_account_map", "territory_assignment", "company_calendar",
];
const SILENCED = ["rep_absence", "expense_claim", "company_calendar", "expense_account_map", "attachment_access", "attachment_blob", "attachment"];

describe("expense claims follow the absence calendar; nobody for a kind; a person's own zone (docs/ADR-0028)", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let ids: { rep: string; manager: string; delegate: string; outsider: string };

  const call = async (method: string, path: string, opts: { body?: unknown; sub: string }): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token(opts.sub)}`, "x-tenant-id": TENANT };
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

  const day = (offsetDays: number): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

  // A 1x1 PNG: a receipt the delegate must be able to read to decide the claim.
  const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

  const submittedClaim = async (amount: string, withReceipt = false): Promise<string> => {
    const filed = await call("POST", "/v1/expenses", {
      sub: REP,
      body: { crmCategory: "hcp_meal", amount, currency: "AED", incurredOn: day(-2) },
    });
    expect(filed.status).toBe(201);
    if (withReceipt) {
      const receipt = await call("POST", `/v1/expenses/${filed.body.id}/receipt`, {
        sub: REP,
        body: { id: randomUUID(), contentType: "image/png", contentBase64: PNG },
      });
      expect(receipt.status).toBe(201);
    }
    const submitted = await call("POST", `/v1/expenses/${filed.body.id}/submit`, { sub: REP, body: {} });
    expect(submitted.status).toBe(200);
    return filed.body.id as string;
  };

  const notices = (claimId: string): Promise<{ recipient: string; dedup_key: string; body: string }[]> =>
    sql(
      `SELECT recipient_rep_profile_id::text AS recipient, dedup_key, body FROM crm.notification
        WHERE kind = 'expense_claim_awaiting_decision' AND payload->>'expenseClaimId' = $1 ORDER BY created_at, id`,
      [claimId],
    );

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — absence follow-ups");
    api = await startApi({
      pool: p,
      auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS },
      onError: (e) => console.error("absence-follow-ups.contract: internal error", e),
    });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();
    ids = await withTenantContext(fx, TENANT, async (tx) => {
      const rep = async (sub: string, num: string, name: string): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
             VALUES ($1, $2, $3, $4, 'active')
             ON CONFLICT (tenant_id, subject) DO UPDATE SET status = 'active'
             RETURNING id`,
            [TENANT, sub, num, name],
          )
        ).rows[0]!.id;
      const r = await rep(REP, "AF-R1", "Rana Rep");
      const m = await rep(MANAGER, "AF-M1", "Maya Manager");
      const d = await rep(DELEGATE, "AF-D1", "Dina Delegate");
      const o = await rep(OUTSIDER, "AF-O1", "Omar Outsider");
      const terr = async (code: string, parent: string | null): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            "INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1, $2, $2, $3) RETURNING id",
            [TENANT, code, parent],
          )
        ).rows[0]!.id;
      const region = await terr("AF-REG", null);
      const patch = await terr("AF-P1", region);
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'manager', '2026-01-01'), ($1, $4, $5, 'primary', '2026-01-01')`,
        [TENANT, region, m, patch, r],
      );
      await withFixtureAttribution(tx, TENANT, (c) =>
        c.query(
          `INSERT INTO crm.expense_account_map (tenant_id, crm_category, erp_ledger_account_code, is_active)
           VALUES ($1, 'hcp_meal', '6220', true)`,
          [TENANT],
        ),
      );
      return { rep: r, manager: m, delegate: d, outsider: o };
    });
  });

  afterAll(async () => {
    await cleanup();
    await api?.close();
    fx?.release();
    await p?.end();
  });

  it("tells the supervisor of a submitted claim, and passes it to the delegate of an away one", async () => {
    const claimId = await submittedClaim("120.00", true);
    expect((await notices(claimId)).map((n) => [n.recipient, n.dedup_key])).toEqual([[ids.manager, `expense_claim:${claimId}`]]);
    expect((await call("GET", `/v1/expenses/${claimId}/receipts`, { sub: DELEGATE })).body.data).toEqual([]);
    expect((await call("GET", "/v1/team/expenses/queue", { sub: MANAGER })).body.data.map((c: { id: string }) => c.id)).toEqual([claimId]);
    expect((await call("GET", "/v1/team/expenses/queue", { sub: DELEGATE })).body.data).toEqual([]);
    // Not on DELEGATE's team, and not theirs to decide yet: it does not exist for them.
    expect((await call("GET", `/v1/expenses/${claimId}`, { sub: DELEGATE })).status).toBe(404);

    const away = await call("POST", "/v1/absences", {
      sub: MANAGER,
      body: { startsOn: day(0), endsOn: day(2), delegateRepProfileId: ids.outsider, expenseDelegateRepProfileId: ids.delegate, reason: "annual leave" },
    });
    expect(away.status).toBe(201);
    expect(away.body).toMatchObject({ delegate_expense_name: "Dina Delegate", no_delegate_kinds: [] });

    // The delegate is told at once, in the manager's name; the default delegate is not.
    const told = await notices(claimId);
    expect(told.map((n) => [n.recipient, n.dedup_key])).toEqual([
      [ids.manager, `expense_claim:${claimId}`],
      [ids.delegate, `expense_claim:${claimId}:for:${ids.manager}`],
    ]);
    expect(told[1]!.body).toMatch(/Maya Manager/);

    const queue = await call("GET", "/v1/team/expenses/queue", { sub: DELEGATE });
    expect(queue.body.data).toHaveLength(1);
    expect(queue.body.data[0]).toMatchObject({
      id: claimId,
      queue_standing: "delegate",
      queue_on_behalf_of: ids.manager,
      queue_on_behalf_of_name: "Maya Manager",
      queue_away: false,
    });
    expect((await call("GET", "/v1/team/expenses/queue", { sub: MANAGER })).body.data).toEqual([]);
    expect((await call("GET", "/v1/team/expenses/queue", { sub: OUTSIDER })).body.data).toEqual([]);
    expect((await call("GET", `/v1/expenses/${claimId}`, { sub: DELEGATE })).status).toBe(200);
    expect((await call("GET", `/v1/expenses/${claimId}`, { sub: OUTSIDER })).status).toBe(404);
    // The delegate reads the evidence they are asked to decide on; the outsider still does not.
    const receipts = await call("GET", `/v1/expenses/${claimId}/receipts`, { sub: DELEGATE });
    expect(receipts.body.data).toHaveLength(1);
    expect((await call("GET", `/v1/attachments/${receipts.body.data[0].id}`, { sub: DELEGATE })).status).toBe(200);
    expect((await call("GET", `/v1/expenses/${claimId}/receipts`, { sub: OUTSIDER })).body.data).toEqual([]);
    expect((await call("GET", `/v1/attachments/${receipts.body.data[0].id}`, { sub: OUTSIDER })).status).toBe(404);

    // The away manager is refused with when they are back; the outsider is told nothing exists.
    const refusedAway = await call("POST", `/v1/expenses/${claimId}/approve`, { sub: MANAGER, body: {} });
    expect(refusedAway.status).toBe(403);
    expect(refusedAway.body.detail).toMatch(/recorded as away until \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC\)/);
    expect((await call("POST", `/v1/expenses/${claimId}/approve`, { sub: OUTSIDER, body: {} })).status).toBe(404);

    const approved = await call("POST", `/v1/expenses/${claimId}/approve`, { sub: DELEGATE, body: {} });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ state: "approved", approved_by: ids.delegate, approved_for: ids.manager });
    // Still readable by whoever decided it, receipt included.
    expect((await call("GET", `/v1/expenses/${claimId}`, { sub: DELEGATE })).status).toBe(200);
    expect((await call("GET", `/v1/expenses/${claimId}/receipts`, { sub: DELEGATE })).body.data).toHaveLength(1);
    // Sealed: on whose behalf it was decided is written once.
    await expect(sql("UPDATE crm.expense_claim SET approved_for = NULL WHERE id = $1", [claimId])).rejects.toThrow(/write-once/);

    // The row holds that it was a real delegation: a decision in the name of somebody who did not
    // name the decider is refused, and so is one in the name of somebody who could not decide it.
    const second = await submittedClaim("80.00");
    await expect(
      sql(
        `UPDATE crm.expense_claim SET state = 'rejected', rejected_at = now(), rejected_by = $2, rejected_for = $3 WHERE id = $1`,
        [second, ids.outsider, ids.manager],
      ),
    ).rejects.toThrow(/expense-claim-delegate/);
    // OUTSIDER is away too, naming DELEGATE; DELEGATE deciding in OUTSIDER's name is refused,
    // because OUTSIDER does not supervise REP.
    expect(
      (await call("POST", "/v1/absences", { sub: OUTSIDER, body: { startsOn: day(0), endsOn: day(1), expenseDelegateRepProfileId: ids.delegate, reason: "training course" } }))
        .status,
    ).toBe(201);
    await expect(
      sql(
        `UPDATE crm.expense_claim SET state = 'rejected', rejected_at = now(), rejected_by = $2, rejected_for = $3 WHERE id = $1`,
        [second, ids.delegate, ids.outsider],
      ),
    ).rejects.toThrow(/expense-claim-delegate-standing/);
    const rejected = await call("POST", `/v1/expenses/${second}/reject`, { sub: DELEGATE, body: {} });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({ state: "rejected", rejected_by: ids.delegate, rejected_for: ids.manager });
  });

  it("refuses the away floor in the row, not only in the route (docs/ADR-0030)", async () => {
    await cleanupAbsences();
    const claimId = await submittedClaim("60.00");
    const away = await call("POST", "/v1/absences", {
      sub: MANAGER,
      body: { startsOn: day(0), endsOn: day(2), expenseDelegateRepProfileId: ids.delegate, reason: "annual leave" },
    });
    expect(away.status).toBe(201);

    // The route's refusal, as before: 403 with when the manager is back.
    const routed = await call("POST", `/v1/expenses/${claimId}/approve`, { sub: MANAGER, body: {} });
    expect(routed.status).toBe(403);
    expect(routed.body.detail).toMatch(/recorded as away until \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC\), and someone else can decide/);

    // The same write past the route is refused by the row, for both decisions, with the same fact.
    await expect(
      sql(`UPDATE crm.expense_claim SET state = 'approved', approved_at = now(), approved_by = $2 WHERE id = $1`, [claimId, ids.manager]),
    ).rejects.toThrow(/expense-claim-away: .* is recorded as away until \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC\), and someone else can approve/);
    await expect(
      sql(`UPDATE crm.expense_claim SET state = 'rejected', rejected_at = now(), rejected_by = $2 WHERE id = $1`, [claimId, ids.manager]),
    ).rejects.toThrow(/expense-claim-away: .* someone else can reject/);
    // A store writer that is not the route gets the typed refusal, which the API maps to 403.
    await expect(
      withTenantContext(fx, TENANT, (tx) => approveClaim(tx, TENANT, claimId, ids.manager, new Date())),
    ).rejects.toBeInstanceOf(ExpenseDeciderError);

    // The delegate standing in must say for whom: a decision naming nobody is refused by the row.
    await expect(
      sql(`UPDATE crm.expense_claim SET state = 'approved', approved_at = now(), approved_by = $2 WHERE id = $1`, [claimId, ids.delegate]),
    ).rejects.toThrow(/expense-claim-delegate-unnamed/);
    // Positive control: the delegate naming the absent manager writes the decision.
    const decided = await sql<{ approved_by: string; approved_for: string }>(
      `UPDATE crm.expense_claim SET state = 'approved', approved_at = now(), approved_by = $2, approved_for = $3 WHERE id = $1
       RETURNING approved_by::text, approved_for::text`,
      [claimId, ids.delegate, ids.manager],
    );
    expect(decided).toEqual([{ approved_by: ids.delegate, approved_for: ids.manager }]);

    // Nobody standing in: the away manager is a decider again, and the row lets them decide.
    await cleanupAbsences();
    const second = await submittedClaim("61.00");
    expect(
      (await call("POST", "/v1/absences", { sub: MANAGER, body: { startsOn: day(0), endsOn: day(1), noDelegateFor: ["expense"], reason: "annual leave" } })).status,
    ).toBe(201);
    expect(
      await sql<{ state: string }>(
        `UPDATE crm.expense_claim SET state = 'approved', approved_at = now(), approved_by = $2 WHERE id = $1 RETURNING state`,
        [second, ids.manager],
      ),
    ).toEqual([{ state: "approved" }]);

    // Who may decide at all stays the route's rule: the row does not add supervision. An outsider's
    // decision written past the route is not refused by this guard (the route answers 404).
    const third = await submittedClaim("62.00");
    expect(
      await sql<{ state: string }>(
        `UPDATE crm.expense_claim SET state = 'rejected', rejected_at = now(), rejected_by = $2 WHERE id = $1 RETURNING state`,
        [third, ids.outsider],
      ),
    ).toEqual([{ state: "rejected" }]);
    expect((await call("POST", `/v1/expenses/${third}/approve`, { sub: OUTSIDER, body: {} })).status).toBe(404);
  });

  it("leaves expense claims with nobody, and then the away manager is asked after all", async () => {
    await cleanupAbsences();
    const claimId = await submittedClaim("45.00");
    const both = await call("POST", "/v1/absences", {
      sub: MANAGER,
      body: { startsOn: day(0), endsOn: day(1), expenseDelegateRepProfileId: ids.delegate, noDelegateFor: ["expense"], reason: "annual leave" },
    });
    expect(both.status).toBe(422);

    const away = await call("POST", "/v1/absences", {
      sub: MANAGER,
      body: { startsOn: day(0), endsOn: day(1), delegateRepProfileId: ids.delegate, noDelegateFor: ["expense"], reason: "annual leave" },
    });
    expect(away.status).toBe(201);
    expect(away.body.no_delegate_kinds).toEqual(["expense"]);
    // The default delegate does not take expense claims: nobody does, so the manager is asked
    // though away, and says so.
    expect((await call("GET", "/v1/team/expenses/queue", { sub: DELEGATE })).body.data).toEqual([]);
    const floor = await call("GET", "/v1/team/expenses/queue", { sub: MANAGER });
    expect(floor.body.data.find((c: { id: string }) => c.id === claimId)).toMatchObject({ queue_standing: "supervisor", queue_away: true });
    const approved = await call("POST", `/v1/expenses/${claimId}/approve`, { sub: MANAGER, body: {} });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ approved_by: ids.manager, approved_for: null });
  });

  it("keeps a person's own time zone, read by their part-day absences", async () => {
    await cleanupAbsences();
    expect((await call("GET", "/v1/absences/time-zone", { sub: REP })).body).toMatchObject({ time_zone: "UTC", own: false });
    const bad = await call("PUT", "/v1/absences/time-zone", { sub: REP, body: { timeZone: "Mars/Olympus" } });
    expect(bad.status).toBe(422);
    const set = await call("PUT", "/v1/absences/time-zone", { sub: REP, body: { timeZone: "Asia/Dubai" } });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ time_zone: "Asia/Dubai", own: true, company_time_zone: "UTC" });
    // docs/ADR-0030: the change is recorded, by whoever made it, from the company's zone.
    expect(set.body.history).toMatchObject([
      { previous_time_zone: null, new_time_zone: "Asia/Dubai", previous_known: true, changed_by: ids.rep, changed_by_name: "Rana Rep" },
    ]);
    // Saving the same zone again is not a change.
    expect((await call("PUT", "/v1/absences/time-zone", { sub: REP, body: { timeZone: "Asia/Dubai" } })).body.history).toHaveLength(1);
    // A refused write records nothing.
    expect((await call("PUT", "/v1/absences/time-zone", { sub: REP, body: { timeZone: "Mars/Olympus" } })).status).toBe(422);
    expect((await call("GET", "/v1/absences/time-zone", { sub: REP })).body.history).toHaveLength(1);

    // Somebody who may not record REP's absences may neither read nor set REP's zone.
    expect((await call("GET", `/v1/absences/time-zone?rep=${ids.rep}`, { sub: OUTSIDER })).status).toBe(404);
    expect((await call("PUT", "/v1/absences/time-zone", { sub: OUTSIDER, body: { repProfileId: ids.rep, timeZone: "Europe/London" } })).status).toBe(404);
    // Their manager may read it, and the form is told it.
    expect((await call("GET", `/v1/absences/time-zone?rep=${ids.rep}`, { sub: MANAGER })).body).toMatchObject({ time_zone: "Asia/Dubai" });
    const people = await call("GET", "/v1/absences/people", { sub: MANAGER });
    expect(people.body.data.find((x: { rep_profile_id: string }) => x.rep_profile_id === ids.rep)).toMatchObject({
      time_zone: "Asia/Dubai",
      own_time_zone: true,
    });
    expect(people.body.data.find((x: { rep_profile_id: string }) => x.rep_profile_id === ids.outsider)).toMatchObject({ time_zone: null });

    const part = await call("POST", "/v1/absences", {
      sub: REP,
      body: { startsAt: "2027-03-01T09:00", endsAt: "2027-03-01T10:00", reason: "the dentist" },
    });
    expect(part.status).toBe(201);
    expect(part.body).toMatchObject({ starts_at: "2027-03-01T05:00:00Z", time_zone: "Asia/Dubai", starts_local: "2027-03-01T09:00" });

    const cleared = await call("PUT", "/v1/absences/time-zone", { sub: MANAGER, body: { repProfileId: ids.rep, timeZone: null } });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ time_zone: "UTC", own: false });
    // Back to the company's zone is a change with an author too, newest first.
    expect(cleared.body.history).toMatchObject([
      { previous_time_zone: "Asia/Dubai", new_time_zone: null, previous_known: true, changed_by: ids.manager, changed_by_name: "Maya Manager" },
      { previous_time_zone: null, new_time_zone: "Asia/Dubai", changed_by: ids.rep },
    ]);
    expect((await call("GET", "/v1/absences/people", { sub: MANAGER })).body.data.find((x: { rep_profile_id: string }) => x.rep_profile_id === ids.rep))
      .toMatchObject({ time_zone: "UTC", own_time_zone: false });
    // Clearing a zone that is already the company's records nothing.
    expect((await call("PUT", "/v1/absences/time-zone", { sub: REP, body: { timeZone: null } })).body.history).toHaveLength(2);
    // The history is a record: not edited, and written only by the database.
    await expect(sql("UPDATE crm.rep_calendar_change SET new_time_zone = 'Europe/London' WHERE rep_profile_id = $1", [ids.rep])).rejects.toThrow(
      /rep-calendar-change-frozen/,
    );
    // And it is the company's own: another person's history is unreadable to an outsider.
    expect((await call("GET", `/v1/absences/time-zone?rep=${ids.rep}`, { sub: OUTSIDER })).status).toBe(404);
  });

  const cleanupAbsences = (): Promise<void> =>
    withTenantContext(fx, TENANT, async (tx) => {
      await tx.query("ALTER TABLE crm.rep_absence DISABLE TRIGGER USER");
      await tx.query("DELETE FROM crm.rep_absence WHERE tenant_id = $1", [TENANT]);
      await tx.query("ALTER TABLE crm.rep_absence ENABLE TRIGGER USER");
      await tx.query("DELETE FROM crm.rep_calendar_change WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.rep_calendar WHERE tenant_id = $1", [TENANT]);
    });
});
