import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, registerFixtureTenant, wipeConfigChanges, wipeProposals } from "@crm/db/testing";

import { corsPolicyFromEnv } from "./cors.js";
import type { JwksKey } from "./jwt.js";
import { startApi, type RunningApi } from "./server.js";

/**
 * The phone app's half of the API (docs/ADR-0006), over HTTP against a real Postgres:
 * CORS as a browser engine sees it, device registration, and the offline policy with its
 * four-eyed block.
 */
const TENANT = "f0920000-0000-4000-8000-000000000092";
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");

function token(sub: string): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, sub, tenant: TENANT });
  const sig = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

const FCM_TOKEN = `fcm-${"a".repeat(60)}`;

describe("the phone app's API", () => {
  let pool: Pool;
  let admin: PoolClient;
  let api: RunningApi;
  let base = "";
  let ada = "";
  let grace = "";

  const call = async (
    method: string,
    path: string,
    opts: { as?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(opts.as !== undefined ? { authorization: `Bearer ${token(opts.as)}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...opts.headers,
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>), headers: res.headers };
  };

  const rep = async (subject: string, name: string): Promise<string> => {
    const { rows } = await withTenantContext(admin, TENANT, (tx) =>
      tx.query<{ id: string }>(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
         VALUES ($1, $2, $2, $3, 'active')
         ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
        [TENANT, subject, name],
      ),
    );
    return rows[0]!.id;
  };

  beforeAll(async () => {
    pool = appPool();
    admin = await pool.connect();
    await registerFixtureTenant(admin, TENANT, "api — mobile");
    await admin.query("SET ROLE crm_app");
    ada = await rep("idp|mobile-ada", "Ada Lovelace");
    grace = await rep("idp|mobile-grace", "Grace Hopper");
    await withTenantContext(admin, TENANT, async (tx) => {
      for (const [holder, grantor] of [
        [ada, grace],
        [grace, ada],
      ] as const) {
        await tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
           SELECT $1, $2, 'compliance', $3, CURRENT_DATE - 1, 'the mobile suite needs two compliance officers'
            WHERE NOT EXISTS (SELECT 1 FROM crm.rep_role WHERE tenant_id = $1 AND rep_profile_id = $2 AND role = 'compliance')`,
          [TENANT, holder, grantor],
        );
      }
    });
    api = await startApi({
      pool,
      auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS },
      cors: corsPolicyFromEnv({ CORS_ALLOWED_ORIGINS: "https://crm.example.com", CORS_ALLOW_NATIVE_APP: "true" }),
    });
    base = `http://127.0.0.1:${api.port}`;
  });

  beforeEach(async () => {
    await withTenantContext(admin, TENANT, async (tx) => {
      await tx.query("DELETE FROM crm.push_delivery WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.push_device WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [TENANT]);
      await wipeProposals(tx, TENANT);
      await wipeConfigChanges(tx, TENANT);
      await tx.query("DELETE FROM crm.offline_policy WHERE tenant_id = $1", [TENANT]);
    });
  });

  afterAll(async () => {
    await api.close();
    await withTenantContext(admin, TENANT, async (tx) => {
      await tx.query("DELETE FROM crm.push_delivery WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.push_device WHERE tenant_id = $1", [TENANT]);
      await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [TENANT]);
      await wipeProposals(tx, TENANT);
      await wipeConfigChanges(tx, TENANT);
      await tx.query("DELETE FROM crm.offline_policy WHERE tenant_id = $1", [TENANT]);
      await tx.query("ALTER TABLE crm.rep_role DISABLE TRIGGER USER");
      try {
        await tx.query("DELETE FROM crm.rep_role WHERE tenant_id = $1", [TENANT]);
      } finally {
        await tx.query("ALTER TABLE crm.rep_role ENABLE TRIGGER USER");
      }
      await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1", [TENANT]);
    });
    await admin.query("RESET ROLE");
    admin.release();
    await pool.end();
  });

  describe("CORS", () => {
    it("answers the app's preflight before authentication, and the request after it carries the origin", async () => {
      const pre = await fetch(`${base}/v1/me/devices/install-0001`, {
        method: "OPTIONS",
        headers: {
          origin: "capacitor://localhost",
          "access-control-request-method": "PUT",
          "access-control-request-headers": "authorization,content-type,x-tenant-id",
        },
      });
      expect(pre.status).toBe(204);
      expect(pre.headers.get("access-control-allow-origin")).toBe("capacitor://localhost");
      expect(pre.headers.get("access-control-allow-credentials")).toBeNull();

      const real = await call("GET", "/v1/offline-policy", { as: "idp|mobile-ada", headers: { origin: "https://localhost" } });
      expect(real.status).toBe(200);
      expect(real.headers.get("access-control-allow-origin")).toBe("https://localhost");
      expect(real.headers.get("access-control-expose-headers")).toContain("x-correlation-id");
    });

    it("puts the origin on a refusal too, so the app can read why it was refused", async () => {
      const res = await call("GET", "/v1/offline-policy", { headers: { origin: "capacitor://localhost" } });
      expect(res.status).toBe(401);
      expect(res.headers.get("access-control-allow-origin")).toBe("capacitor://localhost");
    });

    it("refuses an unknown origin's preflight and gives its requests nothing a browser would release", async () => {
      const pre = await fetch(`${base}/v1/me`, {
        method: "OPTIONS",
        headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
      });
      expect(pre.status).toBe(403);
      expect(pre.headers.get("access-control-allow-origin")).toBeNull();
      const real = await call("GET", "/v1/offline-policy", { as: "idp|mobile-ada", headers: { origin: "https://evil.example" } });
      expect(real.headers.get("access-control-allow-origin")).toBeNull();
    });

    it("changes nothing for the same-origin web app, which sends no Origin", async () => {
      const res = await call("GET", "/v1/offline-policy", { as: "idp|mobile-ada" });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    });
  });

  describe("registering a phone for push", () => {
    const body = { platform: "android", token: FCM_TOKEN, locale: "ar", appVersion: "1.0.0" };

    it("registers on first call, confirms on the next, and lists it back without the token", async () => {
      expect((await call("PUT", "/v1/me/devices/install-0001", { as: "idp|mobile-ada", body })).status).toBe(201);
      expect((await call("PUT", "/v1/me/devices/install-0001", { as: "idp|mobile-ada", body })).status).toBe(200);
      const list = await call("GET", "/v1/me/devices", { as: "idp|mobile-ada" });
      expect(list.body["data"]).toMatchObject([{ installationId: "install-0001", platform: "android", locale: "ar", tokenSuffix: FCM_TOKEN.slice(-6) }]);
      expect(JSON.stringify(list.body)).not.toContain(FCM_TOKEN);
      // Grace sees only her own.
      expect((await call("GET", "/v1/me/devices", { as: "idp|mobile-grace" })).body["data"]).toEqual([]);
    });

    it("moves a shared phone to whoever signs in on it", async () => {
      await call("PUT", "/v1/me/devices/install-0001", { as: "idp|mobile-ada", body });
      const res = await call("PUT", "/v1/me/devices/install-0002", { as: "idp|mobile-grace", body });
      expect(res).toMatchObject({ status: 201, body: { superseded: 1 } });
      expect((await call("GET", "/v1/me/devices", { as: "idp|mobile-ada" })).body["data"]).toEqual([]);
    });

    it("signs out idempotently", async () => {
      await call("PUT", "/v1/me/devices/install-0001", { as: "idp|mobile-ada", body });
      expect((await call("DELETE", "/v1/me/devices/install-0001", { as: "idp|mobile-ada" })).body).toEqual({ revoked: 1 });
      expect((await call("DELETE", "/v1/me/devices/install-0001", { as: "idp|mobile-ada" })).body).toEqual({ revoked: 0 });
    });

    it("refuses a malformed registration with a field-level message", async () => {
      const bad = await call("PUT", "/v1/me/devices/x", { as: "idp|mobile-ada", body });
      expect(bad.status).toBe(422);
      const res = await call("PUT", "/v1/me/devices/install-0001", {
        as: "idp|mobile-ada",
        body: { ...body, platform: "windows", repProfileId: grace },
      });
      expect(res.status).toBe(422);
    });
  });

  describe("the offline policy", () => {
    const why = "the field force is moving to weekly sync windows";

    it("is readable by every rep, at the recommended defaults until set", async () => {
      expect((await call("GET", "/v1/offline-policy", { as: "idp|mobile-grace" })).body).toEqual({
        referenceWarnHours: 24,
        referenceBlockHours: 168,
        configured: false,
        updatedAt: null,
      });
    });

    it("moves the warning on one signature", async () => {
      const res = await call("PUT", "/v1/admin/offline-policy", { as: "idp|mobile-ada", body: { referenceWarnHours: 12, reason: why } });
      expect(res).toMatchObject({ status: 200, body: { referenceWarnHours: 12, referenceBlockHours: 168, configured: true } });
    });

    it("files the block as a proposal, and a second officer's approval applies it", async () => {
      const proposed = await call("PUT", "/v1/admin/offline-policy", { as: "idp|mobile-ada", body: { referenceBlockHours: 72, reason: why } });
      expect(proposed.status).toBe(202);
      expect((await call("GET", "/v1/offline-policy", { as: "idp|mobile-ada" })).body["referenceBlockHours"]).toBe(168);

      const id = String(proposed.body["id"]);
      const self = await call("POST", `/v1/admin/four-eyes/${id}/approve`, { as: "idp|mobile-ada", body: { reason: "approving my own proposal" } });
      expect(self.status).toBeGreaterThanOrEqual(400);

      const approved = await call("POST", `/v1/admin/four-eyes/${id}/approve`, { as: "idp|mobile-grace", body: { reason: "checked the territory plan, agreed" } });
      expect(approved.status).toBe(200);
      expect((await call("GET", "/v1/offline-policy", { as: "idp|mobile-ada" })).body["referenceBlockHours"]).toBe(72);
    });

    it("refuses a warning after the block, a no-op, and a rep without the grant", async () => {
      expect((await call("PUT", "/v1/admin/offline-policy", { as: "idp|mobile-ada", body: { referenceWarnHours: 200, reason: why } })).status).toBe(422);
      expect((await call("PUT", "/v1/admin/offline-policy", { as: "idp|mobile-ada", body: { referenceWarnHours: 24, reason: why } })).status).toBe(409);
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
           VALUES ($1, 'idp|mobile-plain', 'idp|mobile-plain', 'A Rep', 'active') ON CONFLICT DO NOTHING`,
          [TENANT],
        ),
      );
      expect((await call("PUT", "/v1/admin/offline-policy", { as: "idp|mobile-plain", body: { referenceWarnHours: 6, reason: why } })).status).toBe(403);
    });
  });
});
