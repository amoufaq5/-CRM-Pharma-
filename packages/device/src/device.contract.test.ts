import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { appPool, registerFixtureTenant, testPool, wipeConfigChanges, wipeProposals } from "@crm/db/testing";
import {
  ConfigFourEyesError,
  decideConfigProposal,
  proposeConfigChange,
  withAttribution,
  withTenantContext,
} from "@crm/db";
import { noticeText, raiseNotification, setRepLanguage, type FetchLike } from "@crm/notify";
import { generateKeyPairSync } from "node:crypto";

import { listDevices, registerDevice, revokeDevice } from "./devices.js";
import { PUSH_EXPIRY_MS, PUSH_RETENTION_MS, PushDispatcher } from "./dispatch.js";
import {
  DEFAULT_REFERENCE_BLOCK_HOURS,
  DEFAULT_REFERENCE_WARN_HOURS,
  InvalidOfflinePolicyError,
  offlinePolicy,
  setOfflinePolicy,
} from "./offline-policy.js";
import { PushSender } from "./sender.js";

/**
 * Migrations 0090 and 0091, against a real Postgres — the only place they can be asserted.
 *
 * A partial unique index, a trigger on another package's table, 0061's attribution and 0062's
 * four eyes are all the database's; a fake connection would report each of them as written.
 */
const TENANT = "f0900000-0000-4000-8000-000000000090";
const OTHER = "f0910000-0000-4000-8000-000000000091";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const KEY = JSON.stringify({
  type: "service_account",
  project_id: "crm-push",
  private_key: PEM,
  client_email: "push@crm-push.iam.gserviceaccount.com",
  token_uri: "https://oauth2.example.test/token",
});

const token = (n: string): string => `fcm-token-${n}-${"x".repeat(40)}`;

describe("phones, pushes and the offline policy (0090, 0091)", () => {
  let pool: Pool;
  /** The application identity, for the dispatcher: it refuses a connection RLS would not bind. */
  let app: Pool;
  let client: PoolClient;
  let ada = "";
  let grace = "";
  let outsider = "";
  const now = new Date("2026-12-16T09:00:00Z");

  const inTenant = <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> => withTenantContext(client, TENANT, fn);

  const rep = async (tenant: string, subject: string, name: string): Promise<string> => {
    const { rows } = await withTenantContext(client, tenant, (tx) =>
      tx.query<{ id: string }>(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
         VALUES ($1, $2, $2, $3, 'active')
         ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name
         RETURNING id`,
        [tenant, subject, name],
      ),
    );
    return rows[0]!.id;
  };

  const grant = (tenant: string, holder: string, role: string, grantor: string): Promise<unknown> =>
    withTenantContext(client, tenant, (tx) =>
      tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
         SELECT $1, $2, $3, $4, CURRENT_DATE - 1, 'the device suite needs two compliance officers'
          WHERE NOT EXISTS (SELECT 1 FROM crm.rep_role r WHERE r.tenant_id = $1 AND r.rep_profile_id = $2 AND r.role = $3)`,
        [tenant, holder, role, grantor],
      ),
    );

  const raise = (recipient: string, dedup: string) =>
    inTenant((tx) =>
      raiseNotification(tx, TENANT, {
        recipientRepProfileId: recipient,
        kind: "sample_transfer_awaiting_acceptance",
        severity: "warning",
        text: noticeText("sample_transfer_awaiting_acceptance", { sender: "Dr Layla Haddad", quantity: "3", lotNumber: "L-221" }),
        dedupKey: dedup,
      }),
    );

  const pushes = () =>
    inTenant(async (tx) =>
      (
        await tx.query<{ notification_id: string; device_id: string; state: string; last_error: string | null; attempts: number }>(
          `SELECT notification_id, device_id, state, last_error, attempts FROM crm.push_delivery WHERE tenant_id = $1 ORDER BY seq`,
          [TENANT],
        )
      ).rows,
    );

  const register = (repId: string, installation: string, tok: string, locale: "en" | "ar" = "en") =>
    inTenant((tx) =>
      registerDevice(tx, TENANT, { repProfileId: repId, installationId: installation, platform: "android", token: tok, locale }, now),
    );

  beforeAll(async () => {
    pool = testPool();
    app = appPool();
    client = await pool.connect();
    await registerFixtureTenant(client, TENANT, "device — TENANT");
    await registerFixtureTenant(client, OTHER, "device — OTHER");
    await client.query("SET ROLE crm_app");
    ada = await rep(TENANT, "dev-ada", "Ada Lovelace");
    grace = await rep(TENANT, "dev-grace", "Grace Hopper");
    outsider = await rep(OTHER, "dev-outsider", "Another Tenant's Rep");
    await grant(TENANT, ada, "compliance", grace);
    await grant(TENANT, grace, "compliance", ada);
  });

  const wipe = async (): Promise<void> => {
    for (const tenant of [TENANT, OTHER]) {
      await withTenantContext(client, tenant, async (tx) => {
        await tx.query("DELETE FROM crm.push_delivery WHERE tenant_id = $1", [tenant]);
        await tx.query("DELETE FROM crm.push_device WHERE tenant_id = $1", [tenant]);
        await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [tenant]);
        await wipeProposals(tx, tenant);
        await wipeConfigChanges(tx, tenant);
        await tx.query("DELETE FROM crm.offline_policy WHERE tenant_id = $1", [tenant]);
      });
    }
  };

  beforeEach(wipe);

  afterAll(async () => {
    await wipe();
    for (const tenant of [TENANT, OTHER]) {
      await withTenantContext(client, tenant, async (tx) => {
        await tx.query("ALTER TABLE crm.rep_role DISABLE TRIGGER USER");
        try {
          await tx.query("DELETE FROM crm.rep_role WHERE tenant_id = $1", [tenant]);
        } finally {
          await tx.query("ALTER TABLE crm.rep_role ENABLE TRIGGER USER");
        }
        await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1", [tenant]);
      });
    }
    await client.query("RESET ROLE");
    client.release();
    await pool.end();
    await app.end();
  });

  describe("registering a phone", () => {
    it("registers once, and seeing the same phone again moves nothing but the clock and the language", async () => {
      const first = await register(ada, "install-ada-1", token("a"));
      expect(first.created).toBe(true);
      const again = await register(ada, "install-ada-1", token("a"), "ar");
      expect(again.created).toBe(false);
      expect(again.device.id).toBe(first.device.id);
      expect(again.device.locale).toBe("ar");
      const listed = await inTenant((tx) => listDevices(tx, TENANT, ada));
      expect(listed).toHaveLength(1);
      expect(listed[0]!.tokenSuffix).toBe(token("a").slice(-6));
      expect(JSON.stringify(listed)).not.toContain(token("a"));
    });

    it("replaces a rotated token on the same installation", async () => {
      const first = await register(ada, "install-ada-1", token("a"));
      const rotated = await register(ada, "install-ada-1", token("b"));
      expect(rotated.superseded).toEqual([{ id: first.device.id, reason: "token_rotated" }]);
      expect((await inTenant((tx) => listDevices(tx, TENANT, ada))).map((d) => d.id)).toEqual([rotated.device.id]);
    });

    it("gives a shared phone to whoever signed in last, and stops the previous rep's signals reaching it", async () => {
      const adas = await register(ada, "install-shared", token("shared"));
      await raise(ada, "before-handover");
      expect((await pushes()).map((p) => p.state)).toEqual(["pending"]);

      const graces = await register(grace, "install-shared", token("shared"));
      expect(graces.superseded).toEqual([{ id: adas.device.id, reason: "reassigned" }]);
      // Ada's queued push is not sent to a phone Grace now holds.
      expect(await pushes()).toMatchObject([{ state: "skipped" }]);
      expect(await inTenant((tx) => listDevices(tx, TENANT, ada))).toEqual([]);

      // And a new signal for Ada does not reach it at all.
      await raise(ada, "after-handover");
      expect(await pushes()).toHaveLength(1);
    });

    it("lets the database refuse two live rows for one token, if a caller skipped the store", async () => {
      await register(ada, "install-ada-1", token("dup"));
      await expect(
        inTenant((tx) =>
          tx.query(
            `INSERT INTO crm.push_device (tenant_id, rep_profile_id, installation_id, platform, token)
             VALUES ($1, $2, 'install-other', 'ios', $3)`,
            [TENANT, grace, token("dup")],
          ),
        ),
      ).rejects.toThrow(/uq_push_device_live_token/);
    });

    it("ends a registration on sign-out, skips what was queued for it, and is idempotent", async () => {
      await register(ada, "install-ada-1", token("a"));
      await raise(ada, "queued");
      expect(await inTenant((tx) => revokeDevice(tx, TENANT, ada, "install-ada-1", "signed_out", now))).toBe(1);
      expect(await inTenant((tx) => revokeDevice(tx, TENANT, ada, "install-ada-1", "signed_out", now))).toBe(0);
      expect(await pushes()).toMatchObject([{ state: "skipped" }]);
      const row = await inTenant(async (tx) =>
        (await tx.query<{ revoked_reason: string }>(`SELECT revoked_reason FROM crm.push_device WHERE tenant_id = $1`, [TENANT])).rows,
      );
      expect(row).toEqual([{ revoked_reason: "signed_out" }]);
    });

    it("is invisible from another tenant", async () => {
      await register(ada, "install-ada-1", token("a"));
      const seen = await withTenantContext(client, OTHER, async (tx) =>
        (await tx.query(`SELECT 1 FROM crm.push_device`)).rows.length,
      );
      expect(seen).toBe(0);
      expect(outsider).not.toBe("");
    });
  });

  describe("every notification also goes to the recipient's phones", () => {
    it("queues one push per live device, carrying only the id and the kind", async () => {
      await register(ada, "install-ada-1", token("a"));
      await register(ada, "install-ada-2", token("b"));
      await register(grace, "install-grace", token("g"));
      const raised = await raise(ada, "fan-out");
      const rows = await pushes();
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((r) => r.notification_id))).toEqual(new Set([raised.id]));
      const columns = await inTenant(async (tx) =>
        (
          await tx.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'push_delivery'`,
          )
        ).rows.map((r) => r.column_name),
      );
      for (const leak of ["subject", "body", "payload"]) expect(columns).not.toContain(leak);
    });

    it("queues nothing a second time for a signal that was already raised", async () => {
      await register(ada, "install-ada-1", token("a"));
      await raise(ada, "same-key");
      await raise(ada, "same-key");
      expect(await pushes()).toHaveLength(1);
    });
  });

  describe("draining the push queue", () => {
    const fcm = (answer: (n: number) => { status: number; body: unknown }) => {
      const sent: string[] = [];
      const fetch: FetchLike = async (url, init) => {
        if (url.startsWith("https://oauth2.example.test")) {
          return { status: 200, text: async () => JSON.stringify({ access_token: "ya29.t", expires_in: 3600 }) };
        }
        sent.push(init.body);
        const a = answer(sent.length);
        return { status: a.status, text: async () => JSON.stringify(a.body) };
      };
      return { fetch, sent };
    };
    const dispatcher = (fetch: FetchLike, at: Date = now) =>
      new PushDispatcher({
        pool: app,
        sender: new PushSender({ fetch, env: { FCM_KEY: KEY } }),
        secretEnv: "FCM_KEY",
        now: () => at,
        random: () => 0.5,
      });

    it("delivers, records when the phone last got one, and sends nothing personal", async () => {
      await register(ada, "install-ada-1", token("a"), "ar");
      await raise(ada, "deliver");
      const f = fcm(() => ({ status: 200, body: { name: "m/1" } }));
      const r = await dispatcher(f.fetch, new Date()).drainTenant(TENANT);
      expect(r).toMatchObject({ claimed: 1, delivered: 1, pending: 0 });
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).not.toContain("Layla");
      expect(f.sent[0]).not.toContain("L-221");
      expect(f.sent[0]).toContain("عينات بانتظار قبولك");
      const devices = await inTenant((tx) => listDevices(tx, TENANT, ada));
      expect(devices[0]!.lastPushAt).not.toBeNull();
    });

    it("titles the push in the language the reader chose, over the phone's, and the phone's when they never chose", async () => {
      // A phone set to Arabic, a reader who chose English in the app (docs/ADR-0029).
      await register(ada, "install-ada-1", token("a"), "ar");
      await inTenant((tx) => setRepLanguage(tx, TENANT, ada, "en"));
      try {
        await raise(ada, "chosen-en");
        const chosen = fcm(() => ({ status: 200, body: { name: "m/1" } }));
        expect(await dispatcher(chosen.fetch, new Date()).drainTenant(TENANT)).toMatchObject({ delivered: 1 });
        expect(chosen.sent[0]).toContain("Samples are waiting for you to accept");
        expect(chosen.sent[0]).not.toContain("عينات بانتظار قبولك");

        // The choice cleared: the phone's language again, not the company's or English.
        await inTenant((tx) => setRepLanguage(tx, TENANT, ada, null));
        await raise(ada, "phone-ar");
        const phone = fcm(() => ({ status: 200, body: { name: "m/2" } }));
        expect(await dispatcher(phone.fetch, new Date()).drainTenant(TENANT)).toMatchObject({ delivered: 1 });
        expect(phone.sent[0]).toContain("عينات بانتظار قبولك");
      } finally {
        await inTenant((tx) => setRepLanguage(tx, TENANT, ada, null));
      }
    });

    it("ends a registration FCM says is uninstalled, and skips its other queued pushes", async () => {
      await register(ada, "install-ada-1", token("a"));
      await raise(ada, "gone-1");
      await raise(ada, "gone-2");
      const f = fcm(() => ({
        status: 404,
        body: { error: { status: "NOT_FOUND", message: "not found", details: [{ errorCode: "UNREGISTERED" }] } },
      }));
      const d = dispatcher(f.fetch, new Date());
      const r = await d.drainTenant(TENANT);
      expect(r.revoked).toBe(1);
      expect(f.sent).toHaveLength(1);
      expect((await pushes()).map((p) => p.state).sort()).toEqual(["dead", "skipped"]);
      expect(await inTenant((tx) => listDevices(tx, TENANT, ada))).toEqual([]);
    });

    it("retries a transient failure with backoff rather than at once", async () => {
      await register(ada, "install-ada-1", token("a"));
      await raise(ada, "retry");
      const at = new Date();
      const f = fcm(() => ({ status: 503, body: { error: { status: "UNAVAILABLE" } } }));
      expect((await dispatcher(f.fetch, at).drainTenant(TENANT)).retried).toBe(1);
      // Same instant: nothing is due yet.
      expect((await dispatcher(f.fetch, at).drainTenant(TENANT)).claimed).toBe(0);
      expect(await pushes()).toMatchObject([{ state: "pending", attempts: 1 }]);
    });

    it("skips a push for a notification the rep has already read", async () => {
      await register(ada, "install-ada-1", token("a"));
      const raised = await raise(ada, "read-first");
      await inTenant((tx) => tx.query(`UPDATE crm.notification SET read_at = now() WHERE id = $1`, [raised.id]));
      const f = fcm(() => ({ status: 200, body: {} }));
      const r = await dispatcher(f.fetch, new Date()).drainTenant(TENANT);
      expect(r).toMatchObject({ claimed: 0, skipped: 1 });
      expect(f.sent).toHaveLength(0);
      expect(await pushes()).toMatchObject([{ state: "skipped", last_error: "the notification was already read" }]);
    });

    it("expires a push that could not leave within a day, rather than buzzing about old news", async () => {
      await register(ada, "install-ada-1", token("a"));
      await raise(ada, "stale");
      const later = new Date(Date.now() + PUSH_EXPIRY_MS + 60_000);
      const f = fcm(() => ({ status: 200, body: {} }));
      const r = await dispatcher(f.fetch, later).drainTenant(TENANT);
      expect(r).toMatchObject({ claimed: 0, expired: 1 });
      expect(f.sent).toHaveLength(0);
    });

    it("with no FCM credential, sends nothing and still expires and prunes, so the queue cannot grow for ever", async () => {
      await register(ada, "install-ada-1", token("a"));
      await raise(ada, "no-credential");
      const sweep = (at: Date) => new PushDispatcher({ pool: app, sender: null, secretEnv: "FCM_KEY", now: () => at });
      expect(await sweep(new Date()).drainTenant(TENANT)).toMatchObject({ claimed: 0, delivered: 0, pending: 1 });
      const r = await sweep(new Date(Date.now() + PUSH_EXPIRY_MS + 60_000)).drainTenant(TENANT);
      expect(r).toMatchObject({ claimed: 0, expired: 1, pending: 0 });
      const gone = await sweep(new Date(Date.now() + PUSH_EXPIRY_MS + PUSH_RETENTION_MS + 120_000)).drainTenant(TENANT);
      expect(gone.pruned).toBe(1);
      expect(await pushes()).toEqual([]);
    });
  });

  describe("the offline policy", () => {
    const asAda = <T>(fn: (tx: PoolClient) => Promise<T>, proposalId?: string) =>
      inTenant((tx) =>
        withAttribution(tx, { repProfileId: ada, reason: "setting the phone policy for the suite", ...(proposalId ? { proposalId } : {}) }, fn),
      );

    it("reads the recommended defaults until a tenant sets its own, and provisions nothing by reading", async () => {
      const policy = await inTenant((tx) => offlinePolicy(tx, TENANT));
      expect(policy).toEqual({ referenceWarnHours: 24, referenceBlockHours: 168, configured: false, updatedAt: null });
      expect([DEFAULT_REFERENCE_WARN_HOURS, DEFAULT_REFERENCE_BLOCK_HOURS]).toEqual([24, 168]);
      const rows = await inTenant(async (tx) => (await tx.query(`SELECT 1 FROM crm.offline_policy`)).rows.length);
      expect(rows).toBe(0);
    });

    it("matches the migration's own column defaults", async () => {
      const defaults = await inTenant(async (tx) =>
        (
          await tx.query<{ column_name: string; column_default: string }>(
            `SELECT column_name, column_default FROM information_schema.columns
              WHERE table_schema = 'crm' AND table_name = 'offline_policy' AND column_name LIKE 'reference_%'`,
          )
        ).rows,
      );
      expect(Object.fromEntries(defaults.map((d) => [d.column_name, Number(d.column_default)]))).toEqual({
        reference_warn_hours: DEFAULT_REFERENCE_WARN_HOURS,
        reference_block_hours: DEFAULT_REFERENCE_BLOCK_HOURS,
      });
    });

    it("moves the warning on one signature, and records who and why", async () => {
      const policy = await asAda((tx) => setOfflinePolicy(tx, TENANT, { referenceWarnHours: 12 }));
      expect(policy).toMatchObject({ referenceWarnHours: 12, referenceBlockHours: 168, configured: true });
      const log = await inTenant(async (tx) =>
        (
          await tx.query<{ changed_by: string; changed_columns: string[] }>(
            `SELECT changed_by, changed_columns FROM crm.config_change WHERE tenant_id = $1 AND table_name = 'offline_policy'`,
            [TENANT],
          )
        ).rows,
      );
      expect(log).toEqual([{ changed_by: ada, changed_columns: ["reference_warn_hours"] }]);
    });

    it("refuses a change nobody signed", async () => {
      await expect(inTenant((tx) => setOfflinePolicy(tx, TENANT, { referenceWarnHours: 12 }))).rejects.toThrow(/config-change-unattributed/);
    });

    it("needs two people to move the block, including on a tenant's very first write", async () => {
      await expect(asAda((tx) => setOfflinePolicy(tx, TENANT, { referenceBlockHours: 720 }))).rejects.toThrow(ConfigFourEyesError);
      expect((await inTenant((tx) => offlinePolicy(tx, TENANT))).referenceBlockHours).toBe(168);

      const proposal = await inTenant(async (tx) =>
        (
          await proposeConfigChange(tx, TENANT, {
            tableName: "offline_policy",
            rowKey: { tenant_id: TENANT },
            changes: { reference_block_hours: 72 },
            proposedBy: ada,
            reason: "three days is enough for this territory",
          })
        ).proposal,
      );
      await inTenant((tx) => decideConfigProposal(tx, TENANT, proposal.id, "approved", grace, "agreed, three days"));
      const applied = await inTenant((tx) =>
        withAttribution(tx, { repProfileId: grace, reason: "applying the approved proposal", proposalId: proposal.id }, (t) =>
          setOfflinePolicy(t, TENANT, { referenceBlockHours: 72 }),
        ),
      );
      expect(applied.referenceBlockHours).toBe(72);
    });

    it("refuses a warning that would come after the block, naming both figures", async () => {
      const err = await asAda((tx) => setOfflinePolicy(tx, TENANT, { referenceWarnHours: 200 })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidOfflinePolicyError);
      expect((err as Error).message).toContain("200h");
      expect((err as Error).message).toContain("168h");
    });

    it("lets the database refuse a block longer than thirty days, whatever the caller does", async () => {
      await expect(
        asAda((tx) =>
          tx.query(`INSERT INTO crm.offline_policy (tenant_id, reference_warn_hours, reference_block_hours) VALUES ($1, 24, 721)`, [TENANT]),
        ),
      ).rejects.toThrow(/offline_policy_reference_block_hours_check/);
    });
  });
});
