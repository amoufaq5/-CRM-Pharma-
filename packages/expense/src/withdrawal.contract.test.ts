import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  TENANT_EXPENSE_WITHDRAWAL as TENANT,
  appPool,
  registerFixtureTenant,
  wipeConfigChanges,
  withFixtureAttribution,
} from "@crm/db/testing";
import { claimBatch, markDead, markDelivered, reviveDeadLetter } from "@crm/relay";

import { upsertAccountMapping } from "./accounts.js";
import { advanceErpApprovals, erpApprovalStatus } from "./erp-approval.js";
import {
  ClaimIdReusedError,
  CorrectionNotAllowedError,
  InvalidWithdrawalReasonError,
  NotRefusedInErpError,
  WithdrawalFourEyesViolationError,
} from "./errors.js";
import { expenseRecordId } from "./posting.js";
import { approveClaim, createClaim, getClaim, postClaim, rejectClaim, submitClaim } from "./store.js";
import { correctionOf, erpRecordLeftIn, withdrawClaim } from "./withdrawal.js";

/**
 * 0080 and docs/ADR-0004 — a claim the ERP refused can be closed, and corrected by a new one.
 *
 * Against a real Postgres, because the rules under test are the database's: the withdrawal guard
 * reads the OUTBOX for the ERP's refusal, the correction guard reads the claim it names, and the
 * four-eyes rule is a CHECK. The relay is played by its own row transitions, as
 * `erp-approval.contract.test.ts` does.
 */
describe("withdrawing an ERP-refused claim, and correcting it", () => {
  let pool: Pool;
  let client: PoolClient;
  let passClient: PoolClient;

  const REP = "e7900000-0000-4000-8000-000000000001";
  const MGR = "e7900000-0000-4000-8000-000000000002";
  const OTHER_REP = "e7900000-0000-4000-8000-000000000004";
  const TERRITORY = "e7900000-0000-4000-8000-000000000003";
  const NOW = new Date("2026-12-16T10:00:00Z");
  const RELAY_CLOCK = new Date("2030-01-01T09:00:00Z");
  const REASON = "The ERP refused it: the receipt is missing and cannot be found.";

  const inTenant = <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> => withTenantContext(client, TENANT, fn);

  beforeAll(async () => {
    pool = appPool();
    client = await pool.connect();
    passClient = await pool.connect();
    await registerFixtureTenant(client, TENANT, "expense — withdrawal");
    await inTenant(async (tx) => {
      for (const [id, subject, employee, name] of [
        [REP, "withdrawal-rep", "E-WD-1", "Withdrawal Rep"],
        [MGR, "withdrawal-mgr", "E-WD-2", "Withdrawal Manager"],
        [OTHER_REP, "withdrawal-other", "E-WD-3", "Other Rep"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name, erp_employee_id)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [id, TENANT, subject, employee, name, `emp-${employee}`],
        );
      }
      await tx.query(
        `INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1,$2,'WD','Withdrawal')
         ON CONFLICT DO NOTHING`,
        [TERRITORY, TENANT],
      );
      for (const [rep, role] of [
        [REP, "primary"],
        [OTHER_REP, "primary"],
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
      // Corrections before the claims they correct: the reference is RESTRICT.
      await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1 AND corrects_claim_id IS NOT NULL", [TENANT]);
      await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.expense_account_map WHERE tenant_id = $1", [TENANT]);
      await wipeConfigChanges(tx, TENANT);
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

  const postedClaim = async (): Promise<string> =>
    inTenant(async (tx) => {
      await withFixtureAttribution(tx, TENANT, (t) =>
        upsertAccountMapping(t, TENANT, { crmCategory: "congress", erpLedgerAccountCode: "6230" }),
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

  const personApproves = async (operation: string): Promise<void> => {
    await inTenant(async (tx) => {
      const claimed = await claimBatch(tx, TENANT, "relay-worker", 20, RELAY_CLOCK);
      const row = claimed.find((r) => r.operation === operation);
      expect(row, `no due ${operation} row`).toBeDefined();
      expect(await markDelivered(tx, row!.id, RELAY_CLOCK, { proposal: "approved" }, "person_approved")).toBe(true);
    });
  };

  const refused = (operation: string, reason: string): Promise<string> =>
    inTenant(async (tx) => {
      const claimed = await claimBatch(tx, TENANT, "relay-worker", 20, RELAY_CLOCK);
      const row = claimed.find((r) => r.operation === operation);
      expect(row, `no due ${operation} row`).toBeDefined();
      expect(await markDead(tx, row!.id, RELAY_CLOCK, reason)).toBe(true);
      return row!.id;
    });

  const pass = () => advanceErpApprovals(passClient, TENANT, { asOf: NOW });
  const withdraw = (id: string, by = MGR, reason = REASON) =>
    inTenant((tx) => withdrawClaim(tx, TENANT, id, by, reason, NOW));
  const outbox = (claimId: string) =>
    inTenant(async (tx) => {
      const { rows } = await tx.query<{ operation: string; state: string; abandoned_reason: string | null }>(
        `SELECT operation, state, abandoned_reason FROM crm.outbox
          WHERE tenant_id = $1 AND target_record_id = $2 ORDER BY seq`,
        [TENANT, expenseRecordId(claimId)],
      );
      return rows;
    });

  /** A claim whose ERP `submit` step a person refused: the ERP record sits in `draft`. */
  const refusedAtSubmit = async (): Promise<{ id: string; dead: string }> => {
    const id = await postedClaim();
    await personApproves("create");
    await pass();
    const dead = await refused("transition:submit", "agent proposal p-9 was rejected in the ERP: receipt is missing");
    return { id, dead };
  };

  describe("only after the ERP refused it", () => {
    it("refuses while the create is still in front of a person in the ERP, and says so", async () => {
      const id = await postedClaim();
      const err = await withdraw(id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotRefusedInErpError);
      expect((err as Error).message).toContain("waiting for a person in the ERP");
      expect((await inTenant((tx) => getClaim(tx, TENANT, id)))?.state).toBe("posted");
    });

    it("refuses a claim approved in the ERP: that is money the company agreed to pay", async () => {
      const id = await postedClaim();
      for (const op of ["create", "transition:submit", "transition:approve"]) {
        await personApproves(op);
        await pass();
      }
      const err = await withdraw(id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotRefusedInErpError);
      expect((err as Error).message).toContain("reverse it in the ERP");
    });

    it("refuses a claim that never reached posted (the lifecycle map)", async () => {
      const id = await inTenant(async (tx) => {
        const c = await createClaim(tx, TENANT, {
          repProfileId: REP,
          crmCategory: "congress",
          amount: "9.00",
          currency: "GBP",
          incurredOn: "2026-12-01",
        });
        return c.id;
      });
      await expect(withdraw(id)).rejects.toThrow(/withdrawn/);
    });

    it("refuses while a retried step is back in front of a person — that decision has not been made", async () => {
      const { id, dead } = await refusedAtSubmit();
      expect(await inTenant((tx) => reviveDeadLetter(tx, dead, MGR, RELAY_CLOCK))).toBe(true);
      await expect(withdraw(id)).rejects.toBeInstanceOf(NotRefusedInErpError);
    });

    /**
     * The database's half, with the store's pre-check stepped past: a direct UPDATE into
     * `withdrawn` while a write is pending is the trigger's to refuse.
     */
    it("is the database's rule, not only the store's", async () => {
      const id = await postedClaim();
      const message = await inTenant((tx) =>
        tx
          .query(
            `UPDATE crm.expense_claim SET state = 'withdrawn', withdrawn_at = now(), withdrawn_by = $3,
                    withdrawal_reason = $4 WHERE tenant_id = $1 AND id = $2`,
            [TENANT, id, MGR, REASON],
          )
          .then(() => null)
          .catch((e: unknown) => (e as Error).message),
      );
      expect(message).toContain("expense-claim-withdrawal");
      expect(message).toContain("waiting to be sent");
    });
  });

  describe("the withdrawal itself", () => {
    it("closes the claim with who, when and why, and abandons its dead ERP write in the same act", async () => {
      const { id, dead } = await refusedAtSubmit();
      const out = await withdraw(id);

      expect(out.claim).toMatchObject({
        state: "withdrawn",
        withdrawn_by: MGR,
        withdrawal_reason: REASON,
      });
      expect(out.claim.withdrawn_at?.toISOString()).toBe(NOW.toISOString());
      expect(out.refusedStep).toBe("transition:submit");
      expect(out.refusedReason).toContain("receipt is missing");
      expect(out.abandonedWrites).toBe(1);
      expect(out.erpExpenseId).toBe(expenseRecordId(id));
      expect(out.erpRecordLeftIn).toBe("draft");
      expect(out.erpRecordState).toBeNull();

      // 0150 (docs/ADR-0016): the claimant hears about it, once, with the reason.
      const told = await inTenant(async (tx) => {
        const { rows } = await tx.query<{ kind: string; body: string; recipient: string }>(
          `SELECT kind, body, recipient_rep_profile_id::text AS recipient FROM crm.notification
            WHERE tenant_id = $1 AND kind = 'expense_withdrawn' AND subject_id = $2`,
          [TENANT, id],
        );
        return rows;
      });
      expect(told).toHaveLength(1);
      expect(told[0]!.recipient).toBe(REP);
      expect(told[0]!.body).toContain(REASON);

      const rows = await outbox(id);
      expect(rows.map((r) => [r.operation, r.state])).toEqual([
        ["create", "delivered"],
        ["transition:submit", "abandoned"],
      ]);
      expect(rows[1]?.abandoned_reason).toContain("withdrawn in the CRM");
      expect(rows[1]?.abandoned_reason).toContain(REASON);

      // A stale retry of the abandoned write is refused: nothing can file a step for a closed claim.
      await expect(inTenant((tx) => reviveDeadLetter(tx, dead, MGR, RELAY_CLOCK))).resolves.toBe(false);

      // The claim leaves the progression pass and reads as withdrawn.
      expect((await pass()).considered).toBe(0);
      const status = await inTenant(async (tx) => erpApprovalStatus(tx, TENANT, (await getClaim(tx, TENANT, id))!));
      expect(status).toEqual({ stage: "withdrawn", at: NOW, by: MGR, reason: REASON });
    });

    it("reports where the record really is when somebody moved it in the ERP by hand (docs/ADR-0016)", async () => {
      const id = await postedClaim();
      await personApproves("create");
      await pass();
      await refused(
        "transition:submit",
        'agent proposal p-4 was rejected in the ERP: no note given — the ERP record is now "rejected" [erp-state:rejected]',
      );
      const out = await withdraw(id);
      expect(out.erpRecordLeftIn).toBe("moved");
      expect(out.erpRecordState).toBe("rejected");
      expect(out.abandonedWrites).toBe(1);
    });

    it("is terminal and its record is write-once", async () => {
      const { id } = await refusedAtSubmit();
      await withdraw(id);
      await expect(withdraw(id)).rejects.toThrow();
      const message = await inTenant((tx) =>
        tx
          .query("UPDATE crm.expense_claim SET withdrawal_reason = 'a different story entirely' WHERE tenant_id = $1 AND id = $2", [
            TENANT,
            id,
          ])
          .then(() => null)
          .catch((e: unknown) => (e as Error).message),
      );
      expect(message).toContain("write-once");
    });

    it("refuses the claimant withdrawing their own claim (four eyes)", async () => {
      const { id } = await refusedAtSubmit();
      await expect(withdraw(id, REP)).rejects.toBeInstanceOf(WithdrawalFourEyesViolationError);
    });

    it("refuses a reason too short to say anything", async () => {
      const { id } = await refusedAtSubmit();
      await expect(withdraw(id, MGR, "   no   ")).rejects.toBeInstanceOf(InvalidWithdrawalReasonError);
    });

    it("maps each refused step to where the ERP record was left", () => {
      expect(erpRecordLeftIn("create")).toBe("none");
      expect(erpRecordLeftIn("transition:submit")).toBe("draft");
      expect(erpRecordLeftIn("transition:approve")).toBe("submitted");
      expect(erpRecordLeftIn("transition:approve", "rejected")).toBe("moved");
    });
  });

  describe("a correction is a new claim naming the old one", () => {
    const correct = (corrects: string, repProfileId = REP) =>
      inTenant((tx) =>
        createClaim(tx, TENANT, {
          repProfileId,
          crmCategory: "congress",
          amount: "240.00",
          currency: "GBP",
          incurredOn: "2026-12-01",
          description: "with the receipt this time",
          correctsClaimId: corrects,
        }),
      );

    it("lets the rep restate a withdrawn claim, once", async () => {
      const { id } = await refusedAtSubmit();
      await withdraw(id);
      const fixed = await correct(id);
      expect(fixed).toMatchObject({ state: "draft", corrects_claim_id: id });
      expect((await inTenant((tx) => correctionOf(tx, TENANT, id)))?.id).toBe(fixed.id);
      await expect(correct(id)).rejects.toBeInstanceOf(CorrectionNotAllowedError);
    });

    it("lets the rep restate a rejected claim", async () => {
      const id = await inTenant(async (tx) => {
        await withFixtureAttribution(tx, TENANT, (t) =>
          upsertAccountMapping(t, TENANT, { crmCategory: "congress", erpLedgerAccountCode: "6230" }),
        );
        const c = await createClaim(tx, TENANT, {
          repProfileId: REP,
          crmCategory: "congress",
          amount: "9.00",
          currency: "GBP",
          incurredOn: "2026-12-01",
        });
        await submitClaim(tx, TENANT, c.id, NOW);
        await rejectClaim(tx, TENANT, c.id, MGR, NOW);
        return c.id;
      });
      await expect(correct(id)).resolves.toMatchObject({ corrects_claim_id: id });
    });

    it("refuses correcting a claim that may still be paid", async () => {
      const id = await postedClaim();
      const err = await correct(id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CorrectionNotAllowedError);
      expect((err as Error).message).toContain("only a withdrawn or rejected claim");
    });

    it("refuses correcting another rep's claim", async () => {
      const { id } = await refusedAtSubmit();
      await withdraw(id);
      const err = await correct(id, OTHER_REP).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CorrectionNotAllowedError);
      expect((err as Error).message).toContain("another rep");
    });
  });

  describe("a device-minted claim id", () => {
    const send = (amount: string, id: string) =>
      inTenant((tx) =>
        createClaim(tx, TENANT, {
          id,
          repProfileId: REP,
          crmCategory: "congress",
          amount,
          currency: "GBP",
          incurredOn: "2026-12-01",
        }),
      );

    it("replays the same claim when the outbox resends it, and refuses the id for different spend", async () => {
      const id = "e7900000-0000-4000-8000-0000000000aa";
      const first = await send("12.50", id);
      const again = await send("12.5", id);
      expect(again.id).toBe(first.id);
      expect(again.created_at.toISOString()).toBe(first.created_at.toISOString());
      await expect(send("13.00", id)).rejects.toBeInstanceOf(ClaimIdReusedError);
    });
  });

});
