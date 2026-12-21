import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  TENANT_EXPENSE_BENEFICIARY as TENANT,
  appPool,
  registerFixtureTenant,
  wipeConfigChanges,
  withFixtureAttribution,
} from "@crm/db/testing";

import { claimableCategories, upsertAccountMapping } from "./accounts.js";
import { ExpenseAccountOutsideTerritoryError, InvalidBeneficiaryError, InvalidDateError } from "./errors.js";
import { hcpSpendReport, listTeamClaims } from "./reports.js";
import { approveClaim, createClaim, submitClaim, type CreateClaimInput } from "./store.js";

/**
 * 0079 — who a claim's spend was for, and the report that sums it per healthcare professional.
 *
 * Against a real Postgres: the territory rule is a trigger reading `crm.rep_can_see_account`, the
 * pairing rules are CHECKs, and the report is a query. A claim is stopped at `approved` by the
 * ordinary path, which is the first state the report counts.
 */
describe("who a claim's spend was for", () => {
  let pool: Pool;
  let client: PoolClient;

  const REP = "e7910000-0000-4000-8000-000000000001";
  const MGR = "e7910000-0000-4000-8000-000000000002";
  const OTHER_REP = "e7910000-0000-4000-8000-000000000004";
  const TERRITORY = "e7910000-0000-4000-8000-000000000003";
  const OTHER_TERRITORY = "e7910000-0000-4000-8000-000000000005";
  const ACCOUNT = "acct_bnf_clinic";
  const OTHER_ACCOUNT = "acct_bnf_elsewhere";
  const NOW = new Date("2026-12-16T10:00:00Z");

  const inTenant = <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> => withTenantContext(client, TENANT, fn);

  beforeAll(async () => {
    pool = appPool();
    client = await pool.connect();
    await registerFixtureTenant(client, TENANT, "expense — beneficiary");
    await inTenant(async (tx) => {
      for (const [id, subject, employee, name] of [
        [REP, "bnf-rep", "E-BNF-1", "Beneficiary Rep"],
        [MGR, "bnf-mgr", "E-BNF-2", "Beneficiary Manager"],
        [OTHER_REP, "bnf-other", "E-BNF-3", "Elsewhere Rep"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name, erp_employee_id)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [id, TENANT, subject, employee, name, `emp-${employee}`],
        );
      }
      for (const [id, code] of [
        [TERRITORY, "BNF"],
        [OTHER_TERRITORY, "BNF-X"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1,$2,$3,$3) ON CONFLICT DO NOTHING`,
          [id, TENANT, code],
        );
      }
      for (const [territory, rep, role] of [
        [TERRITORY, REP, "primary"],
        [TERRITORY, MGR, "manager"],
        [OTHER_TERRITORY, OTHER_REP, "primary"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
           VALUES ($1,$2,$3,$4,'2026-01-01') ON CONFLICT DO NOTHING`,
          [TENANT, territory, rep, role],
        );
      }
      for (const [account, territory, name] of [
        [ACCOUNT, TERRITORY, "Clinic Al Noor"],
        [OTHER_ACCOUNT, OTHER_TERRITORY, "Someone Else's Hospital"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
           VALUES ($1,$2,$3,'2026-01-01') ON CONFLICT DO NOTHING`,
          [TENANT, account, territory],
        );
        await tx.query(
          `INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name) VALUES ($1,$2,$3)
           ON CONFLICT DO NOTHING`,
          [TENANT, account, name],
        );
      }
    });
  });

  const clear = async (): Promise<void> => {
    await inTenant(async (tx) => {
      await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.expense_account_map WHERE tenant_id = $1", [TENANT]);
      await wipeConfigChanges(tx, TENANT);
    });
  };
  beforeEach(clear);

  afterAll(async () => {
    await clear();
    await inTenant(async (tx) => {
      await tx.query("DELETE FROM crm.account_assignment WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.account_snapshot WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.territory_assignment WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [TENANT]);
      await wipeConfigChanges(tx, TENANT);
      await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1", [TENANT]);
    });
    client?.release();
    await pool?.end();
  });

  const base: CreateClaimInput = {
    repProfileId: REP,
    crmCategory: "hcp_meal",
    amount: "120.50",
    currency: "AED",
    incurredOn: "2026-11-10",
  };
  const create = (extra: Partial<CreateClaimInput>) => inTenant((tx) => createClaim(tx, TENANT, { ...base, ...extra }));

  /** Created, submitted and approved by the ordinary path: the first state the report counts. */
  const approved = async (extra: Partial<CreateClaimInput>): Promise<string> =>
    inTenant(async (tx) => {
      await withFixtureAttribution(tx, TENANT, (t) =>
        upsertAccountMapping(t, TENANT, { crmCategory: extra.crmCategory ?? base.crmCategory, erpLedgerAccountCode: "6220" }),
      ).catch(() => undefined);
      const c = await createClaim(tx, TENANT, { ...base, ...extra });
      await submitClaim(tx, TENANT, c.id, NOW);
      await approveClaim(tx, TENANT, c.id, MGR, NOW);
      return c.id;
    });

  describe("naming the professional", () => {
    it("stores the account, the contact and the name together", async () => {
      const claim = await create({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_hana", hcpName: "Dr. Hana Saleh" });
      expect(claim).toMatchObject({
        erp_account_id: ACCOUNT,
        erp_contact_id: "contact_dr_hana",
        hcp_name: "Dr. Hana Saleh",
      });
    });

    it("lets a claim name an account and no professional, or nobody at all", async () => {
      await expect(create({ erpAccountId: ACCOUNT })).resolves.toMatchObject({ erp_contact_id: null });
      await expect(create({})).resolves.toMatchObject({ erp_account_id: null, hcp_name: null });
    });

    it("refuses a contact without a name, a name without a contact, and a contact without an account", async () => {
      await expect(create({ erpAccountId: ACCOUNT, erpContactId: "contact_x" })).rejects.toBeInstanceOf(
        InvalidBeneficiaryError,
      );
      await expect(create({ erpAccountId: ACCOUNT, hcpName: "Dr. Nobody" })).rejects.toBeInstanceOf(
        InvalidBeneficiaryError,
      );
      await expect(create({ erpContactId: "contact_x", hcpName: "Dr. Nobody" })).rejects.toBeInstanceOf(
        InvalidBeneficiaryError,
      );
      await expect(
        create({ erpAccountId: ACCOUNT, erpContactId: "contact_x", hcpName: " Dr. Padded " }),
      ).rejects.toBeInstanceOf(InvalidBeneficiaryError);
    });

    it("refuses an account outside the rep's territory on the day of the spend", async () => {
      const err = await create({ erpAccountId: OTHER_ACCOUNT }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExpenseAccountOutsideTerritoryError);
    });

    /** The database's half of each rule, with the store's checks stepped past. */
    it("is the database's rule, not only the store's", async () => {
      const raw = (cols: string, vals: string) =>
        inTenant((tx) =>
          tx.query(
            `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on${cols})
             VALUES ($1, $2, 'hcp_meal', 1.00, 'AED', '2026-11-10'${vals})`,
            [TENANT, REP],
          ),
        )
          .then(() => null)
          .catch((e: unknown) => (e as Error).message);
      expect(await raw(", erp_account_id", `, '${OTHER_ACCOUNT}'`)).toContain("expense-claim-account");
      expect(await raw(", erp_account_id, erp_contact_id", `, '${ACCOUNT}', 'contact_y'`)).toContain(
        "expense_claim_hcp_is_named",
      );
      expect(await raw(", erp_contact_id, hcp_name", ", 'contact_y', 'Dr. Y'")).toContain(
        "expense_claim_hcp_at_an_account",
      );
      expect(await raw(", erp_account_id, erp_contact_id, hcp_name", `, '${ACCOUNT}', 'contact_y', 'Dr. Y '`)).toContain(
        "expense_claim_hcp_name_shape",
      );
    });

    it("freezes who the spend was for once the claim leaves draft", async () => {
      const id = await approved({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_hana", hcpName: "Dr. Hana Saleh" });
      for (const [col, value] of [
        ["hcp_name", "Dr. Someone Else"],
        ["erp_contact_id", "contact_other"],
        ["erp_account_id", OTHER_ACCOUNT],
      ] as const) {
        const message = await inTenant((tx) =>
          tx.query(`UPDATE crm.expense_claim SET ${col} = $3 WHERE tenant_id = $1 AND id = $2`, [TENANT, id, value]),
        )
          .then(() => null)
          .catch((e: unknown) => (e as Error).message);
        expect(message, col).toContain("expense-claim-substance");
      }
    });
  });

  describe("the spend report", () => {
    it("sums decided spend per professional and per currency, and lists unattributed spend apart", async () => {
      await approved({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_hana", hcpName: "Dr. Hana Saleh", amount: "120.50" });
      await approved({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_hana", hcpName: "Dr Hana Saleh", amount: "79.50", incurredOn: "2026-11-20" });
      await approved({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_hana", hcpName: "Dr. Hana Saleh", amount: "10.00", currency: "USD" });
      await approved({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_omar", hcpName: "Dr. Omar Aziz", amount: "15.00" });
      await approved({ amount: "33.00", crmCategory: "travel" });
      // A draft names a professional too, and is not spend anyone decided: it is not counted.
      await create({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_omar", hcpName: "Dr. Omar Aziz", amount: "999.00" });
      // Outside the period.
      await approved({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_omar", hcpName: "Dr. Omar Aziz", amount: "5.00", incurredOn: "2026-09-30" });

      const report = await inTenant((tx) => hcpSpendReport(tx, TENANT, { from: "2026-11-01", to: "2026-11-30" }));
      expect(report.states).toEqual(["approved", "posted", "reimbursed"]);
      expect(report.data.map((r) => [r.erp_contact_id, r.currency, r.total, r.claims])).toEqual([
        ["contact_dr_hana", "AED", "200.00", 2],
        ["contact_dr_omar", "AED", "15.00", 1],
        ["contact_dr_hana", "USD", "10.00", 1],
      ]);
      const hana = report.data[0]!;
      expect(hana.hcp_name).toBe("Dr Hana Saleh");
      expect(hana.names).toEqual(["Dr Hana Saleh", "Dr. Hana Saleh"]);
      expect(hana.accounts).toEqual([{ erp_account_id: ACCOUNT, name: "Clinic Al Noor" }]);
      expect(hana.reimbursed_total).toBe("0.00");
      expect([hana.first_incurred_on, hana.last_incurred_on]).toEqual(["2026-11-10", "2026-11-20"]);
      expect(report.unattributed).toEqual([{ currency: "AED", claims: 1, total: "33.00" }]);
    });

    it("refuses a malformed, backwards or over-long period", async () => {
      for (const period of [
        { from: "2026-13-01", to: "2026-12-01" },
        { from: "2026-12-01", to: "2026-11-01" },
        { from: "2025-01-01", to: "2026-12-31" },
      ]) {
        await expect(inTenant((tx) => hcpSpendReport(tx, TENANT, period))).rejects.toBeInstanceOf(InvalidDateError);
      }
    });
  });

  describe("a manager's queue", () => {
    it("lists the team's claims with the rep's name, filtered by state, and nobody else's", async () => {
      const mine = await approved({ amount: "40.00", crmCategory: "travel" });
      await create({ amount: "41.00" });
      await inTenant((tx) =>
        createClaim(tx, TENANT, { ...base, repProfileId: OTHER_REP, amount: "42.00" }),
      );

      const all = await inTenant((tx) => listTeamClaims(tx, TENANT, MGR));
      expect(all.map((c) => c.amount).sort()).toEqual(["40.00", "41.00"]);
      expect(all.every((c) => c.rep_display_name === "Beneficiary Rep")).toBe(true);

      const queue = await inTenant((tx) => listTeamClaims(tx, TENANT, MGR, { states: ["approved"] }));
      expect(queue.map((c) => c.id)).toEqual([mine]);

      // A rep with no team sees nothing, not everything.
      expect(await inTenant((tx) => listTeamClaims(tx, TENANT, REP))).toEqual([]);
    });
  });

  /**
   * 0151 (docs/ADR-0016): once the contact mirror has synced, a named contact must be one the ERP
   * published, at the account the claim names. Before it has, nothing is refused — the mirror's
   * absence is the deployment's, not the rep's.
   */
  describe("the contact mirror", () => {
    const mirror = (synced: boolean, contacts: ReadonlyArray<readonly [string, string]>) =>
      inTenant(async (tx) => {
        await tx.query("DELETE FROM crm.contact_snapshot WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.snapshot_freshness WHERE tenant_id = $1 AND snapshot = 'contact'", [TENANT]);
        for (const [contact, account] of contacts) {
          await tx.query(
            "INSERT INTO crm.contact_snapshot (tenant_id, erp_contact_id, erp_account_id) VALUES ($1, $2, $3)",
            [TENANT, contact, account],
          );
        }
        if (synced) {
          await tx.query(
            `INSERT INTO crm.snapshot_freshness (tenant_id, snapshot, last_refresh_at, last_success_at, rows_synced)
             VALUES ($1, 'contact', $2, $2, $3)`,
            [TENANT, NOW, contacts.length],
          );
        }
      });
    afterAll(() => mirror(false, []));

    it("accepts any contact while the mirror has never synced", async () => {
      await mirror(false, []);
      await expect(create({ erpAccountId: ACCOUNT, erpContactId: "contact_unseen", hcpName: "Dr. Unseen" })).resolves.toMatchObject({
        erp_contact_id: "contact_unseen",
      });
    });

    it("accepts a contact the ERP published at the claim's account", async () => {
      await mirror(true, [["contact_dr_hana", ACCOUNT]]);
      await expect(create({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_hana", hcpName: "Dr. Hana Saleh" })).resolves.toMatchObject({
        erp_contact_id: "contact_dr_hana",
      });
    });

    it("refuses a contact the ERP has not published, naming the id", async () => {
      await mirror(true, [["contact_dr_hana", ACCOUNT]]);
      const err = await create({ erpAccountId: ACCOUNT, erpContactId: "contact_typo", hcpName: "Dr. Typo" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidBeneficiaryError);
      expect((err as Error).message).toContain("contact_typo");
    });

    it("refuses a contact who is at another account", async () => {
      await mirror(true, [["contact_dr_far", OTHER_ACCOUNT]]);
      const err = await create({ erpAccountId: ACCOUNT, erpContactId: "contact_dr_far", hcpName: "Dr. Far" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidBeneficiaryError);
      expect((err as Error).message).toContain(OTHER_ACCOUNT);
    });
  });

  describe("the categories a rep can claim", () => {
    it("lists the active mappings", async () => {
      await inTenant((tx) =>
        withFixtureAttribution(tx, TENANT, async (t) => {
          await upsertAccountMapping(t, TENANT, { crmCategory: "congress", erpLedgerAccountCode: "6230" });
          await upsertAccountMapping(t, TENANT, { crmCategory: "travel", erpLedgerAccountCode: "6210" });
        }),
      );
      expect(await inTenant((tx) => claimableCategories(tx, TENANT))).toEqual(["congress", "travel"]);
    });
  });
});
