import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, registerFixtureTenant, TENANT_AGENT_ROTATION as TENANT } from "@crm/db/testing";

import { parseAgentKeys, TenantErpCredential } from "./agent-key.js";
import { PostgresServiceRoleSource } from "./role-source.js";

/**
 * Rotating the CRM's ERP agent with an overlap (migration 0092, docs/ADR-0004).
 *
 * The ERP revokes an agent's old token the instant it rotates it, so the only overlap there is
 * is a SECOND agent. These tests walk the procedure against a real Postgres — stage, verify,
 * switch, confirm — and check at each step which key the CRM presents: the point of the
 * procedure is that at no step is there no working key.
 */
describe("rotating the CRM's ERP agent (0092)", () => {
  const OLD = "a0920000-0000-4000-8000-0000000000a1";
  const NEW = "a0920000-0000-4000-8000-0000000000a2";
  const OTHER = "a0920000-0000-4000-8000-0000000000a3";
  const key = (agent: string, c: string): string => `cea_${TENANT}_${agent}_${c.repeat(43)}`;
  const REASON = "quarterly agent rotation, ticket OPS-42";

  let pool: Pool;
  let fixture: PoolClient;

  const sql = <T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> =>
    withTenantContext(fixture, TENANT, async (tx) => (await tx.query<T>(text, params)).rows);

  const row = async (): Promise<Record<string, unknown>> =>
    (
      await sql(
        `SELECT agent_id::text, next_agent_id::text, previous_agent_id::text, next_verified_at,
                next_verified_roles, next_refusal, switched_at, current_confirmed_at
           FROM crm.erp_service_principal WHERE tenant_id = $1`,
        [TENANT],
      )
    )[0]!;

  const events = async (): Promise<string[]> =>
    (
      await sql<{ event: string; agent_id: string }>(
        "SELECT event, agent_id::text FROM crm.erp_agent_rotation_event WHERE tenant_id = $1 ORDER BY at, id",
        [TENANT],
      )
    ).map((r) => `${r.event}:${r.agent_id === OLD ? "old" : r.agent_id === NEW ? "new" : r.agent_id}`);

  beforeAll(async () => {
    pool = appPool();
    fixture = await pool.connect();
    await registerFixtureTenant(fixture, TENANT, "credential — agent rotation");
  });

  beforeEach(async () => {
    // The event log is append-only for the app role, so each test gets a fresh principal and
    // reads the log only from what it appended (events are compared as a suffix below).
    await sql("DELETE FROM crm.erp_service_principal WHERE tenant_id = $1", [TENANT]);
    await sql("INSERT INTO crm.erp_service_principal (tenant_id, agent_id) VALUES ($1, $2)", [TENANT, OLD]);
  });

  afterAll(async () => {
    await sql("DELETE FROM crm.erp_service_principal WHERE tenant_id = $1", [TENANT]);
    fixture.release();
    await pool.end();
  });

  const credential = (keys: string): { cred: TenantErpCredential; source: PostgresServiceRoleSource } => {
    const source = new PostgresServiceRoleSource({ pool, cacheTtlMs: 600_000 });
    return { cred: new TenantErpCredential({ principals: source, agentKeys: parseAgentKeys(keys), service: null }), source };
  };

  it("walks the whole procedure with a working key at every step", async () => {
    const before = (await events()).length;
    const { cred } = credential(`${key(OLD, "O")} ${key(NEW, "N")}`);

    // 0. Both keys loaded, nothing staged: the old agent acts and there is no candidate.
    expect(await cred.authorization(TENANT)).toEqual({ scheme: "agent_key", key: key(OLD, "O") });
    expect(await cred.candidateAuthorization(TENANT)).toBeNull();

    // 1. Stage the new agent. The old one still acts; the new one is now a candidate.
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    cred.invalidate(TENANT);
    expect(await cred.authorization(TENANT)).toEqual({ scheme: "agent_key", key: key(OLD, "O") });
    expect(await cred.candidateAuthorization(TENANT)).toEqual({ agentId: NEW, key: key(NEW, "N") });

    // 2. Switching before a verification is refused by name.
    await expect(
      sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]),
    ).rejects.toThrow(/erp-agent-rotation-unverified/);

    // 3. The scheduler verifies it. Repeating the same answer logs once.
    for (let i = 0; i < 3; i++) {
      const [r] = await sql<{ ok: boolean }>(
        "SELECT crm.record_next_erp_agent_check($1, $2, $3, NULL) AS ok",
        [TENANT, NEW, ["erp_viewer", "warehouse_clerk"]],
      );
      expect(r!.ok).toBe(true);
    }
    expect((await row())["next_verified_roles"]).toEqual(["erp_viewer", "warehouse_clerk"]);

    // 4. Switch. The new agent acts on the next call; the old key is still loaded but unused.
    await sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    cred.invalidate(TENANT);
    expect(await cred.authorization(TENANT)).toEqual({ scheme: "agent_key", key: key(NEW, "N") });
    expect(await cred.candidateAuthorization(TENANT)).toBeNull();
    const switched = await row();
    expect(switched).toMatchObject({ agent_id: NEW, previous_agent_id: OLD, next_agent_id: null, current_confirmed_at: null });

    // 5. A confirmation of the OLD agent (a stale cache) is not evidence; the new one's is, once.
    expect((await sql<{ ok: boolean }>("SELECT crm.record_erp_agent_confirmed($1, $2) AS ok", [TENANT, OLD]))[0]!.ok).toBe(false);
    for (let i = 0; i < 2; i++) {
      expect((await sql<{ ok: boolean }>("SELECT crm.record_erp_agent_confirmed($1, $2) AS ok", [TENANT, NEW]))[0]!.ok).toBe(true);
    }
    expect((await row())["current_confirmed_at"]).not.toBeNull();

    // 6. The old key can now leave the file: the new one alone is a complete configuration.
    const after = credential(key(NEW, "N"));
    expect(await after.cred.authorization(TENANT)).toEqual({ scheme: "agent_key", key: key(NEW, "N") });

    expect((await events()).slice(before)).toEqual(["staged:new", "verified:new", "switched:new", "confirmed:new"]);
  });

  it("refuses a switch to an agent the last check refused, and records the refusal once per reason", async () => {
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    const before = (await events()).length;
    await sql("SELECT crm.record_next_erp_agent_check($1, $2, NULL, 'holds erp_admin')", [TENANT, NEW]);
    await sql("SELECT crm.record_next_erp_agent_check($1, $2, NULL, 'holds erp_admin')", [TENANT, NEW]);
    await expect(
      sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]),
    ).rejects.toThrow(/erp-agent-rotation-refused: .*holds erp_admin/);
    // A later clean verification clears the refusal, and the switch is allowed.
    await sql("SELECT crm.record_next_erp_agent_check($1, $2, $3, NULL)", [TENANT, NEW, ["erp_viewer"]]);
    await sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    expect((await events()).slice(before)).toEqual(["refused:new", "verified:new", "switched:new"]);
  });

  it("refuses a switch naming a different agent than the one staged, and a stale verification", async () => {
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    await sql("SELECT crm.record_next_erp_agent_check($1, $2, $3, NULL)", [TENANT, NEW, ["erp_viewer"]]);
    await expect(
      sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, OTHER, REASON]),
    ).rejects.toThrow(/erp-agent-rotation-not-staged/);
    await expect(
      sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', $3, interval '0 seconds')", [TENANT, NEW, REASON]),
    ).rejects.toThrow(/erp-agent-rotation-stale/);
  });

  it("ignores a verification that raced a re-stage — it answered about a different agent", async () => {
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    const [r] = await sql<{ ok: boolean }>(
      "SELECT crm.record_next_erp_agent_check($1, $2, $3, NULL) AS ok",
      [TENANT, OTHER, ["erp_viewer"]],
    );
    expect(r!.ok).toBe(false);
    expect((await row())["next_verified_at"]).toBeNull();
  });

  it("refuses staging the agent already in use, a short reason, and staging on a disabled row's switch", async () => {
    await expect(
      sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, OLD, REASON]),
    ).rejects.toThrow(/erp-agent-rotation-same-agent/);
    await expect(
      sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', 'rotate')", [TENANT, NEW]),
    ).rejects.toThrow(/erp-agent-rotation-reason/);
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    await sql("SELECT crm.record_next_erp_agent_check($1, $2, $3, NULL)", [TENANT, NEW, ["erp_viewer"]]);
    await sql("UPDATE crm.erp_service_principal SET enabled = false WHERE tenant_id = $1", [TENANT]);
    await expect(
      sql("SELECT crm.switch_to_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]),
    ).rejects.toThrow(/erp-agent-rotation-disabled/);
  });

  it("cancels a staged rotation, and says so when there is none", async () => {
    await expect(sql("SELECT crm.cancel_next_erp_agent($1, 'rep:admin', $2)", [TENANT, REASON])).rejects.toThrow(
      /erp-agent-rotation-nothing-staged/,
    );
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    await sql("SELECT crm.cancel_next_erp_agent($1, 'rep:admin', $2)", [TENANT, REASON]);
    expect((await row())["next_agent_id"]).toBeNull();
  });

  it("refuses a verification of both shapes at once, and of neither", async () => {
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    await expect(
      sql("SELECT crm.record_next_erp_agent_check($1, $2, $3, 'no')", [TENANT, NEW, ["erp_viewer"]]),
    ).rejects.toThrow(/check-shape/);
    await expect(sql("SELECT crm.record_next_erp_agent_check($1, $2, NULL, NULL)", [TENANT, NEW])).rejects.toThrow(
      /check-shape/,
    );
  });

  it("keeps the rotation log append-only", async () => {
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    await expect(sql("UPDATE crm.erp_agent_rotation_event SET actor = 'x' WHERE tenant_id = $1", [TENANT])).rejects.toThrow(
      /append-only/,
    );
  });

  it("reports a staged agent with no loaded key as a candidate with no key, never as the current one", async () => {
    await sql("SELECT crm.stage_next_erp_agent($1, $2, 'rep:admin', $3)", [TENANT, NEW, REASON]);
    const { cred } = credential(key(OLD, "O"));
    expect(await cred.candidateAuthorization(TENANT)).toEqual({ agentId: NEW, key: null });
    expect(await cred.authorization(TENANT)).toEqual({ scheme: "agent_key", key: key(OLD, "O") });
  });
});
