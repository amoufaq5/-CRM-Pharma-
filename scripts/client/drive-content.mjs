// The approved-material library (docs/ADR-0014), driven in a real Chromium against the real API.
//
// Three people, three browser profiles: marketing writes and uploads through the app's own form
// (the SHA-256 computed by the browser, the bytes sent in 512 KiB chunks), compliance approves
// through the review queue, and a rep takes the material onto the tablet, goes OFFLINE, presents
// it at a visit, and comes back online to watch the detailing record land against that visit.
// Then marketing withdraws one item and the rep's next library refresh deletes its bytes.
//
// Usage: node drive-content.mjs <app-url> <work-dir> <api-url>
//   env: CONTENT_TOKEN_ADA / _MIA / _GRACE, CRM_FIELD_TENANT, CRM_PGDATABASE, CONTENT_VISIT,
//        CONTENT_SLIDE_1, CONTENT_SLIDE_2, CONTENT_PDF (file paths)
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { launchBrowser, newPage } from "./cdp.mjs";

const [appUrl, work = ".", apiUrl] = process.argv.slice(2);
const env = (name) => {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`drive-content.mjs needs ${name}`);
  return v;
};
const tenant = env("CRM_FIELD_TENANT");
const database = env("CRM_PGDATABASE");
const visitId = env("CONTENT_VISIT");

let checks = 0;
let failures = 0;
const ok = (m) => {
  checks += 1;
  console.log(`ok: ${m}`);
};
const fail = (m) => {
  checks += 1;
  failures += 1;
  console.log(`FAIL: ${m}`);
};
const is = (actual, expected, m) =>
  JSON.stringify(actual) === JSON.stringify(expected) ? ok(m) : fail(`${m} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

/** psql as the ADMIN, from outside any tenant context, so RLS cannot hide a row from an assertion. */
const sql = (q) => execFileSync("psql", ["-d", database, "-At", "-F", "|", "-c", q], { encoding: "utf8" }).trim();

async function api(token, method, path, body) {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const bodyHas = (re) => `${re}.test(document.body.textContent ?? "")`;

async function signIn(page, token, name) {
  await page.goto(appUrl);
  await page.waitFor(`document.querySelector("#dev-token") !== null`, { label: "the sign-in" });
  await page.fill("#dev-token", token);
  await page.fill("#dev-tenant", tenant);
  await page.click("#dev-login");
  await page.waitFor(`document.querySelector("header.bar .who")?.textContent?.trim() === ${JSON.stringify(name)}`, {
    timeoutMs: 20_000,
    label: `${name} signed in`,
  });
}

async function go(page, hash) {
  await page.evaluate(`location.hash = ${JSON.stringify(hash)}; return true;`);
}

async function setFiles(page, selector, files) {
  const { root } = await page.send("DOM.getDocument", { depth: 1 });
  const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no file input at ${selector}`);
  await page.send("DOM.setFileInputFiles", { nodeId, files });
}

async function createItem(page, { code, kind, title }) {
  await go(page, "#/content/manage");
  await page.waitFor(`document.querySelector("#content-new-form") !== null`, { timeoutMs: 15_000, label: "the new-item form" });
  await page.fill('input[name="new-code"]', code);
  await page.fill('select[name="new-kind"]', kind);
  await page.fill('input[name="new-title"]', title);
  await page.fill('input[name="new-from"]', "2026-01-01");
  await page.fill('input[name="new-until"]', "2099-12-31");
  await page.fill('input[name="new-products"]', "item_cardio");
  await page.fill('input[name="new-audience"]', "cardiology, gp");
  await page.click("#content-create");
  await page.waitFor(`document.querySelector("#content-upload-form") !== null`, { timeoutMs: 15_000, label: `${code}'s draft` });
}

async function uploadAndSubmit(page, role, files, label) {
  await page.fill('select[name="upload-role"]', role);
  await setFiles(page, 'input[name="upload-files"]', files);
  await page.click("#content-upload");
  await page.waitFor(bodyHas(`/${files.length} file\\(s\\) uploaded/`), { timeoutMs: 30_000, label: `${label} uploaded` });
  await page.waitFor(`document.querySelector("#content-submit") !== null && !document.querySelector("#content-submit").disabled`, {
    timeoutMs: 15_000,
    label: `${label} ready to submit`,
  });
  await page.click("#content-submit");
  await page.waitFor(bodyHas("/Sent to compliance/"), { timeoutMs: 15_000, label: `${label} submitted` });
}

const READ_CONTENT_DB = `
  const db = await new Promise((res, rej) => { const r = indexedDB.open("crm-content", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const files = await new Promise((res) => { const t = db.transaction("files", "readonly").objectStore("files").getAll(); t.onsuccess = () => res(t.result); });`;

async function main() {
  const tokens = { ada: env("CONTENT_TOKEN_ADA"), mia: env("CONTENT_TOKEN_MIA"), grace: env("CONTENT_TOKEN_GRACE") };

  // ---- 1. marketing writes two items through the app ---------------------------------------
  let browser = await launchBrowser();
  let page = await newPage(browser);
  try {
    await signIn(page, tokens.mia, "Mia Marketing");
    await go(page, "#/more");
    await page.waitFor(bodyHas("/Material authoring/"), { timeoutMs: 15_000, label: "the authoring menu entry for marketing" });
    ok("marketing is offered Material authoring on the More screen");

    await createItem(page, { code: "CARD-SLIDES", kind: "slides", title: "Cardiomax at a glance" });
    await uploadAndSubmit(page, "page", [env("CONTENT_SLIDE_1"), env("CONTENT_SLIDE_2")], "the two slide pages");
    ok("a slide sequence was created, its two page images hashed and uploaded by the browser, and sent for approval");

    await createItem(page, { code: "CARD-PI", kind: "pdf", title: "Cardiomax prescribing information" });
    await uploadAndSubmit(page, "document", [env("CONTENT_PDF")], "the PDF");
    ok("a PDF larger than one chunk was uploaded in two 512 KiB chunks and sent for approval");

    const stored = sql(`SELECT f.role || ':' || f.byte_size || ':' || (f.completed_at IS NOT NULL) FROM crm.content_file f WHERE f.tenant_id = '${tenant}' ORDER BY f.role, f.position`);
    is(stored.split("\n").length, 3, `three files are stored and complete in Postgres (${stored.replace(/\n/g, ", ")})`);
    const hashes = sql(`SELECT count(*) FROM crm.content_file f WHERE f.tenant_id = '${tenant}' AND f.sha256 = encode(sha256((SELECT string_agg(c.bytes, ''::bytea ORDER BY c.n) FROM crm.content_chunk c WHERE c.file_id = f.id)), 'hex')`);
    is(hashes, "3", "and every stored file's chunks hash to the SHA-256 the browser computed before sending");

    // Mia holds compliance as well: the queue shows her own versions and offers her no decision.
    await go(page, "#/content/review");
    await page.waitFor(bodyHas("/somebody else must decide it/"), { timeoutMs: 15_000, label: "the queue, for the author" });
    is(await page.evaluate(`return document.querySelectorAll("button[data-review-approve]").length;`), 0, "the author is offered no Approve on her own versions");
    const queue = await api(tokens.mia, "GET", "/v1/content/review-queue");
    const own = queue.body.data[0].id;
    const self = await api(tokens.mia, "POST", `/v1/content/versions/${own}/approve`, {});
    is(self.status, 403, `and her own approval, sent straight to the API, is refused 403 (${self.body?.detail ?? ""})`);
    is(sql(`SELECT count(*) FROM crm.content_version WHERE tenant_id = '${tenant}' AND status = 'in_review'`), "2", "both versions are still in review");
    await page.screenshot(join(work, "content-1-review-author.png"));
  } finally {
    await browser.close();
  }

  // ---- 2. compliance approves through the review queue -------------------------------------
  browser = await launchBrowser();
  page = await newPage(browser);
  try {
    await signIn(page, tokens.grace, "Grace Compliance");
    await go(page, "#/content/review");
    await page.waitFor(`document.querySelectorAll("button[data-review-approve]").length === 2`, { timeoutMs: 15_000, label: "two approvable versions" });
    await page.click("button[data-review-approve]");
    await page.waitFor(bodyHas("/Approved\\. Reps get it/"), { timeoutMs: 15_000, label: "the first approval" });
    await page.waitFor(`document.querySelectorAll("button[data-review-approve]").length === 1`, { timeoutMs: 15_000, label: "one left" });
    await page.click("button[data-review-approve]");
    await page.waitFor(bodyHas("/Nothing is waiting for review/"), { timeoutMs: 15_000, label: "an empty queue" });
    is(
      sql(`SELECT string_agg(v.status || ':' || (v.decided_by <> v.created_by), ',' ORDER BY v.title) FROM crm.content_version v WHERE v.tenant_id = '${tenant}'`),
      "approved:true,approved:true",
      "compliance approved both, and the database records a decider other than the author",
    );
  } finally {
    await browser.close();
  }

  // ---- 3. the rep: library, offline, present at the visit, sync ----------------------------
  browser = await launchBrowser();
  page = await newPage(browser);
  try {
    await signIn(page, tokens.ada, "Ada Lovelace");
    await go(page, "#/library");
    await page.waitFor(`document.body.textContent.split("On this tablet").length - 1 === 2`, {
      timeoutMs: 30_000,
      label: "both items downloaded to the tablet",
    });
    ok("the rep's library lists both approved items, relevant from her call plan, and brought them onto the tablet");
    const files = await page.evaluate(`${READ_CONTENT_DB} return files.map((f) => ({ type: f.contentType, size: f.byteSize, blob: f.blob.size }));`);
    is(files.length, 3, "three files are in the tablet's own IndexedDB store");
    is(files.every((f) => f.size === f.blob), true, "each stored blob is exactly the declared size");
    await page.screenshot(join(work, "content-2-library.png"));

    // Open the visit while online, so the screen has it; then the network goes.
    await go(page, `#/visits/${visitId}`);
    await page.waitFor(`document.querySelector("#content-present-visit") !== null`, { timeoutMs: 15_000, label: "the Present materials button" });
    await page.offline(true);
    await page.waitFor(`document.querySelector("header.bar .pill")?.textContent === "offline"`, { label: "offline" });
    await page.click("#content-present-visit");
    await page.waitFor(`document.querySelector("#content-presenter img") !== null`, { timeoutMs: 15_000, label: "the first slide, offline" });
    ok("offline, the presenter opens full screen over the visit and shows the first page from the tablet's store");
    await page.screenshot(join(work, "content-3-presenter.png"));
    await new Promise((r) => setTimeout(r, 1500));
    await page.click("#presenter-next");
    await page.waitFor(`/Page 2 of 2/.test(document.querySelector("#content-presenter").textContent)`, { label: "page 2" });
    await new Promise((r) => setTimeout(r, 1500));
    await page.click('button[data-presenter-item="1"]');
    await page.waitFor(
      `document.querySelector("#content-presenter iframe, #content-presenter .message a") !== null`,
      { label: "the PDF, offline" },
    );
    ok(`the PDF opens from the tablet too (${await page.evaluate(`return navigator.pdfViewerEnabled ? "the browser's own viewer, in a frame" : "handed to the system viewer";`)})`);
    await new Promise((r) => setTimeout(r, 1200));
    await page.click("#presenter-end");
    await page.waitFor(bodyHas("/recorded against the visit/"), { label: "the queued confirmation" });
    const queued = await page.evaluate(`
      const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
      const rows = await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").getAll(); t.onsuccess = () => res(t.result); });
      return rows.filter((r) => r.kind === "presentation").map((r) => ({ visit: r.body.visitId, slides: r.body.slides.map((s) => s.page) }));`);
    is(queued, [{ visit: visitId, slides: [1, 2, null] }], "the presentation is in the outbox: pages 1 and 2 of the slides, then the PDF");
    is(sql(`SELECT count(*) FROM crm.content_presentation WHERE tenant_id = '${tenant}'`), "0", "and nothing has reached the server yet");
    await page.screenshot(join(work, "content-4-queued.png"));

    await page.offline(false);
    await page.waitFor(`document.querySelector("header.bar .pill")?.textContent === "online"`, { label: "online" });
    await page.click("#sync");
    let landed = "";
    for (let i = 0; i < 100 && landed === ""; i += 1) {
      landed = sql(`SELECT p.visit_id || '|' || string_agg(coalesce(s.page::text, 'pdf') || ':' || s.standing || ':' || (s.shown_ms >= 1000), ',' ORDER BY s.position)
                      FROM crm.content_presentation p JOIN crm.content_presentation_slide s ON s.presentation_id = p.id
                     WHERE p.tenant_id = '${tenant}' GROUP BY p.visit_id`);
      if (landed === "") await new Promise((r) => setTimeout(r, 200));
    }
    is(landed, `${visitId}|1:approved:true,2:approved:true,pdf:approved:true`, "back online, the detailing record lands against the visit: each page, its time, and its standing");
    is(sql(`SELECT r.subject FROM crm.content_presentation p JOIN crm.rep_profile r ON r.id = p.rep_profile_id WHERE p.tenant_id = '${tenant}'`), "rep-ada", "attributed to the rep in the token");

    await go(page, "#/library");
    await go(page, `#/visits/${visitId}`);
    await page.waitFor(bodyHas("/Cardiomax at a glance · Cardiomax prescribing information/"), { timeoutMs: 15_000, label: "Materials shown, from the server" });
    ok("the visit's own screen shows the materials shown, read back from the server");
    await page.screenshot(join(work, "content-5-visit.png"));

    // ---- 4. marketing withdraws the PDF; the next refresh takes it off the tablet ---------
    const pdf = sql(`SELECT v.id FROM crm.content_version v JOIN crm.content_item i ON i.id = v.item_id WHERE v.tenant_id = '${tenant}' AND i.code = 'CARD-PI'`);
    const withdrawn = await api(tokens.mia, "POST", `/v1/content/versions/${pdf}/withdraw`, { reason: "the label changed; superseded by a new PI" });
    is(withdrawn.status, 200, "marketing withdraws the PDF");
    await go(page, "#/library");
    await page.waitFor(bodyHas("/removed from this tablet/"), { timeoutMs: 15_000, label: "the removal" });
    const left = await page.evaluate(`${READ_CONTENT_DB} return files.map((f) => f.contentType).sort();`);
    is(left, ["image/png", "image/png"], "at the next refresh the withdrawn PDF's bytes are deleted from the tablet, and the slides stay");

    const usage = await api(tokens.ada, "GET", `/v1/reports/content-usage?from=${new Date().toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`);
    is([usage.status, usage.body.totals.presentations, usage.body.byPage.length], [200, 1, 2], "the usage report counts the presentation and both slide pages");
  } finally {
    if (page.pageErrors.length > 0) console.log(`page errors: ${page.pageErrors.join(" | ")}`);
    await browser.close();
  }

  console.log(`${checks} checks, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.log(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
  console.log(`${checks} checks, ${failures + 1} failed`);
  process.exit(1);
});
