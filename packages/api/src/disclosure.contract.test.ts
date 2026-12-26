import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import {
  appPool,
  testPool,
  fixtureApprovers,
  registerFixtureTenant,
  withFixtureAttribution,
  TENANT_DISCLOSURE as TENANT,
  TENANT_DISCLOSURE_OTHER as OTHER,
} from "@crm/db/testing";

import {
  disclosureYearStatus,
  remindDisclosureDeadline,
  type DisclosureDeadlineResult,
  type DisclosureYearResult,
} from "./handlers/disclosure-deadline.js";
import { readSheetCells } from "./handlers/xlsx-testing.js";
import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * The transfers-of-value disclosure through the real API, as `crm_app`, against a real Postgres —
 * docs/ADR-0021. Every figure is worked out by hand beside the assertion.
 */
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";
const WHY = "compliance preparing the disclosure in the suite";

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(sub: string): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, sub });
  const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

const PREPARER = "fixture-four-eyes-compliance-proposer";
const APPROVER = "fixture-four-eyes-compliance-approver";
const REP = "idp|tov-rep";

const ACCOUNT = "acct_tov";
const HANA = "ct_tov_hana";
const OMAR = "ct_tov_omar";
const LAILA = "ct_tov_laila";

const OWN_TABLES = [
  "tov_disclosure_event", "tov_disclosure", "tov_consent", "tov_recipient", "tov_expense_treatment", "tov_line_classification",
  "marketing_request", "marketing_fx_rate", "expense_claim", "sample_transaction", "sample_lot",
  "contact_snapshot", "account_snapshot",
];
const SILENCED = [
  "tov_country_deadline",
  "tov_disclosure_event", "tov_disclosure", "tov_consent", "tov_recipient", "tov_expense_treatment", "tov_line_classification",
  "marketing_request", "marketing_fx_rate", "expense_claim", "sample_transaction", "sample_lot", "config_change",
];

describe("the transfers-of-value disclosure, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  const ids: Record<string, string> = {};

  const call = async (
    method: string,
    path: string,
    opts: { body?: unknown; sub?: string; tenant?: string } = {},
  ): Promise<{ status: number; body: any; text: string; headers: Headers }> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token(opts.sub ?? PREPARER)}`,
      "x-tenant-id": opts.tenant ?? TENANT,
    };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body, text, headers: res.headers };
  };

  const sql = <T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> =>
    withTenantContext(fx, TENANT, async (tx) => (await tx.query<T>(text, params)).rows);

  /** One pass of the nightly reminder, as the scheduler runs it, on the date given. */
  const remind = (on: string, tenant = TENANT): Promise<DisclosureDeadlineResult> =>
    withTenantContext(fx, tenant, (tx) => remindDisclosureDeadline(tx, tenant, on));

  /** One year's part of a pass. */
  const yearOf = (r: DisclosureDeadlineResult, year: number): DisclosureYearResult => {
    const y = r.years.find((x) => x.year === year);
    if (y === undefined) throw new Error(`the pass of ${r.on} did not look at ${String(year)}: ${r.years.map((x) => x.year).join(",")}`);
    return y;
  };

  /** Everyone a reminder is for on `on`: the compliance officers and the administrators. */
  const reminded = async (on: string): Promise<string[]> =>
    (
      await sql<{ id: string }>(
        `SELECT rep_profile_id::text AS id FROM crm.role_holders('compliance', $1::date)
         UNION SELECT rep_profile_id::text FROM crm.role_holders('administrator', $1::date) ORDER BY 1`,
        [on],
      )
    ).map((r) => r.id);

  const cleanup = async (): Promise<void> => {
    for (const t of [TENANT, OTHER]) {
      await withTenantContext(fx, t, async (tx) => {
        for (const table of SILENCED) await tx.query(`ALTER TABLE crm.${table} DISABLE TRIGGER USER`);
        for (const table of OWN_TABLES) await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [t]);
        await tx.query(
          `DELETE FROM crm.config_change WHERE tenant_id = $1
              AND table_name IN ('tov_recipient', 'tov_expense_treatment', 'tov_line_classification', 'marketing_fx_rate')`,
          [t],
        );
        // The per-country deadlines and notice languages this suite sets (docs/ADR-0027).
        await tx.query("DELETE FROM crm.tov_country_deadline WHERE tenant_id = $1", [t]);
        // The settled-year markers the reminder keeps (docs/ADR-0029): a cache, cleared with its data.
        await tx.query("DELETE FROM crm.tov_year_settled WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.tov_late_told WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.rep_language WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.config_change WHERE tenant_id = $1 AND table_name IN ('tov_country_deadline', 'company_language')", [t]);
        // The deadline reminders this suite raises (docs/ADR-0024), so a rerun starts unreminded.
        await tx.query(
          `DELETE FROM crm.notification_delivery WHERE tenant_id = $1 AND notification_id IN
             (SELECT id FROM crm.notification WHERE tenant_id = $1 AND dedup_key LIKE 'disclosure_deadline:%')`,
          [t],
        );
        await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1 AND dedup_key LIKE 'disclosure_deadline:%'", [t]);
        for (const table of SILENCED) await tx.query(`ALTER TABLE crm.${table} ENABLE TRIGGER USER`);
      });
    }
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — disclosure");
    await registerFixtureTenant(fx, OTHER, "api — disclosure, other");
    api = await startApi({
      pool: p,
      auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS },
      onError: (e) => console.error("disclosure.contract: internal error", e),
    });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();
    await withTenantContext(fx, TENANT, async (tx) => {
      const pair = await fixtureApprovers(tx, TENANT, "compliance");
      const rep = (
        await tx.query<{ id: string }>(
          `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
           VALUES ($1, $2, 'TOV-R1', 'Disclosure Rep', 'active')
           ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
          [TENANT, REP],
        )
      ).rows[0]!.id;
      ids["rep"] = rep;

      await tx.query(
        `INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name, legal_name, country)
         VALUES ($1, $2, 'City Hospital', 'City Hospital LLC', 'AE')`,
        [TENANT, ACCOUNT],
      );
      await tx.query(
        `INSERT INTO crm.contact_snapshot (tenant_id, erp_contact_id, erp_account_id, given_name, family_name, name_withheld)
         VALUES ($1, $2, $5, 'Hana', 'Saleh', false), ($1, $3, $5, 'Omar', 'Haddad', false), ($1, $4, $5, 'ليلى', 'منصور', false)`,
        [TENANT, HANA, OMAR, LAILA, ACCOUNT],
      );

      // Completed marketing requests, written with their filing rules off: filing and approval
      // are ADR-0015's subject, not this suite's.
      await tx.query("ALTER TABLE crm.marketing_request DISABLE TRIGGER USER");
      const req = async (
        contact: string,
        name: string,
        category: string,
        paidTo: string,
        cost: string,
        currency: string,
        on: string,
      ): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.marketing_request
               (tenant_id, rep_profile_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, request_type, planned_on,
                estimated_cost, currency, justification, tov_category, paid_to, hcp_country, required_steps, state,
                actual_cost, actual_currency, actual_on, actual_recorded_by, actual_recorded_at, manager_decided_by, manager_decided_at)
             VALUES ($1, $2, $3, $4, $5, 'item_tov', 'other', $6::date, $7, $8, 'a disclosure suite request', $9, $10, 'AE',
                     ARRAY['manager'], 'completed', $7, $8, $6::date, $2, now(), $11, now())
             RETURNING id`,
            [TENANT, rep, ACCOUNT, contact, name, on, cost, currency, category, paidTo, pair.approver],
          )
        ).rows[0]!.id;
      // Hana: registration 1000 (paid to the congress organiser) and a speaker fee 2000.
      ids["m1"] = await req(HANA, "Dr Hana Saleh", "event_registration", "third_party", "1000.00", "AED", "2026-03-10");
      ids["m2"] = await req(HANA, "Dr Hana Saleh", "fee_for_service", "hcp", "2000.00", "AED", "2026-05-01");
      // Omar: travel 500 USD, at 3.6725 = 1836.25 AED.
      ids["m3"] = await req(OMAR, "Dr Omar Haddad", "event_travel_accommodation", "third_party", "500.00", "USD", "2026-06-01");
      // A grant to the hospital, 5000.
      ids["m4"] = await req(LAILA, "Dr Laila Mansour", "donation_grant", "hco", "5000.00", "AED", "2026-07-01");
      // Filed as "other": compliance must classify it.
      ids["m5"] = await req(LAILA, "Dr Laila Mansour", "other", "third_party", "300.00", "AED", "2026-08-01");
      // Last year: not in this disclosure.
      ids["m6"] = await req(HANA, "Dr Hana Saleh", "event_registration", "third_party", "999.00", "AED", "2025-12-31");
      await tx.query("ALTER TABLE crm.marketing_request ENABLE TRIGGER USER");

      await tx.query("ALTER TABLE crm.expense_claim DISABLE TRIGGER USER");
      const claim = async (contact: string, name: string, category: string, amount: string, on: string): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on,
                                            erp_ledger_account_code, state, submitted_at, approved_at, approved_by,
                                            erp_account_id, erp_contact_id, hcp_name)
             VALUES ($1, $2, $3, $4, 'AED', $5::date, '6000', 'approved', now(), now(), $9, $6, $7, $8) RETURNING id`,
            [TENANT, rep, category, amount, on, ACCOUNT, contact, name, pair.approver],
          )
        ).rows[0]!.id;
      ids["e1"] = await claim(OMAR, "Dr Omar Haddad", "tov_meals", "120.00", "2026-06-02");
      ids["e2"] = await claim(HANA, "Dr Hana Saleh", "tov_congress_travel", "400.00", "2026-03-11");
      await tx.query("ALTER TABLE crm.expense_claim ENABLE TRIGGER USER");
    });
    // The USD rate, as Marketing settings keep it.
    await withTenantContext(fx, TENANT, (tx) =>
      withFixtureAttribution(tx, TENANT, (t) =>
        t.query(
          "INSERT INTO crm.marketing_fx_rate (tenant_id, from_currency, to_currency, valid_from, rate) VALUES ($1, 'USD', 'AED', '2026-01-01', 3.6725)",
          [TENANT],
        ),
      ),
    );
  });

  afterAll(async () => {
    await cleanup();
    await api.close();
    fx.release();
    await p.end();
  });

  const q = "year=2026&country=AE&currency=AED";

  it("is for compliance and administrators only", async () => {
    expect((await call("GET", `/v1/disclosure/preview?${q}`, { sub: REP })).status).toBe(403);
    expect((await call("POST", "/v1/disclosure/exports", { sub: REP, body: { year: 2026, country: "AE", currency: "AED" } })).status).toBe(403);
    expect((await call("GET", `/v1/disclosure/preview?${q}`, { sub: APPROVER })).status).toBe(200);
  });

  it("names every line it cannot place before anything is fixed", async () => {
    const r = await call("GET", `/v1/disclosure/preview?${q}`);
    expect(r.status).toBe(200);
    const codes = (r.body.issues as { code: string; sourceId?: string }[]).map((i) => `${i.code}:${i.sourceId ?? ""}`).sort();
    expect(codes).toEqual(
      [
        `category_other:${ids["m5"]}`,
        `expense_category_unmapped:${ids["e1"]}`,
        `expense_category_unmapped:${ids["e2"]}`,
        "rd_not_stated:",
        // The hospital is always named, and has no city or address yet.
        "recipient_details_missing:",
      ].sort(),
    );
    // Nobody has consented: every doctor is in the aggregate.
    expect(r.body.individual.hcp).toEqual([]);
    expect(r.body.individual.hco.map((x: { erpId: string }) => x.erpId)).toEqual([ACCOUNT]);
  });

  it("reminds nobody far from the deadline, and compliance once as it approaches and once when it has passed", async () => {
    // 2026's disclosure is due by 30 June 2027. In January nothing is read and nobody is told.
    const holders = await reminded("2027-01-15");
    expect(holders.length).toBeGreaterThan(0);
    const january = await remind("2027-01-15");
    expect(yearOf(january, 2026)).toMatchObject({ deadline: "2027-06-30", stage: "not_yet", notified: 0 });
    // 2025 is older than the previous year and still unfinished: its one AE transfer (m6) has no
    // final export, and its deadline passed in June 2026. ADR-0024 watched only the previous year
    // and would never have said so again; it is watched until it is finished (docs/ADR-0027).
    expect(yearOf(january, 2025)).toMatchObject({ deadline: "2026-06-30", stage: "passed", countries: ["AE"], outstanding: ["AE"], notified: holders.length });
    expect(january.notified).toBe(holders.length);
    expect(
      await sql<{ n: string }>("SELECT count(*)::text AS n FROM crm.notification WHERE dedup_key = 'disclosure_deadline:2025:passed'"),
    ).toEqual([{ n: String(holders.length) }]);
    // Told once: the next pass does not repeat 2025.
    expect(yearOf(await remind("2027-01-16"), 2025).notified).toBe(0);
    // 29 days before: the year has transfers in AE and three lines compliance has not placed yet.
    const near = yearOf(await remind("2027-06-01"), 2026);
    expect(near).toMatchObject({
      stage: "approaching",
      daysLeft: 29,
      countries: ["AE"],
      finalCountries: [],
      outstanding: ["AE"],
      unplaced: 3,
      notified: holders.length,
    });
    // Idempotent: the next night's pass tells nobody again.
    expect((await remind("2027-06-02")).notified).toBe(0);
    const warned = await sql<{ recipient: string; kind: string; severity: string; subject: string; body: string }>(
      `SELECT recipient_rep_profile_id::text AS recipient, kind, severity, subject, body
         FROM crm.notification WHERE dedup_key = 'disclosure_deadline:2026:approaching' ORDER BY 1`,
    );
    expect(warned.map((w) => w.recipient)).toEqual(holders);
    expect(warned[0]).toMatchObject({ kind: "disclosure_deadline_approaching", severity: "warning" });
    expect(warned[0]!.subject).toBe("The 2026 transfers-of-value disclosure is due by 2027-06-30");
    expect(warned[0]!.body).toContain("Section 2.02");
    expect(warned[0]!.body).toContain("no final export yet for AE");

    // After the deadline, still not done: urgent, once.
    const late = yearOf(await remind("2027-07-03"), 2026);
    expect(late).toMatchObject({ stage: "passed", daysLeft: -3, notified: holders.length });
    expect((await remind("2027-07-04")).notified).toBe(0);
    const urgent = await sql<{ kind: string; severity: string }>(
      "SELECT DISTINCT kind, severity FROM crm.notification WHERE dedup_key = 'disclosure_deadline:2026:passed'",
    );
    expect(urgent).toEqual([{ kind: "disclosure_deadline_passed", severity: "urgent" }]);
  });

  it("reads a country's own deadline, set and cleared by compliance with a reason (docs/ADR-0027)", async () => {
    const reason = "national code requires publication by 31 March";
    // A date some year does not have is refused, and so is a rep.
    expect((await call("PUT", "/v1/disclosure/deadlines/AE", { body: { month: 2, day: 29, reason } })).status).toBe(422);
    expect((await call("PUT", "/v1/disclosure/deadlines/AE", { body: { month: 4, day: 31, reason } })).status).toBe(422);
    expect((await call("PUT", "/v1/disclosure/deadlines/AE", { body: { month: 3, day: 31 } })).status).toBe(422);
    expect((await call("PUT", "/v1/disclosure/deadlines/AE", { sub: REP, body: { month: 3, day: 31, reason } })).status).toBe(403);
    // Lower case is read as the same country, as everywhere in the disclosure.
    const ok = await call("PUT", "/v1/disclosure/deadlines/ae", { body: { month: 3, day: 31, reason } });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ country: "AE", month: 3, day: 31, template: "efpia" });
    expect(await sql<{ n: string }>("SELECT count(*)::text AS n FROM crm.config_change WHERE table_name = 'tov_country_deadline'")).toEqual([{ n: "1" }]);

    const standing = await call("GET", "/v1/disclosure/deadlines?year=2026");
    expect(standing.status).toBe(200);
    expect(standing.body.code).toEqual({ month: 6, day: 30, template: "efpia" });
    expect(standing.body.countries).toMatchObject([{ country: "AE", month: 3, day: 31, template: "efpia" }]);
    expect(standing.body.year.countries).toEqual([{ country: "AE", deadline: "2027-03-31", template: "efpia", national: true, final: false }]);

    // The preparer reads notices in Arabic, by their own choice; the company default stays English.
    const me = await call("PUT", "/v1/me/language", { body: { locale: "ar" } });
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ chosen: "ar", companyDefault: null, effective: "ar" });
    expect((await call("PUT", "/v1/me/language", { body: { locale: "fr" } })).status).toBe(422);
    const preparer = (await sql<{ id: string }>("SELECT id::text AS id FROM crm.rep_profile WHERE subject = $1", [PREPARER]))[0]!.id;

    // 15 February 2027: 135 days before the code's date, but 44 before AE's own. The warning comes
    // now, under a key of its own so it never collides with the code date's.
    const holders = await reminded("2027-02-15");
    expect(holders).toContain(preparer);
    const feb = yearOf(await remind("2027-02-15"), 2026);
    expect(feb).toMatchObject({ stage: "approaching", deadline: "2027-03-31", daysLeft: 44, outstanding: ["AE"], notified: holders.length });
    expect(feb.groups).toMatchObject([{ deadline: "2027-03-31", stage: "approaching", outstanding: ["AE"], unplaced: 3, nationalFor: ["AE"] }]);
    const notices = await sql<{ recipient: string; locale: string; subject: string; body: string }>(
      `SELECT recipient_rep_profile_id::text AS recipient, locale, subject, body FROM crm.notification
        WHERE dedup_key = 'disclosure_deadline:2026:2027-03-31:approaching' ORDER BY 1`,
    );
    expect(notices.map((n) => n.recipient)).toEqual(holders);
    for (const n of notices) {
      if (n.recipient === preparer) {
        expect(n.locale).toBe("ar");
        expect(n.subject).toMatch(/[\u0600-\u06FF]/);
        expect(n.subject).toContain("2026");
        expect(n.body).toContain("AE");
        expect(n.body).toContain("2027-03-31");
      } else {
        expect(n.locale).toBe("en");
        expect(n.subject).toBe("The 2026 transfers-of-value disclosure is due by 2027-03-31");
        expect(n.body).toContain("the date your company set for AE");
        expect(n.body).not.toContain("Section 2.02");
      }
    }
    // The inbox says which language each notice is in.
    const inbox = await call("GET", "/v1/notifications?limit=100");
    const mine = (inbox.body.data as { kind: string; locale: string; subject: string }[]).find((n) => n.subject.includes("2027-03-31"));
    expect(mine?.locale).toBe("ar");
    expect((await call("PUT", "/v1/me/language", { body: { locale: null } })).body).toEqual({ chosen: null, companyDefault: null, effective: "en" });

    // Cleared: back to the code's date. Clearing needs a reason, and a country with no setting is 404.
    expect((await call("DELETE", "/v1/disclosure/deadlines/AE", { body: {} })).status).toBe(422);
    expect((await call("DELETE", "/v1/disclosure/deadlines/AE", { body: { reason: "the national code was withdrawn" } })).status).toBe(200);
    expect((await call("DELETE", "/v1/disclosure/deadlines/AE", { body: { reason: "the national code was withdrawn" } })).status).toBe(404);
    expect((await call("GET", "/v1/disclosure/deadlines")).body).toMatchObject({ countries: [], year: null });
    expect(yearOf(await remind("2027-02-16"), 2026)).toMatchObject({ stage: "not_yet", deadline: "2027-06-30", notified: 0 });
  });

  it("refuses a grant of consent without evidence", async () => {
    const r = await call("POST", "/v1/disclosure/consents", {
      body: { erpContactId: HANA, hcpName: "Dr Hana Saleh", year: 2026, decision: "granted", reason: WHY },
    });
    expect(r.status).toBe(422);
  });

  it("takes compliance's decisions, attributed", async () => {
    const ok = (s: number): void => expect(s).toBeLessThan(300);
    ok((await call("PUT", "/v1/disclosure/expense-treatments/tov_meals", { body: { treatment: "excluded_meal", reason: WHY } })).status);
    ok((await call("PUT", "/v1/disclosure/expense-treatments/tov_congress_travel", { body: { treatment: "event_travel_accommodation", reason: WHY } })).status);
    ok((await call("PUT", `/v1/disclosure/lines/marketing/${ids["m5"]}`, { body: { treatment: "fee_for_service_expenses", recipient: "hcp", reason: WHY } })).status);
    // A fee without whom it was paid to is refused.
    expect((await call("PUT", `/v1/disclosure/lines/marketing/${ids["m5"]}`, { body: { treatment: "fee_for_service", reason: WHY } })).status).toBe(422);
    ok((await call("PUT", `/v1/disclosure/recipients/hco/${ACCOUNT}`, { body: { city: "Dubai", address: "Hospital Street 1", reason: WHY } })).status);
    ok((await call("PUT", `/v1/disclosure/recipients/hcp/${HANA}`, { body: { city: "Dubai", address: "Clinic Road 7", uniqueIdentifier: "DHA-123", reason: WHY } })).status);
    ok((await call("POST", "/v1/disclosure/consents", { body: { erpContactId: HANA, hcpName: "Dr Hana Saleh", year: 2026, decision: "granted", evidenceReference: "form TOV-2026-001", reason: WHY } })).status);
    ok((await call("POST", "/v1/disclosure/consents", { body: { erpContactId: OMAR, hcpName: "Dr Omar Haddad", year: 2026, decision: "refused", reason: WHY } })).status);
    const logged = await sql<{ n: string }>(
      "SELECT count(*)::text AS n FROM crm.config_change WHERE table_name IN ('tov_recipient', 'tov_expense_treatment', 'tov_line_classification')",
    );
    expect(Number(logged[0]!.n)).toBe(5);
    // Consent is append-only.
    await expect(sql("UPDATE crm.tov_consent SET decision = 'refused' WHERE erp_contact_id = $1", [HANA])).rejects.toThrow(/append-only/);
  });

  let draft = "";

  it("prepares a draft with individual and aggregate rows, consent respected", async () => {
    const r = await call("POST", "/v1/disclosure/exports", {
      body: { year: 2026, country: "AE", currency: "AED", rdAmount: "0.00", rdSource: "R&D ledger 2026, finance" },
    });
    expect(r.status).toBe(201);
    draft = r.body.id;
    expect(r.body.status).toBe("draft");
    expect(r.body.blockingIssues).toBe(0);
    const c = r.body.content;
    // Hana consented: named, registration 1000, travel 400 (the claim), fee 2000 = 3400.
    expect(c.individual.hcp).toHaveLength(1);
    expect(c.individual.hcp[0]).toMatchObject({
      erpId: HANA,
      fullName: "Hana Saleh",
      city: "Dubai",
      address: "Clinic Road 7",
      uniqueIdentifier: "DHA-123",
      total: "3400.00",
    });
    expect(c.individual.hcp[0].amounts).toMatchObject({ event_registration: "1000.00", event_travel_accommodation: "400.00", fee_for_service: "2000.00" });
    // Omar refused, Laila never asked: aggregate — travel 1836.25 (Omar), related expenses 300 (Laila).
    expect(c.aggregate.hcp.amounts).toMatchObject({ event_travel_accommodation: "1836.25", fee_for_service_expenses: "300.00" });
    expect(c.aggregate.hcp.total).toBe("2136.25");
    expect(c.aggregate.hcp.totalRecipients).toBe(2);
    // 2 of 3 doctors are in the aggregate.
    expect(c.aggregate.hcp.totalPercent).toBe("66.67");
    // Travel: Hana and Omar have travel, Omar is aggregate = 50%.
    expect(c.aggregate.hcp.percent.event_travel_accommodation).toBe("50.00");
    // The hospital: the grant, named.
    expect(c.individual.hco[0]).toMatchObject({ erpId: ACCOUNT, fullName: "City Hospital LLC", total: "5000.00" });
    // The meal is excluded and counted; last year's request is not here at all.
    expect(c.exclusions.meals).toEqual({ lines: 1, amount: "120.00" });
    expect(c.linesIncluded).toBe(6);
    // Every rate here is direct (or the same currency): nothing converted through another to keep.
    expect(c.conversions).toEqual([]);
    const events = await call("GET", `/v1/disclosure/exports/${draft}`);
    expect(events.body.events.map((e: { kind: string }) => e.kind)).toEqual(["prepared"]);
  });

  it("refuses the preparer's own approval", async () => {
    const r = await call("POST", `/v1/disclosure/exports/${draft}/approve`, { body: {} });
    expect(r.status).toBe(403);
  });

  it("refuses to approve a draft whose records changed since it was prepared", async () => {
    // Laila consents after the draft was prepared: the draft no longer says what the records say.
    expect(
      (await call("POST", "/v1/disclosure/consents", { body: { erpContactId: LAILA, hcpName: "Dr Laila Mansour", year: 2026, decision: "granted", evidenceReference: "form TOV-2026-002", reason: WHY } })).status,
    ).toBe(201);
    const r = await call("POST", `/v1/disclosure/exports/${draft}/approve`, { sub: APPROVER, body: {} });
    expect(r.status).toBe(409);
    expect(r.body.detail).toMatch(/changed since it was prepared/);
    expect((await call("POST", `/v1/disclosure/exports/${draft}/discard`, { body: { reason: "superseded by the late consent of Dr Mansour" } })).status).toBe(200);
  });

  let final = "";

  it("approves a fresh draft by a second person, then holds it immutable", async () => {
    // Laila now named, so she needs details.
    await call("PUT", `/v1/disclosure/recipients/hcp/${LAILA}`, { body: { city: "Abu Dhabi", address: "Corniche 3", reason: WHY } });
    const prep = await call("POST", "/v1/disclosure/exports", {
      body: { year: 2026, country: "AE", currency: "AED", rdAmount: "0.00", rdSource: "R&D ledger 2026, finance" },
    });
    expect(prep.status).toBe(201);
    expect(prep.body.blockingIssues).toBe(0);
    expect(prep.body.content.individual.hcp.map((x: { erpId: string }) => x.erpId)).toEqual([HANA, LAILA]);
    final = prep.body.id;
    const ok = await call("POST", `/v1/disclosure/exports/${final}/approve`, { sub: APPROVER, body: { note: "checked against finance" } });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe("final");
    expect(ok.body.current).toBe(true);
    expect(ok.body.events.map((e: { kind: string }) => e.kind)).toEqual(["prepared", "approved"]);

    expect((await call("POST", `/v1/disclosure/exports/${final}/approve`, { sub: APPROVER, body: {} })).status).toBe(409);
    expect((await call("POST", `/v1/disclosure/exports/${final}/discard`, { body: { reason: "trying to discard a final export" } })).status).toBe(409);
    await expect(sql("UPDATE crm.tov_disclosure SET csv = 'tampered' WHERE id = $1", [final])).rejects.toThrow(/tov-disclosure-immutable/);
    await expect(sql("UPDATE crm.tov_disclosure SET status = 'discarded' WHERE id = $1", [final])).rejects.toThrow(/tov-disclosure-immutable/);
    await expect(sql("DELETE FROM crm.tov_disclosure WHERE id = $1", [final])).rejects.toThrow(/never deleted/);
  });

  it("serves the final file exactly as approved, and records every download", async () => {
    const stored = await sql<{ csv: string; content_sha256: string }>("SELECT csv, content_sha256 FROM crm.tov_disclosure WHERE id = $1", [final]);
    const f = await call("GET", `/v1/disclosure/exports/${final}/file?format=csv`);
    expect(f.status).toBe(200);
    expect(f.text).toBe(stored[0]!.csv);
    expect(createHash("sha256").update(f.text, "utf8").digest("hex")).toBe(stored[0]!.content_sha256);
    expect(f.headers.get("x-content-sha256")).toBe(stored[0]!.content_sha256);
    expect(f.headers.get("content-disposition")).toContain("transfers-of-value-2026-AE-AED.csv");
    expect(f.text).toContain("individual,HCP,amount,ليلى منصور,Abu Dhabi,AE,Corniche 3,");
    expect(f.text).toContain("aggregate,R&D,amount");
    // Read as bytes: a text decoder would swallow the byte-order mark this format exists to send.
    const xl = await fetch(`${baseUrl}/v1/disclosure/exports/${final}/file?format=excel`, {
      headers: { authorization: `Bearer ${token(PREPARER)}`, "x-tenant-id": TENANT },
    });
    const bytes = Buffer.from(await xl.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.subarray(3).toString("utf8")).toBe(stored[0]!.csv);
    // The workbook (docs/ADR-0024): built from the approved CSV, served beside that CSV's digest.
    const wb = await fetch(`${baseUrl}/v1/disclosure/exports/${final}/file?format=xlsx`, {
      headers: { authorization: `Bearer ${token(PREPARER)}`, "x-tenant-id": TENANT },
    });
    expect(wb.status).toBe(200);
    expect(wb.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(wb.headers.get("content-disposition")).toContain("transfers-of-value-2026-AE-AED.xlsx");
    expect(wb.headers.get("x-content-sha256")).toBe(stored[0]!.content_sha256);
    const book = Buffer.from(await wb.arrayBuffer());
    expect(wb.headers.get("x-file-sha256")).toBe(createHash("sha256").update(book).digest("hex"));
    expect(book.subarray(0, 2).toString("latin1")).toBe("PK");
    const cells = readSheetCells(book);
    expect(cells.get("A1")).toMatchObject({ value: "section", style: 1 });
    const laila = [...cells.values()].find((c) => c.value === "ليلى منصور");
    expect(laila?.type).toBe("s");
    const row = laila!.ref.slice(1);
    // Her row's total is a number, not text.
    expect(cells.get(`O${row}`)).toMatchObject({ type: "n", style: 2 });
    // A second download is the same file.
    const again = await fetch(`${baseUrl}/v1/disclosure/exports/${final}/file?format=xlsx`, {
      headers: { authorization: `Bearer ${token(PREPARER)}`, "x-tenant-id": TENANT },
    });
    expect(Buffer.from(await again.arrayBuffer()).equals(book)).toBe(true);
    const note = await call("GET", `/v1/disclosure/exports/${final}/file?format=note`);
    expect(note.text).toContain("Section 1.02");
    const detail = await call("GET", `/v1/disclosure/exports/${final}`);
    expect(detail.body.events.filter((e: { kind: string }) => e.kind === "downloaded").map((e: { detail: string }) => e.detail)).toEqual([
      "csv",
      "excel",
      "xlsx",
      "xlsx",
      "note",
    ]);
    // An unknown format is refused as invalid input.
    expect((await call("GET", `/v1/disclosure/exports/${final}/file?format=nonsense`)).status).toBe(422);
    // A draft's file says it is a draft on its first line.
    const d = await call("GET", `/v1/disclosure/exports/${draft}/file`);
    expect(d.text.split("\r\n")[0]).toMatch(/^DISCARDED - not approved; do not publish/);
  });

  it("stops reminding once every country has a current final export", async () => {
    const pass = await remind("2027-07-05");
    expect(yearOf(pass, 2026)).toMatchObject({ stage: "finished", countries: ["AE"], finalCountries: ["AE"], outstanding: [], unplaced: 0, notified: 0 });
    expect(pass.notified).toBe(0);
    // A draft's workbook says it is a draft above the header.
    const wb = await fetch(`${baseUrl}/v1/disclosure/exports/${draft}/file?format=xlsx`, {
      headers: { authorization: `Bearer ${token(PREPARER)}`, "x-tenant-id": TENANT },
    });
    const cells = readSheetCells(Buffer.from(await wb.arrayBuffer()));
    expect(cells.get("A1")?.value).toMatch(/^DISCARDED - not approved; do not publish/);
    expect(cells.get("A2")?.value).toBe("section");
  });

  it("counts a final export only in the template its country publishes in (docs/ADR-0027)", async () => {
    // Only 'efpia' is admitted today, so the case cannot be written as crm_app. As the owner, in a
    // transaction that is rolled back: the CHECK is dropped and AE's finals are relabelled as
    // another template; the year must then read as unfinished for AE.
    const owner = testPool();
    const c = await owner.connect();
    try {
      await c.query("BEGIN");
      await c.query("ALTER TABLE crm.tov_disclosure DISABLE TRIGGER USER");
      await c.query("ALTER TABLE crm.tov_disclosure DROP CONSTRAINT tov_disclosure_template_check");
      const moved = await c.query("UPDATE crm.tov_disclosure SET template = 'national' WHERE tenant_id = $1 AND reporting_year = 2026 AND status = 'final'", [TENANT]);
      expect(moved.rowCount).toBeGreaterThan(0);
      await c.query("SET LOCAL ROLE crm_app");
      await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [TENANT]);
      const s = await disclosureYearStatus(c, 2026, "2027-07-05", []);
      expect(s).toMatchObject({ stage: "passed", countries: ["AE"], finalCountries: [], outstanding: ["AE"] });
    } finally {
      await c.query("ROLLBACK");
      c.release();
      await owner.end();
    }
    // Rolled back: finished again.
    expect(yearOf(await remind("2027-07-05"), 2026).stage).toBe("finished");
  });

  it("does not read a settled year again until something it reads changes (docs/ADR-0029)", async () => {
    // The pass before this one read 2026, found it finished and remembered it.
    const first = await remind("2027-07-06");
    expect(yearOf(first, 2026)).toMatchObject({ stage: "finished", countries: ["AE"], finalCountries: ["AE"], remembered: true });
    expect(first.remembered).toBeGreaterThanOrEqual(1);
    const marker = await sql<{ outcome: string; countries: string[]; rules_version: number }>(
      "SELECT outcome, countries, rules_version FROM crm.tov_year_settled WHERE reporting_year = 2026",
    );
    expect(marker).toEqual([{ outcome: "finished", countries: ["AE"], rules_version: 1 }]);
    // 2025 is not finished, so it has no marker and is read every pass.
    expect(yearOf(first, 2025)).toMatchObject({ stage: "passed" });
    expect(yearOf(first, 2025).remembered).toBeUndefined();
    expect(await sql("SELECT 1 FROM crm.tov_year_settled WHERE reporting_year = 2025")).toEqual([]);

    // A 2026 transfer moves to another country: the digest differs, the year is read, found
    // unfinished for SA, and loses its marker.
    const moveTo = (country: string): Promise<unknown> =>
      withTenantContext(fx, TENANT, async (tx) => {
        await tx.query("ALTER TABLE crm.marketing_request DISABLE TRIGGER USER");
        try {
          await tx.query("UPDATE crm.marketing_request SET hcp_country = $2 WHERE id = $1", [ids["m1"], country]);
        } finally {
          await tx.query("ALTER TABLE crm.marketing_request ENABLE TRIGGER USER");
        }
      });
    await moveTo("SA");
    try {
      const moved = yearOf(await remind("2027-07-06"), 2026);
      expect(moved.remembered).toBeUndefined();
      expect(moved).toMatchObject({ stage: "passed", countries: ["AE", "SA"], outstanding: ["SA"] });
      expect(await sql("SELECT 1 FROM crm.tov_year_settled WHERE reporting_year = 2026")).toEqual([]);
    } finally {
      await moveTo("AE");
    }
    // Back: read in full, finished, remembered again; the pass after answers from the marker.
    expect(yearOf(await remind("2027-07-06"), 2026)).toMatchObject({ stage: "finished" });
    expect(yearOf(await remind("2027-07-06"), 2026).remembered).toBe(true);

    // A marker older than a week is read again, whatever its digest says, and renewed.
    await sql("UPDATE crm.tov_year_settled SET checked_at = now() - interval '8 days' WHERE reporting_year = 2026");
    const stale = yearOf(await remind("2027-07-06"), 2026);
    expect(stale.remembered).toBeUndefined();
    expect(stale.stage).toBe("finished");
    expect(
      await sql<{ fresh: boolean }>("SELECT checked_at > now() - interval '1 minute' AS fresh FROM crm.tov_year_settled WHERE reporting_year = 2026"),
    ).toEqual([{ fresh: true }]);
    // One taken under other placement rules is read again too.
    await sql("UPDATE crm.tov_year_settled SET rules_version = 99 WHERE reporting_year = 2026");
    expect(yearOf(await remind("2027-07-06"), 2026).remembered).toBeUndefined();
    expect(await sql("SELECT rules_version FROM crm.tov_year_settled WHERE reporting_year = 2026")).toEqual([{ rules_version: 1 }]);

    // The screen reads the year fresh whatever the marker says, and another tenant sees no marker.
    expect(await withTenantContext(fx, OTHER, async (tx) => (await tx.query("SELECT 1 FROM crm.tov_year_settled")).rows)).toEqual([]);
  });

  it("tells a late year once, whatever date it is late against, and an approaching one again for a moved date (docs/ADR-0029)", async () => {
    // 2025 (AE) was told it is late against the code's date by the first reminder test.
    const holders = await reminded("2027-07-06");
    const lateKey = (key: string): Promise<{ n: string }[]> =>
      sql<{ n: string }>("SELECT count(*)::text AS n FROM crm.notification WHERE dedup_key = $1", [key]);
    expect(await lateKey("disclosure_deadline:2025:passed")).toEqual([{ n: String(holders.length) }]);

    // AE is given its own date. 2025 is now late against 31 March 2026, a key of its own; nobody is
    // told again that 2025 is late, because everybody already knows.
    const reason = "national code requires publication by 31 March";
    expect((await call("PUT", "/v1/disclosure/deadlines/AE", { body: { month: 3, day: 31, reason } })).status).toBe(200);
    try {
      const moved = yearOf(await remind("2027-07-06"), 2025);
      expect(moved.groups).toMatchObject([{ deadline: "2026-03-31", stage: "passed", nationalFor: ["AE"], notified: 0, alreadyToldLate: holders.length }]);
      expect(await lateKey("disclosure_deadline:2025:2026-03-31:passed")).toEqual([{ n: "0" }]);
      // Moved again: still told nobody.
      expect((await call("PUT", "/v1/disclosure/deadlines/AE", { body: { month: 4, day: 30, reason } })).status).toBe(200);
      expect(yearOf(await remind("2027-07-06"), 2025).notified).toBe(0);

      // What each of them was told is kept apart from the notice (docs/ADR-0030).
      expect(
        await sql<{ countries: string[]; unplaced: boolean }>(
          "SELECT countries, unplaced FROM crm.tov_late_told WHERE reporting_year = 2025 ORDER BY rep_profile_id",
        ),
      ).toEqual(holders.map(() => ({ countries: ["AE"], unplaced: false })));
      expect(await withTenantContext(fx, OTHER, async (tx) => (await tx.query("SELECT 1 FROM crm.tov_late_told")).rows)).toEqual([]);

      // A notice the prune removed is not a reason to tell again: the record outlives it.
      const one = holders[0]!;
      await sql("DELETE FROM crm.notification WHERE dedup_key = 'disclosure_deadline:2025:passed' AND recipient_rep_profile_id = $1", [one]);
      const pruned = yearOf(await remind("2027-07-06"), 2025);
      expect(pruned.notified).toBe(0);
      expect(pruned.groups[0]).toMatchObject({ notified: 0, alreadyToldLate: holders.length });

      // Somebody who was never told it is late — here, one holder with no record of being told — is told.
      await sql("DELETE FROM crm.tov_late_told WHERE reporting_year = 2025 AND rep_profile_id = $1", [one]);
      const fresh = yearOf(await remind("2027-07-06"), 2025);
      expect(fresh.notified).toBe(1);
      expect(fresh.groups[0]).toMatchObject({ notified: 1, alreadyToldLate: holders.length - 1 });
      expect(
        await sql<{ r: string }>("SELECT recipient_rep_profile_id::text AS r FROM crm.notification WHERE dedup_key = 'disclosure_deadline:2025:2026-04-30:passed'"),
      ).toEqual([{ r: one }]);
      // And recorded as told again, so the next pass tells nobody.
      expect(await sql("SELECT countries FROM crm.tov_late_told WHERE reporting_year = 2025 AND rep_profile_id = $1", [one])).toEqual([
        { countries: ["AE"] },
      ]);
      expect(yearOf(await remind("2027-07-06"), 2025).notified).toBe(0);
    } finally {
      await call("DELETE", "/v1/disclosure/deadlines/AE", { body: { reason: "the national code was withdrawn" } });
    }
  });

  it("refuses to serve a stored file that no longer matches its digest, and records no download of it", async () => {
    const before = await sql<{ csv: string }>("SELECT csv FROM crm.tov_disclosure WHERE id = $1", [draft]);
    const set = (csv: string): Promise<unknown> =>
      withTenantContext(fx, TENANT, async (tx) => {
        // The immutability trigger is what normally stops this; the test goes around it to prove the
        // file route does not rely on it alone.
        await tx.query("ALTER TABLE crm.tov_disclosure DISABLE TRIGGER USER");
        await tx.query("UPDATE crm.tov_disclosure SET csv = $2 WHERE id = $1", [draft, csv]);
        await tx.query("ALTER TABLE crm.tov_disclosure ENABLE TRIGGER USER");
      });
    const downloads = async (): Promise<number> =>
      Number((await sql<{ n: string }>("SELECT count(*)::text AS n FROM crm.tov_disclosure_event WHERE disclosure_id = $1 AND kind = 'downloaded'", [draft]))[0]!.n);
    const n = await downloads();
    await set(before[0]!.csv.replace("individual,", "individual ,"));
    try {
      for (const format of ["csv", "excel", "xlsx"]) {
        const r = await call("GET", `/v1/disclosure/exports/${draft}/file?format=${format}`);
        expect(r.status).toBe(409);
        expect(r.body.detail).toMatch(/no longer matches its recorded digest/);
      }
      // The note is built from the content, which still matches, and is served.
      expect((await call("GET", `/v1/disclosure/exports/${draft}/file?format=note`)).status).toBe(200);
      expect(await downloads()).toBe(n + 1);
    } finally {
      await set(before[0]!.csv);
    }
    expect((await call("GET", `/v1/disclosure/exports/${draft}/file?format=xlsx`)).status).toBe(200);
  });

  it("corrects a final disclosure only by a new export that supersedes it", async () => {
    const noReason = await call("POST", "/v1/disclosure/exports", {
      body: { year: 2026, country: "AE", currency: "AED", rdAmount: "0.00", rdSource: "R&D ledger 2026, finance" },
    });
    expect(noReason.status).toBe(422);
    const prep = await call("POST", "/v1/disclosure/exports", {
      body: { year: 2026, country: "AE", currency: "AED", rdAmount: "1500.00", rdSource: "R&D ledger 2026, restated", supersedeReason: "the R&D aggregate was restated by finance" },
    });
    expect(prep.status).toBe(201);
    expect(prep.body.supersedesId).toBe(final);
    const ok = await call("POST", `/v1/disclosure/exports/${prep.body.id}/approve`, { sub: APPROVER, body: {} });
    expect(ok.status).toBe(200);
    const list = await call("GET", "/v1/disclosure/exports?year=2026&country=AE");
    const byId = new Map((list.body.data as { id: string; status: string; current: boolean }[]).map((x) => [x.id, x]));
    expect(byId.get(final)).toMatchObject({ status: "final", current: false });
    expect(byId.get(prep.body.id)).toMatchObject({ status: "final", current: true });
    expect(byId.get(draft)).toMatchObject({ status: "discarded" });
  });

  it("keeps the basis of every transfer it converts through other currencies, in the stored export and its note (docs/ADR-0026)", async () => {
    // A disclosure kept in EUR: nothing rates AED or USD into EUR directly, so each AED amount goes
    // through USD — the company's 3.6725 a dollar, inverted, then its 1.08 dollars a euro, inverted.
    await withTenantContext(fx, TENANT, (tx) =>
      withFixtureAttribution(tx, TENANT, (t) =>
        t.query("INSERT INTO crm.marketing_fx_rate (tenant_id, from_currency, to_currency, valid_from, rate) VALUES ($1, 'EUR', 'USD', '2026-01-01', 1.08)", [
          TENANT,
        ]),
      ),
    );
    const preview = await call("GET", "/v1/disclosure/preview?year=2026&country=AE&currency=EUR");
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const conv = preview.body.conversions as Array<Record<string, any>>;
    expect(conv.length).toBeGreaterThan(0);
    for (const c of conv.filter((x) => x.currency === "AED")) {
      expect(c).toMatchObject({ via: "USD", rateOn: "2026-01-01" });
      expect(c.legs).toMatchObject([
        { from: "AED", to: "USD", inverse: true, source: "company" },
        { from: "USD", to: "EUR", inverse: true, source: "company" },
      ]);
    }
    // The 2000 AED speaker fee: 2000 / 3.6725 / 1.08, at the rate rounded once to ten places.
    const fee = conv.find((x) => x.id === ids["m2"]);
    expect(fee).toMatchObject({ use: "disclosed", amount: "2000.00", currency: "AED" });
    expect(Number(fee!.converted)).toBeCloseTo(2000 / 3.6725 / 1.08, 2);
    // The meal is excluded and kept all the same; USD needs only one leg and carries no basis.
    expect(conv.find((x) => x.id === ids["e1"])).toMatchObject({ use: "excluded" });
    expect(conv.find((x) => x.id === ids["m3"])).toBeUndefined();
    expect((preview.body.methodology as string[]).join(" ")).toContain("AED via USD");

    const stored = await call("POST", "/v1/disclosure/exports", {
      body: {
        year: 2026,
        country: "AE",
        currency: "EUR",
        rdAmount: "0.00",
        rdSource: "R&D ledger 2026, finance",
        supersedeReason: "the group reports this year in euros",
      },
    });
    expect(stored.status, JSON.stringify(stored.body)).toBe(201);
    expect(stored.body.content.conversions).toEqual(conv);
    const [row] = await sql<{ n: number; csv: string }>(
      "SELECT jsonb_array_length(content->'conversions') AS n, csv FROM crm.tov_disclosure WHERE id = $1",
      [stored.body.id],
    );
    expect(row!.n).toBe(conv.length);
    expect(row!.csv).toContain("AED via USD");
  });

  it("shows another tenant nothing", async () => {
    await withTenantContext(fx, OTHER, (tx) => fixtureApprovers(tx, OTHER, "compliance"));
    const r = await call("GET", "/v1/disclosure/exports", { tenant: OTHER });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([]);
    expect((await call("GET", `/v1/disclosure/exports/${final}`, { tenant: OTHER })).status).toBe(404);
    expect((await call("GET", `/v1/disclosure/exports/${final}/file?format=xlsx`, { tenant: OTHER })).status).toBe(404);
    // A tenant with nothing to disclose is not reminded, and another tenant's reminders are not its own.
    const other = await remind("2027-07-05", OTHER);
    expect(other.notified).toBe(0);
    expect(other.years.map((y) => y.stage)).toEqual(["nothing_to_disclose", "not_yet"]);
  });
});
