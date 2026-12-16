import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  TENANT_EXPENSE_STORE as TENANT,
  appPool,
  withFixtureAttribution,
  withFourEyes,
  registerFixtureTenant,} from "@crm/db/testing";
import { claimBatch, markDead } from "@crm/relay";

import { upsertAccountMapping } from "./accounts.js";
import {
  FourEyesViolationError,
  RejectionFourEyesViolationError,
  InvalidAmountError,
  InvalidCategoryError,
  InvalidCurrencyError,
  InvalidDateError,
  ErpApprovalPendingError,
  ErpWriteDeadLetteredError,
  ExpenseClaimNotFoundError,
  MissingErpExpenseIdError,
  RepNotMappedToEmployeeError,
  UnmappedCategoryError,
} from "./errors.js";
import { enqueueExpenseCreate, expenseRecordId } from "./posting.js";
import { InvalidExpenseClaimTransitionError } from "./states.js";
import {
  approveClaim,
  claimPostingStatus,
  createClaim,
  getClaim,
  listClaimsForRep,
  postClaim,
  reimburseClaim,
  rejectClaim,
  requireClaim,
  submitClaim,
  unpostedApprovedClaims,
  type ExpenseClaim,
} from "./store.js";

/**
 * The claim lifecycle against a real Postgres.
 *
 * Four of the rules under test live in 0006 as CHECK constraints rather than in
 * TypeScript — four-eyes, the account snapshot, the approval-timestamp pairing and the
 * positive amount — so a fake connection would assert the shape of SQL that nothing had
 * refused. The rest need a real server for an unglamorous reason: `NUMERIC`, `char(3)`
 * and `date` all coerce in ways no fake reproduces, and two of this package's guards
 * exist only because the live cluster was asked what it would accept.
 *
 * `TENANT_EXPENSE_STORE` is this file's own reserved tenant (`packages/db/src/testing.ts`
 * hands them out one per test file). Everything created here is removed again, and the rep
 * subjects stay prefixed so a future file sharing the tenant by mistake fails loudly on a
 * unique subject rather than quietly on a count.
 */
describe("expense claims", () => {
  let pool: Pool;
  let client: PoolClient;

  /**
   * Derived from this suite's OWN tenant (`TENANT_EXPENSE_STORE`), and that is not
   * cosmetic. These three were `e6100000-…`, `e6200000-…`, `e6300000-…` — byte for byte the
   * ids `packages/notify/src/retention.contract.test.ts` uses for its own reps in a
   * DIFFERENT tenant. `crm.rep_profile.id` is a global primary key, so the two suites were
   * claiming the same three rows: whichever ran first created them in its tenant, the other
   * got `ON CONFLICT DO NOTHING` and no row at all, and its next insert failed an FK on a
   * rep it believed it had seeded. Which suite won depended on file order, so the pair was
   * flaky by construction and had been passing on luck.
   */
  const REP = "da100000-0000-4000-8000-00000000e001";
  const MGR = "da100000-0000-4000-8000-00000000e002";
  /** Deliberately never reconciled: `erp_employee_id` stays null. */
  const ORPHAN = "da100000-0000-4000-8000-00000000e003";

  const inTenant = <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> =>
    withTenantContext(client, TENANT, fn);

  /**
   * The relay's clock, for the cases that kill a queued write.
   *
   * Later than the rows' own `now()` default on purpose: `claimBatch` only takes rows whose
   * `next_attempt_at` has passed, so a date in the past would claim nothing and the test
   * would pass for the wrong reason.
   */
  const DISPATCH_CLOCK = new Date("2027-01-01T09:00:00Z");

  beforeAll(async () => {
    pool = appPool();
    client = await pool.connect();
    // Since 0075 every tenant-scoped table references crm.tenant, so a fixture that writes
    // rows for a tenant the registry has never heard of is writing a state the schema now
    // forbids — which is the production hole this suite was quietly modelling.
    await registerFixtureTenant(client, TENANT, "expense — TENANT");
    await inTenant(async (tx) => {
      for (const [id, subject, employee, name, erpId] of [
        [REP, "expensestore-rep", "E-EXPST-1", "Store Rep", "emp-expst-1"],
        [MGR, "expensestore-mgr", "E-EXPST-2", "Store Manager", "emp-expst-2"],
        [ORPHAN, "expensestore-orphan", "E-EXPST-3", "Unreconciled Rep", null],
      ] as const) {
        await tx.query(
          // `ON CONFLICT (tenant_id, subject)`, not the bare form, and the narrowing is the
          // guard: a bare `ON CONFLICT DO NOTHING` swallows a PRIMARY KEY collision with
          // another tenant's row as well as this suite's own re-run, which is exactly how
          // the id clash above stayed invisible. Narrowed, a taken id raises a duplicate-key
          // error naming `rep_profile_pkey` and the next collision is loud.
          `INSERT INTO crm.rep_profile
             (id, tenant_id, subject, employee_number, display_name, erp_employee_id)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id, subject) DO NOTHING`,
          [id, TENANT, subject, employee, name, erpId],
        );
      }
    });
  });

  afterAll(async () => {
    await clear();
    await inTenant(async (tx) => {
      await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [
        TENANT,
        [REP, MGR, ORPHAN],
      ]);
    });
    client?.release();
    await pool?.end();
  });

  const clear = async (): Promise<void> => {
    await inTenant(async (tx) => {
      // No FK to crm.outbox (0036), so the death episodes outlive the queue rows.
      await tx.query("DELETE FROM crm.outbox_dead_letter WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1 AND source_table = $2", [
        TENANT,
        "crm.expense_claim",
      ]);
      await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.expense_account_map WHERE tenant_id = $1", [TENANT]);
    });
  };

  beforeEach(clear);

  /**
   * An operator repair, through migration 0044's escape hatch.
   *
   * Three cases below manufacture a claim state that the lifecycle cannot produce — two
   * backwards moves and a `posted` claim with no ERP record id — and each already said in
   * its own words that it was reproducing "the way an operator repairing it by hand would".
   * 0044 put the lifecycle in the database, so a hand repair now has to be what the header
   * of that migration names it: `ALTER TABLE … DISABLE TRIGGER expense_claim_check_lifecycle`
   * around the statement, by the table's owner, inside one transaction.
   *
   * These cases are NOT evidence that the trigger is too strict, and loosening it to admit
   * them would be the mistake. Each is reaching for a state the production path reaches by a
   * DIFFERENT route — `postClaim` enqueues and transitions in one transaction, so a collapse
   * onto a dead outbox row rolls the whole thing back and the claim never leaves `approved`
   * in the first place — and the rewind is a shortcut to that state, not the state's cause.
   * Writing them through the hatch keeps the shortcut and makes it visible, and exercises the
   * hatch on the ordinary suite rather than only in 0044's own file.
   *
   * The specific trigger is named rather than `DISABLE TRIGGER USER`, so a second guard added
   * to this table later is not silently stood down too.
   */
  const repairByHand = (sql: string, params: readonly unknown[]): Promise<void> =>
    inTenant(async (tx) => {
      await tx.query("ALTER TABLE crm.expense_claim DISABLE TRIGGER expense_claim_check_lifecycle");
      await tx.query(sql, [...params]);
      await tx.query("ALTER TABLE crm.expense_claim ENABLE TRIGGER expense_claim_check_lifecycle");
    });

  // Through `withFixtureAttribution`, because 0061 refuses a write to
  // `crm.expense_account_map` that nothing has claimed — and this suite's subject is the
  // claim lifecycle rather than who mapped the category, so it says so in one place.
  const map = (tx: PoolClient, costCentre: string | null = "CC-SM"): Promise<unknown> =>
    withFixtureAttribution(tx, TENANT, (t) =>
      upsertAccountMapping(t, TENANT, {
        crmCategory: "congress",
        erpLedgerAccountCode: "6200",
        erpCostCenterCode: costCentre,
      }),
    );

  const draft = (tx: PoolClient, rep = REP, category = "congress"): Promise<ExpenseClaim> =>
    createClaim(tx, TENANT, {
      repProfileId: rep,
      crmCategory: category,
      amount: "1234.50",
      currency: "GBP",
      incurredOn: "2026-09-01",
      description: "Respiratory congress, Manchester",
    });

  /** A mapped, submitted, approved claim — the state everything downstream starts from. */
  const approved = async (rep = REP): Promise<string> =>
    inTenant(async (tx) => {
      await map(tx);
      const claim = await draft(tx, rep);
      await submitClaim(tx, TENANT, claim.id, new Date("2026-09-02T09:00:00Z"));
      await approveClaim(tx, TENANT, claim.id, MGR, new Date("2026-09-03T09:00:00Z"));
      return claim.id;
    });

  /**
   * Stands in for the ERP having approved the record (docs/ADR-0003): what the
   * `expense_post` sweep writes once the `approve` proposal has executed. Set directly here
   * because this suite's subject is the reimbursement, and `erp-approval.contract.test.ts`
   * drives the real progression row by row.
   */
  const approvedInErp = (id: string): Promise<unknown> =>
    inTenant((tx) =>
      tx.query(
        `UPDATE crm.expense_claim SET erp_approved_at = now()
          WHERE tenant_id = $1 AND id = $2 AND state = 'posted' AND erp_approved_at IS NULL`,
        [TENANT, id],
      ),
    );

  describe("creating a claim", () => {
    it("starts in draft with no snapshot and no ERP ids", async () => {
      await inTenant(async (tx) => {
        const claim = await draft(tx);
        expect(claim).toMatchObject({
          state: "draft",
          erp_ledger_account_code: null,
          erp_cost_center_code: null,
          erp_expense_id: null,
          erp_journal_entry_id: null,
          submitted_at: null,
          approved_at: null,
          approved_by: null,
          rejected_at: null,
          rejected_by: null,
          posted_at: null,
        });
      });
    });

    it("needs no mapping to exist — a rep can record spend before Finance maps it", async () => {
      await inTenant(async (tx) => {
        const claim = await draft(tx, REP, "a-category-nobody-mapped");
        expect(claim.state).toBe("draft");
      });
    });

    it("keeps the amount a string, to the scale the column holds", async () => {
      await inTenant(async (tx) => {
        const claim = await createClaim(tx, TENANT, {
          repProfileId: REP,
          crmCategory: "congress",
          amount: "7",
          currency: "GBP",
          incurredOn: "2026-09-01",
        });
        expect(claim.amount).toBe("7.00");
        expect(typeof claim.amount).toBe("string");
      });
    });

    it("returns incurred_on as the ISO day, not a timezone-shifted Date", async () => {
      await inTenant(async (tx) => {
        expect((await draft(tx)).incurred_on).toBe("2026-09-01");
      });
    });

    it("refuses NaN, which 0006's CHECK (amount > 0) does NOT catch", async () => {
      await inTenant(async (tx) => {
        await expect(
          createClaim(tx, TENANT, {
            repProfileId: REP,
            crmCategory: "congress",
            amount: "NaN",
            currency: "GBP",
            incurredOn: "2026-09-01",
          }),
        ).rejects.toBeInstanceOf(InvalidAmountError);
      });
    });

    it("confirms against the live cluster that NaN really would pass the CHECK", async () => {
      // The reason the TypeScript guard above is not redundant. NaN sorts above every
      // non-NaN numeric in Postgres, so `amount > 0` is true for it and 0006 would store
      // a claim that poisons every sum over the table.
      await inTenant(async (tx) => {
        const { rows } = await tx.query<{ admitted: boolean }>(
          "SELECT 'NaN'::numeric(14,2) > 0 AS admitted",
        );
        expect(rows[0]!.admitted).toBe(true);
      });
    });

    it("refuses zero and a negative amount", async () => {
      for (const amount of ["0", "0.00", "-5.00"]) {
        await inTenant(async (tx) => {
          await expect(
            createClaim(tx, TENANT, {
              repProfileId: REP,
              crmCategory: "congress",
              amount,
              currency: "GBP",
              incurredOn: "2026-09-01",
            }),
          ).rejects.toBeInstanceOf(InvalidAmountError);
        });
      }
    });

    it("refuses more precision than the column keeps", async () => {
      await inTenant(async (tx) => {
        await expect(
          createClaim(tx, TENANT, {
            repProfileId: REP,
            crmCategory: "congress",
            amount: "10.005",
            currency: "GBP",
            incurredOn: "2026-09-01",
          }),
        ).rejects.toBeInstanceOf(InvalidAmountError);
      });
    });

    it("refuses a currency char(3) would silently pad", async () => {
      for (const currency of ["us", "usd", "U$D", "USDX"]) {
        await inTenant(async (tx) => {
          await expect(
            createClaim(tx, TENANT, {
              repProfileId: REP,
              crmCategory: "congress",
              amount: "10.00",
              currency,
              incurredOn: "2026-09-01",
            }),
          ).rejects.toBeInstanceOf(InvalidCurrencyError);
        });
      }
    });

    it("confirms against the live cluster that char(3) really does pad", async () => {
      await inTenant(async (tx) => {
        const { rows } = await tx.query<{ padded: boolean }>("SELECT 'us'::char(3) = 'us ' AS padded");
        expect(rows[0]!.padded).toBe(true);
      });
    });

    it("refuses a date that is not YYYY-MM-DD", async () => {
      await inTenant(async (tx) => {
        await expect(
          createClaim(tx, TENANT, {
            repProfileId: REP,
            crmCategory: "congress",
            amount: "10.00",
            currency: "GBP",
            incurredOn: "01/09/2026",
          }),
        ).rejects.toBeInstanceOf(InvalidDateError);
      });
    });

    it("refuses a blank category", async () => {
      await inTenant(async (tx) => {
        await expect(
          createClaim(tx, TENANT, {
            repProfileId: REP,
            crmCategory: " ",
            amount: "10.00",
            currency: "GBP",
            incurredOn: "2026-09-01",
          }),
        ).rejects.toBeInstanceOf(InvalidCategoryError);
      });
    });
  });

  describe("reading claims", () => {
    it("returns null for a claim that is not there, and throws when one is required", async () => {
      await inTenant(async (tx) => {
        const absent = "e6900000-0000-4000-8000-00000000000f";
        expect(await getClaim(tx, TENANT, absent)).toBeNull();
        await expect(requireClaim(tx, TENANT, absent)).rejects.toBeInstanceOf(
          ExpenseClaimNotFoundError,
        );
      });
    });

    it("lists one rep's claims and not another's", async () => {
      await inTenant(async (tx) => {
        await draft(tx, REP);
        await draft(tx, MGR);
        const mine = await listClaimsForRep(tx, TENANT, REP);
        expect(mine.length).toBe(1);
        expect(mine[0]!.rep_profile_id).toBe(REP);
      });
    });

    it("filters by state", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        const a = await draft(tx);
        await draft(tx);
        await submitClaim(tx, TENANT, a.id, new Date());
        expect((await listClaimsForRep(tx, TENANT, REP, { states: ["draft"] })).length).toBe(1);
        expect((await listClaimsForRep(tx, TENANT, REP, { states: ["submitted"] })).length).toBe(1);
        expect(
          (await listClaimsForRep(tx, TENANT, REP, { states: ["posted", "reimbursed"] })).length,
        ).toBe(0);
      });
    });
  });

  describe("submitting — the Finance blocker", () => {
    it("REFUSES when the category has no mapping, naming the category", async () => {
      await inTenant(async (tx) => {
        const claim = await draft(tx);
        const err = await submitClaim(tx, TENANT, claim.id, new Date()).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(UnmappedCategoryError);
        expect((err as Error).message).toContain('"congress"');
        expect((err as Error).message).toContain("crm.expense_account_map");
      });
    });

    it("leaves the claim in draft when it refuses", async () => {
      const id = await inTenant(async (tx) => (await draft(tx)).id);
      await inTenant((tx) => submitClaim(tx, TENANT, id, new Date())).catch(() => undefined);
      await inTenant(async (tx) => {
        expect((await requireClaim(tx, TENANT, id)).state).toBe("draft");
      });
    });

    it("refuses when the only mapping is inactive", async () => {
      await inTenant(async (tx) => {
        await withFixtureAttribution(tx, TENANT, (t) =>
          upsertAccountMapping(t, TENANT, {
            crmCategory: "congress",
            erpLedgerAccountCode: "6200",
            isActive: false,
          }),
        );
        const claim = await draft(tx);
        await expect(submitClaim(tx, TENANT, claim.id, new Date())).rejects.toBeInstanceOf(
          UnmappedCategoryError,
        );
      });
    });

    it("snapshots the account and cost centre once Finance has mapped the category", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        const claim = await draft(tx);
        const submitted = await submitClaim(tx, TENANT, claim.id, new Date("2026-09-02T09:00:00Z"));
        expect(submitted).toMatchObject({
          state: "submitted",
          erp_ledger_account_code: "6200",
          erp_cost_center_code: "CC-SM",
        });
        expect(submitted.submitted_at?.toISOString()).toBe("2026-09-02T09:00:00.000Z");
      });
    });

    it("snapshots a null cost centre as null, not as absent", async () => {
      await inTenant(async (tx) => {
        await map(tx, null);
        const claim = await draft(tx);
        const submitted = await submitClaim(tx, TENANT, claim.id, new Date());
        expect(submitted.erp_ledger_account_code).toBe("6200");
        expect(submitted.erp_cost_center_code).toBeNull();
      });
    });

    it("does NOT re-attribute a submitted claim when Finance re-points the category", async () => {
      // The whole reason 0006 snapshots instead of looking up at posting time.
      const id = await inTenant(async (tx) => {
        await map(tx);
        const claim = await draft(tx);
        await submitClaim(tx, TENANT, claim.id, new Date());
        return claim.id;
      });
      // Through the two-person path, because since 0062 a re-pointing is exactly the change
      // that takes two: it moves where every claim posted afterwards lands, which is the fact
      // this test is about from the other side — the already-submitted claim must not move
      // with it.
      await inTenant((tx) =>
        withFourEyes(
          tx,
          TENANT,
          {
            tableName: "expense_account_map",
            rowKey: { tenant_id: TENANT, crm_category: "congress" },
            changes: { erp_ledger_account_code: "9999", erp_cost_center_code: "CC-OTHER" },
            role: "administrator",
          },
          (t) =>
            upsertAccountMapping(t, TENANT, {
              crmCategory: "congress",
              erpLedgerAccountCode: "9999",
              erpCostCenterCode: "CC-OTHER",
            }),
        ),
      );
      await inTenant(async (tx) => {
        const claim = await requireClaim(tx, TENANT, id);
        expect(claim.erp_ledger_account_code).toBe("6200");
        expect(claim.erp_cost_center_code).toBe("CC-SM");
      });
    });

    it("refuses a second submit", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        const claim = await draft(tx);
        await submitClaim(tx, TENANT, claim.id, new Date());
        await expect(submitClaim(tx, TENANT, claim.id, new Date())).rejects.toBeInstanceOf(
          InvalidExpenseClaimTransitionError,
        );
      });
    });
  });

  describe("approving — four eyes", () => {
    it("is refused when the approver is the rep, by the database", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        const claim = await draft(tx);
        await submitClaim(tx, TENANT, claim.id, new Date());
        const err = await approveClaim(tx, TENANT, claim.id, REP, new Date()).catch(
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(FourEyesViolationError);
        expect((err as Error).message).toContain("expense_claim_four_eyes");
      });
    });

    it("records who approved it and when", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        const claim = await draft(tx);
        await submitClaim(tx, TENANT, claim.id, new Date());
        const out = await approveClaim(tx, TENANT, claim.id, MGR, new Date("2026-09-03T09:00:00Z"));
        expect(out.state).toBe("approved");
        expect(out.approved_by).toBe(MGR);
        expect(out.approved_at?.toISOString()).toBe("2026-09-03T09:00:00.000Z");
      });
    });

    it("cannot approve a draft claim", async () => {
      await inTenant(async (tx) => {
        const claim = await draft(tx);
        await expect(approveClaim(tx, TENANT, claim.id, MGR, new Date())).rejects.toBeInstanceOf(
          InvalidExpenseClaimTransitionError,
        );
      });
    });
  });

  describe("rejecting", () => {
    /** A mapped, submitted claim — the only state a rejection is reachable from. */
    const submitted = async (tx: PoolClient, rep = REP): Promise<ExpenseClaim> => {
      await map(tx);
      const claim = await draft(tx, rep);
      return submitClaim(tx, TENANT, claim.id, new Date("2026-09-02T09:00:00Z"));
    };

    it("rejects a submitted claim without an approval timestamp", async () => {
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        const out = await rejectClaim(tx, TENANT, claim.id, MGR, new Date());
        expect(out.state).toBe("rejected");
        expect(out.approved_at).toBeNull();
      });
    });

    /**
     * The gap 0030 closed. Before it, a rejection recorded a state and no actor — and in
     * a lifecycle where four-eyes is enforced here or nowhere, "a manager rejected this"
     * with no manager named is not a record of a decision.
     */
    it("records who rejected it, and when, in columns of their own", async () => {
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        const out = await rejectClaim(
          tx, TENANT, claim.id, MGR, new Date("2026-09-04T11:30:00Z"),
        );
        expect(out.rejected_by).toBe(MGR);
        expect(out.rejected_at?.toISOString()).toBe("2026-09-04T11:30:00.000Z");
        // And NOT in the approval columns, which is the whole point of adding two.
        expect(out.approved_by).toBeNull();
        expect(out.approved_at).toBeNull();
      });
    });

    /** Four eyes applies to the refusal exactly as it does to the approval. */
    it("refuses a rejection by the claimant", async () => {
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        await expect(
          rejectClaim(tx, TENANT, claim.id, REP, new Date()),
        ).rejects.toBeInstanceOf(RejectionFourEyesViolationError);
      });
    });

    /**
     * Distinct classes, because a rejection reported as a failed approval sends the
     * reader looking for an approval nobody attempted.
     */
    it("tells a rejecter four-eyes violation apart from an approver one", async () => {
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        await expect(
          approveClaim(tx, TENANT, claim.id, REP, new Date()),
        ).rejects.toBeInstanceOf(FourEyesViolationError);
      });
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        let err: unknown;
        try {
          await rejectClaim(tx, TENANT, claim.id, REP, new Date());
        } catch (caught) {
          err = caught;
        }
        expect(err).toBeInstanceOf(RejectionFourEyesViolationError);
        expect(err).not.toBeInstanceOf(FourEyesViolationError);
        expect((err as Error).message).toMatch(/cannot be rejected by the rep who submitted it/);
      });
    });

    /**
     * `expense_claim_rejected_fields` and `expense_claim_approved_fields` are over
     * disjoint state sets, so at most one timestamp is ever required — asserted against
     * the live constraints rather than reasoned about, since a contradiction between the
     * two would show up as a row nothing can write.
     */
    it("leaves the approval pairing intact, and cannot contradict it", async () => {
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        const rejected = await rejectClaim(tx, TENANT, claim.id, MGR, new Date());
        expect(rejected.rejected_at).not.toBeNull();
        expect(rejected.approved_at).toBeNull();

        // A rejected claim carrying an approval timestamp is refused by 0006's half.
        await expect(
          tx.query("UPDATE crm.expense_claim SET approved_at = now() WHERE id = $1", [claim.id]),
        ).rejects.toThrow(/expense_claim_approved_fields/);
      });
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        // …and a submitted one carrying a rejection timestamp by 0030's.
        await expect(
          tx.query("UPDATE crm.expense_claim SET rejected_at = now() WHERE id = $1", [claim.id]),
        ).rejects.toThrow(/expense_claim_rejected_fields/);
      });
    });

    it("keeps the snapshot, which the snapshot CHECK requires outside draft", async () => {
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        expect(
          (await rejectClaim(tx, TENANT, claim.id, MGR, new Date())).erp_ledger_account_code,
        ).toBe("6200");
      });
    });

    it("cannot reject an approved claim — the posting is already handed over", async () => {
      const id = await approved();
      await inTenant(async (tx) => {
        await expect(rejectClaim(tx, TENANT, id, MGR, new Date())).rejects.toBeInstanceOf(
          InvalidExpenseClaimTransitionError,
        );
      });
    });

    it("is terminal", async () => {
      await inTenant(async (tx) => {
        const claim = await submitted(tx);
        await rejectClaim(tx, TENANT, claim.id, MGR, new Date());
        await expect(approveClaim(tx, TENANT, claim.id, MGR, new Date())).rejects.toBeInstanceOf(
          InvalidExpenseClaimTransitionError,
        );
      });
    });
  });

  describe("posting to the ERP", () => {
    it("appends exactly one outbox row, in the same transaction as the state change", async () => {
      const id = await approved();
      const result = await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      expect(result.enqueued).toBe(true);
      expect(result.claim.state).toBe("posted");

      await inTenant(async (tx) => {
        const { rows } = await tx.query<{
          entity: string;
          operation: string;
          target_record_id: string;
          source_table: string;
          source_id: string;
          payload: Record<string, unknown>;
        }>(
          `SELECT entity, operation, target_record_id, source_table, source_id, payload
             FROM crm.outbox WHERE tenant_id = $1 AND source_id = $2`,
          [TENANT, id],
        );
        expect(rows.length).toBe(1);
        expect(rows[0]).toMatchObject({
          entity: "Expense",
          operation: "create",
          target_record_id: expenseRecordId(id),
          source_table: "crm.expense_claim",
          source_id: id,
        });
        expect(rows[0]!.payload).toMatchObject({
          employee_id: "emp-expst-1",
          category: "other",
          // A number since the `erpDecimal` change: the ERP's `Expense.amount` is a
          // `decimal` and its validator stores what it is sent uncoerced, so a string sat
          // in a numeric field. Asserted here too, and not only in `posting.test.ts`,
          // because this is the row that is really in `crm.outbox` — the JSONB the relay
          // will actually send.
          amount: 1234.5,
          currency: "GBP",
          incurred_on: "2026-09-01",
          // The ERP lifecycle's initial state; `approved` is reached by person-approved
          // transitions (docs/ADR-0003).
          state: "draft",
        });
      });
    });

    it("carries the snapshotted account and cost centre in the description", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        const { rows } = await tx.query<{ payload: { description: string } }>(
          "SELECT payload FROM crm.outbox WHERE tenant_id = $1 AND source_id = $2",
          [TENANT, id],
        );
        expect(rows[0]!.payload.description).toContain("S&M account 6200");
        expect(rows[0]!.payload.description).toContain("cost centre CC-SM");
        expect(rows[0]!.payload.description).toContain("category congress");
      });
    });

    it("writes the ERP id it minted, and leaves the journal entry id null", async () => {
      const id = await approved();
      const { claim } = await inTenant((tx) => postClaim(tx, TENANT, id, new Date("2026-09-04T09:00:00Z")));
      expect(claim.erp_expense_id).toBe(expenseRecordId(id));
      // Null because no JournalEntry is posted: there is no LedgerAccount record id to
      // debit and no credit account named anywhere. See the header of posting.ts.
      expect(claim.erp_journal_entry_id).toBeNull();
      expect(claim.posted_at?.toISOString()).toBe("2026-09-04T09:00:00.000Z");
    });

    it("REFUSES when the rep has no erp_employee_id", async () => {
      const id = await approved(ORPHAN);
      await inTenant(async (tx) => {
        const err = await postClaim(tx, TENANT, id, new Date()).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RepNotMappedToEmployeeError);
      });
      await inTenant(async (tx) => {
        expect((await requireClaim(tx, TENANT, id)).state).toBe("approved");
        expect(await claimPostingStatus(tx, TENANT, id)).toEqual([]);
      });
    });

    it("cannot post an unapproved claim", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        const claim = await draft(tx);
        await submitClaim(tx, TENANT, claim.id, new Date());
        await expect(postClaim(tx, TENANT, claim.id, new Date())).rejects.toBeInstanceOf(
          InvalidExpenseClaimTransitionError,
        );
      });
    });

    it("cannot post twice", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        await expect(postClaim(tx, TENANT, id, new Date())).rejects.toBeInstanceOf(
          InvalidExpenseClaimTransitionError,
        );
      });
    });

    it("collapses a re-enqueue of the same write instead of making a second ERP record", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        const claim = await requireClaim(tx, TENANT, id);
        expect(await enqueueExpenseCreate(tx, TENANT, claim, "emp-expst-1")).toBe(false);
        const { rows } = await tx.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM crm.outbox WHERE tenant_id = $1 AND source_id = $2",
          [TENANT, id],
        );
        expect(rows[0]!.n).toBe("1");
      });
    });

    /**
     * The same collapse, onto a row the ERP has permanently refused.
     *
     * `enqueueOutbox` answers `enqueued: false` for both, and for one of them that is the
     * whole point of the idempotency key while for the other it is the loss of the write.
     * Killed through the relay's own `claimBatch` + `markDead` so the row is genuinely
     * dead — state, `dead_at`, `dead_reason` and the `crm.outbox_dead_letter` episode the
     * trigger writes — rather than by setting a column.
     */
    it("refuses the re-enqueue when the row it would collapse onto is dead", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        const [row] = await claimBatch(tx, TENANT, "worker-a", 10, DISPATCH_CLOCK);
        expect(
          await markDead(tx, row!.id, DISPATCH_CLOCK, "403 forbidden for the service user"),
        ).toBe(true);
      });

      await inTenant(async (tx) => {
        const claim = await requireClaim(tx, TENANT, id);
        const err = await enqueueExpenseCreate(tx, TENANT, claim, "emp-expst-1").catch(
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ErpWriteDeadLetteredError);
        const dead = err as ErpWriteDeadLetteredError;
        expect(dead.claimId).toBe(id);
        expect(dead.entity).toBe("Expense");
        expect(dead.operation).toBe("create");
        // The reason is what somebody acts on, so it travels with the refusal.
        expect(dead.deadReason).toBe("403 forbidden for the service user");
        expect(dead.reviveCount).toBe(0);
        expect(dead.message).toContain(dead.outboxId);
      });
    });

    it("leaves the claim and the queue untouched when it refuses", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        const [row] = await claimBatch(tx, TENANT, "worker-a", 10, DISPATCH_CLOCK);
        await markDead(tx, row!.id, DISPATCH_CLOCK, "unbalanced_journal_entry");
      });
      // Put the claim back the way an operator repairing it by hand would — the only
      // reachable way a second posting attempt happens at all, since `postClaim` enqueues
      // and transitions in one transaction and `posted -> approved` is not a transition.
      // Since 0044 that is not a transition in the DATABASE either, so the repair goes
      // through the escape hatch that migration names. See `repairByHand`.
      await repairByHand(
        `UPDATE crm.expense_claim SET state = 'approved', posted_at = NULL, erp_expense_id = NULL
          WHERE tenant_id = $1 AND id = $2`,
        [TENANT, id],
      );

      await inTenant(async (tx) => {
        await expect(postClaim(tx, TENANT, id, new Date())).rejects.toBeInstanceOf(
          ErpWriteDeadLetteredError,
        );
      });

      const claim = await inTenant((tx) => getClaim(tx, TENANT, id));
      expect(claim?.state).toBe("approved");
      expect(claim?.erp_expense_id).toBeNull();
      await inTenant(async (tx) => {
        const statuses = await claimPostingStatus(tx, TENANT, id);
        expect(statuses).toHaveLength(1);
        expect(statuses[0]?.state).toBe("dead");
      });
    });

    it("attributes the outbox row to the rep, so a dead letter reaches them (0022)", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        const { rows } = await tx.query<{ rep: string | null }>(
          `SELECT crm.outbox_recipient(source_table, source_id) AS rep
             FROM crm.outbox WHERE tenant_id = $1 AND source_id = $2`,
          [TENANT, id],
        );
        expect(rows[0]!.rep).toBe(REP);
      });
    });
  });

  describe("reimbursing", () => {
    it("enqueues the reimburse transition against the id the create minted", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await approvedInErp(id);
      const out = await inTenant((tx) => reimburseClaim(tx, TENANT, id));
      expect(out.enqueued).toBe(true);
      expect(out.claim.state).toBe("reimbursed");

      await inTenant(async (tx) => {
        const statuses = await claimPostingStatus(tx, TENANT, id);
        expect(statuses.map((s) => s.operation)).toEqual(["create", "transition:reimburse"]);
        expect(statuses.every((s) => s.entity === "Expense")).toBe(true);
      });
    });

    it("is a SEPARATE outbox row from the create, not a sibling enqueued with it", async () => {
      // An invalid transition answers 409, which the relay's classifier reads as
      // already_delivered — so a transition delivered before its create would be
      // recorded as a success that never happened. One row per CRM state change is what
      // keeps that impossible.
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await approvedInErp(id);
      await inTenant(async (tx) => {
        expect((await claimPostingStatus(tx, TENANT, id)).length).toBe(1);
      });
      await inTenant((tx) => reimburseClaim(tx, TENANT, id));
      await inTenant(async (tx) => {
        expect((await claimPostingStatus(tx, TENANT, id)).length).toBe(2);
      });
    });

    it("refuses a posted claim a person in the ERP has not approved yet, and queues nothing", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        const err = await reimburseClaim(tx, TENANT, id).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ErpApprovalPendingError);
        expect((err as Error).message).toContain(`/v1/expenses/${id}/erp`);
      });
      expect((await inTenant((tx) => getClaim(tx, TENANT, id)))?.state).toBe("posted");
      await inTenant(async (tx) => {
        expect((await claimPostingStatus(tx, TENANT, id)).map((s) => s.operation)).toEqual(["create"]);
      });
    });

    it("is refused by the database too, so a repair cannot skip the ERP approval (0078)", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      const message = await inTenant((tx) =>
        tx
          .query("UPDATE crm.expense_claim SET state = 'reimbursed' WHERE tenant_id = $1 AND id = $2", [TENANT, id])
          .then(() => null)
          .catch((e: unknown) => (e as Error).message),
      );
      expect(message).toContain("erp_approved_at");
    });

    it("cannot reimburse a claim that was never posted", async () => {
      const id = await approved();
      await inTenant(async (tx) => {
        await expect(reimburseClaim(tx, TENANT, id)).rejects.toBeInstanceOf(
          InvalidExpenseClaimTransitionError,
        );
      });
    });

    /**
     * 0044 makes this row unreachable by transition — `-> posted` requires `erp_expense_id`,
     * because nothing else on this table asks for it — so `MissingErpExpenseIdError` is now
     * defence in depth against a repair rather than a guard on an ordinary path. It stays for
     * the reason `summariseAttemptHistory().impossibleRevivals` stayed after 0038: the row
     * cannot arrive by itself any more and it is still reachable by hand, which is precisely
     * the row an operator should be told about rather than shown as fact. Built through the
     * hatch, which is the only way it can now arrive.
     */
    it("refuses a posted claim carrying no ERP id rather than re-minting one", async () => {
      const id = await approved();
      await repairByHand(
        `UPDATE crm.expense_claim SET state = 'posted', posted_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [TENANT, id],
      );
      await inTenant(async (tx) => {
        await expect(reimburseClaim(tx, TENANT, id)).rejects.toBeInstanceOf(
          MissingErpExpenseIdError,
        );
      });
    });

    /**
     * The sharper half of the same rule.
     *
     * Nothing sweeps reimbursements — there is no `expense_reimburse` job — so a claim
     * marked `reimbursed` against a dead transition would be terminal in the CRM with the
     * ERP's `Expense` left in `approved` forever and no pass that would ever look again.
     */
    it("refuses to mark a claim reimbursed when its reimburse transition is dead", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await approvedInErp(id);
      await inTenant((tx) => reimburseClaim(tx, TENANT, id));
      // Kill the transition row, not the create.
      await inTenant(async (tx) => {
        const claimed = await claimBatch(tx, TENANT, "worker-a", 10, DISPATCH_CLOCK);
        const transition = claimed.find((r) => r.operation === "transition:reimburse");
        expect(transition).toBeDefined();
        expect(await markDead(tx, transition!.id, DISPATCH_CLOCK, "invalid_transition")).toBe(true);
      });
      // An operator repair again: `reimbursed` is terminal, so nothing else re-attempts it —
      // and since 0044 the database says so too, which is what makes the hatch necessary here.
      await repairByHand(
        "UPDATE crm.expense_claim SET state = 'posted' WHERE tenant_id = $1 AND id = $2",
        [TENANT, id],
      );

      await inTenant(async (tx) => {
        const err = await reimburseClaim(tx, TENANT, id).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ErpWriteDeadLetteredError);
        expect((err as ErpWriteDeadLetteredError).operation).toBe("transition:reimburse");
      });
      expect((await inTenant((tx) => getClaim(tx, TENANT, id)))?.state).toBe("posted");
    });

    it("is terminal", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await approvedInErp(id);
      await inTenant((tx) => reimburseClaim(tx, TENANT, id));
      await inTenant(async (tx) => {
        await expect(reimburseClaim(tx, TENANT, id)).rejects.toBeInstanceOf(
          InvalidExpenseClaimTransitionError,
        );
      });
    });
  });

  describe("what is waiting to be posted", () => {
    it("lists approved claims with no journal entry, oldest spend first", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        for (const day of ["2026-09-10", "2026-09-01"]) {
          const claim = await createClaim(tx, TENANT, {
            repProfileId: REP,
            crmCategory: "congress",
            amount: "10.00",
            currency: "GBP",
            incurredOn: day,
          });
          await submitClaim(tx, TENANT, claim.id, new Date());
          await approveClaim(tx, TENANT, claim.id, MGR, new Date());
        }
        const waiting = await unpostedApprovedClaims(tx, TENANT);
        expect(waiting.map((c) => c.incurred_on)).toEqual(["2026-09-01", "2026-09-10"]);
      });
    });

    it("drops a claim once it is posted", async () => {
      const id = await approved();
      await inTenant(async (tx) => {
        expect((await unpostedApprovedClaims(tx, TENANT)).length).toBe(1);
      });
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        expect(await unpostedApprovedClaims(tx, TENANT)).toEqual([]);
      });
    });

    it("ignores draft and submitted claims", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        await draft(tx);
        const submitted = await draft(tx);
        await submitClaim(tx, TENANT, submitted.id, new Date());
        expect(await unpostedApprovedClaims(tx, TENANT)).toEqual([]);
      });
    });
  });

  describe("telling the UI the truth about the ERP", () => {
    it("reports nothing for a claim that has not been posted", async () => {
      await inTenant(async (tx) => {
        await map(tx);
        const claim = await draft(tx);
        expect(await claimPostingStatus(tx, TENANT, claim.id)).toEqual([]);
      });
    });

    it("reports a pending write as pending, with no delivery time", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        const [status] = await claimPostingStatus(tx, TENANT, id);
        expect(status).toMatchObject({ state: "pending", attempts: 0, delivered_at: null });
      });
    });

    it("surfaces a dead letter's reason, the one case the two sides will never agree", async () => {
      const id = await approved();
      await inTenant((tx) => postClaim(tx, TENANT, id, new Date()));
      await inTenant(async (tx) => {
        await tx.query(
          `UPDATE crm.outbox SET state = 'dead', dead_at = now(),
                                 dead_reason = 'forbidden: the service credential lacks the required role'
            WHERE tenant_id = $1 AND source_id = $2`,
          [TENANT, id],
        );
      });
      await inTenant(async (tx) => {
        const [status] = await claimPostingStatus(tx, TENANT, id);
        expect(status?.state).toBe("dead");
        expect(status?.dead_reason).toContain("service credential");
        // The claim still reads `posted`: the CRM decided, the ERP refused, and the gap
        // is the thing to show rather than hide.
        expect((await requireClaim(tx, TENANT, id)).state).toBe("posted");
      });
    });
  });
});
