import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";
import { appPool, registerFixtureTenant, TENANT_CONTENT as TENANT, TENANT_CONTENT_OTHER as OTHER } from "@crm/db/testing";

import { startApi, type RunningApi } from "./server.js";
import type { JwksKey } from "./jwt.js";

/**
 * The content library (0140-0143, docs/ADR-0014) through the real API, as `crm_app`, against a
 * real Postgres: marketing uploads in chunks, compliance approves (never their own), the rep's
 * library serves only approved and in-date material, a new version supersedes the old, a
 * withdrawal leaves the library, and a presentation records what was shown at a visit with the
 * standing the material had at that moment.
 */
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS: readonly JwksKey[] = [{ kid: "k1", alg: "RS256", key: rsa.publicKey }];
const ISSUER = "https://idp.test/";
const AUDIENCE = "crm-pharma";

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(sub: string): string {
  const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, sub });
  const sig = createSign("RSA-SHA256").update(Buffer.from(`${header}.${payload}`)).sign(rsa.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

const CHUNK = 524288;
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
/** A "PDF" a little over one chunk, so the upload is two requests. Bytes, not a document. */
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(CHUNK + 100, 7)]);
const PAGE = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const TABLES = [
  "content_presentation_slide", "content_presentation", "content_chunk", "content_file", "content_review_event",
  "content_version_area", "content_version_product", "content_version", "content_item",
];

describe("the content library, through the API", () => {
  let p: Pool;
  let fx: PoolClient;
  let api: RunningApi;
  let baseUrl = "";
  const ids = { author: "", reviewer: "", rep: "", manager: "", other: "", visit: "", otherVisit: "", cancelled: "" };

  const call = async (method: string, path: string, opts: { body?: unknown; sub: string; tenant?: string }): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token(opts.sub)}`, "x-tenant-id": opts.tenant ?? TENANT };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text) };
  };
  const AUTHOR = "idp|content-author";
  const REVIEWER = "idp|content-reviewer";
  const REP = "idp|content-rep";
  const MANAGER = "idp|content-manager";
  const OTHER_REP = "idp|content-other";

  const cleanup = async (): Promise<void> => {
    for (const t of [TENANT, OTHER]) {
      await withTenantContext(fx, t, async (tx) => {
        for (const table of [...TABLES, "rep_role", "visit", "call_plan"]) await tx.query(`ALTER TABLE crm.${table} DISABLE TRIGGER USER`);
        for (const table of [...TABLES, "visit_product", "visit", "call_plan_product", "call_plan", "cycle", "rep_role",
          "account_assignment", "territory_assignment", "product_snapshot"]) {
          await tx.query(`DELETE FROM crm.${table} WHERE tenant_id = $1`, [t]);
        }
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1 AND parent_id IS NOT NULL", [t]);
        await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [t]);
        for (const table of [...TABLES, "rep_role", "visit", "call_plan"]) await tx.query(`ALTER TABLE crm.${table} ENABLE TRIGGER USER`);
      });
    }
  };

  const upload = async (versionId: string, file: Buffer, meta: { role: string; contentType: string; position?: number }): Promise<string> => {
    const declared = await call("POST", `/v1/content/versions/${versionId}/files`, {
      sub: AUTHOR,
      body: { ...meta, byteSize: file.length, sha256: sha(file) },
    });
    expect(declared.status, JSON.stringify(declared.body)).toBe(201);
    const fileId = declared.body.id as string;
    for (let n = 0; n * CHUNK < file.length; n += 1) {
      const put = await call("PUT", `/v1/content/files/${fileId}/chunks/${n}`, {
        sub: AUTHOR,
        body: { base64: file.subarray(n * CHUNK, (n + 1) * CHUNK).toString("base64") },
      });
      expect(put.status, JSON.stringify(put.body)).toBe(201);
    }
    const done = await call("POST", `/v1/content/files/${fileId}/complete`, { sub: AUTHOR, body: {} });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.complete).toBe(true);
    return fileId;
  };

  beforeAll(async () => {
    p = appPool();
    fx = await p.connect();
    await registerFixtureTenant(fx, TENANT, "api — content library");
    await registerFixtureTenant(fx, OTHER, "api — content library, other");
    api = await startApi({ pool: p, auth: { issuer: ISSUER, audience: AUDIENCE, jwks: KEYS } });
    baseUrl = `http://127.0.0.1:${api.port}`;
    await cleanup();
    await withTenantContext(fx, TENANT, async (tx) => {
      const rep = async (sub: string, num: string, name: string): Promise<string> =>
        (
          await tx.query<{ id: string }>(
            `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
             VALUES ($1, $2, $3, $4, 'active')
             ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
            [TENANT, sub, num, name],
          )
        ).rows[0]!.id;
      ids.author = await rep(AUTHOR, "CNT-A1", "Content Author");
      ids.reviewer = await rep(REVIEWER, "CNT-R1", "Content Reviewer");
      ids.rep = await rep(REP, "CNT-P1", "Content Rep");
      ids.manager = await rep(MANAGER, "CNT-M1", "Content Manager");
      ids.other = await rep(OTHER_REP, "CNT-O1", "Content Other");
      // The author holds BOTH marketing and compliance, so four eyes is proved by the CHECK and
      // not by the role check that would answer first otherwise.
      await tx.query(
        `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
         VALUES ($1,$2,'marketing',$3,CURRENT_DATE), ($1,$2,'compliance',$3,CURRENT_DATE), ($1,$3,'compliance',$2,CURRENT_DATE)`,
        [TENANT, ids.author, ids.reviewer],
      );
      const region = (await tx.query<{ id: string }>("INSERT INTO crm.territory (tenant_id, code, name) VALUES ($1,'CNT-REG','Region') RETURNING id", [TENANT])).rows[0]!.id;
      const patch = (await tx.query<{ id: string }>("INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1,'CNT-P1','North patch',$2) RETURNING id", [TENANT, region])).rows[0]!.id;
      const patch2 = (await tx.query<{ id: string }>("INSERT INTO crm.territory (tenant_id, code, name, parent_id) VALUES ($1,'CNT-P2','South patch',$2) RETURNING id", [TENANT, region])).rows[0]!.id;
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1,$2,$3,'manager','2026-01-01'), ($1,$4,$5,'primary','2026-01-01'), ($1,$6,$7,'primary','2026-01-01')`,
        [TENANT, region, ids.manager, patch, ids.rep, patch2, ids.other],
      );
      await tx.query(
        `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
         VALUES ($1,'acct-cnt-1',$2,'2026-01-01'), ($1,'acct-cnt-2',$3,'2026-01-01')`,
        [TENANT, patch, patch2],
      );
      await tx.query(
        `INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name)
         VALUES ($1,'item_cardio','CRD-1','Cardiomax 5mg'), ($1,'item_derma','DRM-1','Dermasoft')`,
        [TENANT],
      );
      const cyc = (await tx.query<{ id: string }>(
        `INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on, status) VALUES ($1,'CNT-C','Cycle',CURRENT_DATE - 10, CURRENT_DATE + 80,'active') RETURNING id`,
        [TENANT],
      )).rows[0]!.id;
      const plan = (await tx.query<{ id: string }>("INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id) VALUES ($1,$2,$3) RETURNING id", [TENANT, cyc, ids.rep])).rows[0]!.id;
      await tx.query("INSERT INTO crm.call_plan_product (tenant_id, call_plan_id, erp_item_id, position) VALUES ($1,$2,'item_cardio',1)", [TENANT, plan]);
      ids.visit = randomUUID();
      ids.otherVisit = randomUUID();
      ids.cancelled = randomUUID();
      await tx.query(
        `INSERT INTO crm.visit (id, tenant_id, rep_profile_id, erp_account_id, status, occurred_at)
         VALUES ($1,$2,$3,'acct-cnt-1','in_progress', now()), ($4,$2,$5,'acct-cnt-2','in_progress', now()),
                ($6,$2,$3,'acct-cnt-1','cancelled', NULL)`,
        [ids.visit, TENANT, ids.rep, ids.otherVisit, ids.other, ids.cancelled],
      );
    });
  });

  afterAll(async () => {
    await cleanup();
    fx?.release();
    await api?.close();
    await p?.end();
  });

  let itemId = "";
  let v1 = "";
  let v2 = "";
  let pdfFile = "";
  let pageFile = "";

  it("lets marketing create an item, and nobody else", async () => {
    const body = {
      code: "CARD-LEAF-014",
      kind: "pdf",
      language: "en",
      title: "Cardiomax: dosing at a glance",
      validFrom: "2026-01-01",
      validUntil: "2099-12-31",
      audience: ["cardiology", "gp"],
      products: ["item_cardio"],
    };
    expect((await call("POST", "/v1/content/items", { sub: REP, body })).status).toBe(403);
    expect((await call("POST", "/v1/content/items", { sub: REVIEWER, body })).status).toBe(403);
    const made = await call("POST", "/v1/content/items", { sub: AUTHOR, body });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    itemId = made.body.id;
    v1 = made.body.versions[0].id;
    expect(made.body.versions[0]).toMatchObject({ versionNo: 1, status: "draft", state: "draft", audience: ["cardiology", "gp"] });
    expect(made.body.versions[0].unready).toContain("PDF");
    expect((await call("POST", "/v1/content/items", { sub: AUTHOR, body })).status).toBe(409);
  });

  it("uploads in chunks, refuses a wrong length and a wrong hash, and completes only when the bytes hash right", async () => {
    const declared = await call("POST", `/v1/content/versions/${v1}/files`, {
      sub: AUTHOR,
      body: { role: "document", contentType: "application/pdf", byteSize: PDF.length, sha256: sha(Buffer.from("not it")) },
    });
    expect(declared.status).toBe(201);
    expect(declared.body.chunkCount).toBe(2);
    const short = await call("PUT", `/v1/content/files/${declared.body.id}/chunks/0`, { sub: AUTHOR, body: { base64: Buffer.alloc(10).toString("base64") } });
    expect(short.status).toBe(409);
    expect(short.body.detail).toContain("524288 bytes");
    await call("PUT", `/v1/content/files/${declared.body.id}/chunks/0`, { sub: AUTHOR, body: { base64: PDF.subarray(0, CHUNK).toString("base64") } });
    const incomplete = await call("POST", `/v1/content/files/${declared.body.id}/complete`, { sub: AUTHOR, body: {} });
    expect(incomplete.status).toBe(409);
    expect(incomplete.body.detail).toContain("1 of 2 chunks");
    await call("PUT", `/v1/content/files/${declared.body.id}/chunks/1`, { sub: AUTHOR, body: { base64: PDF.subarray(CHUNK).toString("base64") } });
    const mismatch = await call("POST", `/v1/content/files/${declared.body.id}/complete`, { sub: AUTHOR, body: {} });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.detail).toContain("SHA-256");
    expect((await call("DELETE", `/v1/content/files/${declared.body.id}`, { sub: AUTHOR })).status).toBe(204);

    pdfFile = await upload(v1, PDF, { role: "document", contentType: "application/pdf" });
    // A retried chunk of the same bytes is accepted as the same chunk; but the file is complete now.
    const again = await call("PUT", `/v1/content/files/${pdfFile}/chunks/0`, { sub: AUTHOR, body: { base64: PDF.subarray(0, CHUNK).toString("base64") } });
    expect(again.status).toBe(200);
    expect(again.body.stored).toBe(false);
  });

  it("refuses an oversized declaration before a byte is sent", async () => {
    const big = await call("POST", `/v1/content/versions/${v1}/files`, {
      sub: AUTHOR,
      body: { role: "page", contentType: "image/png", byteSize: 6 * 1024 * 1024, sha256: sha(PAGE) },
    });
    expect(big.status).toBe(422);
  });

  it("keeps an unapproved draft out of the library and its bytes from a rep", async () => {
    const lib = await call("GET", "/v1/content/library", { sub: REP });
    expect(lib.status).toBe(200);
    expect(lib.body.data).toEqual([]);
    expect((await call("GET", `/v1/content/files/${pdfFile}/chunks/0`, { sub: REP })).status).toBe(404);
    // A reviewer reads a draft's bytes: that is what reviewing is.
    expect((await call("GET", `/v1/content/files/${pdfFile}/chunks/0`, { sub: REVIEWER })).status).toBe(200);
  });

  it("refuses self-approval, and approves by somebody else", async () => {
    expect((await call("POST", `/v1/content/versions/${v1}/approve`, { sub: REVIEWER, body: {} })).status).toBe(409);
    const submitted = await call("POST", `/v1/content/versions/${v1}/submit`, { sub: AUTHOR, body: {} });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    expect(submitted.body.versions[0].status).toBe("in_review");
    const queue = await call("GET", "/v1/content/review-queue", { sub: AUTHOR });
    expect(queue.body.data.map((q: any) => [q.id, q.mayDecide])).toEqual([[v1, false]]);
    expect((await call("GET", "/v1/content/review-queue", { sub: REP })).status).toBe(403);

    const self = await call("POST", `/v1/content/versions/${v1}/approve`, { sub: AUTHOR, body: {} });
    expect(self.status).toBe(403);
    expect(self.body.detail).toContain("somebody other than");
    const ok = await call("POST", `/v1/content/versions/${v1}/approve`, { sub: REVIEWER, body: { note: "claims checked against the SmPC" } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.versions[0]).toMatchObject({ status: "approved", decidedByName: "Content Reviewer" });
    expect(ok.body.superseded).toBeNull();
    const detail = await call("GET", `/v1/content/items/${itemId}`, { sub: REVIEWER });
    expect(detail.body.events[v1].map((e: any) => e.event)).toEqual(["submitted", "approved"]);
  });

  it("freezes an approved version", async () => {
    const edit = await call("PATCH", `/v1/content/versions/${v1}`, { sub: AUTHOR, body: { title: "Something else" } });
    expect(edit.status).toBe(409);
    expect(edit.body.detail).toContain("only a draft can be edited");
  });

  it("serves approved material to the rep, marked relevant from their call plan", async () => {
    const lib = await call("GET", "/v1/content/library", { sub: REP });
    expect(lib.body.relevanceBasis).toBe("call_plans");
    expect(lib.body.data).toHaveLength(1);
    expect(lib.body.data[0]).toMatchObject({ versionId: v1, code: "CARD-LEAF-014", relevant: true, totalBytes: PDF.length });
    const chunks = [0, 1].map(async (n) => (await call("GET", `/v1/content/files/${pdfFile}/chunks/${n}`, { sub: REP })).body.base64 as string);
    const bytes = Buffer.concat((await Promise.all(chunks)).map((c) => Buffer.from(c, "base64")));
    expect(sha(bytes)).toBe(sha(PDF));
    // The other tenant sees nothing of it.
    expect((await call("GET", "/v1/content/library", { sub: REP, tenant: OTHER })).status).toBeGreaterThanOrEqual(400);
  });

  it("returns a version to draft with a reason, and a new version supersedes the old on approval", async () => {
    const made = await call("POST", `/v1/content/items/${itemId}/versions`, { sub: AUTHOR, body: { changeSummary: "new dosing table" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    v2 = made.body.versions[0].id;
    expect(made.body.versions[0]).toMatchObject({ versionNo: 2, status: "draft", title: "Cardiomax: dosing at a glance" });
    expect((await call("POST", `/v1/content/items/${itemId}/versions`, { sub: AUTHOR, body: {} })).status).toBe(409);
    await upload(v2, PDF, { role: "document", contentType: "application/pdf" });
    pageFile = await upload(v2, PAGE, { role: "page", contentType: "image/png", position: 1 });
    await call("PATCH", `/v1/content/versions/${v2}`, { sub: AUTHOR, body: { title: "Cardiomax: dosing, revised", areaIds: [] } });
    await call("POST", `/v1/content/versions/${v2}/submit`, { sub: AUTHOR, body: {} });
    const back = await call("POST", `/v1/content/versions/${v2}/return`, { sub: REVIEWER, body: { reason: "the dosing table cites the wrong study" } });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.versions[0]).toMatchObject({ status: "draft", reviewNote: "the dosing table cites the wrong study" });
    await call("POST", `/v1/content/versions/${v2}/submit`, { sub: AUTHOR, body: {} });
    const ok = await call("POST", `/v1/content/versions/${v2}/approve`, { sub: REVIEWER, body: {} });
    expect(ok.status).toBe(200);
    expect(ok.body.superseded).toBe(v1);
    expect(ok.body.versions.map((v: any) => v.status)).toEqual(["approved", "superseded"]);
    const lib = await call("GET", "/v1/content/library", { sub: REP });
    expect(lib.body.data.map((e: any) => [e.versionId, e.title])).toEqual([[v2, "Cardiomax: dosing, revised"]]);
    expect((await call("GET", `/v1/content/files/${pdfFile}/chunks/0`, { sub: REP })).status).toBe(404);
  });

  let presentationId = "";
  const presentation = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: presentationId,
    visitId: ids.visit,
    // Started after v2's approval: standing is judged at the start, on the device's clock.
    startedAt: new Date().toISOString(),
    endedAt: new Date(Date.now() + 60_000).toISOString(),
    slides: [
      { versionId: v2, page: 1, shownMs: 42_000 },
      { versionId: v2, page: null, shownMs: 8_000 },
    ],
    ...overrides,
  });

  it("records what was shown at the rep's own visit, replays the same body and refuses a rewrite", async () => {
    presentationId = randomUUID();
    const body = presentation();
    const made = await call("POST", "/v1/content/presentations", { sub: REP, body });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({ visitId: ids.visit, totalMs: 50_000, flagged: false });
    expect(made.body.slides.map((s: any) => [s.page, s.standing])).toEqual([[1, "approved"], [null, "approved"]]);
    expect((await call("POST", "/v1/content/presentations", { sub: REP, body })).status).toBe(200);
    const rewrite = await call("POST", "/v1/content/presentations", { sub: REP, body: { ...body, slides: [{ versionId: v2, page: 1, shownMs: 1 }] } });
    expect(rewrite.status).toBe(409);
    expect((await call("POST", "/v1/content/presentations", { sub: REP, body: presentation({ id: randomUUID(), slides: [{ versionId: v2, page: 7, shownMs: 1 }] }) })).status).toBe(409);
    expect((await call("POST", "/v1/content/presentations", { sub: REP, body: presentation({ id: randomUUID(), visitId: ids.otherVisit }) })).status).toBe(404);
    expect((await call("POST", "/v1/content/presentations", { sub: REP, body: presentation({ id: randomUUID(), visitId: ids.cancelled }) })).status).toBe(409);
  });

  it("shows the materials on the visit to the rep and their manager, and not to a peer", async () => {
    const own = await call("GET", `/v1/visits/${ids.visit}/presentations`, { sub: REP });
    expect(own.status).toBe(200);
    expect(own.body.data).toHaveLength(1);
    expect(own.body.data[0].slides[0]).toMatchObject({ code: "CARD-LEAF-014", versionNo: 2 });
    expect((await call("GET", `/v1/visits/${ids.visit}/presentations`, { sub: MANAGER })).status).toBe(200);
    expect((await call("GET", `/v1/visits/${ids.visit}/presentations`, { sub: OTHER_REP })).status).toBe(404);
  });

  it("withdraws approved material, empties the library, and flags a later offline presentation of it", async () => {
    expect((await call("POST", `/v1/content/versions/${v2}/withdraw`, { sub: REP, body: { reason: "a claim no longer supported" } })).status).toBe(403);
    const out = await call("POST", `/v1/content/versions/${v2}/withdraw`, { sub: AUTHOR, body: { reason: "a claim no longer supported" } });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.versions[0].status).toBe("withdrawn");
    expect((await call("GET", "/v1/content/library", { sub: REP })).body.data).toEqual([]);
    // The tablet had not synced: it presented the withdrawn version after the withdrawal.
    const late = await call("POST", "/v1/content/presentations", { sub: REP, body: presentation({ id: randomUUID(), startedAt: new Date().toISOString(), endedAt: new Date(Date.now() + 1000).toISOString() }) });
    expect(late.status, JSON.stringify(late.body)).toBe(201);
    expect(late.body.flagged).toBe(true);
    expect(late.body.slides[0].standing).toBe("withdrawn");
  });

  it("reports usage by item, page, product and territory, to the scope the caller may see", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const own = await call("GET", `/v1/reports/content-usage?from=${today}&to=${today}`, { sub: REP });
    expect(own.status).toBe(200);
    expect(own.body.totals).toMatchObject({ presentations: 2, visits: 1, reps: 1, flagged: 1 });
    expect(own.body.byItem[0]).toMatchObject({ code: "CARD-LEAF-014", presentations: 2, shownMs: 100_000 });
    expect(own.body.byPage).toEqual([{ code: "CARD-LEAF-014", versionNo: 2, page: 1, views: 2, shownMs: 84_000 }]);
    expect(own.body.byProduct[0]).toMatchObject({ erpItemId: "item_cardio", name: "Cardiomax 5mg", presentations: 2 });
    expect(own.body.byTerritory[0]).toMatchObject({ code: "CNT-P1", presentations: 2 });
    expect((await call("GET", `/v1/reports/content-usage?from=${today}&to=${today}&scope=team`, { sub: MANAGER })).body.totals.presentations).toBe(2);
    expect((await call("GET", `/v1/reports/content-usage?from=${today}&to=${today}`, { sub: OTHER_REP })).body.totals.presentations).toBe(0);
    expect((await call("GET", `/v1/reports/content-usage?from=${today}&to=${today}&scope=all`, { sub: REP })).status).toBe(403);
    expect((await call("GET", `/v1/reports/content-usage?from=${today}&to=${today}&scope=all`, { sub: REVIEWER })).body.totals.presentations).toBe(2);
  });

  it("will not approve material whose own dates have passed, and the database keeps the record immutable", async () => {
    const made = await call("POST", "/v1/content/items", {
      sub: AUTHOR,
      body: { code: "OLD-1", kind: "image", language: "ar", title: "نشرة قديمة", validFrom: "2020-01-01", validUntil: "2020-12-31", areaIds: [] , products: ["item_derma"] },
    });
    const vid = made.body.versions[0].id as string;
    await upload(vid, PAGE, { role: "page", contentType: "image/png" });
    await call("POST", `/v1/content/versions/${vid}/submit`, { sub: AUTHOR, body: {} });
    const late = await call("POST", `/v1/content/versions/${vid}/approve`, { sub: REVIEWER, body: {} });
    expect(late.status).toBe(409);
    expect(late.body.detail).toContain("has passed");
    await withTenantContext(fx, TENANT, async (tx) => {
      const del = await tx.query("DELETE FROM crm.content_version WHERE id = $1", [v1]).then(() => null, (e: Error) => e.message);
      expect(del).toContain("content-version-immutable");
    });
  });
});
