import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { withAttribution, withTenantContext } from "@crm/db";
import { ingestLocationMovements, reconcileAll } from "@crm/sample";
import {
  appPool,
  testPool,
  withRegistryTriggersOff,
  TENANT_API as TENANT,
  TENANT_API_OTHER as OTHER,
  fixtureAuthor,
  wipeProposals,
  wipeEndpoints,
  withFixtureAttribution,
  registerFixtureTenant,} from "@crm/db/testing";

import * as client from "@crm/client";
import { z } from "zod";
import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";

/**
 * The sentence the administrative bodies below carry.
 *
 * Since migration 0061 a route that writes a tenant's configuration takes a `reason` and signs
 * the change with it, so a body without one is refused by the route's own schema — which is why
 * the empty-body tests still expect a 422 and still mean what they meant.
 */
const WHY = "an administrator adjusting a limit in the suite";

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");

function token(claims: Record<string, unknown> = {}): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({
    iss: ISSUER,
    aud: AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  });
  const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

/**
 * `appPool()`, not `testPool()`: this pool is handed to code that opens its OWN
 * connections, and those inherit the pool's role. The admin pool would run every one of
 * them as a superuser, which bypasses row-level security even under `FORCE` — so a
 * missing tenant predicate would be invisible to this whole suite. One was.
 * See the comment on `appPool` in `@crm/db/testing`.
 */

describe("the API, end to end", () => {
  let p: Pool;
  let admin: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  let rep = "";
  let otherRep = "";
  let manager = "";
  let region = "";
  let auh = "";
  let dxb = "";

  /** ADR-0005's append-only custody tables, whose guards the fixture lifts to clear them. */
  const CUSTODY_GUARDED = [
    "crm.sample_issue",
    "crm.sample_unit",
    "crm.sample_unit_movement",
    "crm.sample_reconciliation",
    "crm.rep_stock_location",
    // 0180 (docs/ADR-0018): a count's approval request is never deleted, and its count's
    // status guard refuses some writes the reset's deletes do not care about.
    "crm.sample_count_adjustment",
    "crm.count_approval_policy",
  ];

  beforeAll(async () => {
    p = appPool();
    admin = await p.connect();
    // Since 0075 every tenant-scoped table references crm.tenant, so a fixture that writes
    // rows for a tenant the registry has never heard of is writing a state the schema now
    // forbids — which is the production hole this suite was quietly modelling.
    await registerFixtureTenant(admin, TENANT, "api — TENANT");
    await registerFixtureTenant(admin, OTHER, "api — OTHER");
    await admin.query("SET ROLE crm_app");
    api = await startApi({ pool: p, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
  });

  afterAll(async () => {
    await api.close();
    await admin.query("RESET ROLE");
    admin.release();
    await p.end();
  });

  beforeEach(async () => {
    // Role grants come out FIRST, for both tenants, before any rep_profile is deleted.
    // `revoked_by` is a plain FK to crm.rep_profile (the convention everywhere in this
    // schema), so a grant in one tenant can reference a profile in another — which a
    // cross-tenant leak, since fixed, actually produced here. Clearing per tenant inside
    // the loop below would then fail on the first tenant's profiles.
    for (const t of [TENANT, OTHER]) {
      await withTenantContext(admin, t, async (tx) => {
        await tx.query("ALTER TABLE crm.rep_role DISABLE TRIGGER USER");
        await tx.query("DELETE FROM crm.rep_role WHERE tenant_id = $1", [t]);
        await tx.query("ALTER TABLE crm.rep_role ENABLE TRIGGER USER");
      });
    }
    for (const t of [TENANT, OTHER]) {
      await withTenantContext(admin, t, async (tx) => {
        // Call plans and the sample ledger both refuse deletion by design (0016, 0018)
        // and both reference rep_profile with ON DELETE RESTRICT, so the fixture has to
        // disable those guards explicitly and in dependency order.
        for (const table of ["crm.call_plan", "crm.call_plan_target", "crm.call_plan_product",
                             "crm.sample_transaction", "crm.sample_holding", ...CUSTODY_GUARDED]) {
          await tx.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        }
        // Notifications reference rep_profile with ON DELETE RESTRICT, and obligations
        // reference the lot the same way, so both go before their targets.
        await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [t]);
        // `crm.outbox_dead_letter` carries NO foreign key to `crm.outbox` on purpose
        // (0036): a death history has to survive its queue row's deletion. So deleting the
        // queue leaves the history behind, and a fixture that cleared only the queue would
        // carry every previous test's deaths into the tenant-wide listing.
        await tx.query("DELETE FROM crm.outbox_dead_letter WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.notification_delivery WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.notification WHERE tenant_id = $1", [t]);
        // 0066's findings. Cleared explicitly rather than relying on test order: the route
        // returns the NEWEST row per reference, so one left behind would make the next test's
        // "no findings yet" assertion pass or fail depending on which ran first.
        await tx.query("DELETE FROM crm.referential_check_run WHERE tenant_id = $1", [t]);
        await wipeEndpoints(tx, t);
        await tx.query("DELETE FROM crm.disposal_obligation WHERE tenant_id = $1", [t]);
        // Before the policy row, and with the log's own append-only trigger turned off: 0059
        // refuses a DELETE on the history, which is the point of it, so a fixture that needs
        // to undo one says so explicitly rather than finding a statement that happens to work.
        await tx.query("ALTER TABLE crm.disposal_policy_change DISABLE TRIGGER USER");
        try {
          await tx.query("DELETE FROM crm.disposal_policy_change WHERE tenant_id = $1", [t]);
        } finally {
          await tx.query("ALTER TABLE crm.disposal_policy_change ENABLE TRIGGER USER");
        }
        await tx.query("DELETE FROM crm.disposal_policy WHERE tenant_id = $1", [t]);
        // Per-tenant policy rows are STATE, not fixtures: leaving one behind made the
        // "documented defaults" test below pass on a fresh database and fail on the
        // second run against the same one.
        await tx.query("DELETE FROM crm.notification_policy WHERE tenant_id = $1", [t]);
        // ORDER MATTERS, children before parents: an adjustment written by a count
        // references it (0056, ON DELETE RESTRICT), so the ledger goes first. The
        // production erasure derives this order from the live FK graph; a fixture has to
        // be told, and this one was the first thing the new key caught.
        // ADR-0005's custody tables (0082-0084): units and their movements before the ledger
        // rows they name, issues after the receipts that confirm them, all before the lot.
        await tx.query("DELETE FROM crm.sample_reconciliation WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_count_unit WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_unit_movement WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_count_line WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.count_approval_policy WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_count_adjustment WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_transaction WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_issue WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_unit WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_erp_movement WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.rep_stock_location WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_count WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_holding WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.sample_lot WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.call_plan_target WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.call_plan_product WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.call_plan WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.cycle WHERE tenant_id = $1", [t]);
        for (const table of ["crm.call_plan", "crm.call_plan_target", "crm.call_plan_product",
                             "crm.sample_transaction", "crm.sample_holding", ...CUSTODY_GUARDED]) {
          await tx.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
        }
        // A completed visit can carry detailing lines, and those are as final as the visit
        // is, so both guards come off for the reset.
        await tx.query("ALTER TABLE crm.visit DISABLE TRIGGER visit_reject_delete_when_final");
        await tx.query("ALTER TABLE crm.visit_product DISABLE TRIGGER visit_product_reject_when_final");
        await tx.query("DELETE FROM crm.visit_product WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.visit WHERE tenant_id = $1", [t]);
        await tx.query("ALTER TABLE crm.visit ENABLE TRIGGER visit_reject_delete_when_final");
        await tx.query("ALTER TABLE crm.visit_product ENABLE TRIGGER visit_product_reject_when_final");
        // Attachments reference the sample ledger, the claim AND rep_profile, all ON
        // DELETE RESTRICT, and all three tables are append-only by trigger — so the
        // guards come off explicitly, in dependency order, rather than being worked
        // around.
        for (const t2 of ["crm.attachment_access", "crm.attachment_blob", "crm.attachment"]) {
          await tx.query(`ALTER TABLE ${t2} DISABLE TRIGGER USER`);
        }
        await tx.query("DELETE FROM crm.attachment_access WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.attachment_blob WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.attachment WHERE tenant_id = $1", [t]);
        for (const t2 of ["crm.attachment_access", "crm.attachment_blob", "crm.attachment"]) {
          await tx.query(`ALTER TABLE ${t2} ENABLE TRIGGER USER`);
        }
        // Before rep_profile: `crm.expense_claim` references it (and `approved_by` /
        // `rejected_by` reference it too), all ON DELETE RESTRICT.
        await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.expense_account_map WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.account_assignment WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.territory_assignment WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.account_snapshot WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.product_snapshot WHERE tenant_id = $1", [t]);
        await tx.query("DELETE FROM crm.warehouse_snapshot WHERE tenant_id = $1", [t]);
        // And 0061's configuration log and 0062's proposals before the reps who signed them,
        // ON DELETE RESTRICT — and the logs reference the proposal, so the order is fixed.
        await wipeProposals(tx, t);
        await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1", [t]);
      });
    }
    await withTenantContext(admin, TENANT, async (tx) => {
      const reps = await tx.query<{ id: string }>(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, erp_employee_id)
         VALUES ($1,'idp|rep1','E1','Rep One','rec_e1'), ($1,'idp|rep2','E2','Rep Two',NULL),
                ($1,'idp|mgr','E3','The Manager',NULL)
         RETURNING id`,
        [TENANT],
      );
      [rep, otherRep, manager] = reps.rows.map((r) => r.id) as [string, string, string];
      // A region above both territories, so the manager reaches both reps through the
      // hierarchy rather than by being assigned to each.
      const terrs = await tx.query<{ id: string }>(
        `INSERT INTO crm.territory (tenant_id, code, name)
         VALUES ($1,'GULF','Gulf region'), ($1,'AUH','Abu Dhabi'), ($1,'DXB','Dubai') RETURNING id`,
        [TENANT],
      );
      [region, auh, dxb] = terrs.rows.map((r) => r.id) as [string, string, string];
      await tx.query("UPDATE crm.territory SET parent_id = $1 WHERE id IN ($2,$3)", [region, auh, dxb]);
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1,$2,$3,'primary','2026-01-01'), ($1,$4,$5,'primary','2026-01-01'),
                ($1,$6,$7,'manager','2026-01-01')`,
        [TENANT, auh, rep, dxb, otherRep, region, manager],
      );
      await tx.query(
        `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
         VALUES ($1,'acct_auh',$2,'2026-01-01'), ($1,'acct_dxb',$3,'2026-01-01')`,
        [TENANT, auh, dxb],
      );
      await tx.query(
        `INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name, status)
         VALUES ($1,'acct_auh','Gulf Hospital','active'), ($1,'acct_dxb','Dubai Clinic','active')`,
        [TENANT],
      );
      await tx.query(
        `INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name, list_price, currency, status)
         VALUES ($1,'rec_i1','SKU-1','Amoxil 500mg',999,'AED','active'),
                ($1,'rec_i2','SKU-2','Panadol 1g',1000,'AED','active'),
                ($1,'rec_i3','SKU-3','Ventolin',20,'AED','active')`,
        [TENANT],
      );
      // The depots. A receipt and a return both name one, and since 0058 the route checks
      // the id against this list rather than accepting any string of the right shape — so
      // a fixture that seeds no warehouse cannot record a receipt at all, which is the
      // point of the check.
      await tx.query(
        `INSERT INTO crm.warehouse_snapshot (tenant_id, erp_warehouse_id, code, name, warehouse_type, city, status)
         VALUES ($1,'rec_wh1','DEPOT-1','Central Depot','distribution','Dubai','active'),
                ($1,'rec_wh2','DEPOT-2','Second Depot','distribution','Abu Dhabi','active'),
                ($1,'rec_whx','DEPOT-X','Shut Depot','transit','Sharjah','closed')`,
        [TENANT],
      );
    });
  });

  async function call(
    method: string,
    path: string,
    opts: { body?: unknown; auth?: string | null; tenant?: string | null } = {},
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const headers: Record<string, string> = {};
    const auth = opts.auth === undefined ? token({ sub: "idp|rep1" }) : opts.auth;
    if (auth !== null) headers["authorization"] = `Bearer ${auth}`;
    const tenant = opts.tenant === undefined ? TENANT : opts.tenant;
    if (tenant !== null) headers["x-tenant-id"] = tenant;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text), headers: res.headers };
  }

  /**
   * Puts stock in a rep's bag the only way left that needs no ERP (ADR-0005): the manager,
   * holding the compliance grant, declares it with a reason. A rep no longer declares their own.
   */
  async function declareStock(
    repProfileId: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: any; headers: Headers }> {
    await withTenantContext(admin, TENANT, (tx) =>
      tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
         SELECT $1, $2, 'compliance', $3, CURRENT_DATE
          WHERE NOT EXISTS (SELECT 1 FROM crm.rep_role WHERE rep_profile_id = $2 AND role = 'compliance')`,
        [TENANT, manager, otherRep],
      ),
    );
    return call("POST", "/v1/samples/receipts", {
      auth: token({ sub: "idp|mgr", tenant: TENANT }),
      body: { repProfileId, reason: "fixture stock, declared for the test", ...body },
    });
  }

  describe("health", () => {
    it("is public and checks the database", async () => {
      // The ERP has no health endpoint at all (report R11).
      const res = await call("GET", "/healthz", { auth: null, tenant: null });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ok");
    });

    /**
     * Readiness, not just liveness. A process connected as a privileged role answers
     * `SELECT 1` perfectly and 500s every tenant-scoped request, because
     * `withTenantContext` refuses that connection — so a health check that only pings
     * the database would send a broken rollout live behind a green tick.
     *
     * Started on its own pool so the suite's own API is untouched.
     */
    it("reports NOT ready when connected as a role that bypasses RLS", async () => {
      const privileged = testPool();
      const misconfigured = await startApi({
        pool: privileged,
        auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS },
        onError: () => undefined,
      });
      try {
        const res = await fetch(`http://127.0.0.1:${misconfigured.port}/healthz`);
        const body = (await res.json()) as { status: string; detail: string };
        expect(res.status).toBe(503);
        expect(body.status).toBe("degraded");
        // Names the role, because /healthz is read by the operator who can change it.
        expect(body.detail).toContain("postgres");
        expect(body.detail).toContain("crm_app");
      } finally {
        await misconfigured.close();
        await privileged.end();
      }
    });
  });

  describe("GET /.well-known/jwks.json", () => {
    /**
     * The endpoint the ERP fetches to verify our service tokens.
     *
     * The 503 case is the one that matters. The ERP keeps its last good key set on
     * a non-200 and REPLACES it with whatever a 200 carries — so a 200 with an empty
     * `keys` array would disarm every verifier that fetched it, and every subsequent
     * ERP call would 401 until a later refresh happened to succeed.
     */
    it("returns 503 rather than an empty key set when no key is published", async () => {
      await admin.query("DELETE FROM crm.service_key");
      const res = await call("GET", "/.well-known/jwks.json", { auth: null, tenant: null });
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toContain('"keys"');
    });

    it("publishes every non-retired key, unauthenticated and cacheable", async () => {
      const { generateServiceKeyPair, PostgresServiceKeyRegistry } = await import("@crm/credential");
      const registry = new PostgresServiceKeyRegistry({ pool: p });
      await admin.query("DELETE FROM crm.service_key");
      const a = generateServiceKeyPair();
      await registry.publish(a.jwk.x);

      const res = await call("GET", "/.well-known/jwks.json", { auth: null, tenant: null });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/jwk-set+json");
      // Deliberately overrides the API's blanket no-store: a JWKS is public keys,
      // identical for every caller, and the ERP refetches on an unknown kid anyway.
      expect(res.headers.get("cache-control")).toMatch(/^public, max-age=\d+$/);
      expect(res.body.keys).toHaveLength(1);
      expect(res.body.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", kid: a.kid, x: a.jwk.x });
      await admin.query("DELETE FROM crm.service_key");
    });

    /**
     * A row the READ cannot refuse, and the document cannot be built from.
     *
     * `crm.service_key.kid` is documented as the RFC 7638 thumbprint of the key it names,
     * and nothing in the schema derives it — a hand-written row can disagree, and
     * `buildJwksDocument` then throws `JwkError`. The rendering used to sit outside the
     * handler's try, so that escaped as a 500: still fail-closed, since the ERP keeps its
     * last good key set on any non-200, and still the wrong answer to the question the
     * catch beside it already answers correctly.
     */
    it("answers 503, not 500, for a published key whose kid is not its own thumbprint", async () => {
      const { generateServiceKeyPair } = await import("@crm/credential");
      await admin.query("DELETE FROM crm.service_key");
      const k = generateServiceKeyPair();
      await admin.query(
        "INSERT INTO crm.service_key (kid, public_jwk_x, status) VALUES ($1, $2, 'published')",
        ["not-the-thumbprint-of-this-key", k.jwk.x],
      );
      try {
        const res = await call("GET", "/.well-known/jwks.json", { auth: null, tenant: null });
        expect(res.status).toBe(503);
        expect(JSON.stringify(res.body)).not.toContain('"keys"');
      } finally {
        await admin.query("DELETE FROM crm.service_key");
      }
    });
  });

  describe("authentication", () => {
    it("refuses a request with no token", async () => {
      const res = await call("GET", "/v1/me", { auth: null });
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(res.body.type).toContain("/errors/unauthenticated");
    });

    it("refuses a token signed by someone else", async () => {
      const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
      const payload = b64({ sub: "idp|rep1", iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 60 });
      const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(other.privateKey);
      const res = await call("GET", "/v1/me", { auth: `${header}.${payload}.${sig.toString("base64url")}` });
      expect(res.status).toBe(401);
      expect(res.body.detail).toMatch(/bad_signature/);
    });

    it("refuses a VALID token for someone who is not a rep in this tenant", async () => {
      // A genuine token from the right IdP is not authorisation. This is the
      // whole reason the CRM authorises instead of delegating to the ERP.
      const res = await call("GET", "/v1/me", { auth: token({ sub: "idp|stranger" }) });
      expect(res.status).toBe(403);
    });

    it("refuses a rep whose profile is suspended", async () => {
      // The token stays cryptographically valid until it expires, so "still has
      // a token" must not mean "still has access".
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query("UPDATE crm.rep_profile SET status='suspended' WHERE subject='idp|rep1'"),
      );
      const res = await call("GET", "/v1/me");
      expect(res.status).toBe(403);
      expect(res.body.detail).toMatch(/suspended/);
    });

    it("refuses when no tenant can be determined", async () => {
      const res = await call("GET", "/v1/me", { tenant: null });
      expect(res.status).toBe(401);
      expect(res.body.detail).toMatch(/no tenant/);
    });

    it("prefers a tenant claim in the token over the header", async () => {
      // A header a client controls must not override what the IdP asserted.
      const res = await call("GET", "/v1/me", {
        auth: token({ sub: "idp|rep1", tenant: TENANT }),
        tenant: OTHER,
      });
      expect(res.status).toBe(200);
      expect(res.body.repProfileId).toBe(rep);
    });

    it("cannot reach another tenant by changing the header", async () => {
      const res = await call("GET", "/v1/me", { tenant: OTHER });
      expect(res.status).toBe(403);
    });
  });

  describe("GET /v1/me", () => {
    it("reports the rep, their territories and account count", async () => {
      const res = await call("GET", "/v1/me");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ repProfileId: rep, displayName: "Rep One", erpEmployeeId: "rec_e1" });
      expect(res.body.territories).toEqual([auh]);
      expect(res.body.accountCount).toBe(1);
    });

    it("surfaces a NULL erpEmployeeId, since that is why expenses cannot post", async () => {
      const res = await call("GET", "/v1/me", { auth: token({ sub: "idp|rep2" }) });
      expect(res.body.erpEmployeeId).toBeNull();
    });
  });

  describe("GET /v1/accounts", () => {
    it("returns only the caller's territory, joined to the snapshot", async () => {
      const res = await call("GET", "/v1/accounts");
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toMatchObject({ erp_account_id: "acct_auh", name: "Gulf Hospital" });
    });

    it("gives a different rep a different list", async () => {
      const res = await call("GET", "/v1/accounts", { auth: token({ sub: "idp|rep2" }) });
      expect(res.body.data.map((a: any) => a.erp_account_id)).toEqual(["acct_dxb"]);
    });

    it("still lists an account the snapshot has not caught up with", async () => {
      // A LEFT JOIN on purpose: a rep seeing an unlabelled account they can
      // investigate beats a rep silently missing one.
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query("DELETE FROM crm.account_snapshot WHERE erp_account_id='acct_auh'"),
      );
      const res = await call("GET", "/v1/accounts");
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].name).toBeNull();
    });

    it("answers a historical question with ?on", async () => {
      const res = await call("GET", "/v1/accounts?on=2025-06-01");
      expect(res.body.data).toEqual([]);
    });

    it("rejects a malformed ?on with per-field detail", async () => {
      const res = await call("GET", "/v1/accounts?on=01-06-2025");
      expect(res.status).toBe(422);
      expect(res.body.errors).toBeDefined();
    });
  });

  describe("GET /v1/products", () => {
    it("filters numerically — CORRECTLY, unlike the ERP", async () => {
      // The same >= 1000 against the ERP returns {1000, 999, 20} because every
      // comparison there is textual (report R19). Here list_price is NUMERIC.
      const res = await call("GET", "/v1/products?minPrice=1000");
      expect(res.body.data.map((x: any) => x.sku)).toEqual(["SKU-2"]);
    });

    it("searches by sku or name", async () => {
      const res = await call("GET", "/v1/products?q=amoxil");
      expect(res.body.data.map((x: any) => x.sku)).toEqual(["SKU-1"]);
    });

    it("returns money as a string, so no float rounds it", async () => {
      const res = await call("GET", "/v1/products?q=panadol");
      expect(res.body.data[0].list_price).toBe("1000.00");
    });
  });

  describe("visits", () => {
    const newVisit = (over: Record<string, unknown> = {}) => ({
      id: randomUUID(),
      erpAccountId: "acct_auh",
      status: "in_progress",
      occurredAt: "2026-06-15T09:00:00.000Z",
      ...over,
    });

    it("records a visit and its detailing lines", async () => {
      const body = newVisit({
        products: [
          { erpItemId: "rec_i1", keyMessage: "efficacy", reaction: "positive" },
          { erpItemId: "rec_i2" },
        ],
      });
      const res = await call("POST", "/v1/visits", { body });
      expect(res.status).toBe(200);
      expect(res.body.visit.rep_profile_id).toBe(rep);
      expect(res.body.products.map((x: any) => x.position)).toEqual([1, 2]);
    });

    it("records a COMPLETED visit with its detailing lines — online and through the offline sync", async () => {
      // The call report a rep files most: already done, with what was detailed. Both routes
      // used to write the lines after the row was final, which 0013 refuses.
      const online = newVisit({
        status: "completed",
        outcome: "successful",
        products: [{ erpItemId: "rec_i1", reaction: "positive" }, { erpItemId: "rec_i2" }],
      });
      const res = await call("POST", "/v1/visits", { body: online });
      expect(res.status).toBe(200);
      expect(res.body.visit.status).toBe("completed");
      expect(res.body.products.map((x: any) => x.erp_item_id)).toEqual(["rec_i1", "rec_i2"]);

      const queued = newVisit({ status: "completed", outcome: "successful", products: [{ erpItemId: "rec_i1" }] });
      const sync = await call("POST", "/v1/sync/visits", { body: { visits: [queued, queued] } });
      expect(sync.status).toBe(200);
      // The second copy is a replay of the first, and is accepted rather than refused.
      expect(sync.body.accepted).toBe(2);
      const back = await call("GET", `/v1/visits/${queued.id}`);
      expect(back.body.products).toHaveLength(1);
    });

    it("NEVER takes the rep from the body", async () => {
      // Accepting a repProfileId would let any rep file a visit as any other,
      // and a call report attributed to the wrong person is worse than a
      // missing one.
      const res = await call("POST", "/v1/visits", {
        body: { ...newVisit(), repProfileId: otherRep },
      });
      expect(res.status).toBe(200);
      expect(res.body.visit.rep_profile_id).toBe(rep);
    });

    it("refuses a visit outside the caller's territory", async () => {
      const res = await call("POST", "/v1/visits", { body: newVisit({ erpAccountId: "acct_dxb" }) });
      expect(res.status).toBe(403);
      expect(res.body.type).toContain("/errors/outside-territory");
    });

    it("is idempotent on the device-minted id", async () => {
      const body = newVisit();
      await call("POST", "/v1/visits", { body });
      await call("POST", "/v1/visits", { body });
      const list = await call("GET", "/v1/visits");
      expect(list.body.data).toHaveLength(1);
    });

    it("walks the lifecycle and then refuses to reopen", async () => {
      const body = newVisit();
      await call("POST", "/v1/visits", { body });
      const done = await call("POST", `/v1/visits/${body.id}/transition`, {
        body: { to: "completed", durationMinutes: 20, outcome: "successful" },
      });
      expect(done.body.visit.status).toBe("completed");
      const reopen = await call("POST", `/v1/visits/${body.id}/transition`, { body: { to: "in_progress" } });
      expect(reopen.status).toBe(409);
      expect(reopen.body.type).toContain("/errors/visit-final");
    });

    it("appends a note to a completed visit", async () => {
      const body = newVisit();
      await call("POST", "/v1/visits", { body });
      await call("POST", `/v1/visits/${body.id}/transition`, { body: { to: "completed", outcome: "successful" } });
      const res = await call("POST", `/v1/visits/${body.id}/notes`, { body: { note: "sent reprints" } });
      expect(res.status).toBe(200);
      expect(res.body.visit.notes).toContain("sent reprints");
    });

    it("returns 404, not 403, for another rep's visit", async () => {
      // A 403 would confirm the visit exists.
      const body = newVisit();
      await call("POST", "/v1/visits", { body });
      const res = await call("GET", `/v1/visits/${body.id}`, { auth: token({ sub: "idp|rep2" }) });
      expect(res.status).toBe(404);
    });

    it("lists only the caller's own visits", async () => {
      await call("POST", "/v1/visits", { body: newVisit() });
      const mine = await call("GET", "/v1/visits");
      const theirs = await call("GET", "/v1/visits", { auth: token({ sub: "idp|rep2" }) });
      expect(mine.body.data).toHaveLength(1);
      expect(theirs.body.data).toHaveLength(0);
    });

    it("refuses an account filter outside the caller's territory", async () => {
      const res = await call("GET", "/v1/visits?account=acct_dxb");
      expect(res.status).toBe(403);
    });
  });

  describe("POST /v1/sync/visits", () => {
    it("accepts the good rows and reports the bad ones INDIVIDUALLY", async () => {
      // A rep with twelve queued visits, one referencing an account they no
      // longer cover, must get the other eleven accepted. A wholesale rejection
      // leaves the device retrying forever and the day unrecorded.
      const good1 = { id: randomUUID(), erpAccountId: "acct_auh", status: "completed", occurredAt: "2026-06-15T09:00:00.000Z", outcome: "successful" };
      const bad = { id: randomUUID(), erpAccountId: "acct_dxb", status: "completed", occurredAt: "2026-06-15T10:00:00.000Z", outcome: "successful" };
      const good2 = { id: randomUUID(), erpAccountId: "acct_auh", status: "completed", occurredAt: "2026-06-15T11:00:00.000Z", outcome: "successful" };

      const res = await call("POST", "/v1/sync/visits", { body: { visits: [good1, bad, good2] } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ accepted: 2, rejected: 1 });
      const failed = res.body.results.find((r: any) => !r.ok);
      expect(failed.id).toBe(bad.id);
      expect(failed.type).toBe("outside_territory");

      const list = await call("GET", "/v1/visits");
      expect(list.body.data).toHaveLength(2);
    });

    it("is idempotent across a repeated flush", async () => {
      const batch = { visits: [{ id: randomUUID(), erpAccountId: "acct_auh", status: "in_progress", occurredAt: "2026-06-15T09:00:00.000Z" }] };
      await call("POST", "/v1/sync/visits", { body: batch });
      const second = await call("POST", "/v1/sync/visits", { body: batch });
      expect(second.body.accepted).toBe(1);
      const list = await call("GET", "/v1/visits");
      expect(list.body.data).toHaveLength(1);
    });
  });

  describe("call plans", () => {
    const aPlan = async (): Promise<{ cycleId: string; planId: string }> => {
      let cycleId = "";
      let planId = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const c = await tx.query<{ id: string }>(
          `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on, status)
           VALUES ($1,'Q4','Q4 2026','2026-10-01','2026-12-31','active') RETURNING id`,
          [TENANT],
        );
        cycleId = c.rows[0]!.id;
        const pl = await tx.query<{ id: string }>(
          `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id) VALUES ($1,$2,$3) RETURNING id`,
          [TENANT, cycleId, rep],
        );
        planId = pl.rows[0]!.id;
        await tx.query(
          `INSERT INTO crm.call_plan_target (tenant_id, call_plan_id, erp_account_id, target_calls, segment)
           VALUES ($1,$2,'acct_auh',2,'A')`,
          [TENANT, planId],
        );
        await tx.query(
          `INSERT INTO crm.call_plan_product (tenant_id, call_plan_id, erp_item_id, position)
           VALUES ($1,$2,'rec_i1',1)`,
          [TENANT, planId],
        );
      });
      return { cycleId, planId };
    };

    it("lists the cycles and the one covering a date", async () => {
      await aPlan();
      const all = await call("GET", "/v1/cycles");
      expect(all.status).toBe(200);
      expect(all.body.data).toHaveLength(1);
      const on = await call("GET", "/v1/cycles?on=2026-11-15");
      expect(on.body.data[0].code).toBe("Q4");
    });

    it("returns the caller's own plan with its targets and products", async () => {
      const { planId } = await aPlan();
      const res = await call("GET", `/v1/call-plans/${planId}`);
      expect(res.status).toBe(200);
      expect(res.body.targets).toHaveLength(1);
      expect(res.body.products[0].erp_item_id).toBe("rec_i1");
    });

    /**
     * A 404, not a 403: whether a plan exists is itself information about another rep's
     * territory. The ERP leaks exactly this class of thing by having no row-level
     * scoping at all (report R2).
     */
    it("hides another rep's plan behind a 404", async () => {
      let foreignPlan = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const c = await tx.query<{ id: string }>(
          `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on)
           VALUES ($1,'Q4b','Q4 other','2026-10-01','2026-12-31') RETURNING id`,
          [TENANT],
        );
        const pl = await tx.query<{ id: string }>(
          `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id) VALUES ($1,$2,$3) RETURNING id`,
          [TENANT, c.rows[0]!.id, otherRep],
        );
        foreignPlan = pl.rows[0]!.id;
      });
      const res = await call("GET", `/v1/call-plans/${foreignPlan}`);
      expect(res.status).toBe(404);
      expect(res.body.type).toContain("/errors/not-found");
      // And it is not in the caller's list either.
      expect((await call("GET", "/v1/call-plans")).body.data).toHaveLength(0);
    });

    it("reports adherence with both coverage and attainment", async () => {
      const { planId } = await aPlan();
      await withTenantContext(admin, TENANT, async (tx) => {
        await tx.query(
          `INSERT INTO crm.visit (id, tenant_id, rep_profile_id, erp_account_id, status, occurred_at)
           VALUES (gen_random_uuid(),$1,$2,'acct_auh','completed','2026-10-05T09:00:00Z')`,
          [TENANT, rep],
        );
      });
      const res = await call("GET", `/v1/call-plans/${planId}/adherence`);
      expect(res.status).toBe(200);
      expect(res.body.targets[0].actual_calls).toBe(1);
      expect(res.body.targets[0].met).toBe(false);
      expect(res.body.summary.coverage_pct).toBe("100.0");
      expect(res.body.summary.attainment_pct).toBe("50.0");
    });
  });

  describe("sample custody", () => {
    let lotSeq = 0;
    const aLot = async (expiry = "2027-12-31"): Promise<string> => {
      let id = "";
      lotSeq += 1;
      await withTenantContext(admin, TENANT, async (tx) => {
        const r = await tx.query<{ id: string }>(
          `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind)
           VALUES ($1,'rec_i1',$3,$2,'drug_sample') RETURNING id`,
          [TENANT, expiry, `LOT-API-${lotSeq}`],
        );
        id = r.rows[0]!.id;
      });
      return id;
    };

    /**
     * `occurredAt` is a parameter because a receipt of ALREADY-expired stock is refused
     * (0020): to put expired material in a bag the fixture has to receive it before the
     * expiry, which is also the only way it happens in reality.
     */
    const receipt = (
      lotId: string,
      quantity: number,
      occurredAt = "2026-10-01T08:00:00.000Z",
    ): Promise<{ status: number; body: Record<string, unknown> }> =>
      declareStock(rep, { id: randomUUID(), lotId, quantity, occurredAt, erpWarehouseId: "rec_wh1" });

    /**
     * The receipt is the one movement that crosses into ERP stock, so it is the one
     * route that writes the outbox — in the same transaction.
     */
    it("records a receipt and enqueues the mirrored StockMovement", async () => {
      const lotId = await aLot();
      const res = await receipt(lotId, 40);
      expect(res.status).toBe(201);
      expect(res.body.erpMirrorEnqueued).toBe(true);

      await withTenantContext(admin, TENANT, async (tx) => {
        const { rows } = await tx.query<{ entity: string; payload: Record<string, unknown> }>(
          "SELECT entity, payload FROM crm.outbox WHERE tenant_id = $1",
          [TENANT],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]!.entity).toBe("StockMovement");
        // The CRM's receipt is the ERP's issue: the same event from the other side of
        // the warehouse door.
        expect(rows[0]!.payload["movement_type"]).toBe("issue");
      });

      const holdings = await call("GET", "/v1/samples/holdings");
      expect(holdings.body.data[0].quantity_on_hand).toBe("40.000");
    });

    it("records a disbursement and does NOT mirror it", async () => {
      const lotId = await aLot();
      await receipt(lotId, 10);
      const res = await call("POST", "/v1/samples/disbursements", {
        body: {
          id: randomUUID(),
          lotId,
          quantity: 2,
          occurredAt: "2026-10-05T09:00:00.000Z",
          erpAccountId: "acct_auh",
          recipientName: "Dr Ada",
          signatureSha256: "a".repeat(64),
        },
      });
      expect(res.status).toBe(201);

      await withTenantContext(admin, TENANT, async (tx) => {
        const { rows } = await tx.query<{ n: string }>("SELECT count(*) AS n FROM crm.outbox WHERE tenant_id = $1", [
          TENANT,
        ]);
        // One row, from the receipt. The hand-over is invisible to the ERP because the
        // material already left its warehouse; mirroring it would double-count.
        expect(Number(rows[0]!.n)).toBe(1);
      });
      expect((await call("GET", "/v1/samples/holdings")).body.data[0].quantity_on_hand).toBe("8.000");
    });

    it("refuses a disbursement with no signature, as a validation problem", async () => {
      const lotId = await aLot();
      await receipt(lotId, 10);
      const res = await call("POST", "/v1/samples/disbursements", {
        body: {
          id: randomUUID(),
          lotId,
          quantity: 1,
          occurredAt: "2026-10-05T09:00:00.000Z",
          erpAccountId: "acct_auh",
          recipientName: "Dr Ada",
        },
      });
      expect(res.status).toBe(422);
      expect(res.body.type).toContain("/errors/validation-failed");
    });

    it("refuses a disbursement to an account outside the caller's territory", async () => {
      const lotId = await aLot();
      await receipt(lotId, 10);
      const res = await call("POST", "/v1/samples/disbursements", {
        body: {
          id: randomUUID(),
          lotId,
          quantity: 1,
          occurredAt: "2026-10-05T09:00:00.000Z",
          erpAccountId: "acct_dxb",
          recipientName: "Dr Ada",
          signatureSha256: "a".repeat(64),
        },
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
    });

    it("reports what is about to expire and nothing that is not", async () => {
      const soon = await aLot("2026-11-15");
      await receipt(soon, 5);
      const res = await call("GET", "/v1/samples/expiring?withinDays=60&on=2026-10-01");
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].days_remaining).toBe(45);

      const narrow = await call("GET", "/v1/samples/expiring?withinDays=10&on=2026-10-01");
      expect(narrow.body.data).toHaveLength(0);
    });

    /**
     * docs/ADR-0016, closing ADR-0005's last open item: every custody read is parsed with the very
     * schema the field app's screen parses it with. `@crm/api` and `@crm/client` were tested
     * apart, so a route could rename a field its screen reads and both suites stay green — which
     * is how the unit-history mismatch ADR-0005 records got through. Each list is asserted
     * non-empty first, because an empty array parses against any row schema.
     */
    it("answers every custody read in the shape the field app's schemas read", async () => {
      const lotId = await aLot("2026-10-20");
      await receipt(lotId, 20);
      const sent = await call("POST", "/v1/samples/transfers", {
        body: { id: randomUUID(), lotId, quantity: 5, occurredAt: "2026-10-06T08:00:00.000Z", toRepProfileId: otherRep },
      });
      expect(sent.status).toBe(201);
      // An obligation exists only once the expiry sweep has found expired stock in a bag.
      const { sweepExpiredStock } = await import("@crm/sample");
      await withTenantContext(admin, TENANT, (tx) => sweepExpiredStock(tx, TENANT, { asOf: new Date("2026-10-25T02:00:00Z") }));
      const theirs = token({ sub: "idp|rep2", tenant: TENANT });
      const reads: readonly [string, string, z.ZodTypeAny, string?][] = [
        ["holdings", "/v1/samples/holdings", client.HoldingList],
        ["expiring", "/v1/samples/expiring?withinDays=60&on=2026-10-01", client.ExpiringHoldingList],
        ["ledger", "/v1/samples/ledger", client.LedgerList],
        ["recallable", "/v1/samples/transfers/recallable", client.RecallableTransferList],
        ["incoming", "/v1/samples/transfers/incoming", client.IncomingTransferList, theirs],
        ["transfer peers", "/v1/samples/transfer-peers", client.TransferPeerList],
        ["warehouses", "/v1/samples/warehouses", client.WarehouseList],
        ["obligations", "/v1/samples/obligations?on=2026-10-25", client.ObligationList],
      ];
      for (const [name, path, schema, auth] of reads) {
        const res = await call("GET", path, auth === undefined ? {} : { auth });
        expect(res.status, name).toBe(200);
        expect((res.body as { data: unknown[] }).data.length, `${name} must not be empty, or the parse proves nothing`).toBeGreaterThan(0);
        const parsed = schema.safeParse(res.body);
        expect(parsed.success ? null : { name, issues: parsed.error.issues }).toBeNull();
      }
      const obligation = (await call("GET", "/v1/samples/obligations?on=2026-10-25")).body.data[0] as { lot_id: string };
      const history = await call("GET", `/v1/samples/obligations/${obligation.lot_id}/history`);
      expect(history.body.data.length).toBeGreaterThan(0);
      expect(client.ObligationHistoryList.safeParse(history.body).success).toBe(true);
      const policy = await call("GET", "/v1/samples/disposal-policy");
      const parsedPolicy = client.DisposalPolicy.safeParse(policy.body);
      expect(parsedPolicy.success ? null : parsedPolicy.error.issues).toBeNull();
    });

    it("moves material to another rep and back through the transfer routes", async () => {
      const lotId = await aLot();
      await receipt(lotId, 20);
      const sent = await call("POST", "/v1/samples/transfers", {
        body: {
          id: randomUUID(),
          lotId,
          quantity: 5,
          occurredAt: "2026-10-06T08:00:00.000Z",
          toRepProfileId: otherRep,
        },
      });
      expect(sent.status).toBe(201);

      const holdings = (await call("GET", "/v1/samples/holdings")).body.data[0];
      expect(holdings.quantity_on_hand).toBe("15.000");
      expect(holdings.quantity_in_transit).toBe("5.000");

      expect((await call("GET", "/v1/samples/transfers")).body.data).toHaveLength(1);

      // What the RECEIVER's screen reads, and the only list that can tell them what they
      // are being handed: the sender's name, the lot number and its expiry. Before it
      // existed their half of the transfer was a notification and a bag of ids.
      const theirs = token({ sub: "idp|rep2", tenant: TENANT });
      const incoming = await call("GET", "/v1/samples/transfers/incoming", { auth: theirs });
      expect(incoming.status).toBe(200);
      expect(incoming.body.data).toHaveLength(1);
      expect(incoming.body.data[0]).toMatchObject({
        transaction_id: sent.body.id,
        quantity: "5.000",
        sent_by: rep,
        sent_by_name: "Rep One",
        lot_number: expect.any(String),
      });

      // And the sender is NOT offered it: they can recall it, not accept it. The two
      // lists are mirror images, scoped in SQL, so each rep sees the side they can act on.
      expect((await call("GET", "/v1/samples/transfers/incoming")).body.data).toHaveLength(0);
      expect((await call("GET", "/v1/samples/transfers/recallable")).body.data).toHaveLength(1);

      // The other rep accepts it, with their own token.
      const accepted = await call("POST", `/v1/samples/transfers/${sent.body.id}/accept`, {
        auth: theirs,
        body: { id: randomUUID(), occurredAt: "2026-10-07T08:00:00.000Z" },
      });
      expect(accepted.status).toBe(201);
      expect((await call("GET", "/v1/samples/transfers")).body.data).toHaveLength(0);
      expect((await call("GET", "/v1/samples/transfers/incoming", { auth: theirs })).body.data).toHaveLength(0);
    });

    it("offers the colleagues a transfer can be addressed to, and never the caller", async () => {
      const res = await call("GET", "/v1/samples/transfer-peers");
      expect(res.status).toBe(200);
      const ids = res.body.data.map((p: { rep_profile_id: string }) => p.rep_profile_id);
      expect(ids).toContain(otherRep);
      expect(ids).toContain(manager);
      // The caller is excluded by the database's own rule for a transfer
      // (`counterparty_rep_profile_id <> rep_profile_id`), so the picker cannot offer the
      // one destination that is always refused.
      expect(ids).not.toContain(rep);
      expect(res.body.data).toEqual(
        [...res.body.data].sort((a: { display_name: string }, b: { display_name: string }) =>
          a.display_name < b.display_name ? -1 : 1,
        ),
      );

      const filtered = await call("GET", "/v1/samples/transfer-peers?q=Rep%20Two");
      expect(filtered.body.data.map((p: { rep_profile_id: string }) => p.rep_profile_id)).toEqual([otherRep]);
    });

    it("offers the depots a return can be addressed to, and only the open ones", async () => {
      const res = await call("GET", "/v1/samples/warehouses");
      expect(res.status).toBe(200);
      const codes = res.body.data.map((w: { code: string }) => w.code);
      expect(codes).toEqual(["DEPOT-1", "DEPOT-2"]);
      // A closed depot is a lorry sent to a locked gate, and the write refuses it too — so
      // the picker must not offer it. The row stays in the snapshot: a movement already
      // posted against it has to remain nameable.
      expect(codes).not.toContain("DEPOT-X");
      expect(res.body.data[0]).toMatchObject({
        erp_warehouse_id: "rec_wh1",
        name: "Central Depot",
        city: "Dubai",
        status: "active",
      });

      const filtered = await call("GET", "/v1/samples/warehouses?q=second");
      expect(filtered.body.data.map((w: { code: string }) => w.code)).toEqual(["DEPOT-2"]);
    });

    it("refuses a receipt from a depot that does not exist, at the point of entry", async () => {
      // Before the warehouse list, any id matching `^[A-Za-z0-9_-]{1,200}$` was accepted
      // here, the movement was written, and the ERP refused the mirrored StockMovement
      // hours later from inside the relay queue — where nobody is standing. 422 now.
      const lotId = await aLot();
      const res = await declareStock(rep, {
        id: randomUUID(),
        lotId,
        quantity: 5,
        occurredAt: "2026-10-01T08:00:00.000Z",
        erpWarehouseId: "rec_invented",
      });
      expect(res.status).toBe(422);
      expect(res.body.detail).toContain("rec_invented");

      // AND NOTHING WAS WRITTEN. The check is before the insert, so a refused receipt
      // leaves neither a movement nor an outbox row to mirror it.
      await withTenantContext(admin, TENANT, async (tx) => {
        const { rows } = await tx.query<{ n: string }>(
          "SELECT count(*) AS n FROM crm.sample_transaction WHERE lot_id = $1",
          [lotId],
        );
        expect(rows[0]!.n).toBe("0");
      });
    });

    it("refuses a receipt from a closed depot as a conflict, not as a bad request", async () => {
      // A well-formed request the depot's own state refuses, which is the same reading
      // `lot_expired` and `insufficient_stock` get. A client shows it differently: pick
      // another depot, rather than check what you typed.
      const lotId = await aLot();
      const res = await declareStock(rep, {
        id: randomUUID(),
        lotId,
        quantity: 5,
        occurredAt: "2026-10-01T08:00:00.000Z",
        erpWarehouseId: "rec_whx",
      });
      expect(res.status).toBe(409);
      expect(res.body.detail).toContain("closed");
    });

    /**
     * The offline flush. One bad row must not reject the rest of a rep's day.
     */
    it("flushes a batch of disbursements with per-row results", async () => {
      const good = await aLot();
      const expired = await aLot("2026-09-01");
      expect((await receipt(good, 10)).status).toBe(201);
      // Received while still in date; it goes stale in the bag.
      expect((await receipt(expired, 10, "2026-08-01T08:00:00.000Z")).status).toBe(201);

      const res = await call("POST", "/v1/sync/disbursements", {
        body: {
          disbursements: [
            {
              id: randomUUID(),
              lotId: good,
              quantity: 1,
              occurredAt: "2026-10-05T09:00:00.000Z",
              erpAccountId: "acct_auh",
              recipientName: "Dr Ada",
              signatureSha256: "a".repeat(64),
            },
            {
              id: randomUUID(),
              lotId: expired,
              quantity: 1,
              occurredAt: "2026-10-05T09:00:00.000Z",
              erpAccountId: "acct_auh",
              recipientName: "Dr Ada",
              signatureSha256: "b".repeat(64),
            },
          ],
        },
      });
      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(1);
      expect(res.body.rejected).toBe(1);
      expect(res.body.results[0].ok).toBe(true);
      expect(res.body.results[1].ok).toBe(false);
      expect(res.body.results[1].error).toMatch(/expired/);
    });

    it("is idempotent on a replayed batch", async () => {
      const lotId = await aLot();
      await receipt(lotId, 10);
      const row = {
        id: randomUUID(),
        lotId,
        quantity: 3,
        occurredAt: "2026-10-05T09:00:00.000Z",
        erpAccountId: "acct_auh",
        recipientName: "Dr Ada",
        signatureSha256: "a".repeat(64),
      };
      await call("POST", "/v1/sync/disbursements", { body: { disbursements: [row] } });
      const replay = await call("POST", "/v1/sync/disbursements", { body: { disbursements: [row] } });
      expect(replay.body.accepted).toBe(1);
      // Deducted once, not twice. The device-minted id is what makes that true.
      expect((await call("GET", "/v1/samples/holdings")).body.data[0].quantity_on_hand).toBe("7.000");
    });

    it("refuses a receipt of already-expired stock", async () => {
      // If the warehouse sends expired stock the rep does not take custody of it — the
      // warehouse takes it back. Accepting the record would raise a disposal obligation
      // for material that should never have arrived.
      const dead = await aLot("2026-09-01");
      const res = await receipt(dead, 5, "2026-10-01T08:00:00.000Z");
      expect(res.status).toBe(409);
      expect(res.body.type).toContain("/errors/lot-expired");
    });

    describe("disposal obligations", () => {
      /**
       * The sweep is the scheduler's job; here it is called directly so the route can be
       * tested against a real obligation rather than a fabricated row.
       */
      const sweep = async (asOf: string): Promise<void> => {
        const { sweepExpiredStock } = await import("@crm/sample");
        await withTenantContext(admin, TENANT, (tx) =>
          sweepExpiredStock(tx, TENANT, { asOf: new Date(`${asOf}T02:00:00Z`) }),
        );
      };

      const expiredInBag = async (repId: string, quantity: number): Promise<string> => {
        const lotId = await aLot("2026-09-30");
        if (repId === rep) {
          expect((await receipt(lotId, quantity, "2026-08-01T08:00:00.000Z")).status).toBe(201);
        } else {
          expect(
            (
              await declareStock(otherRep, {
                id: randomUUID(),
                lotId,
                quantity,
                occurredAt: "2026-08-01T08:00:00.000Z",
                erpWarehouseId: "rec_wh1",
              })
            ).status,
          ).toBe(201);
        }
        return lotId;
      };

      it("lists what the caller must dispose of, with the deadline", async () => {
        const lotId = await expiredInBag(rep, 10);
        await sweep("2026-10-10");

        const res = await call("GET", "/v1/samples/obligations?on=2026-10-10");
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].lot_id).toBe(lotId);
        expect(res.body.data[0].due_by).toBe("2026-11-09");
        expect(res.body.data[0].days_overdue).toBe(-30);
        expect(res.body.data[0].quantity_on_hand).toBe("10.000");
      });

      it("closes the obligation once a destruction is recorded", async () => {
        const lotId = await expiredInBag(rep, 10);
        await sweep("2026-10-10");

        const destroyed = await call("POST", "/v1/samples/write-offs", {
          body: {
            id: randomUUID(),
            lotId,
            quantity: 10,
            occurredAt: "2026-10-15T09:00:00.000Z",
            kind: "destruction",
            reason: "destroyed at depot, witnessed by QA",
          },
        });
        expect(destroyed.status).toBe(201);

        await sweep("2026-10-16");
        expect((await call("GET", "/v1/samples/obligations?on=2026-10-16")).body.data).toEqual([]);
      });

      it("refuses a write-off with no reason", async () => {
        const lotId = await expiredInBag(rep, 5);
        const res = await call("POST", "/v1/samples/write-offs", {
          body: {
            id: randomUUID(),
            lotId,
            quantity: 5,
            occurredAt: "2026-10-15T09:00:00.000Z",
            kind: "destruction",
          },
        });
        expect(res.status).toBe(422);
      });

      it("returns stock to the warehouse and mirrors it to the ERP", async () => {
        const lotId = await expiredInBag(rep, 10);
        await withTenantContext(admin, TENANT, async (tx) => {
          await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
        });

        const returned = await call("POST", "/v1/samples/returns", {
          body: {
            id: randomUUID(),
            lotId,
            quantity: 10,
            occurredAt: "2026-10-15T09:00:00.000Z",
            erpWarehouseId: "rec_wh1",
            reason: "expired, returned for central disposal",
          },
        });
        expect(returned.status).toBe(201);
        expect(returned.body.erpMirrorEnqueued).toBe(true);

        await withTenantContext(admin, TENANT, async (tx) => {
          const { rows } = await tx.query<{ payload: Record<string, unknown> }>(
            "SELECT payload FROM crm.outbox WHERE tenant_id = $1",
            [TENANT],
          );
          expect(rows).toHaveLength(1);
          // Stock re-entering ERP inventory is an ERP `receipt` — the mirror inverts in
          // the other direction from a rep receipt.
          expect(rows[0]!.payload["movement_type"]).toBe("receipt");
        });
      });

      it("returns transferred stock to a depot that never sent it, which is why the list exists", async () => {
        // THE GAP THE WAREHOUSE LIST CLOSES. A lot handed over by a colleague has no
        // receipt of its own, so `last_received_from` is null and the device had no
        // destination it could name without inventing one — the only exit was a write-off
        // of material a depot could have put back on a shelf. With a list, the rep picks a
        // depot, and the server checks the pick against the same list.
        const lotId = await expiredInBag(otherRep, 6);
        const transferId = randomUUID();
        expect(
          (
            await call("POST", "/v1/samples/transfers", {
              auth: token({ sub: "idp|rep2", tenant: TENANT }),
              body: {
                id: transferId,
                lotId,
                quantity: 6,
                occurredAt: "2026-09-01T09:00:00.000Z",
                toRepProfileId: rep,
              },
            })
          ).status,
        ).toBe(201);
        expect(
          (
            await call("POST", `/v1/samples/transfers/${transferId}/accept`, {
              body: { id: randomUUID(), lotId, quantity: 6, occurredAt: "2026-09-02T09:00:00.000Z" },
            })
          ).status,
        ).toBe(201);

        // No receipt of this rep's own, so nothing in the ledger names a depot for it.
        const holdings = await call("GET", "/v1/samples/holdings");
        const held = holdings.body.data.find((h: { lot_id: string }) => h.lot_id === lotId);
        expect(held.last_received_from).toBeNull();

        const returned = await call("POST", "/v1/samples/returns", {
          body: {
            id: randomUUID(),
            lotId,
            quantity: 6,
            occurredAt: "2026-10-15T09:00:00.000Z",
            // A depot of the rep's choosing, from the list — not the one that sent this lot
            // to their colleague, which never sent it here.
            erpWarehouseId: "rec_wh2",
            reason: "handed over at a congress, going back to my own depot",
          },
        });
        expect(returned.status).toBe(201);
        expect(returned.body.erpMirrorEnqueued).toBe(true);
      });

      it("refuses a return to a depot that does not exist, or to one that has closed", async () => {
        const lotId = await expiredInBag(rep, 4);
        const unknown = await call("POST", "/v1/samples/returns", {
          body: {
            id: randomUUID(),
            lotId,
            quantity: 2,
            occurredAt: "2026-10-15T09:00:00.000Z",
            erpWarehouseId: "rec_nowhere",
          },
        });
        expect(unknown.status).toBe(422);
        const shut = await call("POST", "/v1/samples/returns", {
          body: {
            id: randomUUID(),
            lotId,
            quantity: 2,
            occurredAt: "2026-10-15T09:00:00.000Z",
            erpWarehouseId: "rec_whx",
          },
        });
        expect(shut.status).toBe(409);

        // Neither refusal left a movement behind, so the rep still holds all four and the
        // ERP was told nothing. A check that refused AFTER writing would be worse than no
        // check: the ledger would hold a return to a depot that cannot receive it.
        const holdings = await call("GET", "/v1/samples/holdings");
        const held = holdings.body.data.find((h: { lot_id: string }) => h.lot_id === lotId);
        expect(held.quantity_on_hand).toBe("4.000");
      });

      it("shows a manager the team's outstanding disposals and a peer nothing", async () => {
        await expiredInBag(rep, 10);
        await expiredInBag(otherRep, 4);
        await sweep("2026-10-10");

        const mgrView = await call("GET", "/v1/team/samples/obligations?on=2026-10-10", {
          auth: token({ sub: "idp|mgr", tenant: TENANT }),
        });
        expect(mgrView.status).toBe(200);
        expect(mgrView.body.data).toHaveLength(2);
        expect(mgrView.body.data[0].display_name).toBeTypeOf("string");

        // A rep manages nobody, so the team view is empty — not their own row.
        expect((await call("GET", "/v1/team/samples/obligations?on=2026-10-10")).body.data).toEqual([]);
      });

      /**
       * The continuation chain, read over HTTP.
       *
       * Built by driving the real thing rather than fabricating rows: receive expired
       * stock, sweep (one obligation), transfer it out, sweep while it is in transit (the
       * obligation resolves as `transferred`), recall it, sweep again (a CONTINUATION, not
       * a fresh obligation). The intervening sweep is the whole point — a recall BETWEEN
       * two sweeps resolves nothing, because `transfer_out` moves the quantity to
       * `quantity_in_transit` and neither rep holds it on hand, so a test whose dates
       * drifted would stop exercising the bug and still pass.
       */
      it("serves the whole obligation chain, with the ledger's word for each resolution", async () => {
        const lotId = await expiredInBag(rep, 10);
        await sweep("2026-10-10");

        const sent = await call("POST", "/v1/samples/transfers", {
          body: {
            id: randomUUID(),
            lotId,
            quantity: 10,
            occurredAt: "2026-10-11T08:00:00.000Z",
            toRepProfileId: otherRep,
          },
        });
        expect(sent.status).toBe(201);
        // In transit: the sender holds nothing on hand, so the obligation resolves.
        await sweep("2026-10-12");

        const recalled = await call("POST", `/v1/samples/transfers/${sent.body.id}/recall`, {
          body: { id: randomUUID(), occurredAt: "2026-10-13T08:00:00.000Z", reason: "sent in error" },
        });
        expect(recalled.status).toBe(201);
        await sweep("2026-10-14");

        const res = await call("GET", `/v1/samples/obligations/${lotId}/history`);
        expect(res.status).toBe(200);
        const chain = res.body.data as readonly Record<string, unknown>[];
        expect(chain).toHaveLength(2);
        expect(chain.map((r) => r["status"])).toEqual(["resolved", "open"]);
        expect(chain.map((r) => r["sequence_number"])).toEqual([1, 2]);

        // The resolved link keeps the ledger's own word for what discharged it — not just
        // "transferred", which is the obligation's view, but the movement kind.
        expect(chain[0]!["resolution"]).toBe("transferred");
        expect(chain[0]!["resolving_transaction_kind"]).toBe("transfer_out");
        expect(chain[0]!["resolving_transaction_id"]).toBe(sent.body.id);

        // And the live link inherited the deadline rather than earning a later one. This
        // is the assertion the whole continuation design exists for: leaving and coming
        // back must not buy time.
        expect(chain[1]!["continues_obligation_id"]).toBe(chain[0]!["id"]);
        expect(chain[1]!["due_by"]).toBe(chain[0]!["due_by"]);
        expect(chain[1]!["discovered_on"]).toBe(chain[0]!["discovered_on"]);
      });

      it("lets a manager read a rep's chain, and a peer read nothing", async () => {
        const lotId = await expiredInBag(rep, 10);
        await sweep("2026-10-10");

        const mgrView = await call("GET", `/v1/samples/obligations/${lotId}/history?repProfileId=${rep}`, {
          auth: token({ sub: "idp|mgr", tenant: TENANT }),
        });
        expect(mgrView.status).toBe(200);
        expect(mgrView.body.data).toHaveLength(1);

        // 404, not 403: whether another rep has an expired lot is information about their
        // compliance record, and `otherRep` manages nobody.
        const peer = await call("GET", `/v1/samples/obligations/${lotId}/history?repProfileId=${rep}`, {
          auth: token({ sub: "idp|rep2", tenant: TENANT }),
        });
        expect(peer.status).toBe(404);
      });

      it("answers an empty chain for a lot with no obligation, rather than 404ing", async () => {
        // A lot the rep holds and that is not expired has no history, and that is a fact
        // about it — distinct from a lot they may not see, which is the 404 above.
        const lotId = await aLot();
        expect((await receipt(lotId, 5)).status).toBe(201);
        const res = await call("GET", `/v1/samples/obligations/${lotId}/history`);
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([]);
      });

      it("serves the tenant's disposal policy read-only", async () => {
        const res = await call("GET", "/v1/samples/disposal-policy");
        expect(res.status).toBe(200);
        expect(res.body.grace_days).toBe(30);
        expect(res.body.auto_writeoff_promo).toBe(false);
        // No write route: these are SOP parameters and there is no compliance role to
        // restrict a write to.
        expect((await call("PUT", "/v1/samples/disposal-policy", { body: { graceDays: 1 } })).status).toBe(405);
      });
    });

    it("shows the ledger, newest first", async () => {
      const lotId = await aLot();
      await receipt(lotId, 10);
      const res = await call("GET", "/v1/samples/ledger");
      expect(res.status).toBe(200);
      expect(res.body.data[0].kind).toBe("receipt");
    });
  });

  describe("the call plan lifecycle over HTTP", () => {
    let cycleId = "";

    const aCycle = async (): Promise<string> => {
      let id = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const c = await tx.query<{ id: string }>(
          `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on, status)
           VALUES ($1,'LC','Lifecycle','2026-10-01','2026-12-31','active') RETURNING id`,
          [TENANT],
        );
        id = c.rows[0]!.id;
      });
      return id;
    };

    const mgr = (): string => token({ sub: "idp|mgr", tenant: TENANT });

    beforeEach(async () => {
      cycleId = await aCycle();
    });

    it("runs draft → submitted → approved, with the manager approving", async () => {
      const created = await call("POST", "/v1/call-plans", { body: { cycleId } });
      expect(created.status).toBe(201);
      const planId = created.body.id as string;

      const target = await call("POST", `/v1/call-plans/${planId}/targets`, {
        body: { erpAccountId: "acct_auh", targetCalls: 2, segment: "A" },
      });
      expect(target.status).toBe(201);

      const products = await call("PUT", `/v1/call-plans/${planId}/products`, {
        body: { products: [{ erpItemId: "rec_i1", keyMessage: "first line" }, { erpItemId: "rec_i2" }] },
      });
      expect(products.status).toBe(200);
      // Positions come from the array order, so a gap or a duplicate is inexpressible.
      expect(products.body.data.map((pr: { position: number }) => pr.position)).toEqual([1, 2]);

      expect((await call("POST", `/v1/call-plans/${planId}/submit`, { body: {} })).body.status).toBe("submitted");

      // The rep cannot approve their own plan — four-eyes, enforced in the schema.
      const selfApprove = await call("POST", `/v1/call-plans/${planId}/approve`, { body: {} });
      expect(selfApprove.status).toBe(403);

      const approved = await call("POST", `/v1/call-plans/${planId}/approve`, {
        auth: mgr(),
        body: { note: "agreed" },
      });
      expect(approved.status).toBe(200);
      expect(approved.body.approved_by).toBe(manager);
    });

    /**
     * A peer rep is refused by `crm.rep_can_supervise`, before any lifecycle rule runs.
     * Without it the database would still refuse on four-eyes grounds, but only because
     * the approver happened not to be the submitter — which is not the same guarantee.
     */
    it("refuses a peer rep's approval with a 404, not a lifecycle error", async () => {
      const planId = (await call("POST", "/v1/call-plans", { body: { cycleId } })).body.id as string;
      await call("POST", `/v1/call-plans/${planId}/submit`, { body: {} });
      const res = await call("POST", `/v1/call-plans/${planId}/approve`, {
        auth: token({ sub: "idp|rep2", tenant: TENANT }),
        body: {},
      });
      expect(res.status).toBe(404);
    });

    it("lets a manager build a plan for a rep they supervise", async () => {
      const created = await call("POST", "/v1/call-plans", {
        auth: mgr(),
        body: { cycleId, repProfileId: rep },
      });
      expect(created.status).toBe(201);
      expect(created.body.rep_profile_id).toBe(rep);

      // The manager submitted it, so the approval must come from someone else again.
      const planId = created.body.id as string;
      await call("POST", `/v1/call-plans/${planId}/submit`, { auth: mgr(), body: {} });
      const res = await call("POST", `/v1/call-plans/${planId}/approve`, { auth: mgr(), body: {} });
      expect(res.status).toBe(403);
    });

    it("refuses building a plan for a rep the caller does not supervise", async () => {
      const res = await call("POST", "/v1/call-plans", { body: { cycleId, repProfileId: otherRep } });
      expect(res.status).toBe(404);
    });

    it("refuses editing an approved plan, and supersedes instead", async () => {
      const planId = (await call("POST", "/v1/call-plans", { body: { cycleId } })).body.id as string;
      await call("POST", `/v1/call-plans/${planId}/targets`, {
        body: { erpAccountId: "acct_auh", targetCalls: 2 },
      });
      await call("POST", `/v1/call-plans/${planId}/submit`, { body: {} });
      await call("POST", `/v1/call-plans/${planId}/approve`, { auth: mgr(), body: {} });

      const frozen = await call("POST", `/v1/call-plans/${planId}/targets`, {
        body: { erpAccountId: "acct_auh", targetCalls: 3 },
      });
      expect(frozen.status).toBe(409);
      expect(frozen.body.type).toContain("/errors/plan-final");

      const superseded = await call("POST", `/v1/call-plans/${planId}/supersede`, { body: {} });
      expect(superseded.status).toBe(201);
      expect(superseded.body.replacement.revision).toBe(2);
      // The replacement inherited the target and is editable again.
      const replacement = superseded.body.replacement.id as string;
      expect((await call("GET", `/v1/call-plans/${replacement}`)).body.targets).toHaveLength(1);
      expect(
        (await call("DELETE", `/v1/call-plans/${replacement}/targets/${
          (await call("GET", `/v1/call-plans/${replacement}`)).body.targets[0].id
        }`)).status,
      ).toBe(204);
    });

    it("sends a submitted plan back for rework", async () => {
      const planId = (await call("POST", "/v1/call-plans", { body: { cycleId } })).body.id as string;
      await call("POST", `/v1/call-plans/${planId}/submit`, { body: {} });
      const returned = await call("POST", `/v1/call-plans/${planId}/return`, { auth: mgr(), body: {} });
      expect(returned.body.status).toBe("draft");
      expect((await call("POST", `/v1/call-plans/${planId}/withdraw`, { body: {} })).body.status).toBe("withdrawn");
    });
  });

  describe("manager views", () => {
    const mgr = (): string => token({ sub: "idp|mgr", tenant: TENANT });

    const aPlanFor = async (repId: string, cycleId: string): Promise<string> => {
      let id = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const pl = await tx.query<{ id: string }>(
          `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id) VALUES ($1,$2,$3) RETURNING id`,
          [TENANT, cycleId, repId],
        );
        id = pl.rows[0]!.id;
      });
      return id;
    };

    const aCycle = async (): Promise<string> => {
      let id = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const c = await tx.query<{ id: string }>(
          `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on, status)
           VALUES ($1,'MV','Manager view','2026-10-01','2026-12-31','active') RETURNING id`,
          [TENANT],
        );
        id = c.rows[0]!.id;
      });
      return id;
    };

    it("lists the team through the hierarchy", async () => {
      const res = await call("GET", "/v1/team", { auth: mgr() });
      expect(res.status).toBe(200);
      expect(res.body.data.map((m: { rep_profile_id: string }) => m.rep_profile_id).sort()).toEqual(
        [rep, otherRep].sort(),
      );
      expect(res.body.data[0].territory_codes).toBeInstanceOf(Array);
    });

    /**
     * "You supervise nobody" is a fact about the hierarchy, not a refusal — so an
     * ordinary rep gets an empty list rather than a 403, and nothing about anyone else's
     * team leaks either way.
     */
    it("returns an empty team for a rep who manages nobody", async () => {
      const res = await call("GET", "/v1/team");
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    it("shows the team's plans and filters to the approval queue", async () => {
      const cycleId = await aCycle();
      const planA = await aPlanFor(rep, cycleId);
      await aPlanFor(otherRep, cycleId);

      const all = await call("GET", `/v1/team/call-plans?cycle=${cycleId}`, { auth: mgr() });
      expect(all.body.data).toHaveLength(2);
      expect(all.body.data[0].display_name).toBeTypeOf("string");

      await withTenantContext(admin, TENANT, async (tx) => {
        await tx.query(
          "UPDATE crm.call_plan SET status='submitted', submitted_by=$2, submitted_at=now() WHERE id=$1",
          [planA, rep],
        );
      });
      const queue = await call("GET", `/v1/team/call-plans?cycle=${cycleId}&status=submitted`, { auth: mgr() });
      expect(queue.body.data.map((pl: { id: string }) => pl.id)).toEqual([planA]);
    });

    it("gives a rep no team plans at all", async () => {
      const cycleId = await aCycle();
      await aPlanFor(otherRep, cycleId);
      expect((await call("GET", `/v1/team/call-plans?cycle=${cycleId}`)).body.data).toEqual([]);
    });

    /**
     * The row with nulls is the point. "Who has not got a plan this cycle" is the first
     * question a territory review asks, and omitting those reps would answer it by
     * making the team look fully covered.
     */
    it("rolls adherence up per rep, including a rep with no plan", async () => {
      const cycleId = await aCycle();
      const planA = await aPlanFor(rep, cycleId);
      await withTenantContext(admin, TENANT, async (tx) => {
        await tx.query(
          `INSERT INTO crm.call_plan_target (tenant_id, call_plan_id, erp_account_id, target_calls)
           VALUES ($1,$2,'acct_auh',2)`,
          [TENANT, planA],
        );
        await tx.query(
          `INSERT INTO crm.visit (id, tenant_id, rep_profile_id, erp_account_id, status, occurred_at)
           VALUES (gen_random_uuid(),$1,$2,'acct_auh','completed','2026-10-05T09:00:00Z')`,
          [TENANT, rep],
        );
      });

      const res = await call("GET", `/v1/team/adherence?cycle=${cycleId}`, { auth: mgr() });
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);

      const withPlan = res.body.data.find((r: { rep_profile_id: string }) => r.rep_profile_id === rep);
      expect(withPlan.actual_calls).toBe(1);
      expect(withPlan.attainment_pct).toBe("50.0");

      const withoutPlan = res.body.data.find((r: { rep_profile_id: string }) => r.rep_profile_id === otherRep);
      expect(withoutPlan.call_plan_id).toBeNull();
      expect(withoutPlan.targets).toBeNull();
    });

    it("requires a cycle for the adherence rollup rather than guessing one", async () => {
      const res = await call("GET", "/v1/team/adherence", { auth: mgr() });
      expect(res.status).toBe(422);
      expect(res.body.errors.cycle).toBe("required");
    });

    describe("custody oversight", () => {
      const stock = async (repId: string, expiry: string, qty: number): Promise<void> => {
        await withTenantContext(admin, TENANT, async (tx) => {
          const lot = await tx.query<{ id: string }>(
            `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind)
             VALUES ($1,'rec_i1',$2,$3,'drug_sample') RETURNING id`,
            [TENANT, `LOT-${repId.slice(0, 8)}-${expiry}`, expiry],
          );
          await tx.query(
            `INSERT INTO crm.sample_transaction
               (id, tenant_id, lot_id, rep_profile_id, kind, quantity, erp_warehouse_id, occurred_at, declared_by, reason)
             VALUES (gen_random_uuid(),$1,$2,$3,'receipt',$4,'rec_wh1','2026-10-01T08:00:00Z',$5,'fixture stock, declared for the test')`,
            // A receipt names an ERP issue or a declarer who is not the rep (0082, ADR-0005).
            [TENANT, lot.rows[0]!.id, repId, qty, repId === manager ? rep : manager],
          );
        });
      };

      it("reports expiring stock across the whole team", async () => {
        await stock(rep, "2026-11-15", 5);
        await stock(otherRep, "2026-11-20", 3);
        await stock(rep, "2027-11-20", 9);

        const res = await call("GET", "/v1/team/samples/expiring?withinDays=60&on=2026-10-01", { auth: mgr() });
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(2);
        // Soonest first, and each row names the rep holding it.
        expect(res.body.data[0].expiry_date).toBe("2026-11-15");
        expect(res.body.data[0].display_name).toBeTypeOf("string");
      });

      it("gives a rep only their own expiring stock through the team route", async () => {
        await stock(otherRep, "2026-11-20", 3);
        expect((await call("GET", "/v1/team/samples/expiring?on=2026-10-01")).body.data).toEqual([]);
      });

      /**
       * Ordered by whose bag has gone longest without a count, nulls first: the count
       * document only earns its keep if someone can see whose count is overdue.
       */
      it("reports exposure per rep, uncounted first", async () => {
        await stock(rep, "2026-11-15", 5);
        await stock(otherRep, "2026-12-15", 7);
        await withTenantContext(admin, TENANT, async (tx) => {
          await tx.query("UPDATE crm.sample_holding SET last_counted_at = now() WHERE rep_profile_id = $1", [rep]);
        });

        const res = await call("GET", "/v1/team/samples/exposure?on=2026-10-01", { auth: mgr() });
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(2);
        expect(res.body.data[0].rep_profile_id).toBe(otherRep);
        expect(res.body.data[0].last_counted_at).toBeNull();
        expect(res.body.data[0].units_on_hand).toBe("7.000");
        expect(res.body.data[1].last_counted_at).not.toBeNull();
      });

      it("shows one rep's custody ledger to their manager and to nobody else", async () => {
        await stock(rep, "2026-11-15", 5);
        const ok = await call("GET", `/v1/team/samples/ledger?rep=${rep}`, { auth: mgr() });
        expect(ok.status).toBe(200);
        expect(ok.body.data[0].kind).toBe("receipt");

        const peer = await call("GET", `/v1/team/samples/ledger?rep=${rep}`, {
          auth: token({ sub: "idp|rep2", tenant: TENANT }),
        });
        expect(peer.status).toBe(404);
      });

      it("shows one rep's visits to their manager", async () => {
        await withTenantContext(admin, TENANT, async (tx) => {
          await tx.query(
            `INSERT INTO crm.visit (id, tenant_id, rep_profile_id, erp_account_id, status, occurred_at)
             VALUES (gen_random_uuid(),$1,$2,'acct_auh','completed','2026-10-05T09:00:00Z')`,
            [TENANT, rep],
          );
        });
        const res = await call("GET", `/v1/team/visits?rep=${rep}`, { auth: mgr() });
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect((await call("GET", `/v1/team/visits?rep=${rep}`, { auth: token({ sub: "idp|rep2", tenant: TENANT }) })).status).toBe(404);
      });
    });

    describe("supervised cycle counts", () => {
      // 0180 (docs/ADR-0018): these tests are about the counts and the ledger a commit writes, so
      // the company lets their differences through without a manager; the approval has its own
      // suite (count-approval-routes.contract.test.ts).
      beforeEach(async () => {
        // Letting differences through takes two administrators since 0230 (docs/ADR-0023); this
        // suite is about what a count writes, so the fixture writes with the configuration
        // trigger off rather than seeding two administrators into a tenant other tests count.
        await withTenantContext(admin, TENANT, async (tx) => {
          await tx.query("ALTER TABLE crm.count_approval_policy DISABLE TRIGGER count_approval_policy_config_attribution");
          try {
            await tx.query(
              `INSERT INTO crm.count_approval_policy (tenant_id, auto_approve_units, controlled_always) VALUES ($1, 100, false)`,
              [TENANT],
            );
          } finally {
            await tx.query("ALTER TABLE crm.count_approval_policy ENABLE TRIGGER count_approval_policy_config_attribution");
          }
        });
      });

      it("records a manager's count of a rep's bag and commits the variance", async () => {
        let lotId = "";
        await withTenantContext(admin, TENANT, async (tx) => {
          const lot = await tx.query<{ id: string }>(
            `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind)
             VALUES ($1,'rec_i1','LOT-COUNT','2027-12-31','drug_sample') RETURNING id`,
            [TENANT],
          );
          lotId = lot.rows[0]!.id;
          await tx.query(
            `INSERT INTO crm.sample_transaction
               (id, tenant_id, lot_id, rep_profile_id, kind, quantity, erp_warehouse_id, occurred_at, declared_by, reason)
             VALUES (gen_random_uuid(),$1,$2,$3,'receipt',20,'rec_wh1','2026-10-01T08:00:00Z',$4,'fixture stock, declared for the test')`,
            [TENANT, lotId, rep, manager],
          );
        });

        const count = await call("POST", "/v1/samples/counts", {
          auth: mgr(),
          body: { repProfileId: rep, countedAt: "2026-10-20T09:00:00.000Z", note: "supervised" },
        });
        expect(count.status).toBe(201);
        // The difference between a self-count and a supervised one stays in the data,
        // because a self-count is the weaker evidence.
        expect(count.body.counted_by).toBe(manager);
        expect(count.body.rep_profile_id).toBe(rep);

        const countId = count.body.id as string;
        const line = await call("POST", `/v1/samples/counts/${countId}/lines`, {
          auth: mgr(),
          body: { lotId, countedQuantity: 17 },
        });
        expect(line.body.expected_quantity).toBe("20.000");

        const detail = await call("GET", `/v1/samples/counts/${countId}`, { auth: mgr() });
        expect(detail.body.lines[0].variance).toBe("-3.000");

        const committed = await call("POST", `/v1/samples/counts/${countId}/commit`, { auth: mgr(), body: {} });
        expect(committed.body.adjustments).toBe(1);
        expect(committed.body.status).toBe("committed");

        // The balance moved through the ledger, not by an edit.
        const ledger = await call("GET", `/v1/team/samples/ledger?rep=${rep}`, { auth: mgr() });
        expect(ledger.body.data[0].kind).toBe("adjustment_out");
        expect(ledger.body.data[0].reason).toMatch(/cycle count/);
      });

      it("takes a count under an id the DEVICE minted, with the figure the device showed", async () => {
        // The whole of 0056 in one request sequence: a rep counts their bag with no signal,
        // so the id and the expected figure both come from the device, and the three calls
        // arrive later in order.
        let lotId = "";
        await withTenantContext(admin, TENANT, async (tx) => {
          const lot = await tx.query<{ id: string }>(
            `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind)
             VALUES ($1,'rec_i1','LOT-DEVICE-COUNT','2027-12-31','drug_sample') RETURNING id`,
            [TENANT],
          );
          lotId = lot.rows[0]!.id;
          await tx.query(
            `INSERT INTO crm.sample_transaction
               (id, tenant_id, lot_id, rep_profile_id, kind, quantity, erp_warehouse_id, occurred_at, declared_by, reason)
             VALUES (gen_random_uuid(),$1,$2,$3,'receipt',20,'rec_wh1','2026-10-01T08:00:00Z',$4,'fixture stock, declared for the test')`,
            [TENANT, lotId, rep, manager],
          );
        });
        const countId = randomUUID();
        const opened = await call("POST", "/v1/samples/counts", {
          body: { id: countId, countedAt: "2026-10-20T09:00:00.000Z", note: "counted in the car park" },
        });
        expect(opened.status).toBe(201);
        expect(opened.body.id).toBe(countId);

        // The same open again, as a retry after a lost reply: one count, not two.
        const replayed = await call("POST", "/v1/samples/counts", {
          body: { id: countId, countedAt: "2026-10-20T09:00:00.000Z" },
        });
        expect(replayed.status).toBe(201);
        expect(replayed.body.id).toBe(countId);
        expect(replayed.body.note).toBe("counted in the car park");

        // The device was showing 18 when the rep counted 17; the server holds 20 by the
        // time the line lands. All three numbers are kept.
        const line = await call("POST", `/v1/samples/counts/${countId}/lines`, {
          body: { lotId, countedQuantity: 17, deviceExpectedQuantity: 18 },
        });
        expect(line.status).toBe(201);
        expect(line.body.expected_quantity).toBe("20.000");
        expect(line.body.device_expected_quantity).toBe("18.000");

        const detail = await call("GET", `/v1/samples/counts/${countId}`);
        expect(detail.body.lines[0]).toMatchObject({
          counted_quantity: "17.000",
          expected_quantity: "20.000",
          variance: "-3.000",
          device_expected_quantity: "18.000",
          device_variance: "-1.000",
        });

        const committed = await call("POST", `/v1/samples/counts/${countId}/commit`, { body: {} });
        expect(committed.status).toBe(200);
        expect(committed.body.adjustments).toBe(1);

        // THE REPLAY THAT USED TO LIE. A reply lost after the commit committed came back as
        // a 409, which the client classifies as permanent — so the rep was told their count
        // was refused while the ledger held the adjustment it wrote.
        const again = await call("POST", `/v1/samples/counts/${countId}/commit`, { body: {} });
        expect(again.status).toBe(200);
        expect(again.body.adjustments).toBe(1);

        const holdings = (await call("GET", "/v1/samples/holdings")).body.data;
        expect(holdings.find((h: { lot_id: string }) => h.lot_id === lotId).quantity_on_hand).toBe("17.000");
      });

      it("refuses a second open count for the same rep, under any id", async () => {
        const first = await call("POST", "/v1/samples/counts", {
          body: { id: randomUUID(), countedAt: "2026-10-20T09:00:00.000Z" },
        });
        expect(first.status).toBe(201);
        const second = await call("POST", "/v1/samples/counts", {
          body: { id: randomUUID(), countedAt: "2026-10-21T09:00:00.000Z" },
        });
        // A conflict, not a silent second document: the idempotency above is keyed on the
        // id and must not widen into "any open count will do".
        expect(second.status).toBeGreaterThanOrEqual(400);
        expect((await call("POST", `/v1/samples/counts/${first.body.id as string}/cancel`, { body: {} })).status).toBe(204);
      });

      it("refuses to count a rep the caller does not supervise", async () => {
        const res = await call("POST", "/v1/samples/counts", {
          body: { repProfileId: otherRep, countedAt: "2026-10-20T09:00:00.000Z" },
        });
        expect(res.status).toBe(404);
      });

      it("lets a rep open a self-count, recorded as such", async () => {
        const res = await call("POST", "/v1/samples/counts", {
          body: { countedAt: "2026-10-20T09:00:00.000Z" },
        });
        expect(res.status).toBe(201);
        expect(res.body.rep_profile_id).toBe(rep);
        expect(res.body.counted_by).toBe(rep);
        expect((await call("POST", `/v1/samples/counts/${res.body.id as string}/cancel`, { body: {} })).status).toBe(204);
      });

      it("hides a count of someone else's bag behind a 404", async () => {
        const count = await call("POST", "/v1/samples/counts", {
          auth: mgr(),
          body: { repProfileId: rep, countedAt: "2026-10-20T09:00:00.000Z" },
        });
        const res = await call("GET", `/v1/samples/counts/${count.body.id as string}`, {
          auth: token({ sub: "idp|rep2", tenant: TENANT }),
        });
        expect(res.status).toBe(404);
      });
    });
  });

  describe("the inbox", () => {
    const mgr = (): string => token({ sub: "idp|mgr", tenant: TENANT });

    /** Raised through the real producer rather than an inserted row. */
    const aSubmittedPlan = async (): Promise<void> => {
      let cycleId = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const c = await tx.query<{ id: string }>(
          `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on, status)
           VALUES ($1,'IB','Inbox','2026-10-01','2026-12-31','active') RETURNING id`,
          [TENANT],
        );
        cycleId = c.rows[0]!.id;
      });
      const plan = await call("POST", "/v1/call-plans", { body: { cycleId } });
      await call("POST", `/v1/call-plans/${plan.body.id as string}/submit`, { body: {} });
    };

    it("serves the caller's notifications with an unread count", async () => {
      await aSubmittedPlan();

      // The manager was told; the rep who submitted it was not.
      const theirs = await call("GET", "/v1/notifications", { auth: mgr() });
      expect(theirs.status).toBe(200);
      expect(theirs.body.data).toHaveLength(1);
      expect(theirs.body.data[0].kind).toBe("call_plan_submitted");
      expect((await call("GET", "/v1/notifications/unread-count", { auth: mgr() })).body.count).toBe(1);

      expect((await call("GET", "/v1/notifications")).body.data).toEqual([]);
      expect((await call("GET", "/v1/notifications/unread-count")).body.count).toBe(0);
    });

    it("marks one read, idempotently, and filters to unread", async () => {
      await aSubmittedPlan();
      const id = (await call("GET", "/v1/notifications", { auth: mgr() })).body.data[0].id as string;

      expect((await call("POST", `/v1/notifications/${id}/read`, { auth: mgr(), body: {} })).status).toBe(204);
      expect((await call("GET", "/v1/notifications/unread-count", { auth: mgr() })).body.count).toBe(0);
      // Reading again is success: a client retrying must not get an error.
      expect((await call("POST", `/v1/notifications/${id}/read`, { auth: mgr(), body: {} })).status).toBe(204);

      expect((await call("GET", "/v1/notifications?unread=true", { auth: mgr() })).body.data).toEqual([]);
      expect((await call("GET", "/v1/notifications", { auth: mgr() })).body.data).toHaveLength(1);
    });

    /** A 404, not a 403: whether a notification exists is information about someone's work. */
    it("hides another rep's notification behind a 404", async () => {
      await aSubmittedPlan();
      const id = (await call("GET", "/v1/notifications", { auth: mgr() })).body.data[0].id as string;
      const res = await call("POST", `/v1/notifications/${id}/read`, { body: {} });
      expect(res.status).toBe(404);
      expect(res.body.type).toContain("/errors/not-found");
    });

    it("marks everything read and reports how many", async () => {
      await aSubmittedPlan();
      const res = await call("POST", "/v1/notifications/read-all", { auth: mgr(), body: {} });
      expect(res.body.marked).toBe(1);
      expect((await call("POST", "/v1/notifications/read-all", { auth: mgr(), body: {} })).body.marked).toBe(0);
    });

    it("reaches the receiving rep when material is transferred to them", async () => {
      let lotId = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const l = await tx.query<{ id: string }>(
          `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind)
           VALUES ($1,'rec_i1','LOT-INBOX','2027-12-31','drug_sample') RETURNING id`,
          [TENANT],
        );
        lotId = l.rows[0]!.id;
      });
      await declareStock(rep, {
        id: randomUUID(),
        lotId,
        quantity: 10,
        occurredAt: "2026-10-01T08:00:00.000Z",
        erpWarehouseId: "rec_wh1",
      });
      await call("POST", "/v1/samples/transfers", {
        body: {
          id: randomUUID(),
          lotId,
          quantity: 4,
          occurredAt: "2026-10-06T08:00:00.000Z",
          toRepProfileId: otherRep,
        },
      });

      const theirs = await call("GET", "/v1/notifications", {
        auth: token({ sub: "idp|rep2", tenant: TENANT }),
      });
      expect(theirs.body.data).toHaveLength(1);
      expect(theirs.body.data[0].kind).toBe("sample_transfer_awaiting_acceptance");
    });
  });

  describe("writes the ERP refused", () => {
    const mgr = (): string => token({ sub: "idp|mgr", tenant: TENANT });

    /** A real producer and a real dead-lettered outbox row behind it. */
    const aDeadWrite = async (repId: string): Promise<string> => {
      let outboxId = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const claim = await tx.query<{ id: string }>(
          `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on)
           VALUES ($1,$2,'detailing',40.00,'AED','2026-10-05') RETURNING id`,
          [TENANT, repId],
        );
        const row = await tx.query<{ id: string }>(
          `INSERT INTO crm.outbox
             (tenant_id, entity, operation, payload, target_record_id, source_table, source_id,
              state, attempts, dead_at, dead_reason)
           VALUES ($1,'Expense','create','{}'::jsonb,$2,'crm.expense_claim',$3,
                   'dead', 1, now(), 'ERP refused: ledger account 6200 does not exist')
           RETURNING id`,
          [TENANT, `crm_dead_${Math.random().toString(36).slice(2, 10)}`, claim.rows[0]!.id],
        );
        outboxId = row.rows[0]!.id;
      });
      return outboxId;
    };

    const cleanup = async (): Promise<void> => {
      await withTenantContext(admin, TENANT, async (tx) => {
        await tx.query("DELETE FROM crm.outbox WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.outbox_dead_letter WHERE tenant_id = $1", [TENANT]);
        await tx.query("DELETE FROM crm.expense_claim WHERE tenant_id = $1", [TENANT]);
      });
    };

    it("lists the caller's failed writes with the reason", async () => {
      const id = await aDeadWrite(rep);
      try {
        const res = await call("GET", "/v1/erp-writes/failed");
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].id).toBe(id);
        expect(res.body.data[0].dead_reason).toMatch(/ledger account 6200/);
        expect(res.body.data[0].revive_count).toBe(0);
        // And not another rep's.
        expect((await call("GET", "/v1/erp-writes/failed", {
          auth: token({ sub: "idp|rep2", tenant: TENANT }),
        })).body.data).toEqual([]);
      } finally {
        await cleanup();
      }
    });

    it("shows a manager the team's, and a peer rep nothing", async () => {
      await aDeadWrite(rep);
      try {
        expect((await call("GET", "/v1/team/erp-writes/failed", { auth: mgr() })).body.data).toHaveLength(1);
        expect((await call("GET", "/v1/team/erp-writes/failed")).body.data).toEqual([]);
      } finally {
        await cleanup();
      }
    });

    /**
     * Retrying re-sends the SAME payload, which is the useful thing once the ERP side has
     * been fixed — and useless if the payload itself is wrong, in which case it dies again
     * and the revive count says so.
     */
    it("queues a failed write again and reports the revive count", async () => {
      const id = await aDeadWrite(rep);
      try {
        const res = await call("POST", `/v1/erp-writes/${id}/retry`, { body: {} });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ queued: true, reviveCount: 1 });

        await withTenantContext(admin, TENANT, async (tx) => {
          const { rows } = await tx.query<{ state: string; attempts: number; revived_by: string }>(
            "SELECT state, attempts, revived_by FROM crm.outbox WHERE id = $1",
            [id],
          );
          expect(rows[0]!.state).toBe("pending");
          expect(rows[0]!.attempts).toBe(0);
          expect(rows[0]!.revived_by).toBe(rep);
        });

        // No longer dead, so it is gone from the list and a second retry conflicts.
        expect((await call("GET", "/v1/erp-writes/failed")).body.data).toEqual([]);
        expect((await call("POST", `/v1/erp-writes/${id}/retry`, { body: {} })).status).toBe(404);
      } finally {
        await cleanup();
      }
    });

    it("lets a manager retry a supervised rep's write", async () => {
      const id = await aDeadWrite(rep);
      try {
        expect((await call("POST", `/v1/erp-writes/${id}/retry`, { auth: mgr(), body: {} })).status).toBe(200);
      } finally {
        await cleanup();
      }
    });

    it("hides another rep's failed write behind a 404", async () => {
      const id = await aDeadWrite(rep);
      try {
        const res = await call("POST", `/v1/erp-writes/${id}/retry`, {
          auth: token({ sub: "idp|rep2", tenant: TENANT }),
          body: {},
        });
        expect(res.status).toBe(404);
        expect(res.body.type).toContain("/errors/not-found");
      } finally {
        await cleanup();
      }
    });

    /**
     * A row whose producer cannot be attributed to a rep is deliberately unreachable here:
     * nobody was notified about it either, and an operator reaches it through the SQL
     * listing. Making it retryable by anyone would be the wrong way to close that gap.
     */
    it("refuses to retry an unattributable write", async () => {
      let id = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const row = await tx.query<{ id: string }>(
          `INSERT INTO crm.outbox
             (tenant_id, entity, operation, payload, target_record_id, source_table, source_id,
              state, dead_at, dead_reason)
           VALUES ($1,'Item','create','{}'::jsonb,$2,'crm.unmapped_thing',gen_random_uuid(),
                   'dead', now(), 'ERP refused')
           RETURNING id`,
          [TENANT, `crm_orphan_${Math.random().toString(36).slice(2, 10)}`],
        );
        id = row.rows[0]!.id;
      });
      try {
        expect((await call("POST", `/v1/erp-writes/${id}/retry`, { auth: mgr(), body: {} })).status).toBe(404);
      } finally {
        await cleanup();
      }
    });

    /**
     * A death HISTORY needs a real death, and `aDeadWrite` above does not produce one.
     *
     * `trg_outbox_dead_letter` fires `AFTER UPDATE OF state`, so a row INSERTed already
     * `dead` writes no history at all — which is correct for the list and retry tests
     * (they only read `crm.outbox`) and would have made every assertion below pass
     * vacuously against an empty table. The row therefore arrives `pending` and is killed
     * by an UPDATE, which is also how the relay does it.
     */
    const aRealDeath = async (
      repId: string,
      reason: string,
    ): Promise<{ outboxId: string; kill: (why: string) => Promise<void> }> => {
      let outboxId = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const claim = await tx.query<{ id: string }>(
          `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on)
           VALUES ($1,$2,'detailing',40.00,'AED','2026-10-05') RETURNING id`,
          [TENANT, repId],
        );
        const row = await tx.query<{ id: string }>(
          `INSERT INTO crm.outbox
             (tenant_id, entity, operation, payload, target_record_id, source_table, source_id, state)
           VALUES ($1,'Expense','create','{}'::jsonb,$2,'crm.expense_claim',$3,'pending')
           RETURNING id`,
          [TENANT, `crm_hist_${Math.random().toString(36).slice(2, 10)}`, claim.rows[0]!.id],
        );
        outboxId = row.rows[0]!.id;
      });
      const kill = async (why: string): Promise<void> => {
        await withTenantContext(admin, TENANT, async (tx) => {
          await tx.query(
            "UPDATE crm.outbox SET state = 'dead', dead_at = now(), dead_reason = $2 WHERE id = $1",
            [outboxId, why],
          );
        });
      };
      await kill(reason);
      return { outboxId, kill };
    };

    it("tells progress from the same wall, over a row's whole history", async () => {
      const { outboxId, kill } = await aRealDeath(rep, "ledger account 6200 does not exist");
      try {
        // Revived through the route, so the revive bookkeeping is the real one.
        expect((await call("POST", `/v1/erp-writes/${outboxId}/retry`, { body: {} })).status).toBe(200);
        await kill("period 2026-10 is locked");

        const res = await call("GET", `/v1/erp-writes/${outboxId}/history`);
        expect(res.status).toBe(200);
        expect(res.body.id).toBe(outboxId);
        expect(res.body.state).toBe("dead");
        expect(res.body.data).toHaveLength(2);
        // Oldest first, and each death carries the count as it stood.
        expect(res.body.data[0]).toMatchObject({ attempt: 1, revive_count_at_death: 0 });
        expect(res.body.data[1]).toMatchObject({ attempt: 2, revive_count_at_death: 1 });
        expect(res.body.data[0].reason).toMatch(/ledger account 6200/);
        expect(res.body.data[1].reason).toMatch(/period 2026-10 is locked/);
        // The first episode closed; the second is open.
        expect(res.body.data[0].revived_at).not.toBeNull();
        expect(res.body.data[0].revived_by).toBe(rep);
        expect(res.body.data[1].revived_at).toBeNull();
        // Two different causes: the retry is working and a third attempt is worth having.
        expect(res.body.summary).toMatchObject({
          deaths: 2,
          deathsEverRecorded: 2,
          episodesMissing: 0,
          revives: 1,
          distinctReasons: 2,
          repeatedReasons: [],
          unexplained: 0,
          alwaysTheSameReason: false,
          neverTheSameReason: true,
          unaccountedRevivals: 0,
          impossibleRevivals: 0,
        });
      } finally {
        await cleanup();
      }
    });

    it("names the button-pressed shape when the reason never changes", async () => {
      const { outboxId, kill } = await aRealDeath(rep, "ledger account 6200 does not exist");
      try {
        expect((await call("POST", `/v1/erp-writes/${outboxId}/retry`, { body: {} })).status).toBe(200);
        await kill("ledger account 6200 does not exist");

        const res = await call("GET", `/v1/erp-writes/${outboxId}/history`);
        expect(res.status).toBe(200);
        expect(res.body.data[1].is_repeat_of_previous).toBe(true);
        expect(res.body.summary).toMatchObject({
          alwaysTheSameReason: true,
          neverTheSameReason: false,
          distinctReasons: 1,
          repeatedReasons: ["ledger account 6200 does not exist"],
        });
      } finally {
        await cleanup();
      }
    });

    /**
     * THE REASON THIS ROUTE DOES NOT GO THROUGH `deadLetter`.
     *
     * That lookup carries `state = 'dead'`, which is right for a retry and would make the
     * history unreadable at the exact moment it became worth reading: the write finally
     * landed, and "why did this take four attempts" is the question an operator then asks.
     */
    it("stays readable after the write finally lands", async () => {
      const { outboxId } = await aRealDeath(rep, "ledger account 6200 does not exist");
      try {
        expect((await call("POST", `/v1/erp-writes/${outboxId}/retry`, { body: {} })).status).toBe(200);
        await withTenantContext(admin, TENANT, async (tx) => {
          // `settled_by` with it (0076): a delivered row has to say which mechanism settled it,
          // so moving the state alone is refused by
          // `outbox_delivered_records_its_mechanism`. This fixture does not go through the
          // relay, so it says so itself.
          await tx.query(
            "UPDATE crm.outbox SET state = 'delivered', settled_by = 'accepted' WHERE id = $1",
            [outboxId],
          );
        });
        // Gone from both dead-letter listings, by construction.
        expect((await call("GET", "/v1/erp-writes/failed")).body.data).toEqual([]);

        const res = await call("GET", `/v1/erp-writes/${outboxId}/history`);
        expect(res.status).toBe(200);
        expect(res.body.state).toBe("delivered");
        expect(res.body.data).toHaveLength(1);
        expect(res.body.summary.deaths).toBe(1);
      } finally {
        await cleanup();
      }
    });

    /**
     * An empty history is a 200, not a 404. "This write has never died" is a true and
     * useful answer, and it is not the same answer as "there is no such write" — the state
     * in the body is what separates them.
     */
    it("answers for a write that has never died", async () => {
      let outboxId = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        const claim = await tx.query<{ id: string }>(
          `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on)
           VALUES ($1,$2,'detailing',12.00,'AED','2026-10-05') RETURNING id`,
          [TENANT, rep],
        );
        const row = await tx.query<{ id: string }>(
          `INSERT INTO crm.outbox
             (tenant_id, entity, operation, payload, target_record_id, source_table, source_id, state)
           VALUES ($1,'Expense','create','{}'::jsonb,$2,'crm.expense_claim',$3,'pending')
           RETURNING id`,
          [TENANT, `crm_alive_${Math.random().toString(36).slice(2, 10)}`, claim.rows[0]!.id],
        );
        outboxId = row.rows[0]!.id;
      });
      try {
        const res = await call("GET", `/v1/erp-writes/${outboxId}/history`);
        expect(res.status).toBe(200);
        expect(res.body.state).toBe("pending");
        expect(res.body.data).toEqual([]);
        expect(res.body.summary).toMatchObject({ deaths: 0, deathsEverRecorded: 0, episodesMissing: 0 });
      } finally {
        await cleanup();
      }
    });

    it("shows a manager a supervised rep's history and a peer rep a 404", async () => {
      const { outboxId } = await aRealDeath(rep, "ERP refused");
      try {
        expect((await call("GET", `/v1/erp-writes/${outboxId}/history`, { auth: mgr() })).status).toBe(200);
        const peer = await call("GET", `/v1/erp-writes/${outboxId}/history`, {
          auth: token({ sub: "idp|rep2", tenant: TENANT }),
        });
        expect(peer.status).toBe(404);
        // The refusal names the write, never its owner: a 404 that said whose write it was
        // would hand a caller who guessed an id the rep id they were missing.
        expect(peer.body.detail).toContain(outboxId);
        expect(peer.body.detail).not.toContain(rep);
      } finally {
        await cleanup();
      }
    });

    /**
     * The tenant-wide listing, and the one case the per-row route cannot serve.
     *
     * `crm.outbox_dead_letter` has no foreign key to `crm.outbox` (0036), so a history
     * outlives its queue row — and once the queue row is gone nothing attributes the
     * history to a rep, which is why the per-row route 404s on it and this one does not.
     */
    it("lists the tenant's recent deaths, orphans included, for an administrator only", async () => {
      const { outboxId: mine } = await aRealDeath(rep, "ledger account 6200 does not exist");
      const { outboxId: orphan } = await aRealDeath(otherRep, "period 2026-10 is locked");
      try {
        await withTenantContext(admin, TENANT, async (tx) => {
          await tx.query("DELETE FROM crm.outbox WHERE id = $1", [orphan]);
          // The administrator is rep2, NOT the caller `call` defaults to: with the role on
          // rep1 the two 403s below would be asserting against an administrator and would
          // pass for the wrong reason.
          await tx.query(
            `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
             VALUES ($1,$2,'administrator',$3,CURRENT_DATE)`,
            [TENANT, otherRep, manager],
          );
        });
        const adminToken = (): string => token({ sub: "idp|rep2", tenant: TENANT });

        const res = await call("GET", "/v1/admin/erp-writes/deaths", { auth: adminToken() });
        expect(res.status).toBe(200);
        const ids = (res.body.data as { outbox_id: string }[]).map((d) => d.outbox_id);
        expect(ids).toContain(mine);
        expect(ids).toContain(orphan);

        // The orphan is unreachable per row, by design.
        expect((await call("GET", `/v1/erp-writes/${orphan}/history`, { auth: mgr() })).status).toBe(404);

        // Tenant-wide, so supervision is the wrong gate: a manager is refused.
        expect((await call("GET", "/v1/admin/erp-writes/deaths", { auth: mgr() })).status).toBe(403);
        expect((await call("GET", "/v1/admin/erp-writes/deaths")).status).toBe(403);

        // And the page size is bounded rather than trusted.
        expect((await call("GET", "/v1/admin/erp-writes/deaths?limit=501", { auth: adminToken() })).status).toBe(422);
        expect((await call("GET", "/v1/admin/erp-writes/deaths?limit=1", { auth: adminToken() })).body.data).toHaveLength(1);
      } finally {
        await cleanup();
      }
    });
  });

  /**
   * 0046's delivery history, over HTTP.
   *
   * The reads existed in `@crm/notify` and were reachable from nothing, which is the defect
   * this repo has shipped five times. These are the routes, and the case that matters is
   * the last one: a delivery record that has outlived the notification it describes is the
   * whole point of the migration, and before it the cascade took the record with the
   * message.
   */
  /**
   * The two limits on probing, which were settable only at a psql prompt.
   *
   * `probe_cooldown_seconds` has been a tenant parameter since 0034 and the budget since
   * 0045, and neither had a route — README rule 29's definition of not shipped. They decide
   * how much real traffic this deployment sends to somebody else's server.
   */
  describe("the probe limits", () => {
    const asAdmin = (): string => token({ sub: "idp|rep2", tenant: TENANT });
    const grantAdmin = (): Promise<unknown> =>
      withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$3,CURRENT_DATE)`,
          [TENANT, otherRep, manager],
        ),
      );

    it("refuses both verbs without the administrator role", async () => {
      expect((await call("GET", "/v1/admin/notifications/probe-limits")).status).toBe(403);
      expect(
        (await call("PUT", "/v1/admin/notifications/probe-limits", { body: { cooldownSeconds: 60 } })).status,
      ).toBe(403);
    });

    it("reads the cooldown and the budget together, with what the budget has spent", async () => {
      await grantAdmin();
      const res = await call("GET", "/v1/admin/notifications/probe-limits", { auth: asAdmin() });
      expect(res.status).toBe(200);
      expect(res.body.cooldownSeconds).toBe(120);
      expect(res.body.budget).toMatchObject({ used: 0, maxProbes: 120, windowSeconds: 3600 });
      // `nextSlotAt` is null while there is room — the moment only exists once there is not.
      expect(res.body.budget.nextSlotAt).toBeNull();
    });

    it("sets either, and leaves the other alone", async () => {
      await grantAdmin();
      const cooled = await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { cooldownSeconds: 600, reason: WHY },
      });
      expect(cooled.status).toBe(200);
      expect(cooled.body.cooldownSeconds).toBe(600);
      expect(cooled.body.budget.maxProbes).toBe(120);

      const budgeted = await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { maxProbes: 50, reason: WHY },
      });
      expect(budgeted.body.budget).toMatchObject({ maxProbes: 50, windowSeconds: 3600 });
      expect(budgeted.body.cooldownSeconds).toBe(600);
    });

    /**
     * The budget is ONE rule with two numbers, so a partial change has to read the other
     * from the CURRENT state. Taking a default instead would silently reset the window to an
     * hour every time somebody raised the count.
     */
    it("keeps the half of the budget it was not given", async () => {
      await grantAdmin();
      await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { maxProbes: 30, windowSeconds: 7200, reason: WHY },
      });
      const after = await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { maxProbes: 31, reason: WHY },
      });
      expect(after.body.budget).toMatchObject({ maxProbes: 31, windowSeconds: 7200 });
    });

    /**
     * The ranges are the notify module's and are not restated in the route, so this asserts
     * the refusal arrives with ITS sentence — a zod schema carrying its own copy of the
     * numbers would pass this test while being the second opinion that drifts.
     */
    it("refuses a value out of range with the reason the schema gives", async () => {
      await grantAdmin();
      const zero = await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { maxProbes: 0, reason: WHY },
      });
      expect(zero.status).toBe(422);
      expect(zero.body.detail).toMatch(/between 1 and 3600/);

      const tooLong = await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { cooldownSeconds: 86_401, reason: WHY },
      });
      expect(tooLong.status).toBe(422);
      expect(tooLong.body.detail).toMatch(/86400/);
    });

    /**
     * THE CAP, which is the bound that replaces a DELETE route (0071).
     *
     * Read and set beside the probe limits because it is the same kind of number — a declared
     * ceiling on how much this tenant may do to third parties — and it answers ADR-0001's
     * "nothing bounds `crm.notification_endpoint`" with a refusal at the moment of the act
     * rather than with a sweep that deletes configuration nobody signed for.
     */
    it("reads the endpoint cap with the count beside it, and refuses both verbs without the role", async () => {
      expect((await call("GET", "/v1/admin/notifications/endpoint-cap")).status).toBe(403);
      expect(
        (await call("PUT", "/v1/admin/notifications/endpoint-cap", { body: { maxEndpoints: 10 } })).status,
      ).toBe(403);
      await grantAdmin();
      const res = await call("GET", "/v1/admin/notifications/endpoint-cap", { auth: asAdmin() });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ used: 0, maxEndpoints: 50 });
    });

    it("refuses the endpoint past the cap with a 409 naming both ways out", async () => {
      await grantAdmin();
      const set = await call("PUT", "/v1/admin/notifications/endpoint-cap", {
        auth: asAdmin(),
        body: { maxEndpoints: 1, reason: WHY },
      });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ used: 0, maxEndpoints: 1 });

      const make = (n: number) =>
        call("POST", "/v1/admin/notification-endpoints", {
          auth: asAdmin(),
          body: {
            channel: "webhook",
            url: `https://hooks.example.test/capped-${String(n)}`,
            secretEnv: "CRM_WEBHOOK_SECRET",
            reason: "one destination for this tenant's urgent signals",
          },
        });
      expect((await make(1)).status).toBe(201);

      const refused = await make(2);
      // 409 AND NOT 429: a probe budget is rate limiting and frees on its own, where a cap on
      // configuration frees only when somebody acts. A retry never succeeds, so an answer that
      // invites one is the wrong answer.
      expect(refused.status).toBe(409);
      expect(refused.body.detail).toContain("1 of 1 permitted notification endpoints");
      expect(refused.body.detail).toContain("re-enable a disabled endpoint");
      expect(refused.body.detail).toContain("max_endpoints");

      // And raising it lets the same request through, which is the half that makes the refusal
      // a bound rather than a wall.
      await call("PUT", "/v1/admin/notifications/endpoint-cap", {
        auth: asAdmin(),
        body: { maxEndpoints: 2, reason: WHY },
      });
      expect((await make(2)).status).toBe(201);
    });

    it("refuses a cap out of range with the sentence the store gives", async () => {
      await grantAdmin();
      const zero = await call("PUT", "/v1/admin/notifications/endpoint-cap", {
        auth: asAdmin(),
        body: { maxEndpoints: 0, reason: WHY },
      });
      expect(zero.status).toBe(422);
      expect(zero.body.detail).toMatch(/between 1 and 500/);
      expect(zero.body.detail).toContain("There is no 0");
    });

    /**
     * The route that writes TWICE under one signature, which is why attribution is scoped to a
     * block rather than consumed by the first write (0061).
     *
     * `setProbeCooldownSeconds` and `setProbeBudget` are two store functions over one row, and
     * a request naming both calls both. A one-shot reason would fail on the second — so this
     * asserts the honest unit is the administrative ACTION: one author, one sentence, two
     * records. It is also the test that would have caught the two writers this route had that
     * no reading of it turned up.
     */
    it("records both of its writes under the one reason the request carried", async () => {
      await grantAdmin();
      const res = await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { cooldownSeconds: 300, maxProbes: 40, windowSeconds: 1800, reason: "tightening the probe limits for a noisy tenant" },
      });
      expect(res.status).toBe(200);

      const log = await call("GET", "/v1/admin/config-changes?table=notification_policy", {
        auth: asAdmin(),
      });
      expect(log.status).toBe(200);
      const entries = log.body.data as readonly {
        action: string;
        reason: string;
        changed_by_name: string;
        changed_columns: readonly string[];
        before: Record<string, unknown>;
        after: Record<string, unknown>;
      }[];
      expect(entries.length).toBe(2);
      expect(new Set(entries.map((e) => e.reason))).toEqual(
        new Set(["tightening the probe limits for a noisy tenant"]),
      );
      // The author is the AUTHENTICATED principal, never a name in the body.
      expect(new Set(entries.map((e) => e.changed_by_name))).toEqual(new Set(["Rep Two"]));
      expect(new Set(entries.flatMap((e) => e.changed_columns))).toEqual(
        new Set(["probe_cooldown_seconds", "probe_budget_max_probes", "probe_budget_window_seconds"]),
      );
      // And the `before` is the DATABASE's, not the caller's: 120 is the column default the
      // policy row was provisioned at, which no part of the request mentioned.
      const cooldown = entries.find((e) => e.changed_columns.includes("probe_cooldown_seconds"));
      expect(cooldown?.action).toBe("amended");
      expect(cooldown?.before).toMatchObject({ probe_cooldown_seconds: 120 });
      expect(cooldown?.after).toMatchObject({ probe_cooldown_seconds: 300 });
    });

    it("keeps the log administrator-only, and bounds the page", async () => {
      expect((await call("GET", "/v1/admin/config-changes")).status).toBe(403);
      await grantAdmin();
      expect((await call("GET", "/v1/admin/config-changes", { auth: asAdmin() })).status).toBe(200);
      expect((await call("GET", "/v1/admin/config-changes?limit=201", { auth: asAdmin() })).status).toBe(422);
      expect((await call("GET", "/v1/admin/config-changes?limit=0", { auth: asAdmin() })).status).toBe(422);
      // An unknown table is not an error — it is a table nothing has changed.
      expect(
        (await call("GET", "/v1/admin/config-changes?table=no_such_table", { auth: asAdmin() })).body.data,
      ).toEqual([]);
    });

    /**
     * A route whose verb promises ENSURE must stay idempotent, so 0061 does not refuse a write
     * that moves nothing — it simply does not record it. The route still answers 200, and the
     * log does not grow a row saying nothing happened.
     */
    it("does not record a request that changes nothing, and still answers 200", async () => {
      await grantAdmin();
      await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { cooldownSeconds: 300, reason: "setting the cooldown the first time" },
      });
      const again = await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { cooldownSeconds: 300, reason: "setting the very same cooldown again" },
      });
      expect(again.status).toBe(200);
      const log = await call("GET", "/v1/admin/config-changes?table=notification_policy", {
        auth: asAdmin(),
      });
      expect((log.body.data as readonly unknown[]).length).toBe(1);
    });

    it("refuses a body with no reason, before anything is written", async () => {
      await grantAdmin();
      const res = await call("PUT", "/v1/admin/notifications/probe-limits", {
        auth: asAdmin(),
        body: { cooldownSeconds: 600 },
      });
      expect(res.status).toBe(422);
      expect((await call("GET", "/v1/admin/notifications/probe-limits", { auth: asAdmin() })).body.cooldownSeconds).toBe(120);
      expect((await call("GET", "/v1/admin/config-changes", { auth: asAdmin() })).body.data).toEqual([]);
    });

    it("refuses an empty body and an unknown field", async () => {
      await grantAdmin();
      expect(
        (await call("PUT", "/v1/admin/notifications/probe-limits", { auth: asAdmin(), body: {} })).status,
      ).toBe(422);
      expect(
        (
          await call("PUT", "/v1/admin/notifications/probe-limits", {
            auth: asAdmin(),
            body: { cooldownSecond: 60 },
          })
        ).status,
      ).toBe(422);
    });
  });

  /**
   * The erasure-receipt verification (0067), over HTTP.
   *
   * THE READ SIDE OF A FINDING NOBODY CAN BE NOTIFIED ABOUT, which is why it matters more than
   * most. A receipt belongs to a tenant that has been ERASED, so there is nobody in it to tell —
   * and telling every other tenant's administrators about it would be the cross-tenant disclosure
   * the erasure exists to prevent.
   */
  describe("the erasure-receipt verification", () => {
    const asAdmin = (): string => token({ sub: "idp|rep2", tenant: TENANT });
    const grantAdmin = (): Promise<unknown> =>
      withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$3,CURRENT_DATE)`,
          [TENANT, otherRep, manager],
        ),
      );

    it("is administrator only", async () => {
      expect((await call("GET", "/v1/admin/integrity/receipts")).status).toBe(403);
    });

    it("answers before any sweep has run, and still says whether this build can hash", async () => {
      await grantAdmin();
      await admin.query("DELETE FROM crm.receipt_verification_run");
      const res = await call("GET", "/v1/admin/integrity/receipts", { auth: asAdmin() });
      expect(res.status).toBe(200);
      // Null is a real answer and the one an operator needs on a fresh deployment: nothing has
      // verified the receipts yet, which is different from "they verify".
      expect(res.body.latest).toBeNull();
      // THE SELF-TEST IS COMPUTED PER REQUEST, not read from the row — the stored verdict is as
      // old as the last sweep, and this answers "can this process verify anything at all" at the
      // moment of asking.
      expect(res.body.selfTest).toEqual({ v1: "ok", v2: "ok" });
    });

    it("shows the newest sweep with the evidence its verdict rested on", async () => {
      await grantAdmin();
      await admin.query("DELETE FROM crm.receipt_verification_run");
      // Written directly: the sweep runs in the SCHEDULER, and a test that drove it through HTTP
      // would be testing @crm/erasure's contract suite a second time.
      for (const [verdict, failed] of [
        ["verified", 0],
        ["tampered", 1],
      ] as const) {
        await admin.query(
          `INSERT INTO crm.receipt_verification_run
             (verdict, receipts_checked, receipts_failed, tenants_checked, by_version, self_test, failures)
           VALUES ($1, 40, $2, 3, '{"v2":{"checked":40,"failed":1}}'::jsonb,
                   '{"v1":"ok","v2":"ok"}'::jsonb,
                   '[{"tenantId":"gone","receiptId":"crmtomb_x","problems":["proof hash"]}]'::jsonb)`,
          [verdict, failed],
        );
      }
      const res = await call("GET", "/v1/admin/integrity/receipts", { auth: asAdmin() });
      const latest = res.body.latest as Record<string, unknown>;
      // The newest by `seq`: both rows share `ran_at` to the microsecond, which is exactly why
      // 0067 gave the table a sequence.
      expect(latest["verdict"]).toBe("tampered");
      expect(latest["receipts_failed"]).toBe(1);
      // The cohort, because the verdict is an inference and a reader must be able to see what it
      // rested on: 1 of 40 failed under one format, which no hashing bug can produce.
      expect(latest["by_version"]).toEqual({ v2: { checked: 40, failed: 1 } });
    });

    it("carries nothing from inside a receipt", async () => {
      await grantAdmin();
      await admin.query("DELETE FROM crm.receipt_verification_run");
      await admin.query(
        `INSERT INTO crm.receipt_verification_run
           (verdict, receipts_checked, receipts_failed, tenants_checked, failures)
         VALUES ('tampered', 1, 1, 1,
                 '[{"tenantId":"gone","receiptId":"crmtomb_x","problems":["content manifest hash is a but recomputes to b"]}]'::jsonb)`,
      );
      const res = await call("GET", "/v1/admin/integrity/receipts", { auth: asAdmin() });
      // THE RULE THE EXCLUSION THIS PACKAGE USED TO HAVE WAS RIGHT ABOUT: "the tenant's own API
      // is precisely the surface that must not answer questions about its data". A receipt id and
      // a tenant id are what an operator needs to go and look with `crm-erasure receipts`; an
      // attestation would be a way to read what the erasure destroyed.
      const body = JSON.stringify(res.body);
      expect(body).toContain("crmtomb_x");
      expect(body).not.toContain("rows_erased");
      expect(body).not.toContain("attestation");
      expect(body).not.toContain("table_name");
    });
  });

  /**
   * The nightly integrity check's findings (0066), over HTTP.
   *
   * ADR-0001 Q1's answer was "no FKs; ACL-enforced integrity plus a nightly orphan check", and
   * `crm.referential_check_run` held the results of a job that did not exist for sixty-one
   * migrations. The job exists now; this is the route, because a finding nobody can read is the
   * same gap one layer up.
   */
  describe("the integrity check's findings", () => {
    const asAdmin = (): string => token({ sub: "idp|rep2", tenant: TENANT });
    const grantAdmin = (): Promise<unknown> =>
      withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$3,CURRENT_DATE)`,
          [TENANT, otherRep, manager],
        ),
      );

    it("is administrator only", async () => {
      expect((await call("GET", "/v1/admin/integrity/references")).status).toBe(403);
    });

    it("answers with no findings and still names what nothing can check", async () => {
      await grantAdmin();
      const res = await call("GET", "/v1/admin/integrity/references", { auth: asAdmin() });
      expect(res.status).toBe(200);
      // No job has run in this tenant, so there is nothing to report — and the route says so by
      // returning an empty list rather than pretending the schema is covered.
      expect(res.body.findings).toEqual([]);
      // THE OTHER HALF, which is the one that must not be absent. A reference with no mirror is
      // a fact about the DEPLOYMENT, not about this tenant's rows, so it is here on the first
      // request and carries the question a human has to answer.
      const unmirrored = res.body.unmirrored as readonly {
        source_table: string;
        source_column: string;
        question: string;
      }[];
      expect(unmirrored.length).toBeGreaterThan(0);
      // Since docs/ADR-0016 a contact is mirrored, so `visit.erp_contact_id` left this list; a
      // reference the CRM still has no mirror for stays on it.
      const names = unmirrored.map((u) => `${u.source_table}.${u.source_column}`);
      expect(names).not.toContain("visit.erp_contact_id");
      expect(unmirrored.every((u) => u.question.length > 10)).toBe(true);
    });

    it("shows a recorded finding with the mirror's age beside it", async () => {
      await grantAdmin();
      // Written directly, because the job that writes these runs in the SCHEDULER: this route's
      // job is to read, and a test that drove the whole sweep through HTTP would be testing
      // @crm/sync's contract suite a second time.
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.referential_check_run
             (tenant_id, source_table, source_column, erp_entity, checked_count, orphan_count,
              orphan_sample, verdict, snapshot_table, snapshot_last_success_at, snapshot_age_seconds)
           VALUES ($1, 'visit', 'erp_account_id', 'Account', 40, 3, '["acct-gone"]'::jsonb,
                   'orphans', 'account_snapshot', now() - interval '5 minutes', 300)`,
          [TENANT],
        ),
      );
      const res = await call("GET", "/v1/admin/integrity/references", { auth: asAdmin() });
      expect(res.status).toBe(200);
      expect(res.body.findings).toHaveLength(1);
      const finding = res.body.findings[0] as Record<string, unknown>;
      expect(finding["verdict"]).toBe("orphans");
      // bigint as text, this repo's convention since `crm.outbox.seq`.
      expect(finding["orphan_count"]).toBe("3");
      expect(finding["orphan_sample"]).toEqual(["acct-gone"]);
      // The age is what separates "the ERP deleted it" from "our mirror is behind", which is the
      // first question an operator asks about an orphan.
      expect(finding["snapshot_age_seconds"]).toBe("300");
    });

    it("shows the newest answer per reference rather than the history", async () => {
      await grantAdmin();
      for (const [verdict, orphans] of [
        ["orphans", 3],
        ["clean", 0],
      ] as const) {
        await withTenantContext(admin, TENANT, (tx) =>
          tx.query(
            `INSERT INTO crm.referential_check_run
               (tenant_id, source_table, source_column, erp_entity, checked_count, orphan_count,
                orphan_sample, verdict, snapshot_table, snapshot_last_success_at, snapshot_age_seconds)
             VALUES ($1, 'visit', 'erp_account_id', 'Account', 40, $2, '[]'::jsonb, $3,
                     'account_snapshot', now(), 0)`,
            [TENANT, orphans, verdict],
          ),
        );
      }
      const res = await call("GET", "/v1/admin/integrity/references", { auth: asAdmin() });
      expect(res.body.findings).toHaveLength(1);
      // The newest, by `seq` — and `ran_at` is identical on both rows here only by luck, which
      // is exactly why 0066 added `seq`.
      expect((res.body.findings[0] as Record<string, unknown>)["verdict"]).toBe("clean");
    });
  });

  /**
   * Where a person's notifications are emailed (0065), over HTTP.
   *
   * The gap these routes close: `crm.notification` names a PERSON, a delivery names an
   * ENDPOINT, and endpoints are per tenant — so an `email` endpoint mailed every rep's signals
   * to one frozen `mailto:`. 0064's `urgent` escalation, whose whole case is reaching somebody
   * who has not opened the app in a week, landed in a shared ops mailbox.
   *
   * `crm.rep_profile.work_email_hint` has existed since 0003 with no consumer in any
   * TypeScript, and 0003 forbids it being load-bearing: "it changes on marriage, rebrand and
   * domain migration, and must never be the join key." These routes are its first consumer and
   * keep that rule — it arrives as `suggestion`, an administrator confirms it, and the
   * confirmation is what makes the destination a decided fact.
   */
  describe("where a person's notifications are emailed", () => {
    const asAdmin = (): string => token({ sub: "idp|rep2", tenant: TENANT });
    const grantAdmin = (): Promise<unknown> =>
      withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$3,CURRENT_DATE)`,
          [TENANT, otherRep, manager],
        ),
      );
    const WHY_ADDRESS = "confirmed the mailbox with them in person";

    it("refuses every administrative verb without the role", async () => {
      expect((await call("GET", "/v1/admin/notify-addresses")).status).toBe(403);
      expect(
        (
          await call("PUT", `/v1/admin/reps/${rep}/notify-address`, {
            body: { address: "rep@example.test", reason: WHY_ADDRESS },
          })
        ).status,
      ).toBe(403);
      expect(
        (await call("DELETE", `/v1/admin/reps/${rep}/notify-address`, { body: { reason: WHY_ADDRESS } }))
          .status,
      ).toBe(403);
    });

    it("sets a destination, and the rep can then see where their signals go", async () => {
      await grantAdmin();
      // Before: the honest answer, which is the one a rep acts on by not watching an inbox.
      const before = await call("GET", "/v1/me/notify-address");
      expect(before.status).toBe(200);
      expect(before.body).toMatchObject({ repProfileId: rep, address: null, updatedAt: null });

      const set = await call("PUT", `/v1/admin/reps/${rep}/notify-address`, {
        auth: asAdmin(),
        body: { address: "rep.one@example.test", reason: WHY_ADDRESS },
      });
      // 200 and not 201: one row per rep, and a client cannot tell whether it existed.
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ address: "rep.one@example.test", display_name: "Rep One" });

      // THE REP'S OWN READ, with no administrator role and no rep id in the path — the id
      // comes from the token, so there is nobody else to name.
      const after = await call("GET", "/v1/me/notify-address");
      expect(after.body.address).toBe("rep.one@example.test");
      expect(after.body.updatedAt).not.toBeNull();
    });

    it("records the change with the authenticated author and the reason from the body", async () => {
      await grantAdmin();
      await call("PUT", `/v1/admin/reps/${rep}/notify-address`, {
        auth: asAdmin(),
        body: { address: "rep.one@example.test", reason: WHY_ADDRESS },
      });
      const log = await call("GET", "/v1/admin/config-changes?table=rep_notify_address", {
        auth: asAdmin(),
      });
      expect(log.status).toBe(200);
      const entries = log.body.data as readonly {
        action: string;
        reason: string;
        changed_by_name: string;
        changed_columns: readonly string[];
        after: Record<string, unknown>;
      }[];
      expect(entries).toHaveLength(1);
      expect(entries[0]!.action).toBe("created");
      expect(entries[0]!.changed_columns).toEqual(["address"]);
      expect(entries[0]!.reason).toBe(WHY_ADDRESS);
      // The author is the AUTHENTICATED principal, never a name in the body — the rule every
      // attributed route here follows.
      expect(entries[0]!.changed_by_name).toBe("Rep Two");
      expect(entries[0]!.after["address"]).toBe("rep.one@example.test");
    });

    it("withdraws a destination as an amendment, and refuses a second withdrawal", async () => {
      await grantAdmin();
      await call("PUT", `/v1/admin/reps/${rep}/notify-address`, {
        auth: asAdmin(),
        body: { address: "rep.one@example.test", reason: WHY_ADDRESS },
      });
      const cleared = await call("DELETE", `/v1/admin/reps/${rep}/notify-address`, {
        auth: asAdmin(),
        body: { reason: "they asked to be taken off email entirely" },
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toEqual({ repProfileId: rep, address: null });
      // 404, because the route reports the change it made and it made none.
      expect(
        (
          await call("DELETE", `/v1/admin/reps/${rep}/notify-address`, {
            auth: asAdmin(),
            body: { reason: "trying to take them off twice" },
          })
        ).status,
      ).toBe(404);

      // AN AMENDMENT IN THE LOG, not a deletion — which is the whole reason the column is
      // nullable: 0061's trigger fires AFTER INSERT OR UPDATE, so a DELETE would have been
      // the one change to this table nobody signed and nothing logged.
      const log = await call("GET", "/v1/admin/config-changes?table=rep_notify_address", {
        auth: asAdmin(),
      });
      const entries = log.body.data as readonly { action: string; reason: string }[];
      expect(entries.map((e) => e.action)).toEqual(["amended", "created"]);
      expect(entries[0]!.reason).toBe("they asked to be taken off email entirely");
    });

    it("refuses a body with no reason, and writes nothing", async () => {
      await grantAdmin();
      expect(
        (
          await call("PUT", `/v1/admin/reps/${rep}/notify-address`, {
            auth: asAdmin(),
            body: { address: "rep.one@example.test" },
          })
        ).status,
      ).toBe(422);
      // Both halves: nothing set, and nothing logged.
      expect((await call("GET", "/v1/me/notify-address")).body.address).toBeNull();
      expect(
        (await call("GET", "/v1/admin/config-changes?table=rep_notify_address", { auth: asAdmin() })).body
          .data,
      ).toEqual([]);
    });

    it("answers 422 for an address the relay could not be given, not 500", async () => {
      await grantAdmin();
      for (const address of [
        // Passes the column's CHECK (an @, a dotted domain, no space) and `isMailbox`
        // refuses it: angle brackets are not what goes in a RCPT TO.
        "<rep@example.test>",
        // Passes `isMailbox` and the column's CHECK refuses it — the dotless domain, which
        // is the case that WOULD have been a 500 if the store had checked only one rule.
        "rep@localhost",
      ]) {
        const res = await call("PUT", `/v1/admin/reps/${rep}/notify-address`, {
          auth: asAdmin(),
          body: { address, reason: WHY_ADDRESS },
        });
        expect(res.status, `${address} did not answer 422`).toBe(422);
        // And the DETAIL names nothing internal. Scoped to `detail` deliberately: every
        // problem body's `type` is a `https://crm.pharma/errors/…` url, so the whole-body
        // check this first tried was asserting against the namespace rather than the message.
        expect(String(res.body.detail)).not.toContain("crm.");
        expect(String(res.body.detail)).not.toContain("rep_notify_address");
      }
    });

    it("answers 404 for a rep in another tenant, the same as for one that does not exist", async () => {
      await grantAdmin();
      // Row-level security makes these indistinguishable, correctly: naming the difference
      // would turn this route into a cross-tenant existence oracle.
      for (const id of [otherRep === "" ? rep : "00000000-0000-4000-8000-000000000000", randomUUID()]) {
        expect(
          (
            await call("PUT", `/v1/admin/reps/${id}/notify-address`, {
              auth: asAdmin(),
              body: { address: "nope@example.test", reason: WHY_ADDRESS },
            })
          ).status,
        ).toBe(404);
      }
    });

    it("lists who could not be emailed, with the ERP's guess, and says whether it matters", async () => {
      await grantAdmin();
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query("UPDATE crm.rep_profile SET work_email_hint = $2 WHERE id = $1", [
          rep,
          "rep.one@erp.example.test",
        ]),
      );

      const list = await call("GET", "/v1/admin/notify-addresses", { auth: asAdmin() });
      expect(list.status).toBe(200);
      expect(list.body.reps).toBe(3);
      expect(list.body.addressed).toBe(0);
      expect(list.body.endpoints).toBe(0);
      const forRep = (list.body.missing as readonly { rep_profile_id: string; suggestion: string | null }[])
        .find((m) => m.rep_profile_id === rep);
      // The hint, under a name that cannot be mistaken for a destination — 0003's rule kept
      // rather than broken, and its first consumer in any TypeScript.
      expect(forRep?.suggestion).toBe("rep.one@erp.example.test");
      // Nothing is configured to mail these people, so nothing is unreachable yet. Said out
      // loud, because a list of three that reads as urgent when nothing uses it is how a
      // to-do list gets trained out of whoever reads it.
      expect(list.body.summary).toContain("nothing is unreachable yet");

      // Confirm it, and the list shortens.
      await call("PUT", `/v1/admin/reps/${rep}/notify-address`, {
        auth: asAdmin(),
        body: { address: "rep.one@erp.example.test", reason: WHY_ADDRESS },
      });
      const again = await call("GET", "/v1/admin/notify-addresses", { auth: asAdmin() });
      expect(again.body.addressed).toBe(1);
      expect(
        (again.body.missing as readonly { rep_profile_id: string }[]).map((m) => m.rep_profile_id),
      ).not.toContain(rep);
    });

    it("tells an administrator when an endpoint would have mailed the people with no address", async () => {
      await grantAdmin();
      const made = await call("POST", "/v1/admin/notification-endpoints", {
        auth: asAdmin(),
        body: {
          channel: "email_recipient",
          url: "mailto:*",
          secretEnv: "CRM_SMTP_PASSWORD",
          reason: "mailing each rep their own urgent signals",
        },
      });
      expect(made.status).toBe(201);
      const list = await call("GET", "/v1/admin/notify-addresses", { auth: asAdmin() });
      expect(list.body.endpoints).toBe(1);
      expect(list.body.summary).toContain("their signals go nowhere");
    });

    /**
     * THE TEST HISTORY OUTLIVES THE ENDPOINT, over HTTP and not only in the table (0070).
     *
     * The probe rows stopped cascading away with the endpoint, which is the point of that
     * migration — they record that a destination was tested and the hourly budget counts
     * them. This route used to 404 on a missing parent, so the moment those rows became the
     * only copy they became unreadable: built and unreachable, the trap this repository has
     * fallen into five times. An empty list is now the answer for an id with no probes,
     * which is also the honest answer for an id that never existed.
     */
    it("still serves an endpoint's test history after the endpoint is deleted", async () => {
      await grantAdmin();
      const made = await call("POST", "/v1/admin/notification-endpoints", {
        auth: asAdmin(),
        body: {
          channel: "webhook",
          url: "https://hooks.example.test/outlives-its-endpoint",
          secretEnv: "CRM_WEBHOOK_SECRET",
          reason: "an endpoint whose test history has to survive it",
        },
      });
      expect(made.status).toBe(201);
      const id = made.body.id as string;
      expect((await call("POST", `/v1/admin/notification-endpoints/${id}/test`, { auth: asAdmin() })).status)
        .toBe(202);

      await withTenantContext(admin, TENANT, async (tx) => {
        await tx.query("DELETE FROM crm.notification_endpoint_change WHERE endpoint_id = $1", [id]);
        await tx.query("DELETE FROM crm.notification_endpoint WHERE id = $1", [id]);
      });

      const history = await call("GET", `/v1/admin/notification-endpoints/${id}/tests`, { auth: asAdmin() });
      expect(history.status).toBe(200);
      const rows = history.body.data as readonly Record<string, unknown>[];
      expect(rows).toHaveLength(1);
      expect(rows[0]?.endpoint_url).toBe("https://hooks.example.test/outlives-its-endpoint");
      expect(rows[0]?.endpoint_present).toBe(false);

      // And an id that never existed reads the same way, which is why this is not a 404: the
      // two answers must be indistinguishable or the route is an existence oracle.
      const unknown = await call(
        "GET",
        "/v1/admin/notification-endpoints/00000000-0000-4000-8000-00000000dead/tests",
        { auth: asAdmin() },
      );
      expect(unknown.status).toBe(200);
      expect(unknown.body.data).toEqual([]);
    });

    it("refuses an email_recipient endpoint with a mailbox of its own, and says what the channel is for", async () => {
      await grantAdmin();
      const res = await call("POST", "/v1/admin/notification-endpoints", {
        auth: asAdmin(),
        body: {
          channel: "email_recipient",
          url: "mailto:ops@example.test",
          secretEnv: "CRM_SMTP_PASSWORD",
          reason: "trying to give the per-recipient channel a mailbox",
        },
      });
      expect(res.status).toBe(422);
      expect(res.body.detail).toContain("whoever the notification names");
    });
  });

  describe("where a signal was pushed", () => {
    const admin1 = (): string => token({ sub: "idp|rep2", tenant: TENANT });

    const makeAdministrator = async (): Promise<void> => {
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$3,CURRENT_DATE)`,
          [TENANT, otherRep, manager],
        ),
      );
    };

    it("reads and sets the delivery horizon, administrator only", async () => {
      expect((await call("GET", "/v1/admin/notifications/delivery-retention")).status).toBe(403);
      await makeAdministrator();
      const read = await call("GET", "/v1/admin/notifications/delivery-retention", { auth: admin1() });
      expect(read.status).toBe(200);
      expect(read.body.retain_delivery_days).toBeGreaterThan(0);

      const set = await call("PUT", "/v1/admin/notifications/delivery-retention", {
        auth: admin1(),
        body: { retainDeliveryDays: 900, reason: WHY },
      });
      expect(set.status).toBe(200);
      expect(set.body.retain_delivery_days).toBe(900);

      // The pairing is the database's: evidence must outlive the message, so a horizon
      // under the unread one is refused with a 422 naming which number to raise.
      const tooShort = await call("PUT", "/v1/admin/notifications/delivery-retention", {
        auth: admin1(),
        body: { retainDeliveryDays: 1, reason: WHY },
      });
      expect(tooShort.status).toBe(422);
    });

    it("serves a delivery record that has outlived its notification", async () => {
      await makeAdministrator();
      let notificationId = "";
      await withTenantContext(admin, TENANT, async (tx) => {
        await fixtureAuthor(tx, TENANT);
        const ep = await tx.query<{ id: string }>(
          `INSERT INTO crm.notification_endpoint
             (tenant_id, channel, url, secret_env, min_severity, created_by, created_reason)
           VALUES ($1,'webhook','https://hooks.example.test/d46','CRM_OPS_WEBHOOK_SECRET','info',
                   (SELECT id FROM crm.rep_profile WHERE tenant_id = $1 AND subject = 'fixture-endpoint-author'),
                   'a fixture needs an endpoint, and 0060 refuses one that names nobody')
           RETURNING id`,
          [TENANT],
        );
        const n = await tx.query<{ id: string }>(
          `INSERT INTO crm.notification
             (tenant_id, recipient_rep_profile_id, kind, severity, subject, body, dedup_key)
           VALUES ($1,$2,'erp_write_failed','urgent','s','b',$3) RETURNING id`,
          [TENANT, rep, `d46:${randomUUID()}`],
        );
        notificationId = n.rows[0]!.id;
        await tx.query(
          `INSERT INTO crm.notification_delivery (tenant_id, notification_id, endpoint_id, state)
           VALUES ($1,$2,$3,'delivered')`,
          [TENANT, notificationId, ep.rows[0]!.id],
        );
        // The notification goes; the record of the push does not. Under the old cascade
        // this DELETE took the delivery row with it.
        await tx.query("DELETE FROM crm.notification WHERE id = $1", [notificationId]);
      });

      const byId = await call("GET", `/v1/admin/notifications/${notificationId}/deliveries`, {
        auth: admin1(),
      });
      expect(byId.status).toBe(200);
      expect(byId.body.data).toHaveLength(1);
      expect(byId.body.data[0]).toMatchObject({
        notification_present: false,
        notification_kind: "erp_write_failed",
        notification_severity: "urgent",
        state: "delivered",
      });

      const listed = await call("GET", "/v1/admin/notification-deliveries?limit=5", { auth: admin1() });
      expect(listed.status).toBe(200);
      expect((listed.body.data as { notification_id: string }[]).map((d) => d.notification_id)).toContain(
        notificationId,
      );
      // An unknown id is an empty list, not a 404: the difference between "never existed"
      // and "pruned" is a map of the inbox.
      expect(
        (await call("GET", `/v1/admin/notifications/${randomUUID()}/deliveries`, { auth: admin1() })).body
          .data,
      ).toEqual([]);
    });
  });

  describe("protocol conventions", () => {
    it("uses ONE error shape everywhere", async () => {
      // The ERP emits two on the same API (report R13). Every refusal here is
      // problem+json, whatever raised it.
      const cases = [
        await call("GET", "/v1/me", { auth: null }),
        await call("GET", "/v1/nope"),
        await call("POST", "/v1/visits", { body: { id: "not-a-uuid" } }),
        await call("DELETE", "/v1/me"),
      ];
      for (const res of cases) {
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(res.body).toMatchObject({ type: expect.any(String), title: expect.any(String), status: res.status });
      }
    });

    it("distinguishes a wrong method from a missing route", async () => {
      // A 404 where a 405 belongs sends a client hunting for a URL typo when the
      // real problem is the verb.
      expect((await call("DELETE", "/v1/me")).status).toBe(405);
      expect((await call("GET", "/v1/nope")).status).toBe(404);
    });

    it("echoes a correlation id, and mints one when absent", async () => {
      const res = await call("GET", "/v1/me");
      expect(res.headers.get("x-correlation-id")).toMatch(/[0-9a-f-]{36}/);
    });

    it("marks every response no-store", async () => {
      // A per-rep, per-territory response in a shared cache would serve one
      // rep's accounts to another.
      const res = await call("GET", "/v1/accounts");
      expect(res.headers.get("cache-control")).toBe("no-store");
    });

    it("refuses a non-JSON content type", async () => {
      const res = await fetch(`${baseUrl}/v1/visits`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token({ sub: "idp|rep1" })}`,
          "x-tenant-id": TENANT,
          "content-type": "text/plain",
        },
        body: "hello",
      });
      expect(res.status).toBe(415);
    });

    it("refuses an oversized body", async () => {
      const res = await fetch(`${baseUrl}/v1/visits`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token({ sub: "idp|rep1" })}`,
          "x-tenant-id": TENANT,
          "content-type": "application/json",
        },
        body: JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) }),
      });
      expect(res.status).toBe(413);
    });

    it("does not leak internals in a 500", async () => {
      // An internal message can carry a table name, a column, or SQL. The real
      // error goes to the log; the client gets a generic detail.
      const isolated = appPool();
      const broken = await startApi({
        pool: isolated,
        auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS },
        onError: () => undefined,
      });
      try {
        // A UUID that parses but a query that will fail: the products route
        // casts minPrice, so a non-numeric slips past zod's coercion into SQL.
        const res = await fetch(`http://127.0.0.1:${broken.port}/v1/products?minPrice=abc`, {
          headers: { authorization: `Bearer ${token({ sub: "idp|rep1" })}`, "x-tenant-id": TENANT },
        });
        const body = await res.json();
        expect([422, 500]).toContain(res.status);
        if (res.status === 500) expect(JSON.stringify(body)).not.toMatch(/crm\.|SELECT|pg_/i);
      } finally {
        await broken.close();
        await isolated.end();
      }
    });
  });
  /**
   * Administration (0023).
   *
   * The reason these routes exist at all: before the role model, `crm.disposal_policy`
   * and `crm.notification_endpoint` were settable only at a psql prompt, which meant
   * settable by anyone holding the application password with no record of who changed
   * what. So the tests that matter here are the refusals — a rep with no grant, and a
   * MANAGER with a full team, must both be turned away from a tenant-wide parameter.
   */
  /**
   * The expense claim lifecycle over HTTP, and the four-eyes rule on all four decisions.
   *
   * These routes had no coverage here at all, which is how the hole below shipped:
   * `rep_can_supervise` answers YES for the caller themselves — correct for a read, where a
   * rep may always see their own work — and all four write transitions gated on supervision
   * alone. `expense_claim_four_eyes` caught the approve in the database; `post` and
   * `reimburse` record no actor, so nothing downstream could catch those. A rep could hand
   * their own claim to the ledger and mark it paid.
   */
  describe("expense claims", () => {
    const mapCategory = async (): Promise<void> => {
      // Signed, because since 0061 `crm.expense_account_map` refuses a change nobody has
      // claimed. The claim lifecycle is what this block is about; the mapping is scenery.
      await withTenantContext(admin, TENANT, (tx) =>
        withFixtureAttribution(tx, TENANT, (c) =>
          c.query(
          `INSERT INTO crm.expense_account_map
             (tenant_id, crm_category, erp_ledger_account_code, is_active)
           VALUES ($1, 'client_meal', '6100', true)`,
            [TENANT],
          ),
        ),
      );
    };

    const mgrToken = (): string => token({ sub: "idp|mgr" });

    /** A claim filed by `rep` and submitted, which is where every decision starts. */
    const submitted = async (): Promise<string> => {
      await mapCategory();
      const created = await call("POST", "/v1/expenses", {
        body: { crmCategory: "client_meal", amount: "120.50", currency: "AED", incurredOn: "2026-09-01" },
      });
      expect(created.status).toBe(201);
      const id = created.body.id as string;
      expect((await call("POST", `/v1/expenses/${id}/submit`)).status).toBe(200);
      return id;
    };

    /**
     * What the `expense_post` sweep records once a person in the ERP has approved the record
     * (0078, docs/ADR-0003). Set directly: this suite is about the HTTP surface, and
     * `erp-approval.contract.test.ts` drives the progression itself.
     */
    const approvedInErp = (id: string): Promise<unknown> =>
      withTenantContext(admin, TENANT, (tx) =>
        tx.query("UPDATE crm.expense_claim SET erp_approved_at = now() WHERE tenant_id = $1 AND id = $2", [TENANT, id]),
      );

    it("files, submits, approves, posts and reimburses — with two different people", async () => {
      const id = await submitted();
      // The manager supervises `rep` through the region, and is not the claimant.
      const approved = await call("POST", `/v1/expenses/${id}/approve`, { auth: mgrToken() });
      expect(approved.status).toBe(200);
      expect(approved.body.state).toBe("approved");
      expect(approved.body.approved_by).toBe(manager);

      const posted = await call("POST", `/v1/expenses/${id}/post`, { auth: mgrToken() });
      expect(posted.status).toBe(200);
      expect(posted.body.claim.state).toBe("posted");

      // Posted, and waiting for a person in the ERP to approve the record (docs/ADR-0003):
      // the reimbursement is refused, by name, and the ERP view says which step is waiting.
      const early = await call("POST", `/v1/expenses/${id}/reimburse`, { auth: mgrToken() });
      expect(early.status).toBe(409);
      expect(JSON.stringify(early.body)).toContain("has not approved its Expense yet");
      const waiting = await call("GET", `/v1/expenses/${id}/erp`);
      expect(waiting.status).toBe(200);
      expect(waiting.body.erpApproval).toEqual({
        stage: "waiting_for_erp_approval",
        step: "create",
        secondPersonRequired: false,
      });

      await approvedInErp(id);
      expect((await call("GET", `/v1/expenses/${id}/erp`)).body.erpApproval.stage).toBe("approved_in_erp");

      const paid = await call("POST", `/v1/expenses/${id}/reimburse`, { auth: mgrToken() });
      expect(paid.status).toBe(200);
      expect(paid.body.claim.state).toBe("reimbursed");
    });

    /**
     * The hole, on each of the four decisions.
     *
     * 403 and not the 404 every other scoped record gets: the caller IS the claimant, so
     * pretending the claim does not exist tells them something they know to be false, and
     * there is nothing left to conceal from the person whose money it is.
     */
    it("refuses the claimant their own approve and reject, in the route", async () => {
      const id = await submitted();
      for (const verb of ["approve", "reject"] as const) {
        const res = await call("POST", `/v1/expenses/${id}/${verb}`);
        expect(res.status, verb).toBe(403);
        // The 403 was already there for these two — `expense_claim_four_eyes` and 0030's
        // `expense_claim_reject_four_eyes` produce one — but with no explanation, because
        // a constraint violation does not know what the caller was trying to do. The route
        // is where a refusal can say which rule was broken.
        expect(JSON.stringify(res.body), verb).toMatch(/by the rep who filed it/);
      }
    });

    /**
     * The half nothing downstream could catch, and the reason the rule belongs in the route.
     *
     * `post` and `reimburse` record no actor — there is no `posted_by` column for a CHECK
     * to compare — so until this check existed a rep who had been legitimately approved
     * could hand their own claim to the ledger and mark it paid, alone. These two asserted
     * 200 before the fix.
     */
    it("refuses the claimant their own post and reimburse, which no CHECK can", async () => {
      const id = await submitted();
      expect((await call("POST", `/v1/expenses/${id}/approve`, { auth: mgrToken() })).status).toBe(200);
      for (const verb of ["post", "reimburse"] as const) {
        const res = await call("POST", `/v1/expenses/${id}/${verb}`);
        expect(res.status, verb).toBe(403);
        expect(JSON.stringify(res.body), verb).toMatch(/by the rep who filed it/);
      }
      // And the claim did not move — nothing was enqueued to the ERP either.
      await withTenantContext(admin, TENANT, async (tx) => {
        const { rows } = await tx.query<{ state: string }>(
          "SELECT state FROM crm.expense_claim WHERE id = $1",
          [id],
        );
        expect(rows[0]!.state).toBe("approved");
        const { rows: out } = await tx.query<{ n: string }>(
          "SELECT count(*) AS n FROM crm.outbox WHERE tenant_id = $1 AND source_id = $2",
          [TENANT, id],
        );
        expect(Number(out[0]!.n)).toBe(0);
      });
    });

    it("records who rejected a claim, and when", async () => {
      const id = await submitted();
      const rejected = await call("POST", `/v1/expenses/${id}/reject`, { auth: mgrToken() });
      expect(rejected.status).toBe(200);
      expect(rejected.body.state).toBe("rejected");
      // 0030. Before it, a rejection was a state with no actor and no timestamp — the one
      // decision in the lifecycle that left no record of who made it.
      expect(rejected.body.rejected_by).toBe(manager);
      expect(rejected.body.rejected_at).not.toBeNull();
      expect(rejected.body.approved_at).toBeNull();
    });

    it("still refuses a decision from someone outside the claimant's line", async () => {
      // Four eyes is not the only rule: `otherRep` is neither the claimant nor a
      // supervisor, and gets the 404 that every other cross-rep read gets, because whether
      // another rep's claim exists is information about their spending.
      const id = await submitted();
      const res = await call("POST", `/v1/expenses/${id}/approve`, { auth: token({ sub: "idp|rep2" }) });
      expect(res.status).toBe(404);
    });

    it("refuses to submit while Finance has mapped no account for the category", async () => {
      const created = await call("POST", "/v1/expenses", {
        body: { crmCategory: "unmapped_thing", amount: "10.00", currency: "AED", incurredOn: "2026-09-01" },
      });
      expect(created.status).toBe(201);
      const res = await call("POST", `/v1/expenses/${created.body.id}/submit`);
      // The designed refusal, and the behaviour the whole design turns on — not a 500.
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    });

    it("refuses an amount of zero on the characters, not on a float", async () => {
      for (const amount of ["0", "0.00", "00.0"]) {
        const res = await call("POST", "/v1/expenses", {
          body: { crmCategory: "client_meal", amount, currency: "AED", incurredOn: "2026-09-01" },
        });
        expect(res.status, amount).toBe(422);
      }
      // And the smallest real amount is accepted, which is what the test above would also
      // pass if the check were simply "refuse everything".
      await mapCategory();
      const ok = await call("POST", "/v1/expenses", {
        body: { crmCategory: "client_meal", amount: "0.01", currency: "AED", incurredOn: "2026-09-01" },
      });
      expect(ok.status).toBe(201);
    });

    it("reports the claim's ERP writes in the order they were enqueued", async () => {
      const id = await submitted();
      expect((await call("POST", `/v1/expenses/${id}/approve`, { auth: mgrToken() })).status).toBe(200);
      expect((await call("POST", `/v1/expenses/${id}/post`, { auth: mgrToken() })).status).toBe(200);
      await approvedInErp(id);
      expect((await call("POST", `/v1/expenses/${id}/reimburse`, { auth: mgrToken() })).status).toBe(200);
      const erp = await call("GET", `/v1/expenses/${id}/erp`);
      expect(erp.status).toBe(200);
      // `create` before `reimburse`, by `seq` — 0027's sequence, not a `created_at` that
      // two rows written in one transaction share to the microsecond.
      expect(erp.body.data.map((r: { operation: string }) => r.operation)).toEqual([
        "create",
        "transition:reimburse",
      ]);
    });

    it("advertises the ERP's own code length, not a longer one", async () => {
      // The route validated these at 64 while the store refused anything over 32, which is
      // the ERP's real `maxLength` on LedgerAccount.account_code and CostCenter.code. Both
      // ended in a 422; the route just promised a contract the layer behind it rejected.
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query("DELETE FROM crm.rep_role WHERE tenant_id = $1", [TENANT]),
      );
      const id = await withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$3,CURRENT_DATE) RETURNING id`,
          [TENANT, rep, manager],
        ),
      );
      expect(id.rows).toHaveLength(1);
      const res = await call("PUT", "/v1/admin/expense-accounts/client_meal", {
        body: { erpLedgerAccountCode: "6".repeat(33), reason: WHY },
      });
      expect(res.status).toBe(422);
    });
  });

  /**
   * Re-pointing where a category of field spend posts — the other change that takes two
   * people (0062).
   *
   * Creating a mapping is one signature, because a category that posts nowhere cannot post
   * wrongly and requiring two people to write a tenant's first mapping would mean it cannot
   * start claiming at all. CHANGING one is two, because every claim posted afterwards lands
   * in the new account and pointing it back does not move them.
   *
   * The administrator grant on both sides here, not compliance: the register says this column
   * answers to `administrator`, and the suite above proves the routes read the grant off the
   * proposal rather than assuming one.
   */
  describe("re-pointing an expense category", () => {
    const admin1 = token({ sub: "idp|rep1" });
    const admin2 = token({ sub: "idp|rep2" });

    const twoAdministrators = async (): Promise<void> => {
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$4,CURRENT_DATE), ($1,$3,'administrator',$4,CURRENT_DATE)`,
          [TENANT, rep, otherRep, manager],
        ),
      );
    };

    it("maps a category on one signature and re-points it on two", async () => {
      await twoAdministrators();
      const created = await call("PUT", "/v1/admin/expense-accounts/congress", {
        body: { erpLedgerAccountCode: "6200", erpCostCenterCode: "CC-SM", reason: "Finance named the congress account" },
        auth: admin1,
      });
      expect(created.status).toBe(200);
      expect(created.body.erp_ledger_account_code).toBe("6200");

      const proposed = await call("PUT", "/v1/admin/expense-accounts/congress", {
        body: { erpLedgerAccountCode: "6300", reason: "Finance split congress into its own account" },
        auth: admin1,
      });
      expect(proposed.status).toBe(202);
      expect(proposed.body.four_eyes_columns).toEqual(["erp_ledger_account_code"]);
      expect(proposed.body.row_key).toMatchObject({ crm_category: "congress" });
      // THE WHOLE INTENDED ROW is carried, not only the column needing approval: the upsert
      // REPLACES the cost centre, so an approval naming only the account code would apply as
      // a silent clearing of a dimension the approver saw on screen.
      expect(proposed.body.changes).toEqual({
        erp_ledger_account_code: "6300",
        erp_cost_center_code: null,
      });
      // And nothing moved yet.
      const before = (await call("GET", "/v1/admin/expense-accounts", { auth: admin1 })).body
        .data as readonly { crm_category: string; erp_ledger_account_code: string }[];
      expect(before.find((m) => m.crm_category === "congress")?.erp_ledger_account_code).toBe("6200");

      const approved = await call("POST", `/v1/admin/four-eyes/${proposed.body.id as string}/approve`, {
        body: { reason: "confirmed with Finance on the call" },
        auth: admin2,
      });
      expect(approved.status).toBe(200);
      expect(approved.body.applied).toMatchObject({
        erp_ledger_account_code: "6300",
        erp_cost_center_code: null,
      });
      const after = (await call("GET", "/v1/admin/expense-accounts", { auth: admin1 })).body
        .data as readonly { crm_category: string; erp_ledger_account_code: string }[];
      expect(after.find((m) => m.crm_category === "congress")?.erp_ledger_account_code).toBe("6300");
      // One row, not two: an approval applies a change rather than adding a mapping.
      expect(after.filter((m) => m.crm_category === "congress")).toHaveLength(1);

      // And the configuration log names the APPROVER with the proposal behind it.
      const log = (await call("GET", "/v1/admin/config-changes?table=expense_account_map", {
        auth: admin1,
      })).body.data as readonly { changed_by_name: string; changed_columns: readonly string[] }[];
      expect(log[0]).toMatchObject({
        changed_by_name: "Rep Two",
        // BOTH columns, because both moved: the upsert replaced `CC-SM` with null, which the
        // proposal carried and the approver saw. That is the whole reason a proposal names
        // the intended ROW rather than only the column under the rule — if it named just the
        // account code, this clearing would have happened with nobody having agreed to it.
        changed_columns: ["erp_cost_center_code", "erp_ledger_account_code"],
      });
    });

    it("still deactivates on one signature, because that fails safe", async () => {
      await twoAdministrators();
      await call("PUT", "/v1/admin/expense-accounts/congress", {
        body: { erpLedgerAccountCode: "6200", reason: "Finance named the congress account" },
        auth: admin1,
      });
      const res = await call("DELETE", "/v1/admin/expense-accounts/congress", {
        body: { reason: "pausing congress claims until the policy is agreed" },
        auth: admin1,
      });
      expect(res.status).toBe(200);
      const all = (await call("GET", "/v1/admin/expense-accounts", { auth: admin1 })).body
        .data as readonly { crm_category: string; is_active: boolean }[];
      expect(all.find((m) => m.crm_category === "congress")?.is_active).toBe(false);
    });

    /**
     * REACTIVATING AT A DIFFERENT ACCOUNT IS A RE-POINTING, and this is the case the rule
     * would be evaded by if the route read only ACTIVE mappings: an inactive row still names
     * an account, so bringing it back at another one moves where the category posts.
     */
    it("treats bringing an inactive mapping back at a new account as a re-pointing", async () => {
      await twoAdministrators();
      await call("PUT", "/v1/admin/expense-accounts/congress", {
        body: { erpLedgerAccountCode: "6200", reason: "Finance named the congress account" },
        auth: admin1,
      });
      await call("DELETE", "/v1/admin/expense-accounts/congress", {
        body: { reason: "pausing congress claims until the policy is agreed" },
        auth: admin1,
      });
      const res = await call("PUT", "/v1/admin/expense-accounts/congress", {
        body: { erpLedgerAccountCode: "6300", reason: "bringing it back, pointed somewhere else" },
        auth: admin1,
      });
      expect(res.status).toBe(202);
      // And bringing it back at the SAME account is just a reactivation, on one signature.
      const same = await call("PUT", "/v1/admin/expense-accounts/congress", {
        body: { erpLedgerAccountCode: "6200", reason: "bringing it back exactly as it was" },
        auth: admin1,
      });
      expect(same.status).toBe(200);
      expect(same.body.is_active).toBe(true);
    });
  });

  /**
   * Attachments over HTTP: a disbursement signature and an expense receipt.
   *
   * A 1x1 PNG, because `assertAttachmentContent` sniffs magic bytes — a base64 blob of
   * anything else is refused, which is the point of sending real ones here.
   */
  describe("attachments", () => {
    const PNG = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a4944415408d7" +
        "63f8cfc0000003010100183f9b5b0000000049454e44ae426082",
      "hex",
    );
    const pngBase64 = PNG.toString("base64");
    const pngSha256 = createHash("sha256").update(PNG).digest("hex");

    let attLotSeq = 0;
    const aLotFor = async (): Promise<string> => {
      attLotSeq += 1;
      const { rows } = await withTenantContext(admin, TENANT, (tx) =>
        tx.query<{ id: string }>(
          `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind)
           VALUES ($1,'rec_i1',$2,'2027-01-01','drug_sample') RETURNING id`,
          [TENANT, `LOT-ATT-${String(attLotSeq)}`],
        ),
      );
      return rows[0]!.id;
    };

    /** A disbursement whose `signature_sha256` commits to the PNG above. */
    const disbursement = async (): Promise<string> => {
      const lotId = await aLotFor();
      expect(
        (
          await declareStock(rep, {
            id: randomUUID(),
            lotId,
            quantity: 10,
            occurredAt: "2026-10-01T08:00:00.000Z",
            erpWarehouseId: "rec_wh1",
          })
        ).status,
      ).toBe(201);
      const res = await call("POST", "/v1/samples/disbursements", {
        body: {
          id: randomUUID(),
          lotId,
          quantity: 1,
          occurredAt: "2026-10-05T09:00:00.000Z",
          erpAccountId: "acct_auh",
          recipientName: "Dr Ada",
          signatureSha256: pngSha256,
        },
      });
      expect(res.status).toBe(201);
      return res.body.id as string;
    };

    it("stores a signature, serves it back, and records who read the bytes", async () => {
      const id = await disbursement();
      const up = await call("POST", `/v1/samples/disbursements/${id}/signature`, {
        body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
      });
      expect(up.status).toBe(201);
      expect(up.body.content_sha256).toBe(pngSha256);

      const listed = await call("GET", `/v1/samples/disbursements/${id}/signature`);
      expect(listed.body.data).toHaveLength(1);

      const content = await call("GET", `/v1/attachments/${up.body.id}/content`);
      expect(content.status).toBe(200);
      // Byte-for-byte what was uploaded, which is the only thing a signature is for.
      expect(content.body.contentBase64).toBe(pngBase64);
      expect(content.body.contentSha256).toBe(pngSha256);

      // And the read is on the record, with the request's correlation id beside it.
      const log = await call("GET", `/v1/attachments/${up.body.id}/access-log`);
      expect(log.body.data.length).toBeGreaterThanOrEqual(1);
      expect(log.body.data[0].read_by).toBe(rep);
    });

    it("refuses a signature that does not hash to what the ledger committed to", async () => {
      const id = await disbursement();
      const other = Buffer.concat([PNG, Buffer.from("tamper")]);
      const res = await call("POST", `/v1/samples/disbursements/${id}/signature`, {
        body: { id: randomUUID(), contentType: "image/png", contentBase64: other.toString("base64") },
      });
      // Its own problem type: no retry of these bytes can ever succeed, because the
      // commitment is immutable. A generic 409 would invite one.
      expect(res.status).toBe(409);
      expect(res.body.type).toContain("signature-mismatch");
    });

    it("404s a signature upload for a disbursement outside the caller's team", async () => {
      const id = await disbursement();
      // 404 and not 403, and BEFORE the trigger's own refusal: the trigger's sentence
      // confirms the disbursement exists and names its rep, which is information about
      // another rep's work.
      const res = await call("POST", `/v1/samples/disbursements/${id}/signature`, {
        auth: token({ sub: "idp|rep2", tenant: TENANT }),
        body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
      });
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain(rep);
    });

    it("refuses a content type the bytes are not", async () => {
      const id = await disbursement();
      const res = await call("POST", `/v1/samples/disbursements/${id}/signature`, {
        body: { id: randomUUID(), contentType: "application/pdf", contentBase64: pngBase64 },
      });
      // 422, not 415: the media type IS accepted, the bytes merely are not that type.
      expect(res.status).toBe(422);
    });

    it("hides another rep's attachment behind the same 404 as a missing one", async () => {
      const id = await disbursement();
      const up = await call("POST", `/v1/samples/disbursements/${id}/signature`, {
        body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
      });
      const peer = token({ sub: "idp|rep2", tenant: TENANT });
      for (const path of [`/v1/attachments/${up.body.id}`, `/v1/attachments/${up.body.id}/content`]) {
        expect((await call("GET", path, { auth: peer })).status, path).toBe(404);
      }
      // And the same 404 for one that was never there, so the two are indistinguishable.
      expect((await call("GET", "/v1/attachments/ff000000-0000-4000-8000-00000000000f")).status).toBe(404);
      // A manager, who does supervise the uploader, gets it.
      expect(
        (await call("GET", `/v1/attachments/${up.body.id}`, { auth: token({ sub: "idp|mgr", tenant: TENANT }) }))
          .status,
      ).toBe(200);
    });

    describe("expense receipts, and the claim-state rule the route holds", () => {
      const aClaim = async (): Promise<string> => {
        // Signed: 0061 refuses an unsigned change to the account map, and a receipt needs a
        // claim, which needs a mapped category.
        await withTenantContext(admin, TENANT, (tx) =>
          withFixtureAttribution(tx, TENANT, (c) =>
            c.query(
              `INSERT INTO crm.expense_account_map (tenant_id, crm_category, erp_ledger_account_code, is_active)
               VALUES ($1,'client_meal','6100',true) ON CONFLICT DO NOTHING`,
              [TENANT],
            ),
          ),
        );
        const res = await call("POST", "/v1/expenses", {
          body: { crmCategory: "client_meal", amount: "40.00", currency: "AED", incurredOn: "2026-09-01" },
        });
        expect(res.status).toBe(201);
        return res.body.id as string;
      };

      it("attaches a receipt to a draft claim and serves the chain", async () => {
        const id = await aClaim();
        const up = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
        });
        expect(up.status).toBe(201);
        const listed = await call("GET", `/v1/expenses/${id}/receipts`);
        expect(listed.body.data).toHaveLength(1);
      });

      it("replaces one in draft, and keeps the image it replaced", async () => {
        const id = await aClaim();
        const first = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
        });
        const second = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: {
            id: randomUUID(),
            contentType: "image/jpeg",
            contentBase64: Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex").toString("base64"),
            supersedes: { attachmentId: first.body.id, reason: "blurred" },
          },
        });
        expect(second.status).toBe(201);
        // Both survive: the table is append-only, so "retaken" and "swapped" stay
        // distinguishable and the chain is the record.
        const listed = await call("GET", `/v1/expenses/${id}/receipts`);
        expect(listed.body.data).toHaveLength(2);
      });

      /**
       * The two tiers, and why they differ.
       *
       * Nothing in `crm.attachment_validate` reads the claim's state, so the database
       * permits both of these. Adding a first receipt to a SUBMITTED claim is fine — a
       * claim can gain its evidence while an approver is looking at it. REPLACING one is
       * not: an approver may be reading receipt A at the moment it becomes B, and would
       * then approve B having reviewed A.
       */
      it("allows a first receipt on a submitted claim", async () => {
        // A claim can legitimately gain its evidence while an approver is looking at it.
        const id = await aClaim();
        expect((await call("POST", `/v1/expenses/${id}/submit`)).status).toBe(200);
        const added = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
        });
        expect(added.status).toBe(201);
      });

      /**
       * And refuses a REPLACEMENT once the claim has left draft.
       *
       * An approver may be reading receipt A at the moment it becomes B, and would then
       * approve B having reviewed A. That race is the whole reason the two tiers differ.
       */
      it("refuses a replacement once the claim has left draft", async () => {
        const id = await aClaim();
        const first = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
        });
        expect((await call("POST", `/v1/expenses/${id}/submit`)).status).toBe(200);

        const replaced = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: {
            id: randomUUID(),
            contentType: "image/png",
            contentBase64: pngBase64,
            supersedes: { attachmentId: first.body.id, reason: "swap" },
          },
        });
        expect(replaced.status).toBe(409);
        expect(JSON.stringify(replaced.body)).toMatch(/may not be replaced once the claim has left draft/);
      });

      /**
       * The schema already stops a SECOND current receipt arriving without superseding the
       * first, whatever the claim's state — `uq_attachment_current` admits one `current`
       * row per subject and purpose. So the route's "adding is allowed" tier only ever
       * applies when there is nothing to replace, which is worth pinning: it means the
       * route and the schema are not two overlapping opinions about the same thing.
       */
      it("will not take a second current receipt without superseding the first", async () => {
        const id = await aClaim();
        expect(
          (
            await call("POST", `/v1/expenses/${id}/receipt`, {
              body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
            })
          ).status,
        ).toBe(201);
        const second = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
        });
        expect(second.status).toBe(409);
      });

      it("refuses any receipt on a rejected claim", async () => {
        const id = await aClaim();
        expect((await call("POST", `/v1/expenses/${id}/submit`)).status).toBe(200);
        expect(
          (await call("POST", `/v1/expenses/${id}/reject`, { auth: token({ sub: "idp|mgr", tenant: TENANT }) })).status,
        ).toBe(200);
        const res = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
        });
        expect(res.status).toBe(409);
      });

      /**
       * README RULE 7's RETRY, which the route used to refuse.
       *
       * `putAttachment` has an explicit replay path — same id, same bytes, same subject and
       * purpose returns the stored row and writes nothing — because an offline client
       * re-sends a capture it is not sure landed, under an id it minted itself. The route
       * checked the claim's state BEFORE looking for that row, so a replay arriving after
       * the claim had been submitted and approved got a 409 for a request that would not
       * have written anything and would never have reached 0040's trigger. The route was
       * stricter than the database it fronts, on the one path built to be repeated.
       */
      it("admits a byte-identical replay after the claim has moved on, because it writes nothing", async () => {
        const id = await aClaim();
        const attachmentId = randomUUID();
        const body = { id: attachmentId, contentType: "image/png", contentBase64: pngBase64 };
        const first = await call("POST", `/v1/expenses/${id}/receipt`, { body });
        expect(first.status).toBe(201);

        // The claim leaves the states the route admits a receipt in.
        expect((await call("POST", `/v1/expenses/${id}/submit`)).status).toBe(200);
        expect(
          (await call("POST", `/v1/expenses/${id}/approve`, { auth: token({ sub: "idp|mgr", tenant: TENANT }) }))
            .status,
        ).toBe(200);

        const replay = await call("POST", `/v1/expenses/${id}/receipt`, { body });
        expect(replay.status).toBe(201);
        expect(replay.body.id).toBe(attachmentId);
        // Nothing was written: one row, and it is the one from before the claim moved.
        expect(replay.body.content_sha256).toBe(first.body.content_sha256);
        const listed = await call("GET", `/v1/expenses/${id}/receipts`);
        expect(listed.body.data).toHaveLength(1);
      });

      /**
       * And the skip is narrow. A DIFFERENT capture under a reused id is still refused —
       * by `AttachmentIdReusedError`, which is the right sentence for it, and not by the
       * claim-state 409, which would be a true sentence about the wrong question.
       */
      it("still refuses a different capture under a reused id, with the id's own refusal", async () => {
        const id = await aClaim();
        const attachmentId = randomUUID();
        expect(
          (
            await call("POST", `/v1/expenses/${id}/receipt`, {
              body: { id: attachmentId, contentType: "image/png", contentBase64: pngBase64 },
            })
          ).status,
        ).toBe(201);
        const reused = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: {
            id: attachmentId,
            contentType: "image/jpeg",
            contentBase64: Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex").toString("base64"),
          },
        });
        expect(reused.status).toBe(409);
        expect(reused.body.detail).toMatch(/reused id/);
      });

      /**
       * THE LEAK, on the route that had it.
       *
       * `requireSupervision`'s sentence is `no rep <id> on your team`, so a caller holding
       * a claim id they should not — a screenshot, a support ticket, a spreadsheet, or a
       * period when they did supervise that rep — was handed the owner's rep id: the one
       * identifier the 404 exists to conceal, and a leak this repo has already shipped once.
       * Every expense route that reached for `requireSupervision` had it; they now answer
       * about the CLAIM the caller already had.
       */
      it("names the claim and never its owner when refusing a peer", async () => {
        const id = await aClaim();
        const peer = token({ sub: "idp|rep2", tenant: TENANT });
        for (const call_ of [
          () => call("POST", `/v1/expenses/${id}/receipt`, {
            auth: peer,
            body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
          }),
          () => call("GET", `/v1/expenses/${id}/erp`, { auth: peer }),
          () => call("POST", `/v1/expenses/${id}/approve`, { auth: peer }),
          () => call("POST", `/v1/expenses/${id}/reject`, { auth: peer }),
          () => call("POST", `/v1/expenses/${id}/post`, { auth: peer }),
          () => call("POST", `/v1/expenses/${id}/reimburse`, { auth: peer }),
        ]) {
          const res = await call_();
          expect(res.status).toBe(404);
          expect(res.body.detail).toContain(id);
          expect(res.body.detail).not.toContain(rep);
          // Not merely "the id is absent": the shape that leaked is gone too, so a future
          // author reaching for `requireSupervision` here fails this rather than passing
          // because the fixture's rep id happened not to appear.
          expect(res.body.detail).not.toMatch(/no rep /);
          // AND the sentence must not distinguish "exists but is not yours" from "does not
          // exist". The first fix removed the rep id and left ` on your team` behind, which
          // is an existence oracle for any claim id in the tenant — the very thing this 404
          // conceals. Byte-identical to `ExpenseClaimNotFoundError`'s sentence.
          expect(res.body.detail).toBe(`no expense claim ${id}`);
        }
      });

      /**
       * And the control the first version of that test lacked: the two 404s must be the
       * SAME sentence. Asserting only that the owner's id is absent cannot see a suffix
       * that distinguishes "exists but is not yours" from "no such claim".
       */
      it("answers a claim that does not exist exactly as it answers one that is not yours", async () => {
        const mine = await aClaim();
        const peer = token({ sub: "idp|rep2", tenant: TENANT });
        const absent = randomUUID();
        const notYours = await call("GET", `/v1/expenses/${mine}/erp`, { auth: peer });
        const nonexistent = await call("GET", `/v1/expenses/${absent}/erp`, { auth: peer });
        expect(notYours.status).toBe(nonexistent.status);
        expect(notYours.body.detail.replace(mine, "ID")).toBe(nonexistent.body.detail.replace(absent, "ID"));
      });

      it("lets a rep attach their OWN receipt — four eyes must not apply here", async () => {
        // The inverse of the bug `requireExpenseApprover` was written for. Attaching
        // evidence approves nothing and moves no money, and a rep uploading their own
        // receipt is the entire point; gating it on four eyes would refuse it.
        const id = await aClaim();
        const res = await call("POST", `/v1/expenses/${id}/receipt`, {
          body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
        });
        expect(res.status).toBe(201);
        expect(res.body.uploaded_by).toBe(rep);
      });
    });

    it("offers no DELETE or PATCH, because the tables refuse both", async () => {
      const id = await disbursement();
      const up = await call("POST", `/v1/samples/disbursements/${id}/signature`, {
        body: { id: randomUUID(), contentType: "image/png", contentBase64: pngBase64 },
      });
      for (const method of ["DELETE", "PATCH"]) {
        expect((await call(method, `/v1/attachments/${up.body.id}`)).status, method).toBe(405);
      }
    });
  });

  /**
   * ADR-0005 over HTTP: stock reaches a rep as an ERP issue they confirm; a rep never declares
   * it; a difference goes to the manager; a controlled lot is received unit by unit.
   */
  describe("custody that starts in the ERP", () => {
    const mgrAuth = (): string => token({ sub: "idp|mgr", tenant: TENANT });
    const repAuth = (): string => token({ sub: "idp|rep1", tenant: TENANT });
    const otherAuth = (): string => token({ sub: "idp|rep2", tenant: TENANT });

    const seedLot = async (controlled = false): Promise<string> =>
      withTenantContext(admin, TENANT, async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind, controlled)
           VALUES ($1,'rec_iss',$2,'2027-12-31','drug_sample',$3) RETURNING id`,
          [TENANT, `SEED-${randomUUID().slice(0, 6)}`, controlled],
        );
        return rows[0]!.id;
      });

    /** What the issue poll records when the ERP shows a transfer into the rep's location. */
    const erpIssues = async (quantity = "6", reason = "lot:L-API-1 exp:2027-05-31"): Promise<string> =>
      withTenantContext(admin, TENANT, async (tx) => {
        const reference = `ISS-${randomUUID().slice(0, 8)}`;
        await ingestLocationMovements(tx, TENANT, {
          repProfileId: rep,
          erpLocationId: "rec_loc_rep1",
          movements: [
            {
              id: `sm_${randomUUID().slice(0, 12)}`,
              warehouse_id: "rec_loc_rep1",
              item_id: "rec_iss",
              movement_type: "transfer_in",
              quantity,
              reference,
              reason,
              occurred_at: "2026-10-01T08:00:00Z",
            },
          ],
          sources: new Map([[reference, "rec_wh1"]]),
          now: new Date("2026-10-02T08:00:00Z"),
        });
        const { rows } = await tx.query<{ id: string }>(
          "SELECT id FROM crm.sample_issue WHERE erp_reference = $1",
          [reference],
        );
        return rows[0]!.id;
      });

    it("refuses a rep declaring stock, and points them at the issue", async () => {
      const lotId = await seedLot();
      const res = await call("POST", "/v1/samples/receipts", {
        auth: repAuth(),
        body: {
          id: randomUUID(),
          lotId,
          repProfileId: rep,
          quantity: 5,
          occurredAt: "2026-10-01T08:00:00.000Z",
          erpWarehouseId: "rec_wh1",
          reason: "found in the car boot",
        },
      });
      expect(res.status).toBe(403);
      expect(res.body.detail).toContain("/v1/samples/issues");
    });

    it("refuses a compliance officer declaring stock into their own bag", async () => {
      const lotId = await seedLot();
      const res = await declareStock(manager, {
        id: randomUUID(),
        lotId,
        quantity: 5,
        occurredAt: "2026-10-01T08:00:00.000Z",
        erpWarehouseId: "rec_wh1",
      });
      expect(res.status).toBe(403);
    });

    it("records a declared receipt with who declared it and why", async () => {
      const lotId = await seedLot();
      const res = await declareStock(rep, {
        id: randomUUID(),
        lotId,
        quantity: 5,
        occurredAt: "2026-10-01T08:00:00.000Z",
        erpWarehouseId: "rec_wh1",
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ declared_by: manager, issue_id: null, rep_profile_id: rep });
    });

    it("lets the rep see and confirm what the warehouse issued, once, and only theirs", async () => {
      await seedLot();
      const issueId = await erpIssues();
      const mine = await call("GET", "/v1/samples/issues?open=true", { auth: repAuth() });
      expect(mine.status).toBe(200);
      expect(mine.body.data.map((i: { id: string }) => i.id)).toEqual([issueId]);
      expect(mine.body.data[0]).toMatchObject({ status: "awaiting_receipt", quantity: "6.000", lot_number: "L-API-1" });

      const body = { id: randomUUID(), occurredAt: "2026-10-02T09:00:00.000Z" };
      const stranger = await call("POST", `/v1/samples/issues/${issueId}/confirm`, { auth: otherAuth(), body });
      expect(stranger.status).toBe(404);

      const confirmed = await call("POST", `/v1/samples/issues/${issueId}/confirm`, { auth: repAuth(), body });
      expect(confirmed.status).toBe(201);
      expect(confirmed.body.issue.status).toBe("received");
      expect(confirmed.body.receipt).toMatchObject({ issue_id: issueId, quantity: "6.000" });

      // A replay from a device that lost the reply answers with the same receipt.
      const again = await call("POST", `/v1/samples/issues/${issueId}/confirm`, { auth: repAuth(), body });
      expect(again.status).toBe(201);
      expect(again.body.receipt.id).toBe(confirmed.body.receipt.id);

      const holdings = await call("GET", "/v1/samples/holdings", { auth: repAuth() });
      expect(holdings.body.data.map((h: { quantity_on_hand: string }) => h.quantity_on_hand)).toEqual(["6.000"]);
    });

    it("sends a reported difference to the manager, who resolves it", async () => {
      await seedLot();
      const issueId = await erpIssues();
      const reported = await call("POST", `/v1/samples/issues/${issueId}/discrepancy`, {
        auth: repAuth(),
        body: {
          id: randomUUID(),
          kind: "short",
          receivedQuantity: 5,
          note: "one pack missing",
          occurredAt: "2026-10-02T09:00:00.000Z",
        },
      });
      expect(reported.status).toBe(201);
      expect(reported.body.status).toBe("disputed");

      const tooMany = await call("POST", `/v1/samples/issues/${issueId}/discrepancy`, {
        auth: repAuth(),
        body: { id: randomUUID(), kind: "damaged", receivedQuantity: 9, note: "x", occurredAt: "2026-10-02T09:00:00.000Z" },
      });
      expect(tooMany.status).toBe(422);

      const team = await call("GET", "/v1/team/samples/issues", { auth: mgrAuth() });
      expect(team.body.data.map((i: { id: string }) => i.id)).toContain(issueId);

      const resolve = (auth: string) =>
        call("POST", `/v1/team/samples/issues/${issueId}/resolve`, {
          auth,
          body: { id: randomUUID(), resolution: "accept_reported", note: "photo checked", occurredAt: "2026-10-03T09:00:00.000Z" },
        });
      expect((await resolve(repAuth())).status).toBe(403);
      expect((await resolve(otherAuth())).status).toBe(404);
      const resolved = await resolve(mgrAuth());
      expect(resolved.status).toBe(200);
      expect(resolved.body.issue).toMatchObject({ status: "resolved", resolved_quantity: "5.000" });
    });

    it("receives a controlled issue only with every serial named, then follows each unit", async () => {
      await seedLot(true);
      const issueId = await erpIssues("2");
      const without = await call("POST", `/v1/samples/issues/${issueId}/confirm`, {
        auth: repAuth(),
        body: { id: randomUUID(), occurredAt: "2026-10-02T09:00:00.000Z" },
      });
      expect(without.status).toBe(422);
      const confirmed = await call("POST", `/v1/samples/issues/${issueId}/confirm`, {
        auth: repAuth(),
        body: { id: randomUUID(), occurredAt: "2026-10-02T09:00:00.000Z", serials: ["CX-1", "CX-2"] },
      });
      expect(confirmed.status).toBe(201);
      const units = await call("GET", "/v1/samples/units", { auth: repAuth() });
      expect(units.body.data.map((u: { serial: string; status: string }) => [u.serial, u.status])).toEqual([
        ["CX-1", "held"],
        ["CX-2", "held"],
      ]);
      const history = await call("GET", `/v1/samples/units/${units.body.data[0].id}/history`, { auth: mgrAuth() });
      expect(history.status).toBe(200);
      expect(history.body.history.map((h: { kind: string }) => h.kind)).toEqual(["receipt"]);
      const hidden = await call("GET", `/v1/samples/units/${units.body.data[0].id}/history`, { auth: otherAuth() });
      expect(hidden.status).toBe(404);
    });

    it("keeps the stock location for administrators, attributed, and shows the team reconciliation", async () => {
      const asRep = await call("PUT", `/v1/admin/samples/stock-locations/${rep}`, {
        auth: mgrAuth(),
        body: { erpWarehouseId: "rec_loc_rep1", reason: "rep one's transit warehouse" },
      });
      expect(asRep.status).toBe(403);
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1,$2,'administrator',$3,CURRENT_DATE)`,
          [TENANT, manager, otherRep],
        ),
      );
      const set = await call("PUT", `/v1/admin/samples/stock-locations/${rep}`, {
        auth: mgrAuth(),
        body: { erpWarehouseId: "rec_loc_rep1", reason: "rep one's transit warehouse" },
      });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ rep_profile_id: rep, erp_warehouse_id: "rec_loc_rep1" });

      await seedLot();
      await erpIssues();
      await withTenantContext(admin, TENANT, (tx) => reconcileAll(tx, TENANT, new Date("2026-10-10T08:00:00Z")));
      const recon = await call("GET", "/v1/team/samples/reconciliation", { auth: mgrAuth() });
      expect(recon.status).toBe(200);
      const run = recon.body.data.find((r: { rep_profile_id: string }) => r.rep_profile_id === rep);
      expect(run.findings.map((f: { kind: string }) => f.kind)).toEqual(["issue_unconfirmed"]);
    });
  });

  describe("administration", () => {
    const repToken = token({ sub: "idp|rep1" });
    const mgrToken = token({ sub: "idp|mgr" });

    /** Grants in SQL, as the first administrator of a tenant always must be (0023). */
    const grant = async (
      who: () => string,
      role: "administrator" | "compliance",
      by: () => string,
      validTo: string | null = null,
      validFrom: string | null = null,
    ): Promise<string> => {
      const { rows } = await withTenantContext(admin, TENANT, (tx) =>
        tx.query<{ id: string }>(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, valid_to)
           VALUES ($1,$2,$3,$4,COALESCE($6::date, CURRENT_DATE),$5::date) RETURNING id`,
          [TENANT, who(), role, by(), validTo, validFrom],
        ),
      );
      return rows[0]!.id;
    };

    it("tells the caller which roles they hold", async () => {
      expect((await call("GET", "/v1/me/roles")).body.roles).toEqual([]);
      await grant(() => rep, "compliance", () => manager);
      expect((await call("GET", "/v1/me/roles")).body.roles).toEqual(["compliance"]);
    });

    describe("the disposal policy", () => {
      it("is readable by every rep, because every rep is held to it", async () => {
        const res = await call("GET", "/v1/samples/disposal-policy");
        expect(res.status).toBe(200);
        expect(res.body.grace_days).toBe(30);
      });

      it("refuses a write from a rep with no role — 403, not 404", async () => {
        const res = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { graceDays: 7, reason: "tightening after the inspection" },
        });
        expect(res.status).toBe(403);
        expect(res.body.detail).toContain("compliance");
        // 403 and not the 404 the supervision routes return: the resource is the
        // tenant's own configuration, which every rep can already read, so hiding it
        // would only send a lapsed officer hunting for a typo.
        expect(res.body.type).toMatch(/\/forbidden$/);
      });

      /**
       * The refusal this role model exists to make possible. A district manager with a
       * full team is the most privileged principal the CRM had before 0023, and a
       * tenant-wide SOP parameter is exactly what they must not be able to change —
       * their own team is measured against it.
       */
      it("refuses a write from a manager who supervises a whole region", async () => {
        const roster = await call("GET", "/v1/team", { auth: mgrToken });
        expect(roster.body.data.length).toBeGreaterThan(0);
        const res = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { graceDays: 7, reason: "tightening after the inspection" },
          auth: mgrToken,
        });
        expect(res.status).toBe(403);
      });

      /**
       * The GRACE PERIOD, which one officer may still set alone.
       *
       * This test used to move both knobs at once. Since 0062 arming the promo write-off
       * takes two people, so the body would come back 202 with a proposal and nothing about
       * provenance would be exercised — and provenance is what this test is for. The arming
       * path has its own block below, where the two-person dance is the subject.
       *
       * Keeping ONE knob here is also the assertion 0059's reasoning turns on: "a tenant with
       * one compliance officer cannot set its own grace period at all" was the stated reason
       * not to four-eye this table, and 0062 had to leave that true.
       */
      it("accepts a write from the compliance officer, and says who made it and why", async () => {
        await grant(() => rep, "compliance", () => manager);
        const res = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: {
            graceDays: 14,
            reason: "a fortnight from now on, after the regional audit",
          },
          auth: repToken,
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ grace_days: 14, auto_writeoff_promo: false });

        // THE PROVENANCE, which is the whole increment. Before 0059 the write was an
        // `UPDATE … SET grace_days = 14` and this read answered two numbers: a deadline
        // loosened last Tuesday by somebody who has since lost the role was indistinguishable
        // from one that had stood for a year.
        const read = await call("GET", "/v1/samples/disposal-policy");
        expect(read.body.grace_days).toBe(14);
        expect(read.body.changed_by).toBe(rep);
        expect(read.body.changed_by_name).toBe("Rep One");
        expect(read.body.reason).toContain("fortnight");
        expect(typeof read.body.changed_at).toBe("string");

        // And the history, which every rep may read for the same reason the policy itself is
        // open: they are measured against it.
        const history = await call("GET", "/v1/samples/disposal-policy/history", {
          auth: token({ sub: "idp|rep2" }),
        });
        expect(history.status).toBe(200);
        expect(history.body.data).toHaveLength(1);
        expect(history.body.data[0]).toMatchObject({
          grace_days_from: 30,
          grace_days_to: 14,
          // Unmoved, and that is the point: the switch is not touched by a grace-period
          // change, and a change that did touch it would not have been applied at all.
          auto_writeoff_promo_from: false,
          auto_writeoff_promo_to: false,
          changed_by_name: "Rep One",
        });
      });

      /**
       * ARMING THE UNATTENDED WRITE-OFF JOB, which takes two people (0062).
       *
       * The route answers 202 with a proposal rather than 200 with a policy, and that is the
       * whole shape: not refused, because a refusal leaves the officer with nothing to do but
       * try again, and not applied, because that is the rule. Then a second officer approves,
       * and the approval is what performs the write.
       *
       * Driven over HTTP end to end because the division of labour is the claim: the route
       * reads the live policy to decide whether anything four-eyed is MOVING, the database
       * refuses the write if the transaction does not name an approved proposal for exactly
       * those values, and the store function is the same one the single-signature path uses.
       */
      it("turns an arming into a proposal rather than applying it", async () => {
        await grant(() => rep, "compliance", () => manager);
        const res = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { autoWriteoffPromo: true, reason: "the leaflet volumes have outgrown the manual process" },
          auth: repToken,
        });
        expect(res.status).toBe(202);
        expect(res.body.table_name).toBe("disposal_policy");
        expect(res.body.four_eyes_columns).toEqual(["auto_writeoff_promo"]);
        expect(res.body.changes).toEqual({ auto_writeoff_promo: true });
        expect(res.body.decision).toBeNull();
        expect(res.body.proposed_by_name).toBe("Rep One");

        // AND NOTHING HAS CHANGED, which is the half a 202 could otherwise hide.
        expect((await call("GET", "/v1/samples/disposal-policy")).body.auto_writeoff_promo).toBe(false);
        expect((await call("GET", "/v1/samples/disposal-policy/history")).body.data).toEqual([]);

        // Nobody else holds the grant yet, so the proposal says it cannot move. A tenant with
        // one compliance officer cannot arm this job — which is the point of the rule for this
        // switch — and the number is how a screen says so instead of leaving it to be inferred.
        expect(res.body.eligible_deciders).toBe(0);
      });

      it("refuses an approval from the rep who asked, which is what two people means", async () => {
        await grant(() => rep, "compliance", () => manager);
        const proposed = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { autoWriteoffPromo: true, reason: "asking to arm the promo write-off" },
          auth: repToken,
        });
        const res = await call("POST", `/v1/admin/four-eyes/${proposed.body.id as string}/approve`, {
          body: { reason: "approving my own request, which cannot be right" },
          auth: repToken,
        });
        expect(res.status).toBe(409);
        expect(res.body.detail).toMatch(/four-eyes-same-person/);
        expect((await call("GET", "/v1/samples/disposal-policy")).body.auto_writeoff_promo).toBe(false);
      });

      it("applies it when a second officer approves, and records both of them", async () => {
        await grant(() => rep, "compliance", () => manager);
        await grant(() => otherRep, "compliance", () => manager);
        const proposed = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { autoWriteoffPromo: true, reason: "the leaflet volumes have outgrown the manual process" },
          auth: repToken,
        });
        expect(proposed.body.eligible_deciders).toBe(1);

        const approved = await call("POST", `/v1/admin/four-eyes/${proposed.body.id as string}/approve`, {
          body: { reason: "agreed — I checked the volumes with the warehouse" },
          auth: token({ sub: "idp|rep2" }),
        });
        expect(approved.status).toBe(200);
        expect(approved.body.proposal.decision).toBe("approved");
        expect(approved.body.proposal.decided_by_name).toBe("Rep Two");
        // `applied_at` is stamped by the write rather than promised by the approval, so a
        // response that said null here would be the screen's only evidence disagreeing with
        // the database.
        expect(approved.body.proposal.applied_at).not.toBeNull();

        expect((await call("GET", "/v1/samples/disposal-policy")).body.auto_writeoff_promo).toBe(true);
        const history = (await call("GET", "/v1/samples/disposal-policy/history")).body
          .data as readonly { changed_by_name: string; auto_writeoff_promo_to: boolean }[];
        expect(history).toHaveLength(1);
        // THE AUTHOR OF RECORD IS THE APPROVER, and the proposal names who asked: before Rep
        // Two acted, nothing had changed.
        expect(history[0]).toMatchObject({ changed_by_name: "Rep Two", auto_writeoff_promo_to: true });

        // And the approval is spent: the same proposal cannot re-arm it after a disarm.
        await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { autoWriteoffPromo: false, reason: "stopping it again, which takes one person" },
          auth: repToken,
        });
        expect((await call("GET", "/v1/samples/disposal-policy")).body.auto_writeoff_promo).toBe(false);
        const replay = await call("POST", `/v1/admin/four-eyes/${proposed.body.id as string}/approve`, {
          body: { reason: "trying to re-arm it on the old approval" },
          auth: token({ sub: "idp|rep2" }),
        });
        expect(replay.status).toBe(409);
        expect((await call("GET", "/v1/samples/disposal-policy")).body.auto_writeoff_promo).toBe(false);
      });

      /**
       * WHOEVER CAN APPROVE IS TOLD. A proposal nobody is notified about waits for somebody to
       * go looking, which is how an approval queue becomes a reason to go back to the psql
       * prompt this whole lineage exists to get away from.
       */
      it("tells the other officers, and never the one who asked", async () => {
        await grant(() => rep, "compliance", () => manager);
        await grant(() => otherRep, "compliance", () => manager);
        await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { autoWriteoffPromo: true, reason: "asking to arm the promo write-off" },
          auth: repToken,
        });
        const theirs = (await call("GET", "/v1/notifications", { auth: token({ sub: "idp|rep2" }) }))
          .body.data as readonly { kind: string; subject: string }[];
        expect(theirs.map((n) => n.kind)).toContain("config_change_awaiting_approval");
        expect(theirs.find((n) => n.kind === "config_change_awaiting_approval")?.subject).toContain(
          "Rep One",
        );
        const mine = (await call("GET", "/v1/notifications")).body.data as readonly {
          kind: string;
        }[];
        expect(mine.map((n) => n.kind)).not.toContain("config_change_awaiting_approval");
      });

      it("lets a second officer reject it, and the proposer withdraw it", async () => {
        await grant(() => rep, "compliance", () => manager);
        await grant(() => otherRep, "compliance", () => manager);
        const ask = async (reason: string): Promise<string> => {
          const res = await call("PUT", "/v1/admin/samples/disposal-policy", {
            body: { autoWriteoffPromo: true, reason },
            auth: repToken,
          });
          expect(res.status).toBe(202);
          return res.body.id as string;
        };

        const first = await ask("asking while the audit is still open");
        const rejected = await call("POST", `/v1/admin/four-eyes/${first}/reject`, {
          body: { reason: "not while the regional audit is open" },
          auth: token({ sub: "idp|rep2" }),
        });
        expect(rejected.status).toBe(200);
        expect(rejected.body.decision).toBe("rejected");

        const second = await ask("asking again, then thinking better of it");
        // A proposer who changes their mind WITHDRAWS; only somebody else rejects. Without the
        // distinction a reader counting refused changes could not tell a disagreement from a
        // second thought.
        expect(
          (
            await call("POST", `/v1/admin/four-eyes/${second}/reject`, {
              body: { reason: "rejecting my own, which is the wrong verb" },
              auth: repToken,
            })
          ).status,
        ).toBe(409);
        const withdrawn = await call("POST", `/v1/admin/four-eyes/${second}/withdraw`, {
          body: { reason: "on reflection, after the quarter closes" },
          auth: repToken,
        });
        expect(withdrawn.body.decision).toBe("withdrawn");

        // Both survive in the register, because a refusal is as much a fact as an approval —
        // and neither is in the queue.
        const all = (await call("GET", "/v1/admin/four-eyes", { auth: repToken })).body
          .data as readonly { decision: string }[];
        expect(all.map((p) => p.decision).sort()).toEqual(["rejected", "withdrawn"]);
        expect(
          (await call("GET", "/v1/admin/four-eyes?pending=true", { auth: repToken })).body.data,
        ).toEqual([]);
        expect((await call("GET", "/v1/samples/disposal-policy")).body.auto_writeoff_promo).toBe(false);
      });

      /**
       * EVERY ROUTE ANSWERS TO THE GRANT THE PROPOSAL NAMES, not to a fixed role. The disposal
       * policy answers to `compliance` and the expense account map to `administrator`, so a
       * route with one `requireRole` would either let an administrator approve an SOP change or
       * let a compliance officer re-point a ledger account.
       */
      it("will not let an administrator approve a compliance change", async () => {
        await grant(() => rep, "compliance", () => manager);
        await grant(() => otherRep, "administrator", () => manager);
        const proposed = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { autoWriteoffPromo: true, reason: "asking to arm the promo write-off" },
          auth: repToken,
        });
        const res = await call("POST", `/v1/admin/four-eyes/${proposed.body.id as string}/approve`, {
          body: { reason: "an administrator signing off an SOP parameter" },
          auth: token({ sub: "idp|rep2" }),
        });
        expect(res.status).toBe(403);
        expect(res.body.detail).toContain("compliance");
        expect((await call("GET", "/v1/samples/disposal-policy")).body.auto_writeoff_promo).toBe(false);
      });

      it("publishes the register of what takes two people, to every rep", async () => {
        const res = await call("GET", "/v1/four-eyes-rules");
        expect(res.status).toBe(200);
        const rules = res.body.data as readonly {
          table_name: string;
          column_name: string;
          direction: string;
          role: string;
        }[];
        expect(rules.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
          // docs/ADR-0023: letting more stock-count differences through without a manager.
          "count_approval_policy.auto_approve_units",
          "count_approval_policy.controlled_always",
          "disposal_policy.auto_writeoff_promo",
          "expense_account_map.erp_ledger_account_code",
          "offline_policy.reference_block_hours",
          // docs/ADR-0012: the sales organisation's changes that alter who supervises whom.
          "organisation_closure.closed_on",
          "organisation_closure.move_to",
          "organisation_import.sha256",
          "organisation_manager.valid_from",
          "organisation_manager.valid_to",
          "organisation_move.effective_from",
          "organisation_move.to_parent_id",
        ]);
        // Open to every rep on purpose: an administrator who can SEE that re-pointing an
        // account needs a colleague asks for one instead of meeting the rule as a refusal.
        expect(rules.find((r) => r.column_name === "auto_writeoff_promo")?.direction).toBe("to_true");
      });

      /**
       * The deadline, over HTTP (0064).
       *
       * The queue is what an officer reads, so the age and the deadline have to be in it —
       * which is the half of 0063's open note that belonged on a screen rather than in a
       * scheduler log line. `overdue` is the SERVER's answer, computed against the server's
       * clock, so a device with a wrong clock cannot put a red flag on one screen and not
       * another.
       */
      it("carries the deadline on every proposal in the queue", async () => {
        await grant(() => rep, "compliance", () => manager);
        const proposed = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { autoWriteoffPromo: true, reason: "asking to arm the promo write-off" },
          auth: repToken,
        });
        expect(typeof proposed.body.decide_by).toBe("string");
        expect(proposed.body.overdue).toBe(false);

        const queue = (await call("GET", "/v1/admin/four-eyes?pending=true", { auth: repToken }))
          .body.data as readonly { decide_by: string; overdue: boolean }[];
        expect(queue).toHaveLength(1);
        expect(queue[0]!.overdue).toBe(false);
        // Seven days out, from the column's own default — which the request never mentioned.
        const days =
          (new Date(queue[0]!.decide_by).getTime() - Date.now()) / 86_400_000;
        expect(days).toBeGreaterThan(6.5);
        expect(days).toBeLessThan(7.5);
      });

      it("keeps the queue to the holders of either grant", async () => {
        expect((await call("GET", "/v1/admin/four-eyes")).status).toBe(403);
        await grant(() => rep, "compliance", () => manager);
        expect((await call("GET", "/v1/admin/four-eyes", { auth: repToken })).status).toBe(200);
        await grant(() => otherRep, "administrator", () => manager);
        // An administrator who cannot see a stuck SOP change has no way to know a second
        // compliance officer needs appointing, which is the one act that unblocks it.
        expect(
          (await call("GET", "/v1/admin/four-eyes", { auth: token({ sub: "idp|rep2" }) })).status,
        ).toBe(200);
      });

      it("says nobody set it when nobody has", async () => {
        // NULL rather than a placeholder: the policy is the shipped default, and a screen
        // saying "set by —" would imply somebody had set it.
        const res = await call("GET", "/v1/samples/disposal-policy");
        expect(res.body).toMatchObject({
          grace_days: 30,
          auto_writeoff_promo: false,
          changed_at: null,
          changed_by: null,
          changed_by_name: null,
          reason: null,
        });
        expect((await call("GET", "/v1/samples/disposal-policy/history")).body.data).toEqual([]);
      });

      it("refuses a change with no reason, which is the record it exists to keep", async () => {
        await grant(() => rep, "compliance", () => manager);
        const none = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { graceDays: 7 },
          auth: repToken,
        });
        expect(none.status).toBe(422);
        const thin = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { graceDays: 7, reason: "." },
          auth: repToken,
        });
        expect(thin.status).toBe(422);
        // Nothing was recorded and nothing changed, so a refused change leaves no trace to
        // explain away.
        expect((await call("GET", "/v1/samples/disposal-policy")).body.grace_days).toBe(30);
        expect((await call("GET", "/v1/samples/disposal-policy/history")).body.data).toEqual([]);
      });

      it("refuses a change to the value already in force as a conflict", async () => {
        // A well-formed request the policy's own state refuses, which is a 409 and not a
        // 422 — and it keeps the history free of rows that record nothing.
        await grant(() => rep, "compliance", () => manager);
        const res = await call("PUT", "/v1/admin/samples/disposal-policy", {
          body: { graceDays: 30, reason: "writing down the value that is already in force" },
          auth: repToken,
        });
        expect(res.status).toBe(409);
        expect(res.body.detail).toContain("changes nothing");
      });

      it("refuses a grace period outside the range the SOP allows", async () => {
        await grant(() => rep, "compliance", () => manager);
        expect(
          (
            await call("PUT", "/v1/admin/samples/disposal-policy", {
              body: { graceDays: 400, reason: "a grace period longer than the SOP allows" },
            })
          ).status,
        ).toBe(422);
      });

      it("refuses an empty change rather than reporting a no-op as success", async () => {
        await grant(() => rep, "compliance", () => manager);
        expect(
          (
            await call("PUT", "/v1/admin/samples/disposal-policy", {
              body: { reason: "a reason attached to no change at all" },
            })
          ).status,
        ).toBe(422);
      });

      it("does not accept the administrator role in place of compliance", async () => {
        await grant(() => rep, "administrator", () => manager);
        expect(
          (
            await call("PUT", "/v1/admin/samples/disposal-policy", {
              body: { graceDays: 7, reason: "an administrator reaching for a compliance knob" },
            })
          ).status,
        ).toBe(403);
      });
    });

    describe("notification endpoints", () => {
      it("refuses to even list them without the administrator role", async () => {
        expect((await call("GET", "/v1/admin/notification-endpoints")).status).toBe(403);
      });

      it("creates, lists and disables one", async () => {
        await grant(() => rep, "administrator", () => manager);
        const created = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "https://hooks.example.test/crm",
            secretEnv: "CRM_OPS_WEBHOOK_SECRET",
            minSeverity: "urgent",
            kinds: ["erp_write_failed"],
            description: "ops channel",
            reason: "ops asked for failed ERP writes in their on-call channel",
          },
        });
        expect(created.status).toBe(201);
        expect(created.body.min_severity).toBe("urgent");
        expect(created.body.secret_env).toBe("CRM_OPS_WEBHOOK_SECRET");
        // WHO OPENED THE ROUTE (0060). Before it, this row said when it was created and
        // nothing about by whom or why — for the one table that decides where records
        // carrying a rep's name and an account id leave the building.
        expect(created.body.created_by).toBe(rep);
        expect(created.body.created_reason).toContain("on-call channel");

        const listed = await call("GET", "/v1/admin/notification-endpoints");
        expect(listed.body.data).toHaveLength(1);
        expect(listed.body.data[0].created_by_name).toBe("Rep One");

        const patched = await call("PATCH", `/v1/admin/notification-endpoints/${created.body.id}`, {
          body: { enabled: false, reason: "the receiver is being rebuilt this week" },
        });
        expect(patched.status).toBe(200);
        expect(patched.body.enabled).toBe(false);

        // And the amendment is a record, not an UPDATE: `enabled: false` is how a tenant's
        // signals stop, and it used to leave nothing but `updated_at` behind.
        const history = await call("GET", `/v1/admin/notification-endpoints/${created.body.id}/history`);
        expect(history.status).toBe(200);
        expect(history.body.data).toHaveLength(1);
        expect(history.body.data[0]).toMatchObject({
          enabled_from: true,
          enabled_to: false,
          min_severity_from: "urgent",
          min_severity_to: "urgent",
          changed_by: rep,
          changed_by_name: "Rep One",
        });
        expect(history.body.data[0].reason).toContain("rebuilt");
        // There is no DELETE: crm.notification_delivery cascades from this row, so
        // removing an endpoint would erase the record of everything sent to it.
        expect((await call("DELETE", `/v1/admin/notification-endpoints/${created.body.id}`)).status).toBe(405);
      });

      it("refuses a plaintext destination, as a 422 that says why", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "http://hooks.example.test/crm",
            secretEnv: "CRM_OPS_WEBHOOK_SECRET",
            reason: "pointing it at a plaintext host, which the schema refuses",
          },
        });
        // 422 and not 500. This assertion was `>= 400` and the refusal was in fact an
        // untranslated CHECK violation surfacing as "an unexpected error occurred" — which
        // turned one of the schema's most deliberate rules into a bug report.
        expect(res.status).toBe(422);
        expect(JSON.stringify(res.body)).toContain("does not travel in the clear");
      });

      it("refuses a secret VALUE where an environment variable NAME belongs", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "https://hooks.example.test/crm",
            secretEnv: "hunter2-actual-secret",
            reason: "pasting a secret where a variable name belongs",
          },
        });
        expect(res.status).toBe(422);
        expect(JSON.stringify(res.body)).toContain("environment variable");
      });

      it("refuses a kind that does not exist, which would make the endpoint silently dead", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "https://hooks.example.test/crm",
            secretEnv: "CRM_OPS_WEBHOOK_SECRET",
            kinds: ["everything_please"],
            reason: "subscribing to a kind that does not exist",
          },
        });
        expect(res.status).toBe(422);
      });

      /**
       * The email channel, reachable from the route it was always supposed to be reachable
       * from.
       *
       * `createEndpoint` wrote `'webhook'` as a LITERAL, so 0029 could widen the CHECK to
       * admit `email` and the only way to use it was psql — a shipped, documented channel
       * with ~1,400 lines behind it that nothing above SQL could name.
       */
      it("creates an email endpoint, and holds it to the mailto: shape", async () => {
        await grant(() => rep, "administrator", () => manager);
        const created = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "email",
            url: "mailto:ops@example.test",
            secretEnv: "CRM_SMTP_PASSWORD",
            minSeverity: "urgent",
            reason: "the duty pharmacist wants urgent signals by email",
          },
        });
        expect(created.status).toBe(201);
        expect(created.body.channel).toBe("email");
        expect(created.body.url).toBe("mailto:ops@example.test");

        // Per-channel, not a flat disjunction: an https url is valid for a webhook and
        // invalid for email, and 0029 checks the PAIR precisely so neither mismatch can be
        // stored with no sender and no error.
        const wrongUrl = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "email",
            url: "https://hooks.example.test/crm",
            secretEnv: "CRM_SMTP_PASSWORD",
            reason: "an https url on an email endpoint, which 0029 checks as a pair",
          },
        });
        expect(wrongUrl.status).toBeGreaterThanOrEqual(400);
        expect(wrongUrl.status).toBeLessThan(500);

        const mailboxAsWebhook = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "mailto:ops@example.test",
            secretEnv: "CRM_OPS_WEBHOOK_SECRET",
            reason: "a mailbox on a webhook endpoint, which 0029 checks as a pair",
          },
        });
        expect(mailboxAsWebhook.status).toBeGreaterThanOrEqual(400);
        expect(mailboxAsWebhook.status).toBeLessThan(500);
      });

      it("refuses a channel nothing sends, naming the ones it does", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("POST", "/v1/admin/notification-endpoints", {
          body: { channel: "carrier_pigeon", url: "https://hooks.example.test/crm", secretEnv: "CRM_OPS_WEBHOOK_SECRET" },
        });
        expect(res.status).toBe(422);
      });

      it("has no default channel: an omitted one is a 422, not a webhook", async () => {
        // A default would leave the next channel as unreachable as email was, and the url
        // shape is channel-dependent, so a caller that does not know which channel it
        // means does not know whether its url is valid either.
        await grant(() => rep, "administrator", () => manager);
        const res = await call("POST", "/v1/admin/notification-endpoints", {
          body: { url: "https://hooks.example.test/crm", secretEnv: "CRM_OPS_WEBHOOK_SECRET" },
        });
        expect(res.status).toBe(422);
      });

      it("404s a PATCH to an endpoint that is not there", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("PATCH", "/v1/admin/notification-endpoints/e8000000-0000-4000-8000-00000000000f", {
          body: { enabled: false, reason: "amending an endpoint that does not exist" },
        });
        expect(res.status).toBe(404);
      });

      it("refuses an amendment with no reason, which is the record it exists to keep", async () => {
        await grant(() => rep, "administrator", () => manager);
        const created = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "https://hooks.example.test/reasons",
            secretEnv: "CRM_OPS_WEBHOOK_SECRET",
            reason: "opened so the refusals below have something to aim at",
          },
        });
        expect(created.status).toBe(201);

        const none = await call("PATCH", `/v1/admin/notification-endpoints/${created.body.id}`, {
          body: { enabled: false },
        });
        expect(none.status).toBe(422);
        const thin = await call("PATCH", `/v1/admin/notification-endpoints/${created.body.id}`, {
          body: { enabled: false, reason: "." },
        });
        expect(thin.status).toBe(422);
        // Nothing moved and nothing was recorded, so a refused amendment leaves no trace to
        // explain away.
        const after = await call("GET", "/v1/admin/notification-endpoints");
        expect(after.body.data[0].enabled).toBe(true);
        expect(
          (await call("GET", `/v1/admin/notification-endpoints/${created.body.id}/history`)).body.data,
        ).toEqual([]);
      });

      it("refuses an endpoint created with no reason, which is a route nobody signed for", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "https://hooks.example.test/unsigned",
            secretEnv: "CRM_OPS_WEBHOOK_SECRET",
          },
        });
        expect(res.status).toBe(422);
        expect((await call("GET", "/v1/admin/notification-endpoints")).body.data).toEqual([]);
      });

      it("refuses an amendment that changes nothing as a conflict", async () => {
        await grant(() => rep, "administrator", () => manager);
        const created = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "https://hooks.example.test/noop",
            secretEnv: "CRM_OPS_WEBHOOK_SECRET",
            reason: "opened so a no-op amendment has something to aim at",
          },
        });
        // A well-formed request the endpoint's own state refuses, which keeps the history
        // free of rows that record nothing. 409, as `lot_expired` and `insufficient_stock`
        // are, rather than a 422 about what was typed.
        const res = await call("PATCH", `/v1/admin/notification-endpoints/${created.body.id}`, {
          body: { enabled: true, reason: "writing down the state that is already in force" },
        });
        expect(res.status).toBe(409);
        expect(res.body.detail).toContain("changes nothing");
      });

      it("hides another tenant's endpoint from the history, as a 404", async () => {
        await grant(() => rep, "administrator", () => manager);
        const created = await call("POST", "/v1/admin/notification-endpoints", {
          body: {
            channel: "webhook",
            url: "https://hooks.example.test/scoped",
            secretEnv: "CRM_OPS_WEBHOOK_SECRET",
            reason: "opened to be invisible from the other tenant",
          },
        });
        // 404 before an empty array, which would read as "nothing has ever been amended"
        // about an endpoint this caller cannot see at all.
        const other = await call("GET", `/v1/admin/notification-endpoints/${created.body.id}/history`, {
          tenant: OTHER,
          auth: token({ sub: "idp|rep1", tenant: OTHER }),
        });
        expect([403, 404]).toContain(other.status);
      });
    });

    describe("notification retention", () => {
      it("is readable by every rep, with the documented defaults", async () => {
        const res = await call("GET", "/v1/admin/notifications/retention");
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ retain_read_days: 30, retain_unread_days: 365 });
      });

      it("refuses a write without the administrator role", async () => {
        const res = await call("PUT", "/v1/admin/notifications/retention", { body: { retainReadDays: 7 } });
        expect(res.status).toBe(403);
        expect(res.body.detail).toContain("administrator");
      });

      /**
       * Administrator rather than compliance, and the compliance officer does NOT get it.
       * The disposal policy next door is the other way round — the split is the point:
       * one is an SOP parameter reps are measured against, the other is a statement about
       * the system's own storage.
       */
      it("does not accept the compliance role in place of administrator", async () => {
        await grant(() => rep, "compliance", () => manager);
        expect((await call("PUT", "/v1/admin/notifications/retention", { body: { retainReadDays: 7 } })).status).toBe(403);
      });

      it("sets the horizons for an administrator", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("PUT", "/v1/admin/notifications/retention", {
          body: { retainReadDays: 14, retainUnreadDays: 180, reason: WHY },
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ retain_read_days: 14, retain_unread_days: 180 });
        expect((await call("GET", "/v1/admin/notifications/retention")).body.retain_read_days).toBe(14);
      });

      it("refuses an unread horizon shorter than the read one, as a 422", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("PUT", "/v1/admin/notifications/retention", {
          body: { retainReadDays: 90, retainUnreadDays: 7, reason: WHY },
        });
        expect(res.status).toBe(422);
        expect(JSON.stringify(res.body)).toContain("sooner than a read one");
      });

      it("refuses an empty change rather than reporting a no-op as success", async () => {
        await grant(() => rep, "administrator", () => manager);
        expect((await call("PUT", "/v1/admin/notifications/retention", { body: {} })).status).toBe(422);
      });

      it("lists prune candidates for an administrator and nobody else", async () => {
        expect((await call("GET", "/v1/admin/notifications/prune-candidates")).status).toBe(403);
        await grant(() => rep, "administrator", () => manager);
        const res = await call("GET", "/v1/admin/notifications/prune-candidates");
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([]);
      });

      /**
       * The override's attribution is built from two unbounded `text` columns and the
       * column it lands in is capped at 200 characters.
       *
       * A long display name or a long OIDC subject therefore failed the CHECK and the
       * operator was told the override "must name who granted it" — true of the empty
       * string, not of theirs, and nothing they could act on. The subject survives whole
       * because it is the half that identifies the grantor; the name gives way, with an
       * ellipsis so a reader can see something was dropped.
       */
      /**
       * Every subject length, not one example.
       *
       * The first version of this guarantee was tested with one long DISPLAY NAME and a
       * short subject, and overflowed at exactly one subject length in 220 — 197, where
       * the room for a name is zero and the truncating branch still produced a
       * one-character ellipsis. A property that says "never longer than 200" is tested by
       * trying to make it longer than 200, not by trying one input that is not.
       */
      it("never exceeds the column's cap, at any subject length", async () => {
        await grant(() => rep, "administrator", () => manager);
        const longest = "A".repeat(400);
        for (let n = 1; n <= 220; n += 1) {
          const subject = `idp|${"s".repeat(n)}`;
          await withTenantContext(admin, TENANT, (tx) =>
            tx.query("UPDATE crm.rep_profile SET subject = $2, display_name = $3 WHERE id = $1", [
              rep,
              subject,
              longest,
            ]),
          );
          const res = await call("POST", "/v1/admin/notifications/prune-guard/override", {
            body: { hours: 1, reason: WHY },
            auth: token({ sub: subject }),
          });
          expect(res.status, `subject length ${String(n)}`).toBe(200);
          expect((res.body.prune_guard_override_by as string).length).toBeLessThanOrEqual(200);
          // The window has to be closed again or the next iteration hits the live-override
          // branch instead of the attribution it is here to exercise.
          // Signed, because 0061 refuses an unsigned change to `crm.notification_policy` —
          // including this one, which is a fixture reaching past the route to reset state.
          await withTenantContext(admin, TENANT, (tx) =>
            withFixtureAttribution(tx, TENANT, (c) =>
              c.query(
                `UPDATE crm.notification_policy SET prune_guard_override_until = NULL,
                        prune_guard_override_by = NULL, prune_guard_override_granted_at = NULL
                  WHERE tenant_id = $1`,
                [TENANT],
              ),
            ),
          );
        }
      });

      it("fits a long display name into the override's attribution instead of failing", async () => {
        await grant(() => rep, "administrator", () => manager);
        const long = "Ä".repeat(400);
        await withTenantContext(admin, TENANT, (tx) =>
          tx.query("UPDATE crm.rep_profile SET display_name = $2 WHERE id = $1", [rep, long]),
        );
        const res = await call("POST", "/v1/admin/notifications/prune-guard/override", {
          body: { hours: 2, reason: WHY },
        });
        expect(res.status).toBe(200);
        const by = res.body.prune_guard_override_by as string;
        expect(by.length).toBeLessThanOrEqual(200);
        // The subject is intact and the name is what was shortened.
        expect(by).toContain("<idp|rep1>");
        expect(by).toContain("…");
      });
    });

    describe("granting and revoking over HTTP", () => {
      it("lets any rep see who the administrators are", async () => {
        await grant(() => manager, "administrator", () => rep);
        const res = await call("GET", "/v1/admin/roles/administrators");
        expect(res.status).toBe(200);
        expect(res.body.data.map((h: { display_name: string }) => h.display_name)).toEqual(["The Manager"]);
      });

      it("refuses a grant from a rep who is not an administrator", async () => {
        expect(
          (await call("POST", "/v1/admin/roles", { body: { repProfileId: otherRep, role: "compliance" } })).status,
        ).toBe(403);
      });

      it("grants, lists and revokes, keeping the ended grant", async () => {
        await grant(() => rep, "administrator", () => manager);
        const created = await call("POST", "/v1/admin/roles", {
          body: { repProfileId: otherRep, role: "compliance", reason: "took over SOPs" },
        });
        expect(created.status).toBe(201);
        expect(created.body.rep_display_name).toBe("Rep Two");
        expect(created.body.granted_by_name).toBe("Rep One");

        const live = await call("GET", "/v1/admin/roles?role=compliance");
        expect(live.body.data).toHaveLength(1);

        const revoked = await call("POST", `/v1/admin/roles/${created.body.id}/revoke`, {
          body: { reason: "changed duties" },
        });
        expect(revoked.status).toBe(200);
        expect(revoked.body.revoke_reason).toBe("changed duties");

        expect((await call("GET", "/v1/admin/roles?role=compliance")).body.data).toHaveLength(0);
        const all = await call("GET", "/v1/admin/roles?role=compliance&includeEnded=true");
        expect(all.body.data).toHaveLength(1);
        expect(all.body.data[0].in_force).toBe(false);
      });

      it("refuses a self-grant with a 403, from the database's own rule", async () => {
        await grant(() => rep, "administrator", () => manager);
        const res = await call("POST", "/v1/admin/roles", {
          body: { repProfileId: rep, role: "compliance" },
        });
        expect(res.status).toBe(403);
        expect(res.body.detail).toContain("cannot grant themselves");
      });

      it("refuses an unknown role with a 422", async () => {
        await grant(() => rep, "administrator", () => manager);
        expect(
          (await call("POST", "/v1/admin/roles", { body: { repProfileId: otherRep, role: "root" } })).status,
        ).toBe(422);
      });

      /**
       * The lockout refusal, with its own problem type so a client can say "appoint a
       * successor first" and offer the form rather than showing a bare 409.
       *
       * Reaching it over HTTP takes a FUTURE-DATED revocation, and that is not a
       * contrivance: an administrator cannot revoke their own grant, and revoking
       * somebody else's always leaves the caller, so the only way an administrator can
       * empty the role is to end another one on a date their own grant no longer covers.
       * An interim administrator scheduling the permanent one's departure past the end
       * of their own term is exactly that, and the database refuses it.
       */
      it("refuses to revoke the last administrator, with an actionable problem type", async () => {
        // Dates RELATIVE TO THE DATABASE'S TODAY. This test used to name 1 November, 20 October
        // and 1 December 2026, and a grant starts on CURRENT_DATE: once the calendar passed
        // 1 November the first grant ended before it began and the INSERT failed the
        // `rep_role_dates` CHECK, so the test failed on the date it ran rather than on the rule.
        const day = async (offset: number): Promise<string> =>
          (await admin.query<{ d: string }>("SELECT (CURRENT_DATE + $1::int)::text AS d", [offset])).rows[0]!.d;
        const lapses = await day(15);
        const endsSoon = await day(4);
        const afterLapse = await day(45);

        // The caller's own grant lapses in two weeks; the manager's does not lapse.
        await grant(() => rep, "administrator", () => manager, lapses);
        const theirs = await grant(() => manager, "administrator", () => rep);

        // Ending it before then is fine — the caller is still an administrator on that day.
        const fine = await call("POST", `/v1/admin/roles/${theirs}/revoke`, { body: { on: endsSoon } });
        expect(fine.status).toBe(200);

        // Ending it after the caller's grant lapses is not: by then the tenant would have
        // nobody who could appoint anyone.
        // Re-appointed from the day the first grant ended, so the two do not overlap.
        const again = await grant(() => manager, "administrator", () => rep, null, endsSoon);
        const res = await call("POST", `/v1/admin/roles/${again}/revoke`, { body: { on: afterLapse } });
        expect(res.status).toBe(409);
        expect(res.body.type).toMatch(/\/last-administrator$/);
        expect(res.body.detail).toContain("successor");
      });

      /**
       * Needs a second administrator to reach the four-eyes rule at all: BEFORE UPDATE
       * triggers run before CHECK constraints, so with only one administrator the
       * lockout guard answers first and the refusal is a 409 rather than this 403. Both
       * answers are correct; the order is worth pinning down, because a client that only
       * ever saw the 409 would report the wrong reason.
       */
      it("refuses a self-revoke", async () => {
        const mine = await grant(() => rep, "administrator", () => manager);
        await grant(() => manager, "administrator", () => rep);
        const res = await call("POST", `/v1/admin/roles/${mine}/revoke`);
        expect(res.status).toBe(403);
        expect(res.body.detail).toContain("cannot revoke their own");
      });

      /**
       * The tenant is matched in SQL, not left to RLS — and this test is why. The API
       * pool in this suite connects as `postgres`, a superuser, which BYPASSES row-level
       * security even under FORCE. The first version of crm.revoke_rep_role scoped on the
       * grant id alone, and this call succeeded: a rep of one tenant ended a grant in
       * another, leaving a `revoked_by` pointing across the tenant boundary.
       */
      it("404s a grant id from another tenant", async () => {
        await grant(() => rep, "administrator", () => manager);
        const foreign = await withTenantContext(admin, OTHER, async (tx) => {
          const reps = await tx.query<{ id: string }>(
            `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name)
             VALUES ($1,'idp|other-a','OA','Other A'), ($1,'idp|other-b','OB','Other B') RETURNING id`,
            [OTHER],
          );
          const [a, b] = reps.rows.map((r) => r.id) as [string, string];
          const g = await tx.query<{ id: string }>(
            `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
             VALUES ($1,$2,'compliance',$3,CURRENT_DATE) RETURNING id`,
            [OTHER, a, b],
          );
          return g.rows[0]!.id;
        });
        expect((await call("POST", `/v1/admin/roles/${foreign}/revoke`)).status).toBe(404);
      });
    });
  });

  /**
   * The ERP deleted the tenant, so this API serves nothing for it (migration 0050).
   *
   * These tests register and then DELETE the `crm.tenant` row rather than leaving it marked,
   * because 0050 makes `erp_deleted` terminal and its receipt write-once — there is no
   * transition back, by design. A `DELETE` is outside the trigger's remit (it guards UPDATE),
   * which is what lets this suite's own tenant be borrowed for one test and handed back.
   */
  describe("a tenant the ERP has deleted", () => {
    const TOMB = "tomb_0123456789abcdef0123456789abcdef";

    const register = (): Promise<unknown> =>
      admin.query(
        `INSERT INTO crm.tenant (tenant_id, display_name) VALUES ($1, 'Under Test')
         ON CONFLICT (tenant_id) DO NOTHING`,
        [TENANT],
      );
    const markDeleted = (): Promise<unknown> =>
      admin.query(
        `UPDATE crm.tenant
            SET status = 'erp_deleted', erp_tombstone_id = $2, erp_tombstone_kind = 'tenant_deletion',
                erp_tombstone_deleted_at = now(), erp_tombstone_proof_sha256 = $3,
                erp_tombstone_observed_at = now()
          WHERE tenant_id = $1`,
        [TENANT, TOMB, "a".repeat(64)],
      );
    /**
     * RESET, NOT UNREGISTERED, since 0075 — and the change is the point rather than a chore.
     *
     * This used to DELETE the registry row, with `withRegistryTriggersOff` to get past 0053's
     * terminality guard, because the suite borrows the shared tenant id and had to hand it back.
     * It cannot any more: every tenant-scoped table references `crm.tenant (tenant_id)` with
     * `ON DELETE RESTRICT`, and this tenant has reps, so the DELETE is refused. The suite reverts
     * the STATUS instead, which is what it actually wanted — and the first run after 0075
     * proved how badly the old shape failed: the delete raised, the `afterEach` threw, the
     * tenant stayed `erp_deleted`, and 201 of this file's 228 tests failed with
     * "has been deleted at the ERP".
     *
     * The triggers still come off, for 0053's reason unchanged: `erp_deleted` is terminal, and
     * walking it back is exactly what nothing in the product may do.
     */
    const reactivate = (): Promise<unknown> =>
      withRegistryTriggersOff(admin, () =>
        admin.query(
          `UPDATE crm.tenant
              SET status = 'active', erp_tombstone_id = NULL, erp_tombstone_kind = NULL,
                  erp_tombstone_deleted_at = NULL, erp_tombstone_proof_sha256 = NULL,
                  erp_tombstone_observed_at = NULL
            WHERE tenant_id = $1`,
          [TENANT],
        ),
      );

    afterEach(async () => {
      await reactivate();
    });

    /**
     * THE FAIL-OPEN DEFAULT IS GONE, and this test is what replaced it.
     *
     * It used to assert the opposite: that a tenant the registry does not list is served
     * normally, because `crm.tenant` was "the scheduler's list of whose background work to do,
     * not an authorisation list", and because refusing would have locked out every deployment
     * that never populated it. Both halves were true and the state is now impossible — 0075
     * gave every tenant-scoped table a reference to the registry, so a tenant with a REP has a
     * registry row by construction, and the migration backfilled the rows that existed rather
     * than refusing to apply. Nobody is locked out, and "unlisted but served" cannot happen.
     *
     * So the assertion is the structural one: the registry row cannot be removed while this
     * tenant has data, named by the constraint that refuses it.
     */
    it("cannot be unlisted at all while it has a rep, which is what 0075 made true", async () => {
      await register();
      const refusal = await withRegistryTriggersOff(admin, () =>
        admin
          .query("DELETE FROM crm.tenant WHERE tenant_id = $1", [TENANT])
          .then(() => null, (e: unknown) => e as { code?: string; constraint?: string }),
      );
      expect(refusal?.code).toBe("23503");
      // WHICH table refuses is Postgres's choice — this tenant has reps, territories and
      // account assignments, and the first referential check to run wins. The assertion is
      // that it IS one of 0075's registry references, by name shape, not which one.
      expect(refusal?.constraint).toMatch(/^[a-z_]+_tenant_id_fkey$/);
      expect((await call("GET", "/v1/me")).status).toBe(200);
    });

    it("is served normally while the registry says active", async () => {
      await register();
      expect((await call("GET", "/v1/me")).status).toBe(200);
    });

    it("refuses every request once the tenant is marked erp_deleted", async () => {
      await register();
      await markDeleted();
      const res = await call("GET", "/v1/me");
      expect(res.status).toBe(403);
      expect(res.body.type).toContain("tenant-deleted");
      expect(res.body.title).toBe("Tenant deleted");
      expect(res.body.detail).toContain(TENANT);
      expect(res.body.detail).toContain("stopped processing its data");
    });

    /** Not one route — the refusal is in `resolvePrincipal`, which every route goes through. */
    it("refuses the routes a rep uses, not just one", async () => {
      await register();
      await markDeleted();
      for (const [method, path] of [
        ["GET", "/v1/me"],
        ["GET", "/v1/accounts"],
        ["GET", "/v1/visits"],
        ["GET", "/v1/notifications"],
        ["POST", "/v1/expenses"],
      ] as const) {
        const res = await call(method, path, { body: method === "POST" ? {} : undefined });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(res.body.type, `${method} ${path}`).toContain("tenant-deleted");
      }
    });

    /**
     * The tenant fact wins over the rep fact, which is the point of asking it first: telling
     * a rep their profile is inactive sends them to an administrator who no longer exists.
     */
    it("says the tenant is deleted rather than that the rep is suspended", async () => {
      await register();
      await markDeleted();
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query("UPDATE crm.rep_profile SET status = 'suspended' WHERE tenant_id = $1 AND subject = $2", [
          TENANT,
          "idp|rep1",
        ]),
      );
      try {
        const res = await call("GET", "/v1/me");
        expect(res.status).toBe(403);
        expect(res.body.type).toContain("tenant-deleted");
      } finally {
        await withTenantContext(admin, TENANT, (tx) =>
          tx.query("UPDATE crm.rep_profile SET status = 'active' WHERE tenant_id = $1 AND subject = $2", [
            TENANT,
            "idp|rep1",
          ]),
        );
      }
    });

    /** Public routes are unaffected: they resolve no principal, so there is no tenant to refuse. */
    it("leaves /healthz alone", async () => {
      await register();
      await markDeleted();
      expect((await call("GET", "/healthz", { auth: null, tenant: null })).status).toBe(200);
    });
  });
});
