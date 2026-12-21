import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  TENANT_ERP_APPROVAL as TENANT,
  appPool,
  registerFixtureTenant,
  wipeConfigChanges,
  withFixtureAttribution,
} from "@crm/db/testing";
import { inbox } from "@crm/notify";
import { claimBatch, markDead, markDelivered, reviveDeadLetter } from "@crm/relay";

import { upsertAccountMapping } from "./accounts.js";
import { advanceErpApprovals, erpApprovalStatus } from "./erp-approval.js";
import { ErpApprovalPendingError } from "./errors.js";
import { expenseRecordId } from "./posting.js";
import { approveClaim, createClaim, getClaim, postClaim, reimburseClaim, submitClaim } from "./store.js";

/**
 * A posted claim's ERP `Expense`, taken from `draft` to `approved` one person-approved step at
 * a time (0078, docs/ADR-0003), against a real Postgres.
 *
 * The relay is played by its OWN row transitions: `claimBatch` takes a row the way a worker
 * does, and `markDelivered(…, "person_approved")` / `markDead` settle it the way
 * `OutboxRelay.settle` does after reading the ERP's proposal. What this suite proves is the
 * ordering and the idempotence the progression owns; the live gate proves the ERP end.
 */
describe("the ERP approval progression", () => {
  let pool: Pool;
  let client: PoolClient;
  let passClient: PoolClient;

  const REP = "e7800000-0000-4000-8000-000000000001";
  const MGR = "e7800000-0000-4000-8000-000000000002";
  const TERRITORY = "e7800000-0000-4000-8000-000000000003";
  const NOW = new Date("2026-12-16T10:00:00Z");
  /** Later than every row's `now()` default, so `claimBatch` sees them as due. */
  const RELAY_CLOCK = new Date("2030-01-01T09:00:00Z");

  const inTenant = <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> => withTenantContext(client, TENANT, fn);
  const pass = (): ReturnType<typeof advanceErpApprovals> =>
    advanceErpApprovals(passClient, TENANT, { asOf: NOW });

  beforeAll(async () => {
    pool = appPool();
    client = await pool.connect();
    passClient = await pool.connect();
    await registerFixtureTenant(client, TENANT, "expense — ERP approval");
    await inTenant(async (tx) => {
      for (const [id, subject, employee, name, erpId] of [
        [REP, "erpapproval-rep", "E-ERPAP-1", "Approval Rep", "emp-erpap-1"],
        [MGR, "erpapproval-mgr", "E-ERPAP-2", "Approval Manager", "emp-erpap-2"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name, erp_employee_id)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [id, TENANT, subject, employee, name, erpId],
        );
      }
      await tx.query(
        `INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1,$2,'ERPAP','Approval')
         ON CONFLICT DO NOTHING`,
        [TERRITORY, TENANT],
      );
      for (const [rep, role] of [
        [REP, "primary"],
        [MGR, "manager"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
           VALUES ($1,$2,$3,$4,'2026-01-01') ON CONFLICT DO NOTHING`,
          [TENANT, TERRITORY, rep, role],
        );
      }
    });
  });

  const clear = async (): Promise<void> => {
    await inTenant(async (tx) => {
      await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.outbox_dead_letter WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.expense_account_map WHERE tenant_id = $1", [TENANT]);
    });
  };
  beforeEach(clear);

  afterAll(async () => {
    await clear();
    await inTenant(async (tx) => {
      await tx.query("DELETE FROM crm.territory_assignment WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [TENANT]);
      await wipeConfigChanges(tx, TENANT);
      await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1", [TENANT]);
    });
    client?.release();
    passClient?.release();
    await pool?.end();
  });

  /** A claim posted to the ERP by the ordinary path: its create is queued, nothing else. */
  const postedClaim = async (): Promise<string> =>
    inTenant(async (tx) => {
      await withFixtureAttribution(tx, TENANT, (t) =>
        upsertAccountMapping(t, TENANT, { crmCategory: "congress", erpLedgerAccountCode: "6200" }),
      );
      const claim = await createClaim(tx, TENANT, {
        repProfileId: REP,
        crmCategory: "congress",
        amount: "250.00",
        currency: "GBP",
        incurredOn: "2026-12-01",
      });
      await submitClaim(tx, TENANT, claim.id, new Date("2026-12-02T09:00:00Z"));
      await approveClaim(tx, TENANT, claim.id, MGR, new Date("2026-12-03T09:00:00Z"));
      await postClaim(tx, TENANT, claim.id, new Date("2026-12-04T09:00:00Z"));
      return claim.id;
    });

  /** The ERP-write rows for this claim, in queue order. */
  const rows = (claimId: string): Promise<readonly { id: string; operation: string; state: string }[]> =>
    inTenant(async (tx) => {
      const { rows: r } = await tx.query<{ id: string; operation: string; state: string }>(
        `SELECT id::text AS id, operation, state FROM crm.outbox
          WHERE tenant_id = $1 AND target_record_id = $2 ORDER BY seq`,
        [TENANT, expenseRecordId(claimId)],
      );
      return r;
    });

  /** The relay takes the one due row for this operation and a person approves it in the ERP. */
  const personApproves = (operation: string): Promise<void> =>
    inTenant(async (tx) => {
      const claimed = await claimBatch(tx, TENANT, "relay-worker", 20, RELAY_CLOCK);
      const row = claimed.find((r) => r.operation === operation);
      expect(row, `no due ${operation} row`).toBeDefined();
      expect(await markDelivered(tx, row!.id, RELAY_CLOCK, { proposal: "approved" }, "person_approved")).toBe(true);
    });

  /** The relay takes the row and the ERP refuses it — rejected by a person, or failed. */
  const refused = (operation: string, reason: string): Promise<string> =>
    inTenant(async (tx) => {
      const claimed = await claimBatch(tx, TENANT, "relay-worker", 20, RELAY_CLOCK);
      const row = claimed.find((r) => r.operation === operation);
      expect(row, `no due ${operation} row`).toBeDefined();
      expect(await markDead(tx, row!.id, RELAY_CLOCK, reason)).toBe(true);
      return row!.id;
    });

  const claim = (id: string) => inTenant((tx) => getClaim(tx, TENANT, id));
  const status = (id: string) =>
    inTenant(async (tx) => erpApprovalStatus(tx, TENANT, (await getClaim(tx, TENANT, id))!));

  describe("one person-approved step at a time", () => {
    it("files nothing while the create is still in front of a person", async () => {
      const id = await postedClaim();
      const result = await pass();
      expect(result.waiting).toBe(1);
      expect(result.outcomes[0]).toMatchObject({ status: "waiting", step: "create" });
      expect((await rows(id)).map((r) => r.operation)).toEqual(["create"]);
      expect(await status(id)).toEqual({
        stage: "waiting_for_erp_approval",
        step: "create",
        secondPersonRequired: false,
      });
    });

    it("asks for submit only after the create executed, then approve only after submit did", async () => {
      const id = await postedClaim();
      await personApproves("create");

      expect((await pass()).outcomes[0]).toMatchObject({ status: "requested", step: "transition:submit", enqueued: true });
      expect((await rows(id)).map((r) => r.operation)).toEqual(["create", "transition:submit"]);
      // Waiting on a person: a second pass asks for nothing more.
      expect((await pass()).outcomes[0]).toMatchObject({ status: "waiting", step: "transition:submit" });
      expect((await rows(id)).map((r) => r.operation)).toEqual(["create", "transition:submit"]);

      await personApproves("transition:submit");
      expect((await pass()).outcomes[0]).toMatchObject({ status: "requested", step: "transition:approve" });
      expect((await rows(id)).map((r) => r.operation)).toEqual(["create", "transition:submit", "transition:approve"]);
      expect((await claim(id))?.erp_approved_at).toBeNull();

      await personApproves("transition:approve");
      expect((await pass()).outcomes[0]).toMatchObject({ status: "approved", legacy: false });
      const after = await claim(id);
      expect(after?.state).toBe("posted");
      expect(after?.erp_approved_at?.toISOString()).toBe(NOW.toISOString());
      expect(await status(id)).toEqual({ stage: "approved_in_erp", at: NOW });
      // Done: the claim leaves the pass.
      expect((await pass()).considered).toBe(0);
    });

    it("is idempotent: repeated passes never file a step twice or a second create", async () => {
      const id = await postedClaim();
      await personApproves("create");
      for (let i = 0; i < 3; i += 1) await pass();
      const result = await pass();
      expect(result.outcomes[0]).toMatchObject({ status: "waiting", step: "transition:submit" });
      const ops = (await rows(id)).map((r) => r.operation);
      expect(ops).toEqual(["create", "transition:submit"]);
    });

    it("lets the reimburse through only after the ERP approval is recorded", async () => {
      const id = await postedClaim();
      await expect(inTenant((tx) => reimburseClaim(tx, TENANT, id))).rejects.toBeInstanceOf(
        ErpApprovalPendingError,
      );
      for (const op of ["create", "transition:submit", "transition:approve"]) {
        await personApproves(op);
        await pass();
      }
      const out = await inTenant((tx) => reimburseClaim(tx, TENANT, id));
      expect(out.claim.state).toBe("reimbursed");
      expect((await rows(id)).map((r) => r.operation)).toEqual([
        "create",
        "transition:submit",
        "transition:approve",
        "transition:reimburse",
      ]);
    });

    it("records a claim posted before 0078 as approved from its approved create, filing nothing", async () => {
      const id = await postedClaim();
      // What the CRM sent before this change, and an older ERP accepted.
      await inTenant((tx) =>
        tx.query(
          `UPDATE crm.outbox SET payload = jsonb_set(payload, '{state}', '"approved"')
            WHERE tenant_id = $1 AND target_record_id = $2`,
          [TENANT, expenseRecordId(id)],
        ),
      );
      await personApproves("create");
      expect((await pass()).outcomes[0]).toMatchObject({ status: "approved", legacy: true });
      expect((await rows(id)).map((r) => r.operation)).toEqual(["create"]);
      expect((await claim(id))?.erp_approved_at).not.toBeNull();
    });
  });

  describe("a refusal stops the chain where it happened", () => {
    it("reports a rejected step with the person's note, tells people once, and files nothing after it", async () => {
      const id = await postedClaim();
      await personApproves("create");
      await pass();
      const dead = await refused(
        "transition:submit",
        "agent proposal p-9 was rejected in the ERP: receipt is missing",
      );

      const first = await pass();
      expect(first.outcomes[0]).toMatchObject({
        status: "refused",
        step: "transition:submit",
        outboxId: dead,
        secondPersonRequired: false,
      });
      expect(first.notified).toBeGreaterThanOrEqual(2);
      expect((await pass()).notified).toBe(0);
      expect((await rows(id)).map((r) => r.operation)).toEqual(["create", "transition:submit"]);
      expect((await claim(id))?.state).toBe("posted");

      const repInbox = await inTenant((tx) => inbox(tx, REP));
      expect(repInbox).toHaveLength(1);
      expect(repInbox[0]).toMatchObject({ kind: "expense_post_blocked", severity: "warning", subject_id: id });
      expect(repInbox[0]?.body).toContain("receipt is missing");
      const mgrInbox = await inTenant((tx) => inbox(tx, MGR));
      expect(mgrInbox[0]).toMatchObject({ severity: "urgent" });
      expect(mgrInbox[0]?.body).toContain(`/v1/erp-writes/${dead}/retry`);

      expect(await status(id)).toEqual({
        stage: "refused_in_erp",
        step: "transition:submit",
        reason: "agent proposal p-9 was rejected in the ERP: receipt is missing",
        outboxId: dead,
        secondPersonRequired: false,
        movedInErpTo: null,
      });
    });

    /**
     * docs/ADR-0016: somebody rejected the ERP record by hand before the CRM's `approve` ran. The
     * relay read the record back and put the state in the dead reason; the progression says so,
     * offers no retry link, and the withdrawal reports where the record really is.
     */
    it("names a record moved by hand in the ERP, and says retrying will not help", async () => {
      const id = await postedClaim();
      await personApproves("create");
      await pass();
      await personApproves("transition:submit");
      await pass();
      await refused(
        "transition:approve",
        'agent proposal p-7 was approved by a person and then refused in the ERP: 409 invalid_transition — the ERP record is now "rejected": somebody moved it [erp-state:rejected]',
      );

      const result = await pass();
      expect(result.outcomes[0]).toMatchObject({ status: "refused", step: "transition:approve", movedInErpTo: "rejected" });
      expect(await status(id)).toMatchObject({ stage: "refused_in_erp", movedInErpTo: "rejected", secondPersonRequired: false });
      const repInbox = await inTenant((tx) => inbox(tx, REP));
      expect(repInbox[0]?.subject).toContain("changed in the ERP");
      const mgrInbox = await inTenant((tx) => inbox(tx, MGR));
      expect(mgrInbox[0]?.body).toContain('"rejected"');
      expect(mgrInbox[0]?.body).toContain(`/v1/expenses/${id}/withdraw`);
      expect(mgrInbox[0]?.body).toContain("retrying will not help");
    });

    it("names the segregation-of-duties refusal as needing a second person", async () => {
      const id = await postedClaim();
      await personApproves("create");
      await pass();
      await personApproves("transition:submit");
      await pass();
      await refused(
        "transition:approve",
        "agent proposal p-3 was approved by a person and then refused in the ERP: 422 maker_cannot_approve — the ERP's segregation of duties: …",
      );

      const result = await pass();
      expect(result.outcomes[0]).toMatchObject({ status: "refused", step: "transition:approve", secondPersonRequired: true });
      const mgrInbox = await inTenant((tx) => inbox(tx, MGR));
      expect(mgrInbox[0]?.subject).toContain("second approver");
      expect(mgrInbox[0]?.body).toContain("SECOND person");
      expect(await status(id)).toMatchObject({ stage: "refused_in_erp", secondPersonRequired: true });
      expect((await claim(id))?.erp_approved_at).toBeNull();
    });

    it("picks the chain up again once the refused step is retried and approved", async () => {
      const id = await postedClaim();
      await personApproves("create");
      await pass();
      const dead = await refused("transition:submit", "agent proposal p-9 was rejected in the ERP: not yet");
      await pass();

      expect(await inTenant((tx) => reviveDeadLetter(tx, dead, MGR, RELAY_CLOCK))).toBe(true);
      expect((await pass()).outcomes[0]).toMatchObject({ status: "waiting", step: "transition:submit" });
      await personApproves("transition:submit");
      expect((await pass()).outcomes[0]).toMatchObject({ status: "requested", step: "transition:approve" });
      await personApproves("transition:approve");
      expect((await pass()).outcomes[0]).toMatchObject({ status: "approved" });
      // Still exactly one row per step: the retry reused the dead row rather than adding one.
      expect((await rows(id)).map((r) => r.operation)).toEqual(["create", "transition:submit", "transition:approve"]);
    });
  });

  describe("what the claim says on its own", () => {
    it("is not posted before postClaim", async () => {
      const id = await inTenant(async (tx) => {
        const c = await createClaim(tx, TENANT, {
          repProfileId: REP,
          crmCategory: "congress",
          amount: "1.00",
          currency: "GBP",
          incurredOn: "2026-12-01",
        });
        return c.id;
      });
      expect(await status(id)).toEqual({ stage: "not_posted" });
      expect((await pass()).considered).toBe(0);
    });
  });
});
