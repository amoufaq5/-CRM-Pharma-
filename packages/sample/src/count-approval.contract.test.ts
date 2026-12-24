import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ConfigFourEyesError, fourEyesRequired, withAttribution, withTenantContext } from "@crm/db";
import { TENANT_COUNT_APPROVAL as TENANT, registerFixtureTenant, testPool } from "@crm/db/testing";

import {
  adjustmentsForCount,
  approvalQueue,
  approversFor,
  countApprovalPolicy,
  decideCountAdjustment,
  setCountApprovalPolicy,
  submitCount,
} from "./count-approval.js";
import { cancelAbsence, recordAbsence } from "./absence.js";
import { CountAdjustmentError, RepAbsenceError, SampleCountError, translateSampleError } from "./errors.js";
import {
  cancelCount,
  commitCount,
  getCount,
  holdingsFor,
  openCount,
  receiveSamples,
  recordCountLine,
  registerLot,
  type SampleLot,
} from "./store.js";

/**
 * A count with a difference waits for a manager (0180, docs/ADR-0018), against a real Postgres.
 *
 * The hierarchy: REP works TERRITORY, SUP manages it, SENIOR manages its parent REGION, and
 * ADMIN holds the administrator role. STOCKKEEPER declares fixture stock.
 */
describe("count approval", () => {
  let pool: Pool;
  let client: PoolClient;

  const REP = "ca180000-0000-4000-8000-000000000001";
  const SUP = "ca180000-0000-4000-8000-000000000002";
  const SENIOR = "ca180000-0000-4000-8000-000000000003";
  const ADMIN = "ca180000-0000-4000-8000-000000000004";
  const STOCKKEEPER = "ca180000-0000-4000-8000-000000000005";
  const TERRITORY = "ca180000-0000-4000-8000-0000000000a1";
  const REGION = "ca180000-0000-4000-8000-0000000000a2";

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
    return translateSampleError(caught);
  };

  /**
   * Sets the policy for a test. Letting more through takes two administrators since 0230
   * (docs/ADR-0023), and this suite is about who approves a COUNT, not about who changed the
   * policy — a second administrator would also join every approver list it asserts on. So the
   * fixture writes with the configuration trigger off; the two-person rule itself is asserted at
   * the end of this file and through the API (count-approval-routes.contract.test.ts).
   */
  const policy = async (tx: PoolClient, units: number, controlledAlways = true, hours = 48): Promise<unknown> => {
    await tx.query("ALTER TABLE crm.count_approval_policy DISABLE TRIGGER count_approval_policy_config_attribution");
    try {
      return await setCountApprovalPolicy(tx, TENANT, {
        auto_approve_units: String(units),
        controlled_always: controlledAlways,
        escalate_after_hours: hours,
      });
    } finally {
      await tx.query("ALTER TABLE crm.count_approval_policy ENABLE TRIGGER count_approval_policy_config_attribution");
    }
  };

  const reset = async (): Promise<void> => {
    await inTenant(async (tx) => {
      for (const t of ["crm.sample_transaction", "crm.sample_holding", "crm.sample_count_adjustment", "crm.sample_count", "crm.sample_count_line", "crm.rep_absence"]) {
        await tx.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
      }
      try {
        await tx.query("DELETE FROM crm.rep_absence WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.notification_delivery WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_count_adjustment WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_count_line WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_transaction WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_count WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_holding WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.sample_lot WHERE tenant_id = $1", [TENANT]);
      } finally {
        for (const t of ["crm.sample_transaction", "crm.sample_holding", "crm.sample_count_adjustment", "crm.sample_count", "crm.sample_count_line", "crm.rep_absence"]) {
          await tx.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
        }
      }
      await tx.query(`UPDATE crm.rep_profile SET status = 'active' WHERE tenant_id = $1`, [TENANT]);
      await withAttribution(tx, { repProfileId: ADMIN, reason: "fixture: reset count approval policy" }, (a) =>
        a.query(`DELETE FROM crm.count_approval_policy WHERE tenant_id = $1`, [TENANT]),
      );
    });
  };

  beforeAll(async () => {
    pool = testPool();
    client = await pool.connect();
    await registerFixtureTenant(client, TENANT, "count approval — TENANT");
    await client.query("SET ROLE crm_app");
    await inTenant(async (tx) => {
      for (const [id, subject] of [
        [REP, "ca-rep"],
        [SUP, "ca-sup"],
        [SENIOR, "ca-senior"],
        [ADMIN, "ca-admin"],
        [STOCKKEEPER, "ca-stock"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name)
           VALUES ($1,$2,$3,$3,$3) ON CONFLICT DO NOTHING`,
          [id, TENANT, subject],
        );
      }
      await tx.query(
        `INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1,$2,'CA-REGION','Region') ON CONFLICT DO NOTHING`,
        [REGION, TENANT],
      );
      await tx.query(
        `INSERT INTO crm.territory (id, tenant_id, code, name, parent_id) VALUES ($1,$2,'CA-TERR','Territory',$3)
         ON CONFLICT DO NOTHING`,
        [TERRITORY, TENANT, REGION],
      );
      for (const [territory, rep, role] of [
        [TERRITORY, REP, "primary"],
        [TERRITORY, SUP, "manager"],
        [REGION, SENIOR, "manager"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
           VALUES ($1,$2,$3,$4,'2026-01-01') ON CONFLICT DO NOTHING`,
          [TENANT, territory, rep, role],
        );
      }
      await tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
         SELECT $1, $2, 'administrator', $3, '2026-01-01'
          WHERE NOT EXISTS (SELECT 1 FROM crm.rep_role WHERE rep_profile_id = $2 AND role = 'administrator')`,
        [TENANT, ADMIN, STOCKKEEPER],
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

  const aLot = (tx: PoolClient, controlled = false): Promise<SampleLot> =>
    registerLot(tx, TENANT, {
      erpItemId: "CA-ITEM-1",
      lotNumber: `CA-${randomUUID().slice(0, 8)}`,
      materialKind: "drug_sample",
      expiryDate: "2028-12-31",
      controlled,
    });

  /** Ten in the bag, counted as `counted`: a count with a difference of `counted - 10`. */
  const countWith = async (tx: PoolClient, counted: number, countedBy = REP): Promise<{ countId: string; lot: SampleLot }> => {
    const lot = await aLot(tx);
    await receiveSamples(tx, TENANT, {
      id: randomUUID(),
      lotId: lot.id,
      repProfileId: REP,
      quantity: 10,
      occurredAt: new Date("2026-02-01T09:00:00Z"),
      erpWarehouseId: "CA-WH-1",
      declaredBy: STOCKKEEPER,
      reason: "fixture stock, declared for the test",
    });
    const count = await openCount(tx, TENANT, { repProfileId: REP, countedBy, countedAt: new Date() });
    await recordCountLine(tx, TENANT, { countId: count.id, lotId: lot.id, countedQuantity: counted });
    return { countId: count.id, lot };
  };

  const onHand = async (tx: PoolClient, lotId: string): Promise<string> =>
    (await holdingsFor(tx, REP, { includeEmpty: true })).find((h) => h.lot_id === lotId)?.quantity_on_hand ?? "absent";

  it("defaults: every difference waits, controlled always, 48 hours per level", async () => {
    await inTenant(async (tx) => {
      const p = await countApprovalPolicy(tx);
      expect(p).toMatchObject({ auto_approve_units: "0", controlled_always: true, escalate_after_hours: 48, configured: false });
    });
  });

  it("a count with no difference commits by itself", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 10);
      const r = await submitCount(tx, TENANT, countId, REP);
      expect(r.status).toBe("committed");
      expect(r.adjustments).toBe(0);
    });
  });

  it("a count with a difference waits, tells the supervisor, and refuses a plain commit", async () => {
    await inTenant(async (tx) => {
      const { countId, lot } = await countWith(tx, 8);
      const r = await submitCount(tx, TENANT, countId, REP);
      expect(r.status).toBe("awaiting_approval");
      expect(r.adjustmentId).not.toBeNull();
      expect((await getCount(tx, countId))?.status).toBe("awaiting_approval");
      expect(await onHand(tx, lot.id)).toBe("10.000");

      const [request] = await adjustmentsForCount(tx, countId);
      expect(request).toMatchObject({ status: "pending", reasons: ["over_threshold"] });
      expect(request!.lines[0]).toMatchObject({ lotId: lot.id, counted: "8.000", expected: "10.000", variance: "-2.000" });

      const approvers = await approversFor(tx, r.adjustmentId!);
      expect(approvers).toEqual([{ rep_profile_id: SUP, level: 0, standing: "supervisor" }]);

      const { rows: told } = await tx.query(
        `SELECT recipient_rep_profile_id FROM crm.notification WHERE kind = 'sample_count_awaiting_approval'`,
      );
      expect(told.map((t) => t.recipient_rep_profile_id)).toEqual([SUP]);

      // Idempotent: a second submit returns the same request and tells nobody twice.
      const again = await submitCount(tx, TENANT, countId, REP);
      expect(again.adjustmentId).toBe(r.adjustmentId);

      const plain = await refuses(tx, () => commitCount(tx, countId));
      expect(plain).toBeInstanceOf(SampleCountError);
      expect(plain.message).toMatch(/waiting for a manager/);
      const lineWrite = await refuses(tx, () => recordCountLine(tx, TENANT, { countId, lotId: lot.id, countedQuantity: 9 }));
      expect(lineWrite.message).toMatch(/not open/);
    });
  });

  it("the rep cannot approve their own count, and someone outside the chain cannot either", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      const own = await refuses(tx, () => decideCountAdjustment(tx, TENANT, adjustmentId!, REP, "approve", null));
      expect(own).toBeInstanceOf(CountAdjustmentError);
      expect((own as CountAdjustmentError).code).toBe("four_eyes");
      const outside = await refuses(tx, () => decideCountAdjustment(tx, TENANT, adjustmentId!, SENIOR, "approve", null));
      expect((outside as CountAdjustmentError).code).toBe("not_approver");
    });
  });

  it("the supervisor approves: the adjustment is written, queued for the ERP, and the rep told", async () => {
    await inTenant(async (tx) => {
      const { countId, lot } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      expect((await approvalQueue(tx, SUP)).map((q) => q.id)).toEqual([adjustmentId]);
      const decision = await decideCountAdjustment(tx, TENANT, adjustmentId!, SUP, "approve", "matches the van check");
      expect(decision.adjustments).toBe(1);
      expect(decision.adjustment).toMatchObject({ status: "approved", decided_by: SUP, decided_as: "supervisor", adjustments_written: 1 });
      expect((await getCount(tx, countId))?.status).toBe("committed");
      expect(await onHand(tx, lot.id)).toBe("7.000");
      const { rows: ledger } = await tx.query(
        `SELECT kind, quantity::text AS quantity, reason FROM crm.sample_transaction WHERE count_id = $1`,
        [countId],
      );
      expect(ledger).toEqual([{ kind: "adjustment_out", quantity: "3.000", reason: expect.stringMatching(/approved/) }]);
      // The mirror reached the outbox unless the rep has no ERP stock location, which this
      // fixture does not set: it is then named rather than silently skipped.
      expect(decision.mirrors).toHaveLength(1);
      const { rows: told } = await tx.query(
        `SELECT recipient_rep_profile_id FROM crm.notification WHERE kind = 'sample_count_adjustment_decided'`,
      );
      expect(told.map((t) => t.recipient_rep_profile_id)).toEqual([REP]);
      const decidedTwice = await refuses(tx, () => decideCountAdjustment(tx, TENANT, adjustmentId!, SUP, "approve", null));
      expect((decidedTwice as CountAdjustmentError).code).toBe("decided");
    });
  });

  it("the stock the approval writes is the difference counted, not a recomputation against today's bag", async () => {
    await inTenant(async (tx) => {
      const { countId, lot } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      // More stock arrives while the request waits.
      await receiveSamples(tx, TENANT, {
        id: randomUUID(),
        lotId: lot.id,
        repProfileId: REP,
        quantity: 5,
        occurredAt: new Date("2026-02-02T09:00:00Z"),
        erpWarehouseId: "CA-WH-1",
        declaredBy: STOCKKEEPER,
        reason: "fixture stock, declared for the test",
      });
      await decideCountAdjustment(tx, TENANT, adjustmentId!, SUP, "approve", null);
      expect(await onHand(tx, lot.id)).toBe("12.000");
    });
  });

  it("a rejection needs a reason and sends the count back to open for a recount", async () => {
    await inTenant(async (tx) => {
      const { countId, lot } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      // docs/ADR-0023 §5: while a request is waiting its notices are about something still open,
      // so retention keeps them.
      const open = async (): Promise<boolean> =>
        (await tx.query<{ open: boolean }>("SELECT crm.notification_subject_open('crm.sample_count_adjustment', $1) AS open", [adjustmentId]))
          .rows[0]!.open;
      expect(await open()).toBe(true);
      const short = await refuses(tx, () => decideCountAdjustment(tx, TENANT, adjustmentId!, SUP, "reject", "no"));
      expect((short as CountAdjustmentError).code).toBe("reason");
      const d = await decideCountAdjustment(tx, TENANT, adjustmentId!, SUP, "reject", "count the second shelf again");
      // Rejected, the rep still owes a recount: still open.
      expect(await open()).toBe(true);
      expect(d.adjustment).toMatchObject({ status: "rejected", rejection_reason: "count the second shelf again" });
      expect((await getCount(tx, countId))?.status).toBe("open");
      expect(await onHand(tx, lot.id)).toBe("10.000");
      // The recount lands on the same count and is submitted again.
      await recordCountLine(tx, TENANT, { countId, lotId: lot.id, countedQuantity: 10 });
      const again = await submitCount(tx, TENANT, countId, REP);
      expect(again.status).toBe("committed");
      // The recount settled it: the old request's notices are about nothing open now.
      expect(await open()).toBe(false);
    });
  });

  it("cancelling a waiting count withdraws its request", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      await cancelCount(tx, countId);
      const [request] = await adjustmentsForCount(tx, countId);
      expect(request).toMatchObject({ id: adjustmentId, status: "withdrawn" });
      expect(request!.withdrawn_at).not.toBeNull();
    });
  });

  it("a difference within the company's threshold commits by itself; a larger one waits", async () => {
    await inTenant(async (tx) => {
      await policy(tx, 5);
      const small = await countWith(tx, 8);
      expect((await submitCount(tx, TENANT, small.countId, REP)).status).toBe("committed");
      const big = await countWith(tx, 2);
      expect((await submitCount(tx, TENANT, big.countId, REP)).status).toBe("awaiting_approval");
    });
  });

  it("an absent supervisor passes the request up at once; a missing level ends with the administrators", async () => {
    await inTenant(async (tx) => {
      await tx.query(`UPDATE crm.rep_profile SET status = 'suspended' WHERE id = $1`, [SUP]);
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: SENIOR, level: 1, standing: "escalated" }]);
      await tx.query(`UPDATE crm.rep_profile SET status = 'departed' WHERE id = $1`, [SENIOR]);
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: ADMIN, level: null, standing: "administrator" }]);
      const d = await decideCountAdjustment(tx, TENANT, adjustmentId!, ADMIN, "approve", null);
      expect(d.adjustment.decided_as).toBe("administrator");
    });
  });

  it("a request nobody decides escalates one level per period", async () => {
    await inTenant(async (tx) => {
      await policy(tx, 0, true, 24);
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      const later = (h: number): Date => new Date(Date.now() + h * 3_600_000);
      expect((await approversFor(tx, adjustmentId!, later(1))).map((a) => a.rep_profile_id)).toEqual([SUP]);
      expect((await approversFor(tx, adjustmentId!, later(25))).map((a) => a.rep_profile_id)).toEqual([SUP, SENIOR]);
      expect((await approversFor(tx, adjustmentId!, later(49))).map((a) => a.rep_profile_id)).toEqual([SUP, SENIOR, ADMIN]);
    });
  });

  it("the person who took the count cannot decide it, even when they manage the rep", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7, SUP);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, SUP);
      // SUP counted and submitted, so the chain passes over SUP to the next level.
      expect((await approversFor(tx, adjustmentId!)).map((a) => a.rep_profile_id)).toEqual([SENIOR]);
      const own = await refuses(tx, () => decideCountAdjustment(tx, TENANT, adjustmentId!, SUP, "approve", null));
      expect((own as CountAdjustmentError).code).toBe("four_eyes");
    });
  });

  it("a filed request does not change, and is never deleted", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      const edit = await refuses(tx, () =>
        tx.query(`UPDATE crm.sample_count_adjustment SET lines = '[]'::jsonb WHERE id = $1`, [adjustmentId]),
      );
      expect(edit.message).toMatch(/decided as it was filed|filed/);
      const del = await refuses(tx, () => tx.query(`DELETE FROM crm.sample_count_adjustment WHERE id = $1`, [adjustmentId]));
      expect(del.message).toMatch(/is not deleted/);
    });
  });

  // ---- docs/ADR-0023 §1: the absence calendar ---------------------------------------------------

  const today = (): string => new Date().toISOString().slice(0, 10);
  const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const away = (
    tx: PoolClient,
    rep: string,
    opts: { delegate?: string; by?: string; from?: string; to?: string } = {},
  ): Promise<{ absence: { id: string }; told: number }> =>
    recordAbsence(tx, TENANT, {
      repProfileId: rep,
      startsOn: opts.from ?? today(),
      endsOn: opts.to ?? inDays(5),
      delegateRepProfileId: opts.delegate ?? null,
      reason: "annual leave",
      recordedBy: opts.by ?? rep,
    });

  it("an approver who is away passes the request up at once, without waiting for the escalation period", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: SUP, level: 0, standing: "supervisor" }]);

      const { absence } = await away(tx, SUP);
      // At once: the 48-hour period has not passed, and the next level is already asked.
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: SENIOR, level: 1, standing: "escalated" }]);
      const { rows: told } = await tx.query(
        `SELECT recipient_rep_profile_id, subject_table, subject_id FROM crm.notification
          WHERE kind = 'sample_count_awaiting_approval' ORDER BY recipient_rep_profile_id`,
      );
      expect(told.map((t) => t.recipient_rep_profile_id)).toEqual([SUP, SENIOR]);
      // The request is the notice's subject, so retention asks whether it is still open (0232).
      expect(told.every((t) => t.subject_table === "crm.sample_count_adjustment" && t.subject_id === adjustmentId)).toBe(true);
      const absent = await refuses(tx, () => decideCountAdjustment(tx, TENANT, adjustmentId!, SUP, "approve", null));
      expect((absent as CountAdjustmentError).code).toBe("not_approver");

      // Back early: cancelling the absence gives it back to the supervisor.
      await cancelAbsence(tx, TENANT, absence.id, SUP, "back early from leave");
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: SUP, level: 0, standing: "supervisor" }]);
    });
  });

  it("an absent approver's delegate decides in their place, and is told", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      const { told } = await away(tx, SUP, { delegate: STOCKKEEPER });
      expect(told).toBe(1);
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: STOCKKEEPER, level: 0, standing: "delegate" }]);
      expect((await approvalQueue(tx, STOCKKEEPER)).map((q) => [q.id, q.standing])).toEqual([[adjustmentId, "delegate"]]);
      const d = await decideCountAdjustment(tx, TENANT, adjustmentId!, STOCKKEEPER, "approve", "decided while the manager is away");
      expect(d.adjustment).toMatchObject({ status: "approved", decided_by: STOCKKEEPER, decided_as: "delegate" });
    });
  });

  it("an approver away for an afternoon is passed over only during it (docs/ADR-0025)", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      // The company has set no time zone, so local times are UTC.
      const hhmm = (min: number): string => new Date(Date.now() + min * 60_000).toISOString().slice(0, 16);
      // Later today: nothing changes now.
      const later = await recordAbsence(tx, TENANT, {
        repProfileId: SUP,
        startsAt: hhmm(120),
        endsAt: hhmm(240),
        reason: "the dentist",
        recordedBy: SUP,
      });
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: SUP, level: 0, standing: "supervisor" }]);
      const at = async (sql: string): Promise<unknown[]> =>
        (await tx.query(`SELECT rep_profile_id FROM crm.count_adjustment_approvers($1, ${sql})`, [adjustmentId])).rows.map(
          (r) => r.rep_profile_id,
        );
      expect(await at("now() + interval '3 hours'")).toEqual([SENIOR]);
      expect(await at("now() + interval '5 hours'")).toEqual([SUP]);
      await cancelAbsence(tx, TENANT, later.absence.id, SUP, "moved the appointment");

      // Under way now, naming a stock-count delegate: the delegate decides while it lasts.
      await recordAbsence(tx, TENANT, {
        repProfileId: SUP,
        startsAt: hhmm(-30),
        endsAt: hhmm(90),
        delegateRepProfileId: ADMIN,
        stockCountDelegateRepProfileId: STOCKKEEPER,
        reason: "the dentist after all",
        recordedBy: SUP,
      });
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: STOCKKEEPER, level: 0, standing: "delegate" }]);
      expect(await at("now() + interval '2 hours'")).toEqual([SUP]);
    });
  });

  it("a delegate named only for another kind leaves a stock count to go up a level (docs/ADR-0025)", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      await recordAbsence(tx, TENANT, {
        repProfileId: SUP,
        startsOn: today(),
        endsOn: inDays(2),
        marketingDelegateRepProfileId: STOCKKEEPER,
        reason: "annual leave",
        recordedBy: SUP,
      });
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: SENIOR, level: 1, standing: "escalated" }]);
    });
  });

  it("a delegate is never the rep or whoever counted, and an absent delegate is passed over", async () => {
    await inTenant(async (tx) => {
      // The supervisor names the rep: the rep cannot decide their own count, so it goes up.
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      const named = await away(tx, SUP, { delegate: REP });
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: SENIOR, level: 1, standing: "escalated" }]);
      const own = await refuses(tx, () => decideCountAdjustment(tx, TENANT, adjustmentId!, REP, "approve", null));
      expect((own as CountAdjustmentError).code).toBe("four_eyes");
      await cancelAbsence(tx, TENANT, named.absence.id, SUP, "named the wrong person");

      // A delegate who is away too is no delegate: up a level.
      await away(tx, SUP, { delegate: STOCKKEEPER });
      await away(tx, STOCKKEEPER, { from: inDays(-1), to: inDays(2) });
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: SENIOR, level: 1, standing: "escalated" }]);
    });
  });

  it("with every manager away, the administrators decide; with the administrator away too, they still do", async () => {
    await inTenant(async (tx) => {
      const { countId } = await countWith(tx, 7);
      const { adjustmentId } = await submitCount(tx, TENANT, countId, REP);
      await away(tx, SUP);
      await away(tx, SENIOR);
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: ADMIN, level: null, standing: "administrator" }]);
      // Somebody has to be able to decide: an absent administrator with nobody to take over stays.
      await away(tx, ADMIN);
      expect(await approversFor(tx, adjustmentId!)).toEqual([{ rep_profile_id: ADMIN, level: null, standing: "administrator" }]);
    });
  });

  it("an absence is recorded by the person, a manager over them or an administrator; never edited, overlapped or deleted", async () => {
    await inTenant(async (tx) => {
      const notMine = await refuses(tx, () => away(tx, SUP, { by: REP }));
      expect(notMine).toBeInstanceOf(RepAbsenceError);
      expect((notMine as RepAbsenceError).code).toBe("not_allowed");

      const byAdmin = await away(tx, SUP, { by: ADMIN, to: inDays(3) });
      const overlap = await refuses(tx, () => away(tx, SUP, { from: inDays(2), to: inDays(9) }));
      expect((overlap as RepAbsenceError).code).toBe("overlap");
      const backwards = await refuses(tx, () => away(tx, REP, { from: inDays(3), to: inDays(1) }));
      expect((backwards as RepAbsenceError).code).toBe("dates");
      const ownDelegate = await refuses(tx, () => away(tx, REP, { delegate: REP }));
      expect((ownDelegate as RepAbsenceError).code).toBe("own_delegate");

      const edit = await refuses(tx, () => tx.query(`UPDATE crm.rep_absence SET ends_on = ends_on + 1 WHERE id = $1`, [byAdmin.absence.id]));
      expect((edit as RepAbsenceError).code).toBe("frozen");
      const del = await refuses(tx, () => tx.query(`DELETE FROM crm.rep_absence WHERE id = $1`, [byAdmin.absence.id]));
      expect(del.message).toMatch(/is not deleted/);

      const notTheirs = await refuses(tx, () => cancelAbsence(tx, TENANT, byAdmin.absence.id, REP, "not mine to cancel"));
      expect((notTheirs as RepAbsenceError).code).toBe("not_allowed");
      const { absence } = await cancelAbsence(tx, TENANT, byAdmin.absence.id, SUP, "plans changed");
      expect(absence).toMatchObject({ cancel_reason: "plans changed", recorded_by: ADMIN });
      const twice = await refuses(tx, () => cancelAbsence(tx, TENANT, byAdmin.absence.id, SUP, "plans changed again"));
      expect((twice as RepAbsenceError).code).toBe("cancelled");
    });
  });

  // ---- docs/ADR-0023 §2: letting more through takes two administrators ---------------------------

  it("raising the threshold or turning the controlled check off needs a second administrator; the reverse does not", async () => {
    await inTenant(async (tx) => {
      const key = { tenant_id: TENANT };
      const need = (changes: Record<string, unknown>): Promise<readonly string[]> =>
        fourEyesRequired(tx, "count_approval_policy", changes, key);
      // No row yet: the defaults are in force, and creating one is judged against them.
      expect(await need({ auto_approve_units: 5 })).toEqual(["auto_approve_units"]);
      expect(await need({ auto_approve_units: 0 })).toEqual([]);
      expect(await need({ controlled_always: false })).toEqual(["controlled_always"]);
      expect(await need({ escalate_after_hours: 2 })).toEqual([]);

      // Written alone, a raise is refused by the trigger — so the INSERT is no way round it.
      const alone = await refuses(tx, () =>
        withAttribution(tx, { repProfileId: ADMIN, reason: "fixture: trying to raise it alone" }, (a) =>
          setCountApprovalPolicy(a, TENANT, { auto_approve_units: "5", controlled_always: true, escalate_after_hours: 48 }),
        ),
      );
      expect(alone).toBeInstanceOf(ConfigFourEyesError);

      // Lowering, and the escalation period, take one signature.
      await policy(tx, 5);
      expect(await need({ auto_approve_units: 3 })).toEqual([]);
      expect(await need({ auto_approve_units: 7 })).toEqual(["auto_approve_units"]);
      const lowered = await withAttribution(tx, { repProfileId: ADMIN, reason: "fixture: lowering the threshold" }, (a) =>
        setCountApprovalPolicy(a, TENANT, { auto_approve_units: "3", controlled_always: true, escalate_after_hours: 12 }),
      );
      expect(lowered).toMatchObject({ auto_approve_units: "3.000", escalate_after_hours: 12 });
    });
  });
});
