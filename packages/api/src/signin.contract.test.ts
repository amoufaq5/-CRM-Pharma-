import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { withAttribution, withTenantContext } from "@crm/db";
import { appPool, registerFixtureTenant, wipeProposals } from "@crm/db/testing";
import { SoftwareAuthenticator } from "@crm/signin";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { FetchOidcClient } from "./handlers/oidc-client.js";
import { signInDepsFromEnv, type SignInDeps } from "./handlers/signin.js";
import { startApi, type RunningApi } from "./server.js";

/**
 * The CRM's own sign-in, end to end over HTTP (docs/ADR-0007), against a real database as the
 * application role — so row-level security is on for every statement the routes issue.
 *
 * Its own two tenants: the admin listing counts every rep in the tenant and the lockout counts
 * attempts per rep, so sharing a tenant with another suite would move both. The second tenant
 * is a subject, not a spare: a refresh token, a ticket and a company code are tenant-bound, and
 * the only way to prove it is for another tenant to hold the same email.
 */
const TENANT = "f1000000-0000-4000-8000-0000000001a0";
const OTHER = "f1000000-0000-4000-8000-0000000001a1";

const PUBLIC_URL = "https://crm.test";
const RP_ID = "crm.test";
const ORIGIN = "https://crm.test";
const APP_REDIRECT = "com.pharma.crm:/oauth/callback";

const ENV: Record<string, string> = {
  CRM_SESSION_KEY: randomBytes(32).toString("base64"),
  CRM_PASSWORD_PEPPER: randomBytes(32).toString("base64"),
  CRM_PUBLIC_URL: PUBLIC_URL,
  CRM_WEBAUTHN_RP_ID: RP_ID,
  CRM_WEBAUTHN_ORIGINS: ORIGIN,
  CRM_SSO_SECRET_ACME: "the-client-secret-acme",
};

const WHY = "an administrator configuring sign-in in the suite";

// ---- a fake identity provider, over real HTTP ------------------------------------------------

const idpKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
interface IdpState {
  issuer: string;
  /** What the next token exchange signs into the ID token. */
  next: { sub: string; email?: string; email_verified?: boolean; nonce?: string };
  lastAuthorize: URL | null;
  exchanges: { authorization: string; body: URLSearchParams }[];
}
const idp: IdpState = { issuer: "", next: { sub: "x" }, lastAuthorize: null, exchanges: [] };
let idpServer: Server;
const idpCodes = new Map<string, { nonce: string; challenge: string }>();

function idToken(claims: Record<string, unknown>): string {
  const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = enc({ alg: "RS256", kid: "idp1", typ: "JWT" });
  const body = enc({ iss: idp.issuer, aud: "crm-client", exp: Math.floor(Date.now() / 1000) + 300, ...claims });
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(idpKey.privateKey).toString("base64url");
  return `${head}.${body}.${sig}`;
}

async function startIdp(): Promise<void> {
  idpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", idp.issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          issuer: idp.issuer,
          authorization_endpoint: `${idp.issuer}/authorize`,
          token_endpoint: `${idp.issuer}/token`,
          jwks_uri: `${idp.issuer}/jwks`,
        }),
      );
      return;
    }
    if (url.pathname === "/jwks") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [{ ...idpKey.publicKey.export({ format: "jwk" }), kid: "idp1", alg: "RS256", use: "sig" }] }));
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
      req.on("end", () => {
        const body = new URLSearchParams(raw);
        idp.exchanges.push({ authorization: req.headers.authorization ?? "", body });
        const code = idpCodes.get(body.get("code") ?? "");
        const verifier = body.get("code_verifier") ?? "";
        const okPkce = code !== undefined && createHash("sha256").update(verifier).digest("base64url") === code.challenge;
        const okClient = req.headers.authorization === `Basic ${Buffer.from("crm-client:the-client-secret-acme").toString("base64")}`;
        res.setHeader("content-type", "application/json");
        if (!okPkce || !okClient) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        res.end(JSON.stringify({ id_token: idToken({ nonce: code.nonce, ...idp.next }), token_type: "Bearer" }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => idpServer.listen(0, "127.0.0.1", r));
  idp.issuer = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}`;
}

/** The user at the IdP approving the sign-in: an authorization code bound to the CRM's PKCE leg. */
function approveAtIdp(authorizeUrl: string): { code: string; state: string } {
  const url = new URL(authorizeUrl);
  idp.lastAuthorize = url;
  const code = randomBytes(12).toString("hex");
  idpCodes.set(code, { nonce: url.searchParams.get("nonce") ?? "", challenge: url.searchParams.get("code_challenge") ?? "" });
  return { code, state: url.searchParams.get("state") ?? "" };
}

function withAttributionForTest<T>(tx: PoolClient, author: string, fn: () => Promise<T>): Promise<T> {
  return withAttribution(tx, { repProfileId: author, reason: "the suite giving a rep a notify address" }, () => fn());
}

// ---- the suite -------------------------------------------------------------------------------

describe("the CRM's own sign-in, over HTTP", () => {
  let pool: Pool;
  let admin: PoolClient;
  let api: RunningApi;
  let deps: SignInDeps;
  let base = "";
  let adminRep = "";
  let adminToken = "";

  interface Res {
    status: number;
    body: Record<string, unknown>;
    headers: Headers;
  }

  async function call(method: string, path: string, opts: { body?: unknown; auth?: string; ua?: string } = {}): Promise<Res> {
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: {
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.auth !== undefined ? { authorization: `Bearer ${opts.auth}` } : {}),
        ...(opts.ua !== undefined ? { "user-agent": opts.ua } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>), headers: res.headers };
  }

  async function wipe(t: string): Promise<void> {
    await withTenantContext(admin, t, async (tx) => {
      await tx.query("ALTER TABLE crm.rep_role DISABLE TRIGGER USER");
      try {
        await tx.query("DELETE FROM crm.rep_role WHERE tenant_id = $1", [t]);
      } finally {
        await tx.query("ALTER TABLE crm.rep_role ENABLE TRIGGER USER");
      }
      await wipeProposals(tx, t);
      await tx.query("DELETE FROM crm.sign_in_policy WHERE tenant_id = $1", [t]);
      await tx.query("DELETE FROM crm.sign_in_ticket WHERE tenant_id = $1", [t]);
      await tx.query("DELETE FROM crm.rep_notify_address WHERE tenant_id = $1", [t]);
      await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1", [t]);
    });
    await admin.query("UPDATE crm.tenant SET sign_in_code = NULL WHERE tenant_id = $1", [t]);
  }

  /** The bootstrap administrator a deployment creates by hand, then signed in for real. */
  async function seedAdministrator(t: string, email: string, password: string): Promise<string> {
    const rep = await withTenantContext(admin, t, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name)
         VALUES ($1, 'crm:bootstrap-admin', 'ADM-1', 'The Administrator'),
                ($1, 'crm:bootstrap-granter', 'ADM-0', 'The Founder')
         RETURNING id::text AS id`,
        [t],
      );
      const [a, g] = rows.map((r) => r.id) as [string, string];
      await tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
         VALUES ($1, $2, 'administrator', $3, CURRENT_DATE), ($1, $3, 'administrator', $2, CURRENT_DATE)`,
        [t, a, g],
      );
      await deps.service.setLoginEmail(tx, t, a, email);
      await deps.service.issueTemporaryPassword(tx, { tenantId: t, repProfileId: a, actorRepProfileId: g, password });
      await tx.query("UPDATE crm.rep_login SET must_change_password = false WHERE tenant_id = $1 AND rep_profile_id = $2", [t, a]);
      return a;
    });
    return rep;
  }

  async function seedAdministratorInOther(): Promise<void> {
    await seedAdministrator(OTHER, "admin@acme.test", "correct horse battery");
  }

  async function signIn(company: string, email: string, password: string): Promise<Res> {
    return call("POST", "/v1/auth/sign-in", { body: { company, email, password } });
  }

  beforeAll(async () => {
    await startIdp();
    pool = appPool();
    admin = await pool.connect();
    await registerFixtureTenant(admin, TENANT, "sign-in — TENANT");
    await registerFixtureTenant(admin, OTHER, "sign-in — OTHER");
    await admin.query("SET ROLE crm_app");
    const built = signInDepsFromEnv(pool, ENV, {
      scrypt: { n: 1024, r: 8, p: 1 },
      oidc: new FetchOidcClient(),
    });
    if (built === null) throw new Error("expected the sign-in to be configured");
    deps = built;
    api = await startApi({ pool, signIn: deps, onError: (err) => { if (process.env["SIGNIN_TEST_DEBUG"] === "1") console.error(err); } });
    base = `http://127.0.0.1:${api.port}`;
  });

  afterAll(async () => {
    await api.close();
    await new Promise<void>((r) => idpServer.close(() => r()));
    await admin.query("RESET ROLE");
    admin.release();
    await pool.end();
  });

  beforeEach(async () => {
    await wipe(TENANT);
    await wipe(OTHER);
    adminRep = await seedAdministrator(TENANT, "admin@acme.test", "correct horse battery");
    const res = await signIn(TENANT, "admin@acme.test", "correct horse battery");
    expect(res.status).toBe(200);
    adminToken = res.body["access_token"] as string;
  });

  async function setPolicy(policy: Record<string, unknown>, auth = adminToken): Promise<Res> {
    return call("PUT", "/v1/admin/sign-in/policy", {
      auth,
      body: {
        companyCode: "acme",
        allowPassword: true,
        allowPasskey: true,
        allowSso: false,
        sso: null,
        appRedirectUris: [],
        reason: WHY,
        ...policy,
      },
    });
  }

  async function createRep(email: string, employeeNumber = "R-1", displayName = "Rania Haddad"): Promise<{ id: string; password: string }> {
    const res = await call("POST", "/v1/admin/sign-in/reps", { auth: adminToken, body: { displayName, employeeNumber, email } });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return { id: res.body["repProfileId"] as string, password: res.body["temporaryPassword"] as string };
  }

  /** A rep through the whole first sign-in: temporary password, then a password of their own. */
  async function onboard(email: string, newPassword: string, employeeNumber = "R-1"): Promise<{ id: string; tokens: Record<string, unknown> }> {
    const { id, password } = await createRep(email, employeeNumber);
    const first = await signIn(TENANT, email, password);
    expect(first.status).toBe(200);
    expect(first.body["status"]).toBe("password_change_required");
    const set = await call("POST", "/v1/auth/password/setup", { body: { ticket: first.body["ticket"], newPassword } });
    expect(set.status).toBe(200);
    return { id, tokens: set.body };
  }

  describe("public discovery", () => {
    it("offers password and passkey with the defaults, and the same answer for a code that does not exist", async () => {
      const known = await call("GET", `/v1/auth/methods?company=${TENANT}`);
      const unknown = await call("GET", "/v1/auth/methods?company=no-such-company");
      expect(known.status).toBe(200);
      expect(known.body).toEqual({ builtIn: true, password: true, passkey: true, sso: null, passwordReset: false });
      expect(unknown.body).toEqual(known.body);
    });

    it("offers the company's account once SSO is configured, under the company's own code", async () => {
      expect((await setPolicy({ allowSso: true, sso: { issuer: idp.issuer, clientId: "crm-client", clientSecretEnv: "CRM_SSO_SECRET_ACME", displayName: "Acme Entra" } })).status).toBe(200);
      const res = await call("GET", "/v1/auth/methods?company=ACME");
      expect(res.body["sso"]).toEqual({ label: "Acme Entra" });
    });
  });

  describe("password sign-in", () => {
    it("answers one refusal for a wrong password, an unknown email and an unknown company", async () => {
      await onboard("rep@acme.test", "a long and private phrase");
      const wrong = await signIn(TENANT, "rep@acme.test", "not the password at all");
      const nobody = await signIn(TENANT, "nobody@acme.test", "not the password at all");
      const noCompany = await signIn("ghost-co", "rep@acme.test", "not the password at all");
      for (const r of [wrong, nobody, noCompany]) {
        expect(r.status).toBe(401);
        expect(r.body["detail"]).toBe(wrong.body["detail"]);
      }
    });

    it("locks after five wrong passwords, refuses the RIGHT one while locked, and an administrator can unlock", async () => {
      const { id } = await onboard("rep@acme.test", "a long and private phrase");
      for (let i = 0; i < 5; i += 1) expect((await signIn(TENANT, "rep@acme.test", `wrong guess ${i}`)).status).toBe(401);
      const locked = await signIn(TENANT, "rep@acme.test", "a long and private phrase");
      expect(locked.status).toBe(401);
      const list = await call("GET", "/v1/admin/sign-in/reps", { auth: adminToken });
      const row = (list.body["reps"] as Record<string, unknown>[]).find((r) => r["repProfileId"] === id)!;
      expect(row["lockedUntil"]).not.toBeNull();
      expect((await call("POST", `/v1/admin/sign-in/reps/${id}/unlock`, { auth: adminToken, body: {} })).status).toBe(200);
      expect((await signIn(TENANT, "rep@acme.test", "a long and private phrase")).status).toBe(200);
      const events = await call("GET", `/v1/admin/sign-in/events?rep=${id}`, { auth: adminToken });
      const outcomes = (events.body["events"] as { outcome: string; reason: string | null }[]).map((e) => `${e.outcome}:${e.reason ?? ""}`);
      expect(outcomes).toContain("locked:locked");
      // Four failures and the fifth, which is the one that locks, recorded as such.
      expect(outcomes.filter((o) => o === "failed:wrong_password")).toHaveLength(4);
      expect(outcomes).toContain("locked:wrong_password");
    });

    it("refuses a password the policy turned off, as a plain refusal", async () => {
      await onboard("rep@acme.test", "a long and private phrase");
      expect((await setPolicy({ allowPassword: false, allowSso: true, sso: { issuer: idp.issuer, clientId: "crm-client", clientSecretEnv: "CRM_SSO_SECRET_ACME" } })).status).toBe(200);
      expect((await signIn("acme", "rep@acme.test", "a long and private phrase")).status).toBe(401);
    });

    it("refuses a first password that breaks the rules, and keeps the ticket for a second try", async () => {
      const { password } = await createRep("rep@acme.test");
      const first = await signIn(TENANT, "rep@acme.test", password);
      const short = await call("POST", "/v1/auth/password/setup", { body: { ticket: first.body["ticket"], newPassword: "short" } });
      expect(short.status).toBe(422);
      expect(short.body["errors"]).toEqual({ newPassword: "too_short" });
      const ok = await call("POST", "/v1/auth/password/setup", { body: { ticket: first.body["ticket"], newPassword: "now a proper phrase" } });
      expect(ok.status).toBe(200);
      const again = await call("POST", "/v1/auth/password/setup", { body: { ticket: first.body["ticket"], newPassword: "another proper phrase" } });
      expect(again.status).toBe(401);
    });

    it("keeps one tenant's email out of another's: a ticket and a code name their own tenant", async () => {
      await onboard("rep@acme.test", "a long and private phrase");
      expect((await signIn(OTHER, "rep@acme.test", "a long and private phrase")).status).toBe(401);
    });
  });

  describe("sessions", () => {
    it("serves the API with a CRM token and reports the session on /v1/me/sign-in", async () => {
      const { tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const me = await call("GET", "/v1/me/sign-in", { auth: tokens["access_token"] as string });
      expect(me.status).toBe(200);
      expect(me.body["email"]).toBe("rep@acme.test");
      expect((me.body["session"] as { method: string }).method).toBe("password");
    });

    it("rotates a refresh token, treats a quick second use as in flight, and a later one as theft", async () => {
      const { tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const first = tokens["refresh_token"] as string;
      const one = await call("POST", "/v1/auth/token", { body: { grant_type: "refresh_token", refresh_token: first } });
      expect(one.status).toBe(200);
      expect(one.body["refresh_token"]).not.toBe(first);
      const race = await call("POST", "/v1/auth/token", { body: { grant_type: "refresh_token", refresh_token: first } });
      expect(race.status).toBe(409);
      // The newer token still works: a race is not a theft.
      const two = await call("POST", "/v1/auth/token", { body: { grant_type: "refresh_token", refresh_token: one.body["refresh_token"] } });
      expect(two.status).toBe(200);

      // A used token presented after the grace window ends the session.
      await withTenantContext(admin, TENANT, (tx) =>
        tx.query("UPDATE crm.rep_refresh_token SET used_at = used_at - interval '1 minute' WHERE tenant_id = $1 AND used_at IS NOT NULL", [TENANT]),
      );
      const theft = await call("POST", "/v1/auth/token", { body: { grant_type: "refresh_token", refresh_token: first } });
      expect(theft.status).toBe(401);
      const after = await call("POST", "/v1/auth/token", { body: { grant_type: "refresh_token", refresh_token: two.body["refresh_token"] } });
      expect(after.status).toBe(401);
      expect((await call("GET", "/v1/me/sign-in", { auth: two.body["access_token"] as string })).status).toBe(401);
    });

    it("ends the session on sign-out, at the next request", async () => {
      const { tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const access = tokens["access_token"] as string;
      expect((await call("POST", "/v1/auth/sign-out", { auth: access, body: {} })).status).toBe(204);
      expect((await call("GET", "/v1/me/sign-in", { auth: access })).status).toBe(401);
      const refresh = await call("POST", "/v1/auth/token", { body: { grant_type: "refresh_token", refresh_token: tokens["refresh_token"] } });
      expect(refresh.status).toBe(401);
    });

    it("ends every OTHER session on a password change, and keeps the one that changed it", async () => {
      const { tokens: phone } = await onboard("rep@acme.test", "a long and private phrase");
      const laptop = await signIn(TENANT, "rep@acme.test", "a long and private phrase");
      const wrong = await call("POST", "/v1/auth/password", {
        auth: laptop.body["access_token"] as string,
        body: { currentPassword: "not it", newPassword: "an entirely new phrase" },
      });
      expect(wrong.status).toBe(422);
      const changed = await call("POST", "/v1/auth/password", {
        auth: laptop.body["access_token"] as string,
        body: { currentPassword: "a long and private phrase", newPassword: "an entirely new phrase" },
      });
      expect(changed.status).toBe(200);
      expect(changed.body["revokedSessions"]).toBe(1);
      expect((await call("GET", "/v1/me/sign-in", { auth: phone["access_token"] as string })).status).toBe(401);
      expect((await call("GET", "/v1/me/sign-in", { auth: laptop.body["access_token"] as string })).status).toBe(200);
      expect((await signIn(TENANT, "rep@acme.test", "an entirely new phrase")).status).toBe(200);
    });

    it("ends every session when an administrator disables the rep, and lets them back in when enabled", async () => {
      const { id, tokens } = await onboard("rep@acme.test", "a long and private phrase");
      expect((await call("POST", `/v1/admin/sign-in/reps/${id}/disable`, { auth: adminToken, body: {} })).status).toBe(200);
      expect((await call("GET", "/v1/me/sign-in", { auth: tokens["access_token"] as string })).status).toBe(401);
      expect((await signIn(TENANT, "rep@acme.test", "a long and private phrase")).status).toBe(401);
      expect((await call("POST", `/v1/admin/sign-in/reps/${id}/enable`, { auth: adminToken, body: {} })).status).toBe(200);
      expect((await signIn(TENANT, "rep@acme.test", "a long and private phrase")).status).toBe(200);
    });

    it("refuses an administrator disabling themselves", async () => {
      const res = await call("POST", `/v1/admin/sign-in/reps/${adminRep}/disable`, { auth: adminToken, body: {} });
      expect(res.status).toBe(403);
    });

    it("a reissued temporary password ends the rep's sessions and must be changed", async () => {
      const { id, tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const issued = await call("POST", `/v1/admin/sign-in/reps/${id}/password`, { auth: adminToken, body: {} });
      expect(issued.status).toBe(201);
      expect((await call("GET", "/v1/me/sign-in", { auth: tokens["access_token"] as string })).status).toBe(401);
      const res = await signIn(TENANT, "rep@acme.test", issued.body["temporaryPassword"] as string);
      expect(res.body["status"]).toBe("password_change_required");
    });
  });

  describe("administration", () => {
    it("refuses a rep who is not an administrator", async () => {
      const { tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const res = await call("GET", "/v1/admin/sign-in/reps", { auth: tokens["access_token"] as string });
      expect(res.status).toBe(403);
    });

    it("refuses a second rep with the same sign-in email", async () => {
      await createRep("rep@acme.test", "R-1");
      const dup = await call("POST", "/v1/admin/sign-in/reps", { auth: adminToken, body: { displayName: "B", employeeNumber: "R-2", email: "REP@acme.test" } });
      expect(dup.status).toBe(409);
    });

    it("changes a rep's sign-in email, signs them out everywhere, and links and unlinks an account by subject", async () => {
      await setPolicy({ allowSso: true, sso: { issuer: idp.issuer, clientId: "crm-client", clientSecretEnv: "CRM_SSO_SECRET_ACME" } });
      const { id, tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const repAuth = tokens["access_token"] as string;
      const repPath = `/v1/admin/sign-in/reps/${id}`;

      // The email: the old one stops signing in, the new one starts.
      const moved = await call("PUT", `${repPath}/email`, { auth: adminToken, body: { email: "Rep.New@acme.test" } });
      expect(moved.status).toBe(200);
      expect(moved.body).toEqual({ email: "rep.new@acme.test" });
      expect((await signIn("acme", "rep@acme.test", "a long and private phrase")).status).toBe(401);
      expect((await signIn("acme", "rep.new@acme.test", "a long and private phrase")).status).toBe(200);

      // Signing out everywhere ends every session at the next request, the one above included.
      const revoked = await call("POST", `${repPath}/sessions/revoke`, { auth: adminToken, body: {} });
      expect(revoked.status).toBe(200);
      expect(revoked.body["revoked"]).toBe(2);
      expect((await call("GET", "/v1/me/sign-in", { auth: repAuth })).status).toBe(401);

      // An account linked by an administrator naming the subject, then unlinked.
      const linked = await call("POST", `${repPath}/sso-link`, { auth: adminToken, body: { subject: "idp-subject-1" } });
      expect(linked.status).toBe(200);
      const listed = async (): Promise<boolean> => {
        const reps = (await call("GET", "/v1/admin/sign-in/reps", { auth: adminToken })).body["reps"] as { repProfileId: string; ssoLinked: boolean }[];
        return reps.find((r) => r.repProfileId === id)?.ssoLinked ?? false;
      };
      expect(await listed()).toBe(true);
      const unlinked = await call("DELETE", `${repPath}/sso-link`, { auth: adminToken });
      expect(unlinked.status).toBe(200);
      expect(unlinked.body["unlinked"]).toBe(1);
      expect(await listed()).toBe(false);

      // Another tenant's administrator cannot reach this rep at all.
      await seedAdministratorInOther();
      const other = await signIn(OTHER, "admin@acme.test", "correct horse battery");
      expect((await call("POST", `${repPath}/sessions/revoke`, { auth: other.body["access_token"] as string, body: {} })).status).toBe(404);
    });

    /** docs/ADR-0016: a rep's sessions one by one, and one of them ended without the others. */
    it("lists a rep's live sessions and signs out exactly one of them", async () => {
      const { id, tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const second = await call("POST", "/v1/auth/sign-in", {
        body: { company: TENANT, email: "rep@acme.test", password: "a long and private phrase", device: "Rania's phone" },
      });
      expect(second.status).toBe(200);
      const repPath = `/v1/admin/sign-in/reps/${id}`;
      const listed = await call("GET", `${repPath}/sessions`, { auth: adminToken });
      expect(listed.status).toBe(200);
      const sessions = listed.body["sessions"] as { id: string; method: string; deviceLabel: string | null; current: boolean }[];
      expect(sessions).toHaveLength(2);
      expect(sessions.every((s) => s.method === "password" && !s.current)).toBe(true);
      expect(JSON.stringify(listed.body)).not.toMatch(/token/i);

      const phone = sessions.find((s) => s.id === second.body["session_id"])!;
      expect(phone).toBeDefined();
      const one = await call("POST", `${repPath}/sessions/${phone.id}/revoke`, { auth: adminToken, body: {} });
      expect(one.status).toBe(200);
      expect(one.body).toEqual({ revoked: 1 });
      // The phone's session is over; the other one still works.
      expect((await call("GET", "/v1/me/sign-in", { auth: second.body["access_token"] as string })).status).toBe(401);
      expect((await call("GET", "/v1/me/sign-in", { auth: tokens["access_token"] as string })).status).toBe(200);
      expect(((await call("GET", `${repPath}/sessions`, { auth: adminToken })).body["sessions"] as unknown[])).toHaveLength(1);
      // Again, or an id that is not this rep's: nothing to end.
      expect((await call("POST", `${repPath}/sessions/${phone.id}/revoke`, { auth: adminToken, body: {} })).status).toBe(404);
      const adminSessions = await call("GET", `/v1/admin/sign-in/reps/${adminRep}/sessions`, { auth: adminToken });
      const own = (adminSessions.body["sessions"] as { id: string; current: boolean }[])[0]!;
      expect(own.current).toBe(true);
      expect((await call("POST", `${repPath}/sessions/${own.id}/revoke`, { auth: adminToken, body: {} })).status).toBe(404);
    });

    /** docs/ADR-0016: the activity narrowed, and exported for an auditor. */
    it("filters the sign-in activity and exports it as CSV", async () => {
      const { id } = await onboard("rep@acme.test", "a long and private phrase");
      expect((await signIn(TENANT, "rep@acme.test", "the wrong phrase entirely")).status).toBe(401);
      const failed = await call("GET", `/v1/admin/sign-in/events?rep=${id}&outcome=failed`, { auth: adminToken });
      expect(failed.status).toBe(200);
      const events = failed.body["events"] as { outcome: string }[];
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((e) => e.outcome === "failed")).toBe(true);
      const both = await call("GET", `/v1/admin/sign-in/events?rep=${id}&outcome=failed,signed_in&method=password`, { auth: adminToken });
      expect(new Set((both.body["events"] as { outcome: string }[]).map((e) => e.outcome))).toEqual(new Set(["failed", "signed_in"]));
      const future = await call("GET", `/v1/admin/sign-in/events?from=2999-01-01T00:00:00Z`, { auth: adminToken });
      expect(future.body["events"]).toEqual([]);
      expect((await call("GET", `/v1/admin/sign-in/events?outcome=nope`, { auth: adminToken })).status).toBe(422);
      expect((await call("GET", `/v1/admin/sign-in/events?from=yesterday`, { auth: adminToken })).status).toBe(422);

      const res = await fetch(`${base}/v1/admin/sign-in/events?rep=${id}&format=csv`, { headers: { authorization: `Bearer ${adminToken}` } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/csv");
      expect(res.headers.get("content-disposition")).toContain("sign-in-activity.csv");
      const csv = await res.text();
      const lines = csv.trimEnd().split("\r\n");
      expect(lines[0]).toBe("at,rep_profile_id,display_name,method,outcome,reason,actor_rep_profile_id,actor_display_name");
      expect(lines.length).toBeGreaterThan(2);
      expect(lines.slice(1).every((l) => l.includes(id))).toBe(true);
    });

    it("refuses a policy that names an absent secret, an unsafe redirect, or no way in", async () => {
      const res = await setPolicy({
        allowPassword: false,
        allowSso: true,
        sso: { issuer: "http://idp.example.com", clientId: "c", clientSecretEnv: "CRM_SSO_SECRET_NOPE" },
        appRedirectUris: ["https://app.example/cb", "http://evil.example/cb", "myapp:/cb"],
      });
      expect(res.status).toBe(422);
      // Codes, not sentences: the app says each one in the administrator's language.
      expect(res.body["errors"]).toEqual({
        "appRedirectUris.1": "insecure_http",
        "appRedirectUris.2": "scheme_not_reverse_dns",
        "sso.clientSecretEnv": "not_set",
        "sso.issuer": "insecure_http",
      });
      const noWay = await setPolicy({ allowPassword: false, allowSso: false });
      expect(noWay.status).toBe(422);
      expect(noWay.body["errors"]).toEqual({ allowPassword: "no_primary_method" });
    });

    it("refuses a company code another tenant holds", async () => {
      expect((await setPolicy({})).status).toBe(200);
      await admin.query("UPDATE crm.tenant SET sign_in_code = 'taken-code' WHERE tenant_id = $1", [OTHER]);
      expect((await setPolicy({ companyCode: "taken-code" })).status).toBe(422);
    });

    it("shows the policy back with the callback an administrator registers at their provider", async () => {
      expect((await setPolicy({ appRedirectUris: [APP_REDIRECT] })).status).toBe(200);
      const res = await call("GET", "/v1/admin/sign-in/policy", { auth: adminToken });
      expect(res.body["companyCode"]).toBe("acme");
      expect(res.body["appRedirectUris"]).toEqual([APP_REDIRECT]);
      expect(res.body["ssoCallbackUrl"]).toBe(`${PUBLIC_URL}/v1/auth/sso/callback`);
    });
  });

  describe("passkeys", () => {
    it("registers a passkey after a password sign-in and signs in with it, by company code", async () => {
      await setPolicy({});
      const { tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const auth = tokens["access_token"] as string;
      const options = await call("POST", "/v1/auth/passkeys/options", { auth, body: {} });
      expect(options.status).toBe(200);
      expect(options.body["authenticatorSelection"]).toMatchObject({ residentKey: "required", userVerification: "required" });
      const device = new SoftwareAuthenticator();
      const created = device.create({
        rpId: RP_ID,
        origin: ORIGIN,
        challenge: options.body["challenge"] as string,
        userId: (options.body["user"] as { id: string }).id,
      });
      const reg = await call("POST", "/v1/auth/passkeys", { auth, body: { label: "Work phone", credential: created } });
      expect(reg.status).toBe(201);

      const ask = await call("POST", "/v1/auth/passkey/options", { body: { company: "acme" } });
      expect(ask.status).toBe(200);
      const assertion = device.get({ rpId: RP_ID, origin: ORIGIN, challenge: ask.body["challenge"] as string });
      const signedIn = await call("POST", "/v1/auth/passkey/sign-in", { body: { company: "acme", credential: assertion } });
      expect(signedIn.status).toBe(200);
      const me = await call("GET", "/v1/me/sign-in", { auth: signedIn.body["access_token"] as string });
      expect((me.body["session"] as { method: string }).method).toBe("passkey");
      expect((me.body["passkeys"] as unknown[]).length).toBe(1);

      // A challenge is spent once.
      const replay = await call("POST", "/v1/auth/passkey/sign-in", { body: { company: "acme", credential: assertion } });
      expect(replay.status).toBe(422);

      const id = ((me.body["passkeys"] as { id: string }[])[0]!).id;
      expect((await call("DELETE", `/v1/auth/passkeys/${id}`, { auth })).status).toBe(204);
      const ask2 = await call("POST", "/v1/auth/passkey/options", { body: { company: "acme" } });
      const gone = await call("POST", "/v1/auth/passkey/sign-in", {
        body: { company: "acme", credential: device.get({ rpId: RP_ID, origin: ORIGIN, challenge: ask2.body["challenge"] as string }) },
      });
      expect(gone.status).toBe(401);
    });

    it("refuses an assertion from another origin", async () => {
      await setPolicy({});
      const { tokens } = await onboard("rep@acme.test", "a long and private phrase");
      const auth = tokens["access_token"] as string;
      const options = await call("POST", "/v1/auth/passkeys/options", { auth, body: {} });
      const device = new SoftwareAuthenticator();
      const created = device.create({ rpId: RP_ID, origin: "https://evil.test", challenge: options.body["challenge"] as string, userId: (options.body["user"] as { id: string }).id });
      const reg = await call("POST", "/v1/auth/passkeys", { auth, body: { label: "Phone", credential: created } });
      expect(reg.status).toBe(401);
    });
  });

  describe("password reset by email, behind the flag", () => {
    it("is 404 while the flag is off", async () => {
      const res = await call("POST", "/v1/auth/password/forgot", { body: { company: "acme", email: "rep@acme.test" } });
      expect(res.status).toBe(404);
    });

    it("sends the link to the administrator-set address, never the typed one, and answers the same either way", async () => {
      const sent: { to: string; link: string }[] = [];
      const withReset = signInDepsFromEnv(pool, { ...ENV, CRM_PASSWORD_RESET_EMAIL: "on" }, {
        scrypt: { n: 1024, r: 8, p: 1 },
        resetMailer: { sendResetLink: async (m) => void sent.push({ to: m.to, link: m.link }) },
      })!;
      const second = await startApi({ pool, signIn: withReset });
      try {
        const { id } = await onboard("rep@acme.test", "a long and private phrase");
        await setPolicy({});
        await withTenantContext(admin, TENANT, (tx) =>
          withAttributionForTest(tx, adminRep, () =>
            tx.query("INSERT INTO crm.rep_notify_address (tenant_id, rep_profile_id, address) VALUES ($1, $2, 'rania.private@mail.test')", [TENANT, id]),
          ),
        );
        const url = `http://127.0.0.1:${second.port}/v1/auth/password/forgot`;
        const post = (body: unknown): Promise<Response> =>
          fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const known = await post({ company: "acme", email: "rep@acme.test" });
        const unknown = await post({ company: "acme", email: "nobody@acme.test" });
        expect(known.status).toBe(202);
        expect(unknown.status).toBe(202);
        expect(await known.text()).toBe(await unknown.text());
        await new Promise((r) => setTimeout(r, 50));
        expect(sent).toHaveLength(1);
        expect(sent[0]!.to).toBe("rania.private@mail.test");
        const ticket = new URL(sent[0]!.link.replace("#/reset?", "?")).searchParams.get("ticket")!;
        const done = await call("POST", "/v1/auth/password/setup", { body: { ticket, newPassword: "the reset phrase here" } });
        expect(done.status).toBe(200);
        expect((await signIn("acme", "rep@acme.test", "the reset phrase here")).status).toBe(200);

        // docs/ADR-0016: an address gets at most one link a minute and three an hour. The route
        // answers 202 all the same, and the activity log says what was held back.
        const before = sent.length;
        expect((await post({ company: "acme", email: "rep@acme.test" })).status).toBe(202);
        await new Promise((r) => setTimeout(r, 50));
        expect(sent).toHaveLength(before);
        const held = await call("GET", `/v1/admin/sign-in/events?rep=${id}&outcome=refused`, { auth: adminToken });
        expect((held.body["events"] as { reason: string }[]).map((e) => e.reason)).toContain("reset_rate_limited");
      } finally {
        await second.close();
      }
    });
  });

  describe("per-company single sign-on", () => {
    async function configureSso(): Promise<void> {
      const res = await setPolicy({
        allowSso: true,
        sso: { issuer: idp.issuer, clientId: "crm-client", clientSecretEnv: "CRM_SSO_SECRET_ACME", displayName: "Acme" },
        appRedirectUris: [APP_REDIRECT],
      });
      expect(res.status).toBe(200);
    }

    function pkce(): { verifier: string; challenge: string } {
      const verifier = randomBytes(32).toString("base64url");
      return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
    }

    async function startSso(challenge: string, redirect = APP_REDIRECT): Promise<Res> {
      const q = new URLSearchParams({ company: "acme", redirect_uri: redirect, state: "app-state-123", code_challenge: challenge, code_challenge_method: "S256" });
      return call("GET", `/v1/auth/sso/start?${q.toString()}`);
    }

    it("refuses a redirect URI the company did not register, before redirecting anywhere", async () => {
      await configureSso();
      const res = await startSso(pkce().challenge, "com.attacker.app:/cb");
      expect(res.status).toBe(422);
      expect(res.headers.get("location")).toBeNull();
    });

    it("links a first sign-in by verified email inside the administrator's window, then only by subject", async () => {
      await configureSso();
      const { id } = await createRep("rep@acme.test");
      // Outside a window, a matching verified email links nothing.
      idp.next = { sub: "entra-oid-1", email: "rep@acme.test", email_verified: true };
      const first = pkce();
      const go = await startSso(first.challenge);
      expect(go.status).toBe(302);
      const approved = approveAtIdp(go.headers.get("location")!);
      const refused = await call("GET", `/v1/auth/sso/callback?code=${approved.code}&state=${encodeURIComponent(approved.state)}`);
      expect(refused.status).toBe(302);
      expect(new URL(refused.headers.get("location")!).searchParams.get("error")).toBe("access_denied");

      // The administrator opens the window; now the same sign-in links and lands in the app.
      expect((await call("POST", `/v1/admin/sign-in/reps/${id}/sso-link`, { auth: adminToken, body: { hours: 2 } })).status).toBe(200);
      const second = pkce();
      const go2 = await startSso(second.challenge);
      const approved2 = approveAtIdp(go2.headers.get("location")!);
      const back = await call("GET", `/v1/auth/sso/callback?code=${approved2.code}&state=${encodeURIComponent(approved2.state)}`);
      expect(back.status).toBe(302);
      const location = new URL(back.headers.get("location")!);
      expect(`${location.protocol}${location.pathname}`).toBe(APP_REDIRECT);
      expect(location.searchParams.get("state")).toBe("app-state-123");
      expect(location.searchParams.get("iss")).toBe(PUBLIC_URL);
      const code = location.searchParams.get("code")!;
      // The client secret travelled to the IdP; nothing of it is in the app's redirect.
      expect(idp.exchanges.at(-1)!.authorization).toMatch(/^Basic /);
      expect(back.headers.get("location")).not.toContain("the-client-secret");

      // Wrong verifier: refused, and the code is then spent.
      const wrong = await call("POST", "/v1/auth/token", {
        body: { grant_type: "authorization_code", code, code_verifier: pkce().verifier, redirect_uri: APP_REDIRECT },
      });
      expect(wrong.status).toBe(401);

      // A fresh round trip, now linked by subject — the email no longer matters.
      idp.next = { sub: "entra-oid-1", email: "someone-else@acme.test", email_verified: false };
      const third = pkce();
      const go3 = await startSso(third.challenge);
      const approved3 = approveAtIdp(go3.headers.get("location")!);
      const back3 = await call("GET", `/v1/auth/sso/callback?code=${approved3.code}&state=${encodeURIComponent(approved3.state)}`);
      const code3 = new URL(back3.headers.get("location")!).searchParams.get("code")!;
      const tokens = await call("POST", "/v1/auth/token", {
        body: { grant_type: "authorization_code", code: code3, code_verifier: third.verifier, redirect_uri: APP_REDIRECT },
      });
      expect(tokens.status).toBe(200);
      const me = await call("GET", "/v1/me/sign-in", { auth: tokens.body["access_token"] as string });
      expect((me.body["session"] as { method: string }).method).toBe("sso");
      expect(me.body["ssoLinked"]).toBe(true);

      // A replayed state is refused as a page, not a redirect.
      const replay = await call("GET", `/v1/auth/sso/callback?code=${approved3.code}&state=${encodeURIComponent(approved3.state)}`);
      expect(replay.status).toBe(401);
    });

    it("never links a different subject by email once a rep has an account at that provider", async () => {
      await configureSso();
      const { id } = await createRep("rep@acme.test");
      await call("POST", `/v1/admin/sign-in/reps/${id}/sso-link`, { auth: adminToken, body: { subject: "entra-oid-1" } });
      await call("POST", `/v1/admin/sign-in/reps/${id}/sso-link`, { auth: adminToken, body: { hours: 2 } });
      idp.next = { sub: "entra-oid-IMPOSTOR", email: "rep@acme.test", email_verified: true };
      const go = await startSso(pkce().challenge);
      const approved = approveAtIdp(go.headers.get("location")!);
      const back = await call("GET", `/v1/auth/sso/callback?code=${approved.code}&state=${encodeURIComponent(approved.state)}`);
      expect(new URL(back.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    });
  });
});
