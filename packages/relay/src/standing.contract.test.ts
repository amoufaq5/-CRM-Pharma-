import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import {
  ErpClient,
  type ErpStandingObservation,
  type FetchLike,
  type NextAgentCheck,
  type TenantCredential,
  type WriteProbe,
} from "@crm/acl";
import { ERP_SCHEMA_FIXTURE } from "@crm/acl/fixtures";
import { withTenantContext } from "@crm/db";
import { appPool, fixtureApprovers, registerFixtureTenant, TENANT_ERP_STANDING as TENANT } from "@crm/db/testing";

import { checkErpConnection, summariseErpConnection, type ErpConnectionProbe } from "./connection.js";
import { OutboxRelay, type RelayEvent } from "./relay.js";

/**
 * What the CRM does when its ERP tenant is suspended, queued for deletion, deleted or erased
 * (migration 0093, docs/ADR-0004), against a real Postgres.
 *
 * The ERP's agent cannot read the tombstone route, so everything here is inferred from what an
 * agent CAN see: the tenant-status gate's 403 on a write, and its key starting to answer 401.
 */
const AGENT = "a0930000-0000-4000-8000-0000000000b1";
const NEXT = "a0930000-0000-4000-8000-0000000000b2";

const gate403 = (status: string, reason = "tenant_writes_blocked") => ({
  status: 403,
  body: {
    type: "https://crossengin.dev/problems/tenant-lifecycle-state",
    title: "Workspace unavailable",
    status: 403,
    detail: `This workspace is ${status}.`,
    tenantStatus: status,
    reason,
  },
});

const observe = (state: ErpStandingObservation["state"], erpStatus: string | null = null): WriteProbe => ({
  agentId: AGENT,
  // A fixture builds the union member from its parts; the cast is the fixture saying it
  // pairs a state with a status the way the ERP does, which the contract checks on write.
  observation: {
    state,
    erpStatus,
    reason: state,
    detail: `probe: ${state}`,
  } as ErpStandingObservation,
});

/** A scripted ERP for `checkErpConnection`: each call takes the next probe answer. */
function scripted(
  probes: WriteProbe[],
  next: NextAgentCheck = { kind: "none" },
): ErpConnectionProbe & { probes: number; checks: number } {
  const queue = [...probes];
  const p = {
    probes: 0,
    checks: 0,
    probeWritePath: (): Promise<WriteProbe> => {
      p.probes += 1;
      return Promise.resolve(queue.shift() ?? observe("open"));
    },
    verifyNextAgent: (): Promise<NextAgentCheck> => {
      p.checks += 1;
      return Promise.resolve(next);
    },
  };
  return p;
}

describe("an ERP tenant's standing (0093)", () => {
  let pool: Pool;
  let admin: PoolClient;
  let admins: { proposer: string; approver: string };
  let clock = new Date("2026-12-01T09:00:00Z");
  const now = (): Date => clock;
  const later = (ms: number): void => {
    clock = new Date(clock.getTime() + ms);
  };

  const sql = <T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> =>
    withTenantContext(admin, TENANT, async (tx) => (await tx.query<T>(text, params)).rows);

  const standing = async (): Promise<{ state: string; erp_status: string | null } | undefined> =>
    (await sql<{ state: string; erp_status: string | null }>(
      "SELECT state, erp_status FROM crm.erp_tenant_standing WHERE tenant_id = $1",
      [TENANT],
    ))[0];

  const notices = async (): Promise<Array<{ subject: string; severity: string }>> =>
    sql<{ subject: string; severity: string }>(
      `SELECT subject, severity FROM crm.notification
        WHERE tenant_id = $1 AND kind = 'erp_tenant_standing_changed' AND recipient_rep_profile_id = $2
        ORDER BY created_at, id`,
      [TENANT, admins.approver],
    );

  beforeAll(async () => {
    pool = appPool();
    admin = await pool.connect();
    await registerFixtureTenant(admin, TENANT, "relay — ERP standing");
    admins = await withTenantContext(admin, TENANT, (tx) => fixtureApprovers(tx, TENANT, "administrator"));
  });

  afterAll(async () => {
    await sql("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
    admin.release();
    await pool.end();
  });

  beforeEach(async () => {
    clock = new Date(clock.getTime() + 86_400_000); // a fresh day: dedup keys never collide across tests
    await sql("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
    await sql("DELETE FROM crm.erp_tenant_standing WHERE tenant_id = $1", [TENANT]);
    await sql("DELETE FROM crm.notification WHERE tenant_id = $1 AND kind = 'erp_tenant_standing_changed'", [TENANT]);
    await sql("DELETE FROM crm.erp_service_principal WHERE tenant_id = $1", [TENANT]);
    await sql("INSERT INTO crm.erp_service_principal (tenant_id, agent_id) VALUES ($1, $2)", [TENANT, AGENT]);
  });

  describe("crm.record_erp_standing", () => {
    const record = async (state: string, erpStatus: string | null = null) =>
      (
        await sql<{ previous_state: string | null; current_state: string; changed: boolean }>(
          "SELECT previous_state, current_state, changed FROM crm.record_erp_standing($1, $2, $3, 'r', 'd', now() + interval '5 minutes')",
          [TENANT, state, erpStatus],
        )
      )[0]!;

    it("reads a 401 after the gate said `pending_deletion` as a presumed erasure, and a bare 401 as a refused key", async () => {
      expect(await record("key_refused")).toMatchObject({ previous_state: null, current_state: "key_refused", changed: true });
      await sql("DELETE FROM crm.erp_tenant_standing WHERE tenant_id = $1", [TENANT]);
      await record("writes_blocked", "pending_deletion");
      expect(await record("key_refused")).toMatchObject({ previous_state: "writes_blocked", current_state: "presumed_erased" });
      // Once presumed, a further 401 keeps the presumption rather than downgrading it.
      expect(await record("key_refused")).toMatchObject({ current_state: "presumed_erased", changed: false });
      expect((await standing())?.erp_status).toBe("pending_deletion");
    });

    it("keeps the prior state on an `unknown` probe — a network blip is not a release", async () => {
      await record("writes_blocked", "suspended");
      expect(await record("unknown")).toMatchObject({ current_state: "writes_blocked", changed: false });
    });

    it("refuses an ERP status on a state that cannot carry one, and an unknown state", async () => {
      await expect(record("open", "suspended")).rejects.toThrow();
      await expect(record("bogus")).rejects.toThrow();
    });

    it("logs each change and only the changes", async () => {
      await record("open");
      await record("open");
      await record("writes_blocked", "suspended");
      await record("writes_blocked", "suspended");
      await record("open");
      const log = await sql<{ to_state: string }>(
        "SELECT to_state FROM crm.erp_tenant_standing_change WHERE tenant_id = $1 AND at >= now() - interval '1 minute' ORDER BY at, id",
        [TENANT],
      );
      expect(log.slice(-3).map((r) => r.to_state)).toEqual(["open", "writes_blocked", "open"]);
    });
  });

  describe("checkErpConnection — the scheduler's pass", () => {
    it("tells every administrator once when the ERP suspends the tenant, and again when it is released", async () => {
      const probe = scripted([observe("writes_blocked", "suspended"), observe("writes_blocked", "suspended"), observe("open")]);
      const opts = { pool, client: probe, now };

      const first = await checkErpConnection(opts, TENANT);
      expect(first).toMatchObject({ standing: "writes_blocked", standingChanged: true, notified: 2 });
      expect(summariseErpConnection(first)).toContain("HELD=writes_blocked");

      // Not yet due: no probe at all.
      const idle = await checkErpConnection(opts, TENANT);
      expect(idle.standingChanged).toBe(false);
      expect(probe.probes).toBe(1);

      later(5 * 60_000);
      const again = await checkErpConnection(opts, TENANT);
      expect(again).toMatchObject({ standing: "writes_blocked", standingChanged: false, notified: 0 });

      later(5 * 60_000);
      const released = await checkErpConnection(opts, TENANT);
      expect(released).toMatchObject({ standing: "open", standingChanged: true, notified: 2, confirmed: true });

      expect((await notices()).map((n) => n.severity)).toEqual(["warning", "info"]);
    });

    it("says nothing about a first healthy probe — nobody needs a notice that nothing is wrong", async () => {
      const r = await checkErpConnection({ pool, client: scripted([observe("open")]), now }, TENANT);
      expect(r).toMatchObject({ standing: "open", standingChanged: true, notified: 0 });
      expect(await notices()).toEqual([]);
    });

    it("walks a deletion: queued (urgent), then the key refused (presumed erased, urgent)", async () => {
      const probe = scripted([observe("writes_blocked", "pending_deletion"), observe("key_refused")]);
      await checkErpConnection({ pool, client: probe, now }, TENANT);
      later(5 * 60_000);
      const erased = await checkErpConnection({ pool, client: probe, now }, TENANT);
      expect(erased.standing).toBe("presumed_erased");
      const told = await notices();
      expect(told.map((n) => n.severity)).toEqual(["urgent", "urgent"]);
      expect(told[0]!.subject).toMatch(/queued this workspace for deletion/);
      expect(told[1]!.subject).toMatch(/erased/);
    });

    it("verifies a staged rotation and records the answer; an unreachable ERP records nothing", async () => {
      await sql(
        "SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', 'quarterly rotation for the standing test')",
        [TENANT, NEXT],
      );
      const unreachable = scripted([], { kind: "unreachable", agentId: NEXT, detail: "fetch failed" });
      await checkErpConnection({ pool, client: unreachable, now }, TENANT);
      expect((await sql("SELECT next_verified_at, next_refusal FROM crm.erp_service_principal WHERE tenant_id = $1", [TENANT]))[0]).toEqual({
        next_verified_at: null,
        next_refusal: null,
      });

      const ok = scripted([], {
        kind: "verified",
        agentId: NEXT,
        self: { agentId: NEXT, name: "crm", roles: ["erp_viewer"], automaticWrites: [] },
      });
      const r = await checkErpConnection({ pool, client: ok, now: () => new Date() }, TENANT);
      expect(r.rotation).toMatchObject({ kind: "verified", agentId: NEXT });
      expect(
        (await sql<{ next_verified_roles: string[] }>(
          "SELECT next_verified_roles FROM crm.erp_service_principal WHERE tenant_id = $1",
          [TENANT],
        ))[0]!.next_verified_roles,
      ).toEqual(["erp_viewer"]);
    });

    it("probes on the next pass after a switch, not at the schedule's turn, and confirms the new agent", async () => {
      // A first healthy probe as the current agent puts the next one fifteen minutes away.
      await checkErpConnection({ pool, client: scripted([observe("open")]), now }, TENANT);
      await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', 'quarterly rotation for the standing test')", [TENANT, NEXT]);
      const verified = scripted([], {
        kind: "verified",
        agentId: NEXT,
        self: { agentId: NEXT, name: "crm-next", roles: ["erp_viewer"], automaticWrites: [] },
      });
      await checkErpConnection({ pool, client: verified, now }, TENANT);
      await sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', 'switch after a verified check')", [TENANT, NEXT]);

      // Not due by the schedule, yet probed: the switch is awaiting the evidence that the CRM
      // now acts as the new agent, and that evidence is what lets the old agent be retired.
      const asNext: WriteProbe = { agentId: NEXT, observation: observe("open").observation };
      const probe = scripted([asNext, asNext]);
      const r = await checkErpConnection({ pool, client: probe, now }, TENANT);
      expect(probe.probes).toBe(1);
      expect(r.confirmed).toBe(true);
      expect(
        (await sql<{ current_confirmed_at: Date | null }>(
          "SELECT current_confirmed_at FROM crm.erp_service_principal WHERE tenant_id = $1",
          [TENANT],
        ))[0]!.current_confirmed_at,
      ).not.toBeNull();

      // Confirmed, so the schedule applies again.
      await checkErpConnection({ pool, client: probe, now }, TENANT);
      expect(probe.probes).toBe(1);
    });

    it("probes a held tenant's unconfirmed switch once, then keeps to the held schedule", async () => {
      await checkErpConnection({ pool, client: scripted([observe("open")]), now }, TENANT);
      await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', 'quarterly rotation for the standing test')", [TENANT, NEXT]);
      await checkErpConnection(
        {
          pool,
          client: scripted([], { kind: "verified", agentId: NEXT, self: { agentId: NEXT, name: "n", roles: [], automaticWrites: [] } }),
          now,
        },
        TENANT,
      );
      await sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', 'switch after a verified check')", [TENANT, NEXT]);
      const probe = scripted([observe("writes_blocked", "suspended"), observe("writes_blocked", "suspended")]);
      const held = await checkErpConnection({ pool, client: probe, now }, TENANT);
      expect(held).toMatchObject({ standing: "writes_blocked", confirmed: false });
      await checkErpConnection({ pool, client: probe, now }, TENANT);
      expect(probe.probes).toBe(1);
    });

    it("skips a tenant whose ERP principal is disabled", async () => {
      await sql("UPDATE crm.erp_service_principal SET enabled = false WHERE tenant_id = $1", [TENANT]);
      const probe = scripted([observe("writes_blocked", "suspended")]);
      const r = await checkErpConnection({ pool, client: probe, now }, TENANT);
      expect(r.standing).toBeNull();
      expect(probe.probes).toBe(0);
    });
  });

  describe("the relay under a held standing", () => {
    const enqueue = (n: number) =>
      withTenantContext(admin, TENANT, async (tx) => {
        for (let i = 0; i < n; i++) {
          await tx.query(
            `INSERT INTO crm.outbox
               (tenant_id, entity, operation, payload, target_record_id, source_table, source_id, next_attempt_at)
             VALUES ($1, 'Item', 'create', '{"sku":"A","name":"Widget"}'::jsonb, $2, 'crm.expense_claim', gen_random_uuid(), now() - interval '1 minute')`,
            [TENANT, `crm_held_${String(i)}_${Math.random().toString(36).slice(2, 8)}`],
          );
        }
      });

    const erp = (reply: () => { status: number; body: unknown }): { client: ErpClient; posts: number } => {
      const state = { posts: 0 };
      const fetchImpl: FetchLike = (url, init) => {
        let r: { status: number; body: unknown };
        if (url.endsWith("/v1/meta/schema")) r = { status: 200, body: ERP_SCHEMA_FIXTURE };
        else {
          if (init.method === "POST") state.posts += 1;
          r = reply();
        }
        return Promise.resolve({ status: r.status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(r.body)) });
      };
      const credential: TenantCredential = { token: () => Promise.resolve("t") };
      const client = new ErpClient({ baseUrl: "https://erp.example", credential, fetch: fetchImpl });
      return {
        client,
        get posts() {
          return state.posts;
        },
      };
    };

    it("claims nothing while the standing holds writes, and drains once it is released", async () => {
      await enqueue(2);
      await sql("SELECT * FROM crm.record_erp_standing($1, 'writes_blocked', 'suspended', 'r', 'd', now() + interval '5 minutes')", [TENANT]);
      const fake = erp(() => ({ status: 201, body: { id: "x" } }));
      const held = await new OutboxRelay({ pool, client: fake.client, workerId: "w" }).drainTenant(TENANT);
      expect(held).toMatchObject({ held: "writes_blocked", claimed: 0 });
      expect(fake.posts).toBe(0);

      await sql("SELECT * FROM crm.record_erp_standing($1, 'open', NULL, 'r', 'd', now() + interval '15 minutes')", [TENANT]);
      const ran = await new OutboxRelay({ pool, client: fake.client, workerId: "w" }).drainTenant(TENANT);
      expect(ran.held).toBeNull();
      expect(ran.claimed).toBe(2);
      expect(fake.posts).toBe(2);
    });

    it("holds the row the gate refused and the rest of the batch, giving the attempt back, and records the standing", async () => {
      await enqueue(3);
      const fake = erp(() => gate403("pending_deletion"));
      const events: RelayEvent[] = [];
      const result = await new OutboxRelay({ pool, client: fake.client, workerId: "w", onEvent: (e) => events.push(e) }).drainTenant(TENANT);
      expect(result).toMatchObject({ held: "writes_blocked", heldRows: 3 });
      // One write reached the gate; the other two never left.
      expect(fake.posts).toBe(1);
      expect(events.filter((e) => e.type === "held")).toHaveLength(3);
      const rows = await sql<{ state: string; attempts: number; dead: boolean }>(
        "SELECT state, attempts, (state = 'dead') AS dead FROM crm.outbox WHERE tenant_id = $1",
        [TENANT],
      );
      expect(rows.every((r) => r.state === "pending" && r.attempts === 0)).toBe(true);
      expect(await standing()).toEqual({ state: "writes_blocked", erp_status: "pending_deletion" });
      expect((await notices()).map((n) => n.severity)).toEqual(["urgent"]);
    });

    it("does not hold for a refusal that is about the write — a 422 is the row's own failure", async () => {
      await enqueue(1);
      const fake = erp(() => ({ status: 422, body: { error: "validation_failed", detail: "sku" } }));
      const result = await new OutboxRelay({ pool, client: fake.client, workerId: "w" }).drainTenant(TENANT);
      expect(result.held).toBeNull();
      expect(result.heldRows).toBe(0);
      expect(await standing()).toBeUndefined();
    });
  });
});
