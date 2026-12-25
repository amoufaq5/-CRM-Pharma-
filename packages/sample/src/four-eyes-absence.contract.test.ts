import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import {
  ConfigFourEyesError,
  configProposal,
  decideConfigProposal,
  proposeConfigChange,
  withAttribution,
  withTenantContext,
} from "@crm/db";
import { TENANT_ABSENCE as TENANT, registerFixtureTenant, testPool } from "@crm/db/testing";
import { notifyPendingApprovals } from "@crm/notify";

import { personCalendar, recordAbsence, setCompanyTimeZone, setPersonTimeZone } from "./absence.js";
import { setCountApprovalPolicy } from "./count-approval.js";
import { RepAbsenceError, translateSampleError } from "./errors.js";

/**
 * Absences by the hour, a delegate per kind, and four-eyes proposals that read the absence
 * calendar and re-confirm a policy that moved since they were made (0250, docs/ADR-0025), against
 * a real Postgres as `crm_app`.
 *
 * PROP, H1 and H2 hold the administrator grant; X holds none. A proposal to raise the count
 * approval threshold answers to the administrator grant (0230), so H1 and H2 decide it.
 */
describe("absences by the hour, and four-eyes proposals that read the calendar", () => {
  let pool: Pool;
  let client: PoolClient;

  const PROP = "fa250000-0000-4000-8000-0000000000a1";
  const H1 = "fa250000-0000-4000-8000-0000000000a2";
  const H2 = "fa250000-0000-4000-8000-0000000000a3";
  const X = "fa250000-0000-4000-8000-0000000000a4";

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

  const iso = (offsetMinutes: number, zone = "UTC"): string => {
    // A wall-clock `YYYY-MM-DDTHH:MM` in `zone`, `offsetMinutes` from now.
    const d = new Date(Date.now() + offsetMinutes * 60_000);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    const get = (t: string): string => parts.find((p) => p.type === t)!.value;
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  };
  const day = (offsetDays: number): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

  const propose = async (tx: PoolClient): Promise<string> => {
    const { proposal } = await proposeConfigChange(tx, TENANT, {
      tableName: "count_approval_policy",
      rowKey: { tenant_id: TENANT },
      changes: { auto_approve_units: 5, controlled_always: true, escalate_after_hours: 48 },
      proposedBy: PROP,
      reason: "raise the threshold: five units is a miscount, not a loss",
    });
    return proposal!.id;
  };

  const deciders = async (
    tx: PoolClient,
    id: string,
    at = "now()",
  ): Promise<{ rep_profile_id: string; standing: string; on_behalf_of: string | null; away: boolean }[]> =>
    (await tx.query(`SELECT * FROM crm.config_proposal_deciders($1, ${at})`, [id])).rows;

  const reset = async (): Promise<void> => {
    await inTenant(async (tx) => {
      for (const t of ["crm.rep_absence", "crm.config_proposal"]) await tx.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
      try {
        await tx.query("DELETE FROM crm.rep_absence WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.rep_calendar WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.config_proposal WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.notification_delivery WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
      } finally {
        for (const t of ["crm.rep_absence", "crm.config_proposal"]) await tx.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
      }
      await withAttribution(tx, { repProfileId: PROP, reason: "fixture: reset the policy and the calendar" }, async (a) => {
        await a.query("DELETE FROM crm.count_approval_policy WHERE tenant_id = $1", [TENANT]);
        await a.query("DELETE FROM crm.company_calendar WHERE tenant_id = $1", [TENANT]);
      });
    });
  };

  beforeAll(async () => {
    pool = testPool();
    client = await pool.connect();
    await registerFixtureTenant(client, TENANT, "absences by the hour — TENANT");
    await client.query("SET ROLE crm_app");
    await inTenant(async (tx) => {
      for (const [id, name] of [
        [PROP, "Pat Proposer"],
        [H1, "Hana One"],
        [H2, "Hadi Two"],
        [X, "Xena Nogrant"],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name)
           VALUES ($1, $2, $3, $3, $4) ON CONFLICT DO NOTHING`,
          [id, TENANT, `abs-${id.slice(-2)}`, name],
        );
      }
      for (const [holder, grantor] of [
        [PROP, H1],
        [H1, PROP],
        [H2, PROP],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
           SELECT $1, $2, 'administrator', $3, CURRENT_DATE - 1, 'administrators for the absence suite'
            WHERE NOT EXISTS (SELECT 1 FROM crm.rep_role WHERE rep_profile_id = $2 AND role = 'administrator')`,
          [TENANT, holder, grantor],
        );
      }
    });
  });

  afterAll(async () => {
    await reset();
    await client?.query("RESET ROLE");
    client?.release();
    await pool?.end();
  });

  beforeEach(reset);

  it("an absent holder does not decide while another can; a delegate without the grant is passed over", async () => {
    await inTenant(async (tx) => {
      const id = await propose(tx);
      expect((await deciders(tx, id)).map((d) => d.rep_profile_id).sort()).toEqual([H1, H2].sort());

      await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsOn: day(0),
        endsOn: day(3),
        fourEyesDelegateRepProfileId: X,
        reason: "annual leave",
        recordedBy: H1,
      });
      // X does not hold the grant: naming them widens nothing.
      expect(await deciders(tx, id)).toEqual([{ rep_profile_id: H2, standing: "holder", on_behalf_of: null, away: false }]);
      const away = await refuses(tx, () => decideConfigProposal(tx, TENANT, id, "approved", H1, "checked the counts while away"));
      expect(away).toBeInstanceOf(ConfigFourEyesError);
      expect(away.message).toMatch(/four-eyes-approver-away/);
      const rejectAway = await refuses(tx, () => decideConfigProposal(tx, TENANT, id, "rejected", H1, "rejecting while away"));
      expect(rejectAway.message).toMatch(/four-eyes-approver-away/);
      const noGrant = await refuses(tx, () => decideConfigProposal(tx, TENANT, id, "approved", X, "named as the delegate"));
      expect(noGrant).toBeInstanceOf(ConfigFourEyesError);

      const done = await decideConfigProposal(tx, TENANT, id, "approved", H2, "checked the last month of counts");
      expect(done).toMatchObject({ decision: "approved", decided_by: H2 });
    });
  });

  it("a holder named by an absent one is asked by name", async () => {
    await inTenant(async (tx) => {
      const id = await propose(tx);
      await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsOn: day(0),
        endsOn: day(2),
        delegateRepProfileId: X,
        fourEyesDelegateRepProfileId: H2,
        reason: "annual leave",
        recordedBy: H1,
      });
      expect(await deciders(tx, id)).toEqual([{ rep_profile_id: H2, standing: "delegate", on_behalf_of: H1, away: false }]);
      await notifyPendingApprovals(tx, TENANT);
      const { rows } = await tx.query<{ recipient_rep_profile_id: string; body: string }>(
        "SELECT recipient_rep_profile_id, body FROM crm.notification WHERE kind = 'config_change_awaiting_approval'",
      );
      expect(rows.map((r) => r.recipient_rep_profile_id)).toEqual([H2]);
      expect(rows[0]!.body).toMatch(/Hana One is away and named you/);
    });
  });

  it("with every holder away they still decide, and the administrators are told at once", async () => {
    await inTenant(async (tx) => {
      const id = await propose(tx);
      for (const h of [H1, H2]) {
        await recordAbsence(tx, TENANT, { repProfileId: h, startsOn: day(0), endsOn: day(4), reason: "the offsite", recordedBy: h });
      }
      expect((await deciders(tx, id)).map((d) => [d.rep_profile_id, d.away]).sort()).toEqual(
        [
          [H1, true],
          [H2, true],
        ].sort(),
      );
      const sweep = await notifyPendingApprovals(tx, TENANT);
      expect(sweep.allAway).toBe(1);
      const { rows } = await tx.query<{ recipient_rep_profile_id: string; dedup_key: string }>(
        `SELECT recipient_rep_profile_id, dedup_key FROM crm.notification
          WHERE dedup_key LIKE 'config_proposal:%:all_away' ORDER BY recipient_rep_profile_id`,
      );
      // Every administrator but the proposer, once.
      expect(rows.map((r) => r.recipient_rep_profile_id).sort()).toEqual([H1, H2].sort());
      expect((await notifyPendingApprovals(tx, TENANT)).notified).toBe(0);
      const p = await configProposal(tx, TENANT, id);
      expect(p?.deciders_away).toBe(true);
      expect(await decideConfigProposal(tx, TENANT, id, "approved", H1, "decided from the offsite after all")).toMatchObject({
        decision: "approved",
      });
    });
  });

  it("an afternoon away passes a holder over only during it", async () => {
    await inTenant(async (tx) => {
      const id = await propose(tx);
      // H1 is away from two hours from now for three hours: now, H1 still decides.
      await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsAt: iso(120),
        endsAt: iso(300),
        reason: "the dentist",
        recordedBy: H1,
      });
      expect((await deciders(tx, id)).map((d) => d.rep_profile_id).sort()).toEqual([H1, H2].sort());
      expect((await deciders(tx, id, "now() + interval '3 hours'")).map((d) => d.rep_profile_id)).toEqual([H2]);
      expect((await deciders(tx, id, "now() + interval '6 hours'")).map((d) => d.rep_profile_id).sort()).toEqual([H1, H2].sort());
      const { rows } = await tx.query<{ absent_now: boolean; absent_later: boolean }>(
        `SELECT crm.rep_absent_at($1, now()) AS absent_now, crm.rep_absent_at($1, now() + interval '3 hours') AS absent_later`,
        [H1],
      );
      expect(rows[0]).toEqual({ absent_now: false, absent_later: true });
    });
  });

  it("names a delegate per kind, falling back to the default one", async () => {
    await inTenant(async (tx) => {
      await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsOn: day(0),
        endsOn: day(1),
        delegateRepProfileId: X,
        marketingDelegateRepProfileId: H2,
        reason: "annual leave",
        recordedBy: H1,
      });
      const { rows } = await tx.query<{ kind: string; delegate: string }>(
        `SELECT k AS kind, crm.absence_delegate($1, now(), k) AS delegate FROM unnest(crm.approval_kinds()) k ORDER BY k`,
        [H1],
      );
      expect(rows).toEqual([
        { kind: "expense", delegate: X },
        { kind: "four_eyes", delegate: X },
        { kind: "marketing", delegate: H2 },
        { kind: "stock_count", delegate: X },
      ]);
      const own = await refuses(tx, () =>
        recordAbsence(tx, TENANT, {
          repProfileId: H2,
          startsOn: day(0),
          endsOn: day(1),
          stockCountDelegateRepProfileId: H2,
          reason: "annual leave",
          recordedBy: H2,
        }),
      );
      expect((own as RepAbsenceError).code).toBe("own_delegate");
    });
  });

  it("reads times in the company's time zone, and keeps the zone it read them in", async () => {
    await inTenant(async (tx) => {
      const bad = await refuses(tx, () =>
        withAttribution(tx, { repProfileId: PROP, reason: "setting the company's time zone" }, (a) =>
          setCompanyTimeZone(a, TENANT, "Mars/Olympus"),
        ),
      );
      expect((bad as RepAbsenceError).code).toBe("time_zone");
      await withAttribution(tx, { repProfileId: PROP, reason: "setting the company's time zone" }, (a) =>
        setCompanyTimeZone(a, TENANT, "Asia/Riyadh"),
      );

      const part = await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsAt: "2027-01-10T09:00",
        endsAt: "2027-01-10T13:00",
        reason: "the dentist",
        recordedBy: H1,
      });
      // Riyadh is UTC+3 all year.
      expect(part.absence).toMatchObject({
        starts_at: "2027-01-10T06:00:00Z",
        ends_at: "2027-01-10T10:00:00Z",
        starts_local: "2027-01-10T09:00",
        ends_local: "2027-01-10T13:00",
        starts_on: "2027-01-10",
        ends_on: "2027-01-10",
        all_day: false,
        time_zone: "Asia/Riyadh",
      });
      const whole = await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsOn: "2027-01-11",
        endsOn: "2027-01-12",
        reason: "annual leave",
        recordedBy: H1,
      });
      expect(whole.absence).toMatchObject({ starts_at: "2027-01-10T21:00:00Z", ends_at: "2027-01-12T21:00:00Z", all_day: true });

      // Changing the zone moves neither.
      await withAttribution(tx, { repProfileId: PROP, reason: "moving the company to Cairo time" }, (a) =>
        setCompanyTimeZone(a, TENANT, "Africa/Cairo"),
      );
      const { rows } = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM crm.rep_absence WHERE tenant_id = $1 AND time_zone = 'Asia/Riyadh'`,
        [TENANT],
      );
      expect(rows[0]!.n).toBe("2");

      // Overlap is judged on the instants: 13:00 Riyadh ends the first, so 13:00–14:00 is free.
      await recordAbsence(tx, TENANT, {
        repProfileId: H2,
        startsAt: "2027-01-10T13:00",
        endsAt: "2027-01-10T14:00",
        reason: "a short one",
        recordedBy: H2,
      });
      const half = await refuses(tx, () =>
        recordAbsence(tx, TENANT, { repProfileId: H2, startsAt: "2027-02-01T09:00", reason: "only a start", recordedBy: H2 }),
      );
      expect((half as RepAbsenceError).code).toBe("dates");
      const mixed = await refuses(tx, () =>
        recordAbsence(tx, TENANT, {
          repProfileId: H2,
          startsOn: "2027-02-01",
          endsOn: "2027-02-01",
          startsAt: "2027-02-01T09:00",
          endsAt: "2027-02-01T10:00",
          reason: "both at once",
          recordedBy: H2,
        }),
      );
      expect((mixed as RepAbsenceError).code).toBe("dates");
      const backwards = await refuses(tx, () =>
        recordAbsence(tx, TENANT, {
          repProfileId: H2,
          startsAt: "2027-02-01T10:00",
          endsAt: "2027-02-01T09:00",
          reason: "the wrong way round",
          recordedBy: H2,
        }),
      );
      expect((backwards as RepAbsenceError).code).toBe("dates");
    });
  });

  it("approving a proposal whose row moved since asks for re-confirmation of what is in force now", async () => {
    await inTenant(async (tx) => {
      const id = await propose(tx);
      expect((await configProposal(tx, TENANT, id))?.drift).toEqual({});

      // Meanwhile somebody shortens the escalation period, which takes one signature.
      await withAttribution(tx, { repProfileId: H2, reason: "escalate counts within a working day" }, (a) =>
        setCountApprovalPolicy(a, TENANT, { auto_approve_units: "0", controlled_always: true, escalate_after_hours: 12 }),
      );
      const moved = await configProposal(tx, TENANT, id);
      expect(moved?.drift).toEqual({ escalate_after_hours: { atProposal: 48, now: 12, proposed: 48 } });

      const blind = await refuses(tx, () => decideConfigProposal(tx, TENANT, id, "approved", H1, "the threshold looks right to me"));
      expect(blind).toBeInstanceOf(ConfigFourEyesError);
      expect(blind.message).toMatch(/four-eyes-changed-since-proposed/);
      expect(blind.message).toMatch(/escalate_after_hours \(48 when proposed, 12 now, 48 proposed\)/);
      const stale = await refuses(tx, () =>
        decideConfigProposal(tx, TENANT, id, "approved", H1, "the threshold looks right to me", { escalate_after_hours: 24 }),
      );
      expect(stale.message).toMatch(/four-eyes-changed-since-proposed/);
      const confirmed = await decideConfigProposal(
        tx,
        TENANT,
        id,
        "approved",
        H1,
        "the threshold looks right; 48 hours was the agreed period",
        { escalate_after_hours: 12 },
      );
      expect(confirmed).toMatchObject({ decision: "approved", drift: null });
      expect(confirmed.confirmed_drift).toEqual({ escalate_after_hours: { atProposal: 48, now: 12, proposed: 48 } });
      // Frozen with the decision.
      const edit = await refuses(tx, () => tx.query("UPDATE crm.config_proposal SET row_at_proposal = '{}' WHERE id = $1", [id]));
      expect(edit.message).toMatch(/config-proposal-frozen/);
    });
  });

  // ---- 0280, docs/ADR-0028 ----------------------------------------------------------------------

  it("leaves a kind with nobody standing in, which is not the default delegate (0280)", async () => {
    await inTenant(async (tx) => {
      const id = await propose(tx);
      const recorded = await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsOn: day(0),
        endsOn: day(2),
        delegateRepProfileId: H2,
        noDelegateFor: ["four_eyes", "expense"],
        reason: "annual leave",
        recordedBy: H1,
      });
      expect(recorded.absence.no_delegate_kinds).toEqual(["expense", "four_eyes"]);
      const { rows } = await tx.query<{ kind: string; delegate: string | null }>(
        `SELECT k AS kind, crm.absence_delegate($1, now(), k) AS delegate FROM unnest(crm.approval_kinds()) k ORDER BY k`,
        [H1],
      );
      expect(rows).toEqual([
        { kind: "expense", delegate: null },
        { kind: "four_eyes", delegate: null },
        { kind: "marketing", delegate: H2 },
        { kind: "stock_count", delegate: H2 },
      ]);
      // H2 decides as a holder in their own right, not in H1's name: nobody stands in for H1.
      expect(await deciders(tx, id)).toEqual([{ rep_profile_id: H2, standing: "holder", on_behalf_of: null, away: false }]);

      const both = await refuses(tx, () =>
        recordAbsence(tx, TENANT, {
          repProfileId: H2,
          startsOn: day(0),
          endsOn: day(1),
          fourEyesDelegateRepProfileId: PROP,
          noDelegateFor: ["four_eyes"],
          reason: "annual leave",
          recordedBy: H2,
        }),
      );
      expect((both as RepAbsenceError).code).toBe("kind");
      const unknown = await refuses(tx, () =>
        recordAbsence(tx, TENANT, {
          repProfileId: H2,
          startsOn: day(0),
          endsOn: day(1),
          noDelegateFor: ["holidays" as never],
          reason: "annual leave",
          recordedBy: H2,
        }),
      );
      expect((unknown as RepAbsenceError).code).toBe("kind");
      // The row refuses it too, whatever the caller sends.
      const raw = await refuses(tx, () =>
        tx.query(
          `INSERT INTO crm.rep_absence (tenant_id, rep_profile_id, starts_on, ends_on, reason, recorded_by,
                                        delegate_four_eyes_rep_profile_id, no_delegate_kinds)
           VALUES ($1, $2, $3, $3, 'annual leave', $2, $4, ARRAY['four_eyes'])`,
          [TENANT, H2, day(10), PROP],
        ),
      );
      expect((raw as RepAbsenceError).code).toBe("kind");
    });
  });

  it("tells a holder again when they are later named as delegate, once per absent holder (0280)", async () => {
    await inTenant(async (tx) => {
      const id = await propose(tx);
      await notifyPendingApprovals(tx, TENANT);
      const told = async (): Promise<{ recipient_rep_profile_id: string; dedup_key: string; body: string }[]> =>
        (
          await tx.query(
            `SELECT recipient_rep_profile_id, dedup_key, body FROM crm.notification
              WHERE kind = 'config_change_awaiting_approval' ORDER BY created_at, id`,
          )
        ).rows;
      expect((await told()).map((r) => r.recipient_rep_profile_id).sort()).toEqual([H1, H2].sort());

      await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsOn: day(0),
        endsOn: day(2),
        fourEyesDelegateRepProfileId: H2,
        reason: "annual leave",
        recordedBy: H1,
      });
      await notifyPendingApprovals(tx, TENANT);
      const after = await told();
      const forH2 = after.filter((r) => r.recipient_rep_profile_id === H2);
      expect(forH2.map((r) => r.dedup_key).sort()).toEqual([`config_proposal:${id}:awaiting`, `config_proposal:${id}:awaiting:for:${H1}`]);
      expect(forH2.find((r) => r.dedup_key.endsWith(`:for:${H1}`))!.body).toMatch(/Hana One is away and named you/);
      // Once: another sweep tells nobody.
      expect((await notifyPendingApprovals(tx, TENANT)).notified).toBe(0);
    });
  });

  it("reads a part-day absence in the absent person's own time zone, else the company's (0280)", async () => {
    await inTenant(async (tx) => {
      await withAttribution(tx, { repProfileId: PROP, reason: "setting the company's time zone" }, (a) =>
        setCompanyTimeZone(a, TENANT, "Asia/Riyadh"),
      );
      expect(await personCalendar(tx, H1)).toMatchObject({ time_zone: "Asia/Riyadh", own: false });
      const set = await setPersonTimeZone(tx, TENANT, H1, "Asia/Dubai", H1);
      expect(set).toMatchObject({ time_zone: "Asia/Dubai", own: true, company_time_zone: "Asia/Riyadh" });

      const dubai = await recordAbsence(tx, TENANT, {
        repProfileId: H1,
        startsAt: "2027-01-10T09:00",
        endsAt: "2027-01-10T13:00",
        reason: "the dentist",
        recordedBy: H1,
      });
      // Dubai is UTC+4, Riyadh UTC+3.
      expect(dubai.absence).toMatchObject({ starts_at: "2027-01-10T05:00:00Z", ends_at: "2027-01-10T09:00:00Z", time_zone: "Asia/Dubai" });
      const riyadh = await recordAbsence(tx, TENANT, {
        repProfileId: H2,
        startsAt: "2027-01-10T09:00",
        endsAt: "2027-01-10T13:00",
        reason: "the dentist",
        recordedBy: H2,
      });
      expect(riyadh.absence).toMatchObject({ starts_at: "2027-01-10T06:00:00Z", time_zone: "Asia/Riyadh" });
      const { rows } = await tx.query<{ until: string | null }>(
        `SELECT crm.absence_until($1, '2027-01-10T07:00:00Z') AS until`,
        [H1],
      );
      expect(rows[0]!.until).toBe("2027-01-10 13:00 (Asia/Dubai)");

      // Somebody who may not record H1's absences may not set their zone either; a made-up zone is refused.
      expect(((await refuses(tx, () => setPersonTimeZone(tx, TENANT, H1, "Europe/London", X))) as RepAbsenceError).code).toBe(
        "not_allowed",
      );
      expect(((await refuses(tx, () => setPersonTimeZone(tx, TENANT, H1, "Mars/Olympus", H1))) as RepAbsenceError).code).toBe(
        "time_zone",
      );
      // An administrator may; clearing goes back to the company's, and keeps the absence's zone.
      await setPersonTimeZone(tx, TENANT, H1, "Europe/London", H2);
      expect(await setPersonTimeZone(tx, TENANT, H1, null, H1)).toMatchObject({ time_zone: "Asia/Riyadh", own: false });
      const kept = await tx.query<{ time_zone: string }>("SELECT time_zone FROM crm.rep_absence WHERE id = $1", [dubai.absence.id]);
      expect(kept.rows[0]!.time_zone).toBe("Asia/Dubai");
    });
  });
});
