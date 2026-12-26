// Drives the field app in a real browser, against the real API, and checks Postgres.
//
// ADR-0001's open table has carried one row longer than any other: THERE IS NO CLIENT.
// Everything the CRM built for an offline device — ids minted before the network exists,
// `POST /v1/sync/visits` with per-row outcomes, upsert-by-device-id for idempotent
// replay — was a guess about a consumer that did not exist. This is the script that stops
// it being a guess.
//
// The shape is the repo's: the shell owns the processes, this file owns the assertions,
// and every check is `ok:`/`FAIL:` with a count at the end. What makes it worth the
// machinery is the one thing no unit test can do — the browser is actually taken offline,
// mid-session, with a visit half-recorded.
//
// Usage: node drive-app.mjs <app-url> <work-dir>
//   env: CRM_FIELD_TOKEN, CRM_FIELD_TENANT, CRM_PGDATABASE, PGHOST/PGUSER/PGPASSWORD
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { launchBrowser, newPage } from "./cdp.mjs";

const appUrl = process.argv[2];
const work = process.argv[3] ?? ".";
const token = process.env["CRM_FIELD_TOKEN"];
const token2 = process.env["CRM_FIELD_TOKEN_2"];
const managerToken = process.env["CRM_FIELD_TOKEN_MANAGER"];
const tenant = process.env["CRM_FIELD_TENANT"];
const database = process.env["CRM_PGDATABASE"];
const lotId = process.env["CRM_FIELD_LOT_ID"];
const expiredLot = process.env["CRM_FIELD_EXPIRED_LOT"];

let checks = 0;
let failures = 0;
const ok = (message) => {
  checks += 1;
  console.log(`ok: ${message}`);
};
const fail = (message) => {
  checks += 1;
  failures += 1;
  console.log(`FAIL: ${message}`);
};
const is = (actual, expected, message) =>
  JSON.stringify(actual) === JSON.stringify(expected)
    ? ok(message)
    : fail(`${message} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

/** psql as the ADMIN, deliberately: the harness checks what the app wrote, from outside
 *  the app's own tenant context, so an assertion cannot be satisfied by RLS hiding a row. */
function sql(query) {
  return execFileSync("psql", ["-d", database, "-At", "-F", "|", "-c", query], {
    encoding: "utf8",
    env: { ...process.env, PGDATABASE: database },
  }).trim();
}

function visitRows() {
  const out = sql(
    `SELECT id, erp_account_id, status, outcome, duration_minutes, COALESCE(notes,'') FROM crm.visit WHERE tenant_id = '${tenant}' ORDER BY recorded_at, id`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [id, account, status, outcome, minutes, notes] = line.split("|");
    return { id, account, status, outcome, minutes, notes };
  });
}

function disbursementRows() {
  const out = sql(
    `SELECT id, lot_id, quantity, recipient_name, signature_sha256 FROM crm.sample_transaction
      WHERE tenant_id = '${tenant}' AND kind = 'disbursement' ORDER BY recorded_at, id`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [id, lot, quantity, recipient, sha] = line.split("|");
    return { id, lot, quantity, recipient, sha };
  });
}

/**
 * The device's own queue, read out of IndexedDB inside the page.
 *
 * A snippet rather than a function because `evaluate` ships an expression to the browser:
 * there is no shared scope between this file and the page, so the helper has to travel
 * with each call.
 */
const READ_OUTBOX = `
  const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
  const rows = await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").getAll(); t.onsuccess = () => res(t.result); });`;

/**
 * Every custody movement with WHEN it was recorded, for a failure message rather than an
 * assertion.
 *
 * `transferRows` answers "what is in the ledger"; this answers "and when did it get there",
 * which is the one fact a run cannot reconstruct afterwards. CI once reported a transfer of
 * Grace's in the ledger that fourteen local runs have not reproduced — twelve of them with
 * six spinners on four cores — and the whole
 * diagnosis turned on whether it arrived during the sync under test or minutes earlier —
 * a question the assertion's `expected 0, got 1` could not answer either way.
 */
function ledgerMovements() {
  const out = sql(
    `SELECT t.kind, r.subject, t.quantity, to_char(t.recorded_at, 'HH24:MI:SS.MS'), t.id
       FROM crm.sample_transaction t JOIN crm.rep_profile r ON r.id = t.rep_profile_id
      WHERE t.tenant_id = '${tenant}' ORDER BY t.recorded_at, t.id`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [kind, rep, quantity, at, id] = line.split("|");
    return { kind, rep, quantity, at, id };
  });
}

/**
 * The transfer side of the ledger, joined to the names a transfer is about.
 *
 * Joined here rather than asserted on ids because the ids are minted by the device and
 * the assertion that matters is about PEOPLE: this quantity, from this rep, to that one.
 */
function transferRows(kind = "transfer_out") {
  const out = sql(
    `SELECT t.id, t.quantity, COALESCE(t.transfer_of::text, ''), r.subject, COALESCE(c.subject, ''), COALESCE(c.display_name, '')
       FROM crm.sample_transaction t
       JOIN crm.rep_profile r ON r.id = t.rep_profile_id
       LEFT JOIN crm.rep_profile c ON c.id = t.counterparty_rep_profile_id
      WHERE t.tenant_id = '${tenant}' AND t.kind = '${kind}' ORDER BY t.recorded_at, t.id`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [id, quantity, transfer_of, rep, counterparty, counterparty_name] = line.split("|");
    return { id, quantity, transfer_of, rep, counterparty, counterparty_name };
  });
}

function countRows() {
  const out = sql(
    `SELECT id, status, COALESCE(note,''), counted_at FROM crm.sample_count
      WHERE tenant_id = '${tenant}' ORDER BY created_at`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [id, status, note, countedAt] = line.split("|");
    return { id, status, note, countedAt };
  });
}

/** A count's lines with BOTH variances — the server's and the one the counter could see. */
function countLineRows() {
  const out = sql(
    `SELECT cl.counted_quantity, cl.expected_quantity,
            COALESCE(cl.device_expected_quantity::text,''),
            (cl.counted_quantity - cl.expected_quantity)::text,
            COALESCE((cl.counted_quantity - cl.device_expected_quantity)::text,'')
       FROM crm.sample_count_line cl WHERE cl.tenant_id = '${tenant}' ORDER BY cl.created_at`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [counted, expected, deviceExpected, variance, deviceVariance] = line.split("|");
    return { counted, expected, deviceExpected, variance, deviceVariance };
  });
}

/** The adjustment request a count raised (0180, docs/ADR-0018), with who asked and who decided. */
function countAdjustmentRequests() {
  const out = sql(
    `SELECT a.status, a.count_id, rq.subject, a.reasons::text, COALESCE(d.subject,''), COALESCE(a.decided_as,''),
            COALESCE(a.decision_note,'')
       FROM crm.sample_count_adjustment a
       JOIN crm.rep_profile rq ON rq.id = a.requested_by
       LEFT JOIN crm.rep_profile d ON d.id = a.decided_by
      WHERE a.tenant_id = '${tenant}' ORDER BY a.requested_at`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [status, countId, requestedBy, reasons, decidedBy, decidedAs, note] = line.split("|");
    return { status, countId, requestedBy, reasons, decidedBy, decidedAs, note };
  });
}

/** How many count notices the manager holds. Zero before she exists; the request tells her when it is raised. */
function managerNoticeCount() {
  return sql(
    `SELECT count(*) FROM crm.notification n JOIN crm.rep_profile r ON r.id = n.recipient_rep_profile_id
      WHERE n.tenant_id = '${tenant}' AND r.subject = 'rep-maya' AND n.kind = 'sample_count_awaiting_approval'`,
  );
}

function adjustmentRows() {
  const out = sql(
    `SELECT kind, quantity, COALESCE(count_id::text,''), COALESCE(reason,'')
       FROM crm.sample_transaction
      WHERE tenant_id = '${tenant}' AND kind IN ('adjustment_in','adjustment_out')
      ORDER BY recorded_at`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [kind, quantity, count_id, reason] = line.split("|");
    return { kind, quantity, count_id, reason };
  });
}

function writeOffRows() {
  const out = sql(
    `SELECT kind, quantity, COALESCE(reason,''), occurred_at::date
       FROM crm.sample_transaction
      WHERE tenant_id = '${tenant}' AND kind IN ('destruction','expiry_writeoff')
      ORDER BY recorded_at`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [kind, quantity, reason, occurredOn] = line.split("|");
    return { kind, quantity, reason, occurredOn };
  });
}

function returnRows() {
  const out = sql(
    `SELECT quantity, COALESCE(erp_warehouse_id::text,''), COALESCE(reason,'')
       FROM crm.sample_transaction
      WHERE tenant_id = '${tenant}' AND kind = 'return_to_warehouse' ORDER BY recorded_at`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [quantity, warehouse, reason] = line.split("|");
    return { quantity, warehouse, reason };
  });
}

/**
 * The ERP-facing side of a RETURN: what the relay will send, and what it says when it
 * gives up.
 *
 * Scoped to `movement_type = 'receipt'`, which is the ERP's word for stock arriving at a
 * warehouse — a CRM return. The three receipts earlier in this run mirror too, as
 * `'issue'`: material leaving the warehouse. Asserting on every StockMovement found four
 * rows and the wrong quantity, which is the ERP's vocabulary being the inverse of the
 * CRM's and worth being caught by.
 */
function mirrorRows() {
  const out = sql(
    `SELECT entity, operation, state, COALESCE(dead_reason,''), revive_count,
            payload->>'warehouse_id', payload->>'quantity'
       FROM crm.outbox
      WHERE tenant_id = '${tenant}' AND entity = 'StockMovement'
        AND payload->>'movement_type' = 'receipt'
      ORDER BY seq`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [entity, operation, state, dead_reason, revive_count, payload_warehouse, payload_quantity] = line.split("|");
    return { entity, operation, state, dead_reason, revive_count, payload_warehouse, payload_quantity };
  });
}

function policyRow() {
  const out = sql(
    `SELECT grace_days, auto_writeoff_promo FROM crm.disposal_policy WHERE tenant_id = '${tenant}'`,
  );
  if (out === "") return null;
  const [grace, promo] = out.split("|");
  return { grace, promo };
}

/**
 * The append-only log the policy row is a projection of.
 *
 * Read from outside the app for the same reason every other table in this file is: what the
 * screen said is one fact and what landed is another, and only the second is the record an
 * inspector reads.
 */
function policyChangeRows() {
  const out = sql(
    `SELECT c.grace_days_from, c.grace_days_to, c.auto_writeoff_promo_from, c.auto_writeoff_promo_to,
            r.display_name, c.reason
       FROM crm.disposal_policy_change c JOIN crm.rep_profile r ON r.id = c.changed_by
      WHERE c.tenant_id = '${tenant}' ORDER BY c.changed_at DESC, c.id DESC`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [from, to, promoFrom, promoTo, who, reason] = line.split("|");
    return { from, to, promoFrom, promoTo, who, reason };
  });
}

/**
 * 0062's proposals, read from outside the app.
 *
 * What the screen renders and what two people actually agreed to are two claims, and only the
 * second is the record an inspector reads. `applied_at` is the one that matters most here: an
 * approval and the change it authorised are stamped by the same statement, so a row that is
 * approved and unapplied would mean they had come apart.
 */
function proposalRows() {
  const out = sql(
    `SELECT p.table_name, array_to_string(p.four_eyes_columns, ','), p.changes::text,
            pr.display_name, p.proposed_reason,
            coalesce(p.decision, ''), coalesce(dr.display_name, ''), coalesce(p.decided_reason, ''),
            (p.applied_at IS NOT NULL)::text
       FROM crm.config_proposal p
       JOIN crm.rep_profile pr ON pr.id = p.proposed_by
       LEFT JOIN crm.rep_profile dr ON dr.id = p.decided_by
      WHERE p.tenant_id = '${tenant}' ORDER BY p.proposed_at DESC, p.id DESC`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [table, columns, changes, who, why, decision, decidedBy, decidedWhy, applied] = line.split("|");
    return { table, columns, changes, who, why, decision, decidedBy, decidedWhy, applied };
  });
}

/**
 * 0061's generic configuration log, read from outside the app.
 *
 * The same discipline as `policyChangeRows` above and for a sharper reason: this log is
 * written by a TRIGGER rather than by a store function, so the only way to know it fired is
 * to look. `changed_columns` and both documents come back as text and are parsed here,
 * because what the screen renders and what the database holds are two different claims.
 */
function configChangeRows() {
  const out = sql(
    `SELECT c.table_name, c.action, array_to_string(c.changed_columns, ','), r.display_name,
            c.reason, coalesce(c.before::text, ''), c.after::text
       FROM crm.config_change c JOIN crm.rep_profile r ON r.id = c.changed_by
      WHERE c.tenant_id = '${tenant}' ORDER BY c.changed_at DESC, c.id DESC`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [table, action, columns, who, reason, before, after] = line.split("|");
    return { table, action, columns, who, reason, before, after };
  });
}

/** How many receipts the receiving rep has of her own. The premise of the return chapter. */
function graceReceipts() {
  const out = sql(
    `SELECT count(*) FROM crm.sample_transaction t
       JOIN crm.rep_profile r ON r.id = t.rep_profile_id
      WHERE t.tenant_id = '${tenant}' AND r.subject = 'rep-grace' AND t.kind = 'receipt'`,
  );
  return Number(out.trim());
}

function obligationRows() {
  const out = sql(
    `SELECT status, COALESCE(resolution,''), COALESCE(resolved_on::text,''), due_by::text
       FROM crm.disposal_obligation WHERE tenant_id = '${tenant}' ORDER BY created_at`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [status, resolution, resolved_on, due_by] = line.split("|");
    return { status, resolution, resolved_on, due_by };
  });
}

/** The REAL sweep, at a date of the gate's choosing — which is how the date fix is provable. */
function sweepAsOf(asOf) {
  return execFileSync("node", [join(import.meta.dirname, "sweep.mjs"), tenant, asOf], {
    encoding: "utf8",
    // As the APPLICATION role, not as the admin this file's `psql` helper uses:
    // `withTenantContext` refuses a connection whose role bypasses RLS, and the sweep is
    // the scheduler's work rather than an inspection of it.
    env: {
      ...process.env,
      PGDATABASE: database,
      PGUSER: process.env["CRM_APP_PGUSER"] ?? process.env["PGUSER"] ?? "crm_app",
      ...(process.env["CRM_APP_PGPASSWORD"] !== undefined ? { PGPASSWORD: process.env["CRM_APP_PGPASSWORD"] } : {}),
    },
    cwd: join(import.meta.dirname, "..", ".."),
  }).trim();
}

/** One rep's balance for a lot, as `on_hand|in_transit`, or "" if they hold no row. */
/**
 * Stock reaches a rep the only way ADR-0005 allows: the warehouse ISSUES it in the ERP and the
 * rep CONFIRMS it. There is no ERP poll in this harness, so the issue the poll would have
 * found is written here, as the admin, exactly as `ingestLocationMovements` writes one — and
 * the confirmation goes through the route a rep's device uses. `POST /v1/samples/receipts` is
 * the administrators' audited exception now and refuses a rep outright.
 */
async function issueAndConfirm({ lot, quantity, issuedAt, occurredAt, subject = "rep-ada", bearer = token }) {
  const issueId = sql(
    `INSERT INTO crm.sample_issue (tenant_id, erp_movement_id, rep_profile_id, erp_location_id, erp_item_id,
                                   quantity, issued_at, source_erp_warehouse_id, erp_reference,
                                   lot_number, expiry_date, lot_id, status)
     SELECT '${tenant}', 'gate-' || replace(gen_random_uuid()::text, '-', ''), r.id, 'wh-rep-' || r.subject,
            l.erp_item_id, ${Number(quantity)}, '${issuedAt}', 'wh-live-1', 'GATE-ISSUE',
            l.lot_number, l.expiry_date, l.id, 'awaiting_receipt'
       FROM crm.rep_profile r, crm.sample_lot l
      WHERE r.tenant_id = '${tenant}' AND r.subject = '${subject}' AND l.id = '${lot}'
     RETURNING id`,
  ).split("\n")[0];
  const res = await fetch(new URL(`v1/samples/issues/${issueId}/confirm`, appUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "x-tenant-id": tenant, "content-type": "application/json" },
    body: JSON.stringify({ id: crypto.randomUUID().replace(/-4(?=[0-9a-f]{3}-)/, "-7"), occurredAt }),
  });
  return { res, issueId };
}

function holding(subject, lot = lotId) {
  return sql(
    `SELECT h.quantity_on_hand || '|' || h.quantity_in_transit
       FROM crm.sample_holding h JOIN crm.rep_profile r ON r.id = h.rep_profile_id
      WHERE h.tenant_id = '${tenant}' AND h.lot_id = '${lot}' AND r.subject = '${subject}'`,
  );
}

function signatureRows() {
  const out = sql(
    `SELECT id, subject_id, content_sha256, byte_size, content_type FROM crm.attachment
      WHERE tenant_id = '${tenant}' AND purpose = 'disbursement_signature' ORDER BY uploaded_at, id`,
  );
  return out === "" ? [] : out.split("\n").map((line) => {
    const [id, subject, sha, size, type] = line.split("|");
    return { id, subject, sha, size: Number(size), type };
  });
}

/**
 * Sign a page in through the development token form. The form can render a second time while the
 * app's config loads, which empties what was typed: under load the press then reads "Paste a token
 * first" and nothing signs in. So fill and press again until the form is gone, a bounded number of
 * times, and fail with the screen's text if it never goes.
 */
async function devSignIn(p, tok, label = "the sign-in form to go") {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    if (await p.evaluate(`return document.querySelector("#dev-login") === null;`)) return;
    await p.fill("#dev-token", tok);
    await p.fill("#dev-tenant", tenant);
    await p.click("#dev-login");
    try {
      await p.waitFor(`document.querySelector("#dev-login") === null`, { timeoutMs: 6_000, label });
      return;
    } catch (err) {
      if (attempt === 5) throw err;
    }
  }
}

async function main() {
  if (token === undefined || tenant === undefined || database === undefined || appUrl === undefined) {
    throw new Error("drive-app.mjs needs <app-url>, CRM_FIELD_TOKEN, CRM_FIELD_TENANT and CRM_PGDATABASE");
  }
  if (expiredLot === undefined) {
    throw new Error("drive-app.mjs needs CRM_FIELD_EXPIRED_LOT — the write-off chapter needs stock that has gone stale");
  }
  if (token2 === undefined) {
    throw new Error("drive-app.mjs needs CRM_FIELD_TOKEN_2 — the transfer chapter needs a second rep");
  }

  const browser = await launchBrowser();
  const page = await newPage(browser);
  const shot = (name) => page.screenshot(join(work, `app-${name}.png`));

  try {
    // ---- 1. the app loads and asks for a login ---------------------------
    await page.goto(appUrl);
    await page.waitFor(`document.querySelector("#app")?.getAttribute("aria-busy") === "false"`, { label: "the app to boot" });
    is(await page.textOf("header.bar h1"), "Field", "the app boots and renders its own shell");
    const hasLogin = await page.evaluate(`return document.querySelector("#dev-token") !== null;`);
    is(hasLogin, true, "an unauthenticated device is offered a sign-in, not a blank screen");
    await shot("1-login");

    // ---- 2. a session, and the rep's own accounts -------------------------
    await devSignIn(page, token);
    await page.waitFor(`document.querySelectorAll("button[data-visit]").length > 0`, { label: "the account list" });
    const accounts = await page.evaluate(
      `return [...document.querySelectorAll("button[data-visit]")].map((b) => b.dataset.visit);`,
    );
    // The API orders by `s.name NULLS LAST`, so Riverside comes before St Mary's. The
    // screen showing the server's order rather than an id order is the correct coupling,
    // and this assertion was wrong first.
    is(accounts, ["acc-live-2", "acc-live-1"], "the API's /v1/accounts reaches the screen, in the rep's own territory and the server's order");
    const whose = await page.textOf("header.bar .who");
    is(whose, "Ada Lovelace", "/v1/me names the signed-in rep");
    await shot("2-accounts");

    // ---- 3. OFFLINE, and a visit recorded anyway -------------------------
    await page.offline(true);
    is(await page.textOf("header.bar .pill"), "offline", "the app says it is offline");

    await page.click(`button[data-visit="acc-live-1"]`);
    await page.waitFor(`document.querySelector("#visit-form") !== null`, { label: "the visit form" });
    await page.fill(`select[name="visitType"]`, "detailing");
    await page.fill(`select[name="outcome"]`, "successful");
    await page.fill(`input[name="durationMinutes"]`, "25");
    await page.fill(`textarea[name="notes"]`, "Offline in a lift. Discussed dosing.");
    await page.click("#save-visit");
    await page.waitFor(`/Saved on this device/.test(document.body.textContent ?? "")`, { label: "the save confirmation" });
    ok("a visit is recorded with no network, and the screen says it is on the device — not filed");
    await shot("3-offline-saved");

    const queuedWhileOffline = await page.evaluate(`
      const db = await new Promise((res, rej) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const rows = await new Promise((res, rej) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").getAll(); t.onsuccess = () => res(t.result); t.onerror = () => rej(t.error); });
      return rows.map((r) => ({ id: r.id, state: r.state, account: r.body.erpAccountId, minutes: r.body.durationMinutes }));`);
    is(queuedWhileOffline.length, 1, "the visit is in IndexedDB, which is what survives the tab being killed");
    is(queuedWhileOffline[0]?.state, "pending", "and it is pending, not sent");
    const deviceId = queuedWhileOffline[0]?.id;
    is(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(deviceId ?? ""), true,
      `the id was minted on the device as a v7 UUID (${deviceId})`);
    is(visitRows().length, 0, "and NOTHING is in crm.visit yet — the queue is the only copy");

    // ---- 4. a sync attempt while still offline changes nothing ------------
    await page.click("#sync");
    await page.waitFor(`/still waiting|Could not reach/.test(document.body.textContent ?? "")`, { label: "the offline sync message" });
    ok("syncing while offline reports it could not reach the server, and keeps the row");
    is(visitRows().length, 0, "still nothing in the database");

    // ---- 5. back online: the row lands, once ------------------------------
    await page.offline(false);
    await page.waitFor(`document.querySelector("header.bar .pill")?.textContent === "online"`, { label: "the online pill" });
    await page.waitFor(`/1 sent/.test(document.body.textContent ?? "")`, { timeoutMs: 15_000, label: "the sent confirmation" });
    await shot("5-synced");

    const landed = visitRows();
    is(landed.length, 1, "exactly one row in crm.visit");
    is(landed[0]?.id, deviceId, "and its primary key is the id the DEVICE minted, which is what makes a replay idempotent");
    is(landed[0]?.account, "acc-live-1", "against the account the rep chose");
    is(landed[0]?.status, "completed", "with the status the form sent");
    is(landed[0]?.minutes, "25", "and the duration");
    is(landed[0]?.notes, "Offline in a lift. Discussed dosing.", "and the notes");

    const drained = await page.evaluate(`
      const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
      return await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").count(); t.onsuccess = () => res(t.result); });`);
    is(drained, 0, "the outbox is empty, so nothing will be sent twice");

    // ---- 6. a replay cannot duplicate ------------------------------------
    // The property the whole design rests on, tested the only way that means anything:
    // send the same body again, through the same API, and count the rows.
    const replay = await page.evaluate(`
      const r = await fetch("/v1/sync/visits", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + ${JSON.stringify(token)}, "x-tenant-id": ${JSON.stringify(tenant)} },
        body: JSON.stringify({ visits: [{ id: ${JSON.stringify(deviceId)}, erpAccountId: "acc-live-1", status: "completed", durationMinutes: 25 }] }),
      });
      return { status: r.status, body: await r.json() };`);
    is(replay.status, 200, "re-sending an already-accepted visit is accepted again");
    is(visitRows().length, 1, "and there is STILL one row — the upsert by device id holds");

    // ---- 7. three visits offline, one batch -------------------------------
    await page.offline(true);
    for (const [account, note] of [["acc-live-1", "second"], ["acc-live-2", "third"], ["acc-live-2", "fourth"]]) {
      await page.click(`button[data-visit="${account}"]`);
      await page.waitFor(`document.querySelector("#visit-form") !== null`);
      await page.fill(`textarea[name="notes"]`, note);
      await page.click("#save-visit");
      await page.waitFor(`document.querySelector("#visit-form") === null`);
    }
    const threeQueued = await page.evaluate(`
      const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
      return await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").count(); t.onsuccess = () => res(t.result); });`);
    is(threeQueued, 3, "three visits queue up across a round with no signal");
    is(visitRows().length, 1, "none of them reaches the database while offline");

    await page.offline(false);
    await page.waitFor(`/3 sent/.test(document.body.textContent ?? "")`, { timeoutMs: 15_000, label: "three sent" });
    is(visitRows().length, 4, "and all three land in one batch when the signal returns");
    await shot("7-batch");

    // ---- 8. a refusal the rep can read -----------------------------------
    // An account outside the rep's territory: the API answers `outside_territory`, which
    // the classifier calls permanent. The row must stay, visible, with the server's own
    // sentence — not vanish, and not loop.
    const refused = await page.evaluate(`
      const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
      // ONE id for both the key and the body. The first version of this fixture minted
      // two, and the row became immortal — never matched, never reported. That bug is now
      // refused by rejectUnreconcilable in @crm/client, and this fixture is simply correct.
      const id = crypto.randomUUID().replace(/-4(?=[0-9a-f]{3}-)/, "-7");
      // AND the rep who recorded it, read out of the device's own reference cache. A row
      // without one is held rather than sent — which is the point of the field, and which
      // this fixture discovered by being written without it: the visit was never sent at
      // all, so the refusal it exists to test never arrived.
      const cached = await new Promise((res) => {
        const t = db.transaction("cache", "readonly").objectStore("cache").get("reference");
        t.onsuccess = () => res(t.result);
      });
      await new Promise((res, rej) => {
        const tx = db.transaction("outbox", "readwrite");
        tx.objectStore("outbox").put({
          id,
          kind: "visit",
          body: { id, erpAccountId: "acc-not-mine", status: "completed" },
          state: "pending", attempts: 0, nextAttemptAt: 0, queuedAt: Date.now(),
          createdBy: cached?.me?.repProfileId,
        });
        tx.oncomplete = res; tx.onerror = () => rej(tx.error);
      });
      return cached?.me?.repProfileId !== undefined;`);
    is(refused, true, "a visit for an account outside the rep's territory is queued, attributed to this rep");
    await page.goto(appUrl);
    await page.waitFor(`document.querySelector("#sync") !== null`, { label: "the app to reload with the queue" });
    await page.click("#sync");
    await page.waitFor(`/Refused by the server/.test(document.body.textContent ?? "")`, { timeoutMs: 15_000, label: "the refusal section" });
    // Scoped to the refusal section. Falling back to document.body.textContent — which
    // the first version did — would pass if the word appeared anywhere at all, including
    // in a heading this test wrote itself.
    const refusalText = await page.evaluate(`
      const heading = [...document.querySelectorAll("h2")].find((h) => /Refused by the server/.test(h.textContent ?? ""));
      if (heading === undefined) return null;
      return heading.closest("section")?.querySelector(".meta.error")?.textContent?.trim() ?? null;`);
    is(refusalText !== null, true, "the refusal is rendered inside the Refused-by-the-server section");
    is(/territor/i.test(String(refusalText)), true, `the server's own words are on screen (${String(refusalText).slice(0, 80)})`);
    is(visitRows().length, 4, "and the refused visit did not reach the database");
    const stillQueued = await page.evaluate(`
      const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
      const rows = await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").getAll(); t.onsuccess = () => res(t.result); });
      return rows.map((r) => r.state);`);
    is(stillQueued, ["rejected"], "the refused row is KEPT as rejected, not dropped — a visit that happened is not deleted by a 403");
    await shot("8-refused");

    // ---- 9. the offline shell --------------------------------------------
    // A rep opens the app in a car park with no signal. Without a service worker this is
    // the browser's offline page and the queue is unreachable.
    await page.offline(true);
    await page.goto(appUrl);
    await page.waitFor(`document.querySelector("header.bar h1") !== null`, { timeoutMs: 15_000, label: "the shell to load from cache while offline" });
    is(await page.textOf("header.bar h1"), "Field", "the app opens with NO network, served by its own service worker");
    const offlineAccounts = await page.evaluate(`return document.querySelectorAll("button[data-visit]").length;`);
    is(offlineAccounts, 2, "and the cached account list is there, so a visit can still be recorded");
    const staleness = await page.evaluate(`return /Cached .* ago/.test(document.body.textContent ?? "");`);
    is(staleness, true, "with how old it is stated, rather than implied to be live");
    await shot("9-offline-cold-start");
    await page.offline(false);

    // ---- 10. samples: a disbursement and its signature, offline --------------
    // The act at the centre of a pharma visit, and the one with legal weight. BEFORE the
    // deletion step below, necessarily: 0050's `erp_deleted` is terminal and 0053 made it
    // unreachable in reverse, so nothing after it can sync anything. Two queued
    // rows in a fixed order: the ledger commits to a digest of the signature, and the
    // image goes up afterwards to a route that 404s until that row exists.
    await page.goto(appUrl);
    await page.waitFor(`document.querySelectorAll("button[data-disburse]").length > 0`, { label: "the holdings list" });
    const lots = await page.evaluate(
      `return [...document.querySelectorAll("li")]
         .filter((li) => li.querySelector("button[data-disburse]") !== null)
         .map((li) => li.querySelector(".meta")?.textContent?.trim() ?? "");`,
    );
    is(lots.length, 1, "the rep's own stock reaches the screen from /v1/samples/holdings");
    is(/10\.000 on hand/.test(String(lots[0])), true, `with the balance the ledger's trigger computed (${String(lots[0]).slice(0, 60)})`);

    await page.offline(true);
    await page.click(`button[data-disburse="${lotId}"]`);
    await page.waitFor(`document.querySelector("#disburse-form") !== null`, { label: "the disburse form" });

    // Refused before anything is queued: the ledger row commits to a signature, so there
    // is no such thing as a disbursement without one.
    await page.fill(`input[name="quantity"]`, "2");
    await page.fill(`input[name="recipientName"]`, "Dr Ada Lovelace");
    await page.click("#save-disbursement");
    await page.waitFor(`/A signature is required/.test(document.body.textContent ?? "")`, { label: "the missing-signature refusal" });
    ok("a disbursement with no signature is refused at the keyboard, not queued");
    is(disbursementRows().length, 0, "and nothing was written");

    // A real stroke, with real input events, on a real canvas.
    await page.draw("#signature-pad", [[0.15, 0.7], [0.3, 0.3], [0.45, 0.75], [0.6, 0.25], [0.8, 0.6]]);
    const drawn = await page.evaluate(`
      const canvas = document.querySelector("#signature-pad");
      const ctx = canvas.getContext("2d");
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let ink = 0;
      for (let i = 0; i < data.length; i += 4) { if (data[i] < 200) ink += 1; }
      return ink;`);
    is(drawn > 100, true, `a stroke drawn with pointer events leaves ink on the canvas (${drawn} dark pixels)`);
    await shot("11-signature-drawn");

    // THE RE-RENDER THAT USED TO ERASE IT. This app re-renders from state on every
    // online/offline transition, and each render replaces the DOM — including the canvas,
    // and the strokes on it. A rep in a clinic regaining signal mid-signature would have
    // watched their signature vanish with no message. Firing the event here is the only
    // way to know it survives.
    await page.evaluate(`window.dispatchEvent(new Event("online")); return true;`);
    await page.waitFor(`document.querySelector("#signature-pad") !== null`, { label: "the form to survive the render" });
    // The settle matters as much as the event: `online` renders, then drains, and the
    // drain renders AGAIN. The first implementation of the restore survived one render
    // and lost the strokes on the second, because it redrew from a data URL
    // asynchronously and the second render snapshotted the still-blank canvas.
    const survived = await page.evaluate(`
      await new Promise((r) => setTimeout(r, 400));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const canvas = document.querySelector("#signature-pad");
      const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      let ink = 0;
      for (let i = 0; i < data.length; i += 4) { if (data[i] < 200) ink += 1; }
      return ink;`);
    is(survived > 100, true, `the signature survives a re-render triggered by regaining signal (${survived} dark pixels)`);
    await page.offline(true);

    await page.fill(`input[name="quantity"]`, "2");
    await page.fill(`input[name="recipientName"]`, "Dr Ada Lovelace");
    await page.click("#save-disbursement");
    await page.waitFor(`/the disbursement, then its signature/.test(document.body.textContent ?? "")`, { label: "the saved confirmation" });
    ok("with a signature it is saved on the device, and the screen says both halves are queued");

    const queuedPair = await page.evaluate(`
      const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
      const rows = await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").getAll(); t.onsuccess = () => res(t.result); });
      return rows.map((r) => ({ kind: r.kind, state: r.state, dependsOn: r.dependsOn ?? null, sha: r.body.signatureSha256 ?? null, bytes: (r.body.contentBase64 ?? "").length }));`);
    const pair = queuedPair.filter((r) => r.kind === "disbursement" || r.kind === "signature");
    is(pair.length, 2, "two rows are queued for one disbursement, not one");
    const queuedDisbursement = pair.find((r) => r.kind === "disbursement");
    const queuedSignature = pair.find((r) => r.kind === "signature");
    is(queuedDisbursement?.sha?.length, 64, "the disbursement carries the digest of a signature that has not been uploaded yet");
    is(queuedSignature?.dependsOn !== null, true, "and the signature knows which disbursement it belongs to");
    is(queuedSignature?.bytes > 100, true, `with the PNG itself on the device (${queuedSignature?.bytes} base64 chars)`);
    is(disbursementRows().length, 0, "and the database has neither");

    // The holding on screen is spent, so a second disbursement cannot be offered stock
    // the first has already used.
    const afterLocal = await page.evaluate(`return document.querySelector("li:has(button[data-disburse]) .meta")?.textContent?.trim() ?? "";`);
    is(/8\.000 on hand/.test(String(afterLocal)), true, `the lot's balance falls on the device while offline (${String(afterLocal).slice(0, 40)})`);

    await page.offline(false);
    await page.waitFor(`/2 sent/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "both halves sent" });
    await shot("11-samples-synced");

    const ledger = disbursementRows();
    is(ledger.length, 1, "one disbursement in crm.sample_transaction");
    is(ledger[0]?.quantity, "2.000", "for the quantity the form sent, as a decimal the column can hold");
    is(ledger[0]?.recipient, "Dr Ada Lovelace", "naming who signed for it");
    is(ledger[0]?.lot, lotId, "against the lot the rep chose");

    const signatures = signatureRows();
    is(signatures.length, 1, "and one signature attachment");
    is(signatures[0]?.subject, ledger[0]?.id, "attached to that disbursement");
    is(signatures[0]?.type, "image/png", "as a PNG");
    is(signatures[0]?.size > 100, true, `with real bytes behind it (${signatures[0]?.size} bytes)`);
    // THE COMMITMENT. The ledger row was written before the image existed anywhere but a
    // canvas; the blob trigger recomputed this digest from the stored bytes.
    is(signatures[0]?.sha, ledger[0]?.sha, "and its stored bytes hash to exactly what the ledger committed to");

    // ---- 11. transfers: two reps, two devices ------------------------------
    // The first thing in this app that takes two people. One device signed in as one rep
    // cannot prove a transfer: the sender's half and the receiver's half are different
    // routes, scoped to different reps, and the material is in neither rep's hands in
    // between — it is in `quantity_in_transit`, which is the column this whole chapter is
    // really about.
    await page.offline(true);
    await page.click("button[data-transfer]");
    await page.waitFor(`document.querySelector("#transfer-form") !== null`, { label: "the transfer form" });

    const peerOptions = await page.evaluate(`
      return [...document.querySelectorAll("#transfer-form select[name=toRepProfileId] option")].map((o) => o.textContent.trim());`);
    is(peerOptions.length, 1, `the picker offers one colleague (${JSON.stringify(peerOptions)})`);
    is(/Grace Hopper/.test(String(peerOptions[0])), true, "which is the active one, by name and employee number");
    // The two it must NOT offer: the departed rep, who would be a destination nobody
    // should be given, and the rep themselves, which the database refuses outright.
    is(/Departed/.test(peerOptions.join(" ")), false, "and never the departed rep");
    is(/Ada/.test(peerOptions.join(" ")), false, "and never the sender");
    await shot("12-transfer-form");

    // A transfer of more than the rep holds is refused at the keyboard, not hours later as
    // a 409 from inside a queue.
    await page.fill(`#transfer-form input[name="quantity"]`, "99");
    await page.click("#save-transfer");
    await page.waitFor(`/cannot be sent/.test(document.body.textContent ?? "")`, { label: "the over-balance refusal" });
    is(await page.evaluate(`${READ_OUTBOX} return rows.filter((r) => r.kind === "transfer").length;`), 0,
      "a transfer of more than the rep is carrying is refused at the keyboard, and queues nothing");

    // And the form is still there, with the refusal above it. A rep who mistyped a
    // quantity must not be sent back to the list to start again.
    is(await page.evaluate(`return document.querySelector("#transfer-form") !== null;`), true,
      "and the form survives the refusal, so the rep can correct the quantity rather than start again");

    // Queued, then CANCELLED — which is not a recall. The server has never heard of this
    // transfer, so discarding the row leaves no ledger movement at all, where a recall
    // would write two for material that never moved.
    await page.fill(`#transfer-form input[name="quantity"]`, "2");
    await page.click("#save-transfer");
    await page.waitFor(`document.querySelector("button[data-unsend]") !== null`, { label: "the unsent transfer" });
    const afterQueued = await page.textOf("li:has(button[data-disburse]) .meta");
    is(/6\.000 on hand/.test(String(afterQueued)), true, `the quantity leaves the balance as soon as it is queued (${String(afterQueued).slice(0, 48)})`);
    is(/2\.000 in transit/.test(String(afterQueued)), true, "and appears in transit, which is where the ledger will put it");
    await page.click("button[data-unsend]");
    await page.waitFor(`/never sent/.test(document.body.textContent ?? "")`, { label: "the cancellation" });
    const afterCancel = await page.textOf("li:has(button[data-disburse]) .meta");
    is(/8\.000 on hand/.test(String(afterCancel)), true, "cancelling an unsent transfer puts it straight back on the balance");
    is(await page.evaluate(`${READ_OUTBOX} return rows.filter((r) => r.kind === "transfer").length;`), 0,
      "and leaves nothing queued to send");
    is(transferRows().length, 0, "nothing reached the ledger, because nothing ever left");

    // Now the real one: 3 units to Grace, recorded with no network.
    await page.click("button[data-transfer]");
    await page.waitFor(`document.querySelector("#transfer-form") !== null`, { label: "the transfer form once more" });
    await page.fill(`#transfer-form input[name="quantity"]`, "3");
    await page.click("#save-transfer");
    await page.waitFor(`document.querySelector("button[data-unsend]") !== null`, { label: "the queued transfer" });
    const queuedTransfer = await page.evaluate(
      `${READ_OUTBOX} const t = rows.find((r) => r.kind === "transfer"); return t === undefined ? null : { state: t.state, createdBy: t.createdBy ?? null };`,
    );
    is(queuedTransfer?.state, "pending", "the transfer is queued on the device, pending");
    is(typeof queuedTransfer?.createdBy, "string", "and names the rep who recorded it, which is what stops another sign-in sending it");
    is(transferRows().length, 0, "and the database still has nothing");

    await page.offline(false);
    await page.waitFor(`/1 sent/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the transfer to land" });
    const sent = transferRows();
    is(sent.length, 1, "one transfer_out in crm.sample_transaction");
    is(sent[0]?.quantity, "3.000", "for the quantity the form sent");
    is(sent[0]?.counterparty_name, "Grace Hopper", "addressed to the colleague the rep picked");
    is(holding("rep-ada"), "5.000|3.000", "the sender's balance moved from on-hand into IN TRANSIT, by the ledger's trigger");
    is(holding("rep-grace"), "", "and the receiver holds nothing yet, because nobody has accepted it");
    await shot("13-transfer-sent");

    // ---- 12. the other rep's device ----------------------------------------
    // A second browser with its own profile: its own IndexedDB and its own localStorage.
    // A second tab would have shared both and proved nothing about two devices.
    const graceBrowser = await launchBrowser();
    const grace = await newPage(graceBrowser);
    try {
      await grace.goto(appUrl);
      await grace.waitFor(`document.querySelector("#app")?.getAttribute("aria-busy") === "false"`, { label: "Grace's app to boot" });
      await devSignIn(grace, token2);
      await grace.waitFor(`document.querySelector("button[data-accept]") !== null`, { timeoutMs: 20_000, label: "the incoming transfer" });

      const offered = await grace.textOf("li:has(button[data-accept]) .name");
      is(offered, "3.000 × LOT-FIELD-1 from Ada Lovelace", "the receiver is shown what it is and who sent it, not a pair of ids");
      const offeredMeta = await grace.textOf("li:has(button[data-accept]) .meta");
      is(/itm-live-1/.test(String(offeredMeta)) && /expires 20/.test(String(offeredMeta)), true,
        `with the item and the expiry a rep needs before taking custody (${String(offeredMeta).slice(0, 60)})`);
      // The mirror property, on a real screen: the SENDER is never offered an accept, and
      // the receiver is never offered a recall.
      is(await grace.evaluate(`return document.querySelector("button[data-recall]") !== null;`), false,
        "and no recall button, because only the sender may take it back");
      is(await page.evaluate(`return document.querySelector("button[data-accept]") !== null;`), false,
        "while the sender is offered no accept, because only the receiver may take it");
      await grace.screenshot(join(work, "app-14-incoming.png"));

      // Accepted with no network, like everything else in this app.
      await grace.offline(true);
      await grace.click("button[data-accept]");
      await grace.waitFor(`/accepting 3/.test(document.body.textContent ?? "")`, { label: "the queued acceptance" });
      const queuedAcceptance = await grace.evaluate(`
        const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
        const rows = await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").getAll(); t.onsuccess = () => res(t.result); });
        return rows.map((r) => ({ kind: r.kind, transferOf: r.transferOf ?? null, dependsOn: r.dependsOn ?? null }));`);
      is(queuedAcceptance.length, 1, "one row is queued on the receiver's device");
      is(queuedAcceptance[0]?.kind, "acceptance", "an acceptance");
      is(queuedAcceptance[0]?.transferOf, sent[0]?.id, "naming the transfer it settles");
      // THE DISTINCTION THAT MATTERS: it carries the transfer's id without depending on it.
      // The transfer was recorded on Ada's device and is already on the server, so a
      // dependency would be a wait for a row this queue will never hold.
      is(queuedAcceptance[0]?.dependsOn, null, "and NOT waiting for it, because it is already on the server");
      is(transferRows("transfer_in").length, 0, "and the database has no acceptance yet");

      await grace.offline(false);
      await grace.waitFor(`/1 sent/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the acceptance to land" });
      const accepted = transferRows("transfer_in");
      is(accepted.length, 1, "one transfer_in in crm.sample_transaction");
      is(accepted[0]?.quantity, "3.000", "for the quantity the SENDER declared, which the receiver cannot alter");
      is(accepted[0]?.transfer_of, sent[0]?.id, "linked to the transfer it accepts, which is what makes it a pair");
      is(holding("rep-grace"), "3.000|0.000", "the receiver now holds the material");
      is(holding("rep-ada"), "5.000|0.000", "and the sender's in-transit is clear — the total across both reps never changed");
      await grace.waitFor(`document.querySelector("button[data-accept]") === null`, { timeoutMs: 20_000, label: "the incoming list to empty" });
      ok("the transfer leaves the receiver's screen once it is accepted");
      await grace.screenshot(join(work, "app-15-accepted.png"));

      // ---- 13. a shared device, and a queue that is not yours --------------
      // Grace records a transfer back to Ada and does not send it. Then ADA signs in on
      // this same device — which is what happens when a phone is shared, or a rep hands
      // their tablet to a colleague. Every write route attributes the record to the
      // caller in the token, so draining Grace's row under Ada's session would file
      // Grace's sample movement under Ada's name, and nothing downstream could tell.
      await grace.offline(true);
      await grace.click("button[data-transfer]");
      await grace.waitFor(`document.querySelector("#transfer-form") !== null`, { label: "Grace's transfer form" });
      await grace.fill(`#transfer-form input[name="quantity"]`, "1");
      await grace.click("#save-transfer");
      await grace.waitFor(`document.querySelector("button[data-unsend]") !== null`, { label: "Grace's unsent transfer" });

      await grace.evaluate(`localStorage.removeItem("crm.field.session"); return true;`);
      await grace.goto(appUrl);
      await grace.waitFor(`document.querySelector("#dev-token") !== null`, { label: "the sign-in after the session was cleared" });
      await devSignIn(grace, token);

      // STILL OFFLINE, so `/v1/me` has never answered for this session. The device does
      // not know who is in front of it — and the cached identity belongs to the previous
      // rep, so adopting it would have put her name on screen and, worse, stamped
      // anything Ada recorded with Grace's `repProfileId`. Found by this very step: the
      // first version of it waited for the held notice and timed out, because the app had
      // quietly carried on as Grace.
      await grace.waitFor(`/Waiting to know who is signed in/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the unknown-identity notice" });
      ok("a new sign-in with no network does not inherit the previous rep's identity from the cache");
      is(await grace.textOf("header.bar .who"), null, "and shows nobody's name rather than the wrong person's");
      is(await grace.evaluate(`return document.querySelector("button[data-transfer]") !== null;`), false,
        "and offers no stock to move, because the stock on this device is not known to be this rep's");
      await grace.screenshot(join(work, "app-16-unknown.png"));

      await grace.offline(false);
      await grace.waitFor(`/Held for another sign-in/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the held notice" });
      ok("and once it can ask, it says plainly that it is holding somebody else's record");
      // NAMED BEFORE THE SYNC, because every assertion below is about what that sync DID and
      // an absolute count cannot say that. `upsert-by-device-id` means the id this row carries
      // is the ledger's primary key too, so "her row, under Ada's name" is a question about one
      // id rather than about a total — which is the misattribution this chapter exists to catch,
      // stated directly instead of through a proxy that assumes nothing of hers was ever sent.
      const hers = await grace.evaluate(`${READ_OUTBOX}
        return rows.map((r) => ({ id: r.id, kind: r.kind, state: r.state, attempts: r.attempts }));`);
      is(hers.length, 1, "exactly one row of hers is on this device before the other rep syncs");
      const herRowId = hers[0]?.id ?? null;
      // THE GUARD ON THE GUARD. The by-id check below is EMPTY in the passing case — her row
      // never reaches the ledger — so a `herRowId` of `undefined` would match nothing and the
      // assertion would report a clean result for the same reason a broken query does. The id
      // is checked for being an id first, which is what makes the empty answer mean something.
      is(typeof herRowId === "string" && /^[0-9a-f-]{36}$/.test(herRowId), true,
        `and the id those assertions look for is a real one rather than an undefined that matches nothing (${String(herRowId)})`);
      // Hers alone: Ada's device is live and online throughout this chapter, so a whole-ledger
      // count would be a claim about her colleague's queue as well and could move for reasons
      // this section is not about. A row of hers filed under ADA's name is caught by id below,
      // not by this count, which is why narrowing it loses nothing.
      const beforeSync = ledgerMovements().filter((m) => m.rep === "rep-grace");

      await grace.click("#sync");
      await grace.waitFor(`/will not send|Nothing to send|sent/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the sync verdict" });

      // THE PROPERTY, in two halves, and both are about the sync rather than about the run.
      //
      // First: nothing arrived while Ada pressed Sync. A count taken only afterwards cannot
      // tell a row this sync sent from one that was already there — and CI reported exactly
      // that ambiguity once, with a transfer of Grace's in the ledger ATTRIBUTED TO GRACE,
      // which means it went out under her own credentials and not Ada's. The chapter's
      // property held; the assertion standing in for it did not, because it asserted an
      // absolute state. Fourteen local runs, twelve of them contended, have not reproduced the
      // arrival, so the cause is not established and the delta is what the gate asserts now.
      const everything = ledgerMovements();
      const afterSync = everything.filter((m) => m.rep === "rep-grace");
      is(afterSync.length, beforeSync.length,
        `and pressing Sync as the other rep adds nothing of hers to the ledger (before: ${JSON.stringify(beforeSync)} / after: ${JSON.stringify(afterSync)})`);
      // Second: if her row IS in the ledger, it is hers. This is the half that cannot be
      // satisfied by luck — a row filed under ADA's name carries Grace's device id and would
      // be found here no matter when it arrived, which is the failure the chapter is named for.
      const filedAs = everything.filter((m) => m.id === herRowId);
      is(filedAs.filter((m) => m.rep !== "rep-grace"), [],
        `her record is never filed under the wrong name (${JSON.stringify(filedAs)})`);

      const stillQueued = await grace.evaluate(`${READ_OUTBOX}
        return rows.map((r) => ({ kind: r.kind, state: r.state, attempts: r.attempts }));`);
      is(stillQueued.length, 1, "her record is still on the device");
      is(stillQueued[0]?.state, "pending", "pending, not refused — there is nothing wrong with it");
      is(stillQueued[0]?.attempts, 0, "and it has not been tried, so its backoff is untouched for when she signs back in");
      await grace.screenshot(join(work, "app-17-held.png"));
    } finally {
      await graceBrowser.close();
    }

    // ---- 14. the sender takes material back --------------------------------
    // A recall is a new ledger movement, never an edit: the material went out and came
    // back, and both halves stay in the log. Before it existed, a transfer nobody accepted
    // left the quantity in `quantity_in_transit` with no way out.
    await page.click("#refresh");
    await page.waitFor(`document.querySelector("button[data-transfer]") !== null`, { timeoutMs: 20_000, label: "Ada's screen to refresh" });
    await page.click("button[data-transfer]");
    await page.waitFor(`document.querySelector("#transfer-form") !== null`, { label: "the transfer form for the recall case" });
    await page.fill(`#transfer-form input[name="quantity"]`, "1");
    await page.click("#save-transfer");
    await page.waitFor(`document.querySelector("button[data-recall]") !== null`, { timeoutMs: 20_000, label: "the sent transfer, now recallable" });
    ok("a transfer that has LANDED is offered as a recall rather than a cancel, because the server has it now");
    // ONCE THE QUEUE HAS DRAINED, and not before. A transfer can legitimately be both
    // queued and on the server at the same time — a reply lost after the row was written
    // leaves it pending for a retry while the ledger already has it — so asserting this
    // the instant a recall appears is a race, and one run caught it being one. What must
    // be true is the steady state: a transfer the server holds is offered as a recall and
    // not as a cancel, because cancelling would discard this device's copy and leave the
    // server's behind.
    // Until the TRANSFER has left the queue — not until the queue is empty, which it never
    // is: the refused out-of-territory visit from §8 is deliberately still there, kept for
    // a person to look at. An assertion written as "the queue is empty" failed on exactly
    // that, which is the gate telling the truth about a rule the gate had forgotten.
    // Polled on the SCREEN, not on the store. The queue is written before the render that
    // reflects it, so a loop that waits for IndexedDB to be empty and then reads the DOM
    // is racing a repaint — which it lost, once, after passing by luck for two increments.
    for (let i = 0; i < 100; i += 1) {
      const gone = await page.evaluate(
        `${READ_OUTBOX} return rows.every((r) => r.kind !== "transfer") && document.querySelector("button[data-unsend]") === null;`,
      );
      if (gone === true) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const atRecall = await page.evaluate(
      `${READ_OUTBOX} return { unsend: document.querySelector("button[data-unsend]") !== null, recall: document.querySelector("button[data-recall]") !== null, queue: rows.map((r) => r.kind + ":" + r.state) };`,
    );
    is(atRecall.queue.filter((k) => k.startsWith("transfer")), [],
      "no transfer is left on the device once it has been sent");
    is(atRecall.unsend, false,
      `and it is no longer offered as a cancel (queue: ${JSON.stringify(atRecall.queue)})`);
    is(atRecall.recall, true, "while the recall stays on offer, because the server is the one holding it now");
    // BY SENDER AND QUANTITY, not quantity alone. Ada is the only rep whose transfers this
    // section is about, and a stray 1.000 from anybody else would otherwise be picked as
    // `sentAgain[0]` and compared against the id the recall below names — which is how one CI
    // failure turned a single unexplained row into four assertions reading as wrong.
    const sentAgain = transferRows().filter((r) => r.quantity === "1.000" && r.rep === "rep-ada");
    is(sentAgain.length, 1, "the second transfer is in the ledger, which is why it can only be recalled");

    // Decided with no signal, like everything else a rep decides. The recall is queued
    // against a transfer the server already has, so it carries that id and waits for
    // nothing.
    await page.offline(true);
    await page.click("button[data-recall]");
    // An IIFE because `waitFor` takes an EXPRESSION — it wraps what it is given in a
    // `return (…)`, so a multi-statement snippet has to be a call rather than a body.
    await page.waitFor(
      `(async () => { ${READ_OUTBOX} return rows.some((r) => r.kind === "recall"); })()`,
      { label: "the queued recall" },
    );
    const queuedRecall = await page.evaluate(
      `${READ_OUTBOX} const r = rows.find((x) => x.kind === "recall"); return r === undefined ? null : { transferOf: r.transferOf ?? null, dependsOn: r.dependsOn ?? null };`,
    );
    is(queuedRecall?.transferOf, sentAgain[0]?.id, "the queued recall names the transfer it takes back");
    is(queuedRecall?.dependsOn, null, "and waits for nothing, because that transfer has already landed");
    is(transferRows("transfer_recall").length, 0, "with nothing in the ledger while there is no signal");

    await page.offline(false);
    await page.waitFor(`document.querySelector("button[data-recall]") === null`, { timeoutMs: 20_000, label: "the recall to land" });

    const recalls = transferRows("transfer_recall");
    is(recalls.length, 1, "one transfer_recall in crm.sample_transaction");
    is(recalls[0]?.quantity, "1.000", "for the quantity that was in transit, read off the transfer rather than from the client");
    is(holding("rep-ada"), "5.000|0.000", "and the material is back on the sender's balance, out of transit");
    is(holding("rep-grace"), "3.000|0.000", "with the receiver untouched — they never had it");
    await shot("18-recalled");

    // ---- 15. counting the bag, where the bag is -----------------------------
    // A count is the one custody document whose whole purpose is to happen away from a
    // desk, and it is the first thing in this app that is a DOCUMENT rather than a
    // movement: four routes, three of them addressed to an id the device had to mint
    // before there was anywhere to send it.
    await page.offline(true);
    await page.click("#start-count");
    await page.waitFor(`document.querySelector("#count-form") !== null`, { label: "the count form" });

    // THE FIELD IS EMPTY. The expected figure is shown and never pre-filled: a form that
    // arrives holding the answer is one a tired rep taps through, and what that produces is
    // a document saying somebody counted when nobody did.
    const field = await page.evaluate(
      `const i = document.querySelector("#count-form input[name^='count:']"); return { value: i?.value ?? null, shown: i?.closest("li")?.querySelector(".meta")?.textContent?.trim() ?? null };`,
    );
    is(field.value, "", "every count field starts EMPTY, so nothing is confirmed by tapping through");
    is(/device shows 5\.000/.test(String(field.shown)), true, `with the balance shown beside it instead (${String(field.shown).slice(0, 40)})`);
    await shot("19-count-form");

    // A number the ledger cannot hold is refused at the keyboard: inside a queue it is one
    // line's `validation_failed` hours later, which refuses the commit and takes the whole
    // count with it.
    await page.fill(`#count-form input[name="note"]`, "counted in the car park, two cartons, one short");
    await page.fill(`#count-form input[name="count:${lotId}"]`, "4.00001");
    await page.click("#save-count");
    await page.waitFor(`/not numbers the ledger can hold/.test(document.body.textContent ?? "")`, { label: "the refusal" });
    is(await page.evaluate(`${READ_OUTBOX} return rows.filter((r) => r.kind === "count").length;`), 0,
      "a count with an impossible quantity is refused at the keyboard, and queues nothing");
    // THE WORST CASE OF THE SAME DEFECT. A count form can hold a number per lot plus a
    // note; losing all of it to one mistyped digit is the difference between fixing a
    // character and counting the bag again.
    is(await page.evaluate(`return document.querySelector("#count-form input[name=note]")?.value ?? null;`),
      "counted in the car park, two cartons, one short",
      "and a refusal keeps every other field, which on a count form is the whole document");

    // An empty count is not a count of zero.
    await page.fill(`#count-form input[name="count:${lotId}"]`, "");
    await page.click("#save-count");
    await page.waitFor(`/Nothing was counted/.test(document.body.textContent ?? "")`, { label: "the empty-count refusal" });
    is(await page.evaluate(`${READ_OUTBOX} return rows.filter((r) => r.kind === "count_line").length;`), 0,
      "and a count with nothing filled in writes off nothing — a blank field is not a zero");

    // The real count: the rep finds 4 where the device says 5.
    await page.fill(`#count-form input[name="count:${lotId}"]`, "4");
    await page.fill(`#count-form input[name="note"]`, "counted in the car park");
    await page.click("#save-count");
    await page.waitFor(`document.querySelector("button[data-discard-count]") !== null`, { label: "the queued count" });

    const queuedCount = await page.evaluate(
      `${READ_OUTBOX} return rows.filter((r) => r.kind.startsWith("count")).map((r) => ({ kind: r.kind, id: r.id, countOf: r.countOf ?? null, dependsOn: r.dependsOn ?? null, body: r.body }));`,
    );
    is(queuedCount.length, 3, "one count queues THREE rows: the document, a line, and the commit");
    const doc = queuedCount.find((r) => r.kind === "count");
    const line = queuedCount.find((r) => r.kind === "count_line");
    const commit = queuedCount.find((r) => r.kind === "count_commit");
    is(doc?.body?.note, "counted in the car park", "the document carries the note a reviewer reads");
    is(line?.id, `${doc?.id}:${lotId}`, "the line is keyed by (count, lot), the way the server keys its row");
    is(line?.body?.deviceExpectedQuantity, "5.000", "and carries what the DEVICE showed, not only what was counted");
    is(line?.dependsOn, [doc?.id], "the line waits for the document, which the server has never heard of yet");
    // THE DEPENDENCY THAT NEEDED A LIST. A commit that went early would write adjustments
    // for the lots that happened to arrive and leave the rest of the bag unreconciled.
    is(commit?.dependsOn, [doc?.id, line?.id], "and the COMMIT waits for the document AND every line");
    is(countRows().length, 0, "nothing is in crm.sample_count while there is no signal");

    const countedLocally = await page.textOf("li:has(button[data-disburse]) .meta");
    is(/4\.000 on hand/.test(String(countedLocally)), true, `the screen shows what was counted, because that is what the ledger will say (${String(countedLocally).slice(0, 30)})`);
    is(await page.evaluate(`return document.querySelector("#start-count")?.disabled === true;`), true,
      "and a second count cannot be started while this one is unsent — one count is open at a time");

    // SOMETHING MOVES WHILE THE COUNT IS IN THE BAG. A warehouse receipt is confirmed
    // elsewhere — another device, a desk — so by the time the line arrives the server holds
    // 7 where the rep was shown 5 and counted 4. This is the case 0056 exists for.
    const { res: receipt } = await issueAndConfirm({
      lot: lotId,
      quantity: "2",
      issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
      occurredAt: new Date().toISOString(),
    });
    is(receipt.status, 201, "a receipt lands from somewhere else while the count sits unsent on the device");

    // A MANAGER FOR THE BAG. Maya manages T-LIVE, so she is Ada's supervisor and the one person
    // the approver chain (0180) names for this count. She is added HERE, before the count lands,
    // rather than at the seed: the transfer picker above asserts it offers exactly one
    // colleague, and she would have been a second. Before the count lands, so the request
    // raised by the commit names her and tells her.
    sql(`BEGIN;
         SET ROLE crm_app;
         SELECT set_config('app.current_tenant_id', '${tenant}', true);
         INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, erp_employee_id, display_name, status)
         VALUES ('${tenant}', 'rep-maya', 'E-4', 'emp-4', 'Maya Manager', 'active');
         INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         SELECT '${tenant}', t.id, r.id, 'manager', CURRENT_DATE - 1
           FROM crm.territory t, crm.rep_profile r
          WHERE t.tenant_id = '${tenant}' AND t.code = 'T-LIVE' AND r.tenant_id = '${tenant}' AND r.subject = 'rep-maya';
         COMMIT;`);

    await page.offline(false);
    await page.waitFor(`document.querySelector("button[data-discard-count]") === null`, { timeoutMs: 25_000, label: "the count to land" });

    const counts = countRows();
    is(counts.length, 1, "one row in crm.sample_count");
    is(counts[0]?.id, doc?.id, "under the id the DEVICE minted, which is what let the line be addressed at all");
    // SINCE ADR-0018 A DIFFERENCE IS A REQUEST, NOT A WRITE. The commit went last and after
    // every line, so the count reached the server whole; but a rep who adjusts their own bag is
    // creating or destroying stock, so a difference beyond the company's threshold (0 units by
    // default) waits, frozen, for a manager. The gate used to expect `committed` here, which is
    // what the server answered before 0180 — that expectation is what failed, not the app.
    is(counts[0]?.status, "awaiting_approval",
      "waiting for a manager, because the commit went last and a difference is a request (ADR-0018)");
    is(counts[0]?.note, "counted in the car park", "with the note the rep wrote");

    const lines = countLineRows();
    is(lines.length, 1, "one counted line");
    is(lines[0]?.counted, "4.000", "holding what the rep counted");
    is(lines[0]?.expected, "7.000", "the balance the SERVER held when the line arrived");
    is(lines[0]?.deviceExpected, "5.000", "and the balance the DEVICE had shown them when they counted");
    // The pair is the finding: the rep saw a variance of 1 and the ledger reconciled 3,
    // and the 2 in between is the receipt that landed while the count was in a bag. One
    // column could not have said that, and letting the device overwrite the server's figure
    // would have hidden it.
    is(lines[0]?.variance, "-3.000", "so the reviewer sees the variance against what was held");
    is(lines[0]?.deviceVariance, "-1.000", "AND the variance the counter could actually see");

    // NOTHING HAS MOVED YET. The request carries the figures the manager will see, and the
    // ledger, the balance and the ERP hear of nothing until somebody other than the rep says yes.
    const request = countAdjustmentRequests();
    is(request.length, 1, "one adjustment request, raised by the commit");
    is(request[0]?.status, "pending", "pending, because nobody has decided it");
    is(request[0]?.countId, doc?.id, "for the count the device minted");
    is(request[0]?.requestedBy, "rep-ada", "requested by the rep who committed the count");
    is(request[0]?.reasons, "{over_threshold}", "because the difference is over the company's threshold");
    is(adjustmentRows().length, 0, "and no adjustment in the ledger while it waits");
    is(holding("rep-ada"), "7.000|0.000", "so the balance still says what the books say");
    is(managerNoticeCount(), "1", "and the rep's manager was told, once, that a count is waiting for her");
    await page.click("#refresh");
    await page.waitFor(`/waiting for your manager/.test(document.body.textContent ?? "")`,
      { timeoutMs: 20_000, label: "the rep's own screen to say the count is waiting" });
    is(await page.evaluate(`return document.querySelector("#start-count")?.disabled === true;`), true,
      "and the rep cannot start another count while this one waits, because its difference would be counted twice");

    // ---- 15b. the manager approves the difference -------------------------
    if (managerToken === undefined) {
      fail("CRM_FIELD_TOKEN_MANAGER is not set, so nobody can approve the count");
    } else {
      const managerBrowser = await launchBrowser();
      const maya = await newPage(managerBrowser);
      try {
        await maya.goto(appUrl);
        await maya.waitFor(`document.querySelector("#app")?.getAttribute("aria-busy") === "false"`, { label: "the manager's app to boot" });
        await devSignIn(maya, managerToken, "the manager to sign in");
        await maya.evaluate(`location.hash = "#/team/count-approvals"; return true;`);
        await maya.waitFor(`document.querySelector("button[data-ca-approve]") !== null`,
          { timeoutMs: 20_000, label: "the count on the manager's approval queue" });
        const offeredCount = await maya.evaluate(`
          const b = document.querySelector("button[data-ca-approve]");
          return b?.closest("li")?.textContent?.replace(/\\s+/g, " ").trim() ?? null;`);
        is(/counted 4(\.000)?, expected 7(\.000)?, difference -3(\.000)?/.test(String(offeredCount)), true,
          `the manager sees what was counted against what was held, and the difference (${String(offeredCount).slice(0, 90)})`);
        is(/manager/.test(String(offeredCount)), true, "as the rep's manager");
        await maya.screenshot(join(work, "app-20a-count-to-approve.png"));
        await maya.fill(`input[name^="ca-note-"]`, "two cartons were damaged in transit; agreed");
        await maya.click("button[data-ca-approve]");
        await maya.waitFor(`document.querySelector("button[data-ca-approve]") === null && /Nothing is waiting for you/.test(document.body.textContent ?? "")`,
          { timeoutMs: 20_000, label: "the approval to land and the queue to empty" });
        ok("the manager approved it from her own device, and her queue is empty");
      } finally {
        await managerBrowser.close();
      }
    }

    const decided = countAdjustmentRequests();
    is(decided[0]?.status, "approved", "the request is approved");
    is(decided[0]?.decidedBy, "rep-maya", "by the manager, from her token");
    is(decided[0]?.decidedAs, "supervisor", "as the rep's supervisor");
    is(decided[0]?.note, "two cartons were damaged in transit; agreed", "with the note she wrote");
    is(countRows()[0]?.status, "committed", "and the count is committed now, by the approval");

    const adjustments = adjustmentRows();
    is(adjustments.length, 1, "one adjustment in the ledger, not an edit to a balance");
    is(adjustments[0]?.kind, "adjustment_out", "out, because the bag held less than the books");
    is(adjustments[0]?.quantity, "3.000", "for the difference against what was HELD, so the balance ends at what was counted");
    is(adjustments[0]?.count_id, doc?.id, "linked to the count that found it, structurally rather than in prose");
    is(holding("rep-ada"), "4.000|0.000", "and the balance is exactly what the rep counted");
    ok("the count reconciled a balance it had never seen, which is the whole point of counting offline");
    await shot("20-counted");

    // The device learns the count is settled on its next read of the server.
    await page.click("#refresh");
    await page.waitFor(`document.querySelector("#start-count")?.disabled === false`,
      { timeoutMs: 20_000, label: "the count button to come back after the approval" });
    is(await page.evaluate(`return document.querySelector("#start-count")?.disabled === true;`), false,
      "and another count can be started now that this one is settled");

    // ---- 16. expired stock, and getting it out of custody ------------------
    // Expired stock in a rep's bag is the most common sample-audit finding there is, and
    // the write-off is the only thing that ends it. The obligation this clears was raised
    // by the REAL nightly sweep in §6b, not by a fixture — an obligation the gate wrote
    // itself would prove nothing about the one a rep actually sees.
    // The stale stock arrives now rather than at the start of the run, so that every chapter
    // before this one is about one lot. Received TWENTY DAYS AGO, fifteen days before the
    // lot expired — which is the only honest way to hold expired stock: 0020 refuses a
    // receipt of it outright, because a warehouse that ships expired material takes it back.
    const { res: staleReceipt } = await issueAndConfirm({
      lot: expiredLot,
      quantity: "6",
      issuedAt: new Date(Date.now() - 21 * 86_400_000).toISOString(),
      occurredAt: new Date(Date.now() - 20 * 86_400_000).toISOString(),
    });
    is(staleReceipt.status, 201, "stock received while it was still in date goes stale in the bag");

    const { res: refusedToday, issueId: refusedIssue } = await issueAndConfirm({
      lot: expiredLot,
      quantity: "1",
      issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
      occurredAt: new Date().toISOString(),
    });
    is(refusedToday.status, 409, "while receiving it TODAY is refused — that is what makes the back-dated one honest");
    // The refused issue would otherwise sit on the rep's screen as a delivery to check; in a
    // real tenant a manager settles it, and this chapter is about the stale stock, not that.
    // Settled the way a tenant settles it, not deleted: a sample issue is a custody record and
    // 0082's guard refuses a DELETE (which this line used to attempt, failing the whole gate).
    // The rep reports nothing usable arrived, and a colleague resolves it as nothing received —
    // the only path out of `awaiting_receipt` the guard allows that puts nothing in the bag.
    sql(`UPDATE crm.sample_issue
            SET status = 'disputed', discrepancy_id = gen_random_uuid(), discrepancy_kind = 'damaged',
                discrepancy_received_quantity = 0, discrepancy_note = 'expired on arrival (live gate)',
                disputed_by = rep_profile_id, disputed_at = now()
          WHERE id = '${refusedIssue}'`);
    sql(`UPDATE crm.sample_issue i
            SET status = 'resolved', resolution = 'nothing_received', resolved_quantity = 0,
                resolution_note = 'expired on arrival (live gate)', resolved_by = g.id, resolved_at = now()
           FROM crm.rep_profile g
          WHERE i.id = '${refusedIssue}' AND g.tenant_id = i.tenant_id AND g.subject = 'rep-grace'`);

    // The REAL nightly sweep raises the obligation. One written by this gate would prove
    // nothing about the one a rep actually sees.
    const firstSweep = sweepAsOf(new Date().toISOString());
    is(/"opened":1/.test(firstSweep), true, `the sweep raises one disposal obligation (${firstSweep.slice(0, 50)})`);

    await page.click("#refresh");
    // Waiting for the SECTION, not for a write-off button: the stock list already has one
    // for the other lot, so that condition was true before the refresh had happened and the
    // assertions below ran against the previous render.
    await page.waitFor(`/To dispose of/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the disposal list" });

    // Scoped to the disposal SECTION. The stale lot is also a holding now, so a document-wide
    // text search would answer with whichever row came first and the assertion would be
    // about the stock list instead of the deadline.
    const obligation = await page.evaluate(`
      const heading = [...document.querySelectorAll("h2")].find((h) => /To dispose of/.test(h.textContent ?? ""));
      const li = [...(heading?.parentElement?.querySelectorAll("li") ?? [])].find((n) => /LOT-STALE-1/.test(n.textContent ?? ""));
      return { name: li?.querySelector(".name")?.textContent?.trim() ?? null, meta: li?.querySelector(".meta")?.textContent?.trim() ?? null };`);
    is(/LOT-STALE-1/.test(String(obligation.name)), true, `the rep is shown what they must dispose of (${String(obligation.name)})`);
    is(/6\.000 on hand/.test(String(obligation.meta)), true, "with how much of it they are carrying");
    is(/expired/.test(String(obligation.meta)) && /day\(s\) left|OVERDUE/.test(String(obligation.meta)), true,
      `and the deadline, in days rather than a date to work out (${String(obligation.meta).slice(0, 70)})`);
    await shot("21-obligations");

    // OFFLINE, which is where a rep stands when they find it.
    await page.offline(true);
    await page.click(`button[data-write-off="${expiredLot}"]`);
    await page.waitFor(`document.querySelector("#write-off-form") !== null`, { label: "the write-off form" });
    is(await page.evaluate(`return document.querySelector("#write-off-form select[name=kind]")?.value ?? null;`),
      "expiry_writeoff",
      "the form opened from a disposal obligation defaults to EXPIRED, not destroyed — the two are kept apart");
    is(await page.evaluate(`return document.querySelector("#write-off-form input[name=quantity]")?.value ?? null;`), "",
      "and the quantity starts empty: this is the screen that records material no longer existing");

    // A reason is the only record of WHY regulated material is gone, so an empty one is
    // refused here rather than hours later as a 422 from inside a queue.
    await page.fill(`#write-off-form input[name="quantity"]`, "6");
    await page.click("#save-write-off");
    await page.waitFor(`/reason is required/.test(document.body.textContent ?? "")`, { label: "the missing-reason refusal" });
    is(await page.evaluate(`${READ_OUTBOX} return rows.filter((r) => r.kind === "write_off").length;`), 0,
      "a write-off with no reason is refused at the keyboard, and queues nothing");

    // More than the rep holds is refused too: the database would refuse it anyway, and by
    // then the box is already in a bin.
    const REASON = "expired, binned at the depot per SOP-14, witnessed by QA";
    await page.fill(`#write-off-form input[name="quantity"]`, "99");
    await page.fill(`#write-off-form input[name="reason"]`, REASON);
    await page.click("#save-write-off");
    await page.waitFor(`/cannot be written off/.test(document.body.textContent ?? "")`, { label: "the over-balance refusal" });

    // AND THE TYPED REASON IS STILL THERE. Found by this very step: every refusal goes
    // through `render()`, which replaces the DOM, so the rep was told to fix one field and
    // silently lost the other — the same defect the signature had, in the part of the form
    // nobody had checked. What a retyped reason says is shorter every time, and for a
    // write-off the reason is the only record of why the material is gone.
    const kept = await page.evaluate(`
      const f = document.querySelector("#write-off-form");
      return { reason: f?.querySelector("[name=reason]")?.value ?? null, quantity: f?.querySelector("[name=quantity]")?.value ?? null, kind: f?.querySelector("[name=kind]")?.value ?? null };`);
    is(kept.reason, REASON, "a refusal does not wipe what the rep already typed");
    is(kept.quantity, "99", "including the field it is complaining about, so they can see what they entered");
    is(kept.kind, "expiry_writeoff", "and the choice they made stays chosen");

    await page.fill(`#write-off-form input[name="quantity"]`, "6");
    await page.click("#save-write-off");
    // Scoped to the message, not the body: "written off" is also the name of an option in
    // this very form, so a document-wide match was true before anything had been saved.
    await page.waitFor(`/Saved on this device/.test(document.querySelector("p.good")?.textContent ?? "")`, { label: "the queued write-off" });

    const queuedWriteOff = await page.evaluate(
      `${READ_OUTBOX} const w = rows.find((r) => r.kind === "write_off"); return w === undefined ? null : { kind: w.body.kind, quantity: w.body.quantity, reason: w.body.reason, occurredAt: w.body.occurredAt };`,
    );
    is(queuedWriteOff?.kind, "expiry_writeoff", "the queued row says which of the two things happened");
    is(queuedWriteOff?.quantity, "6", "for the quantity the rep entered");
    is(/SOP-14/.test(String(queuedWriteOff?.reason)), true, "carrying the reason an inspector will read");
    is(writeOffRows().length, 0, "and nothing is in the ledger while there is no signal");

    // The obligation is still listed — only the sweep can close it — but it no longer shows
    // a deadline, because the rep has dealt with it and a screen that kept counting days
    // would be chasing them for work they have done.
    const afterQueue = await page.evaluate(`
      const heading = [...document.querySelectorAll("h2")].find((h) => /To dispose of/.test(h.textContent ?? ""));
      const li = [...(heading?.parentElement?.querySelectorAll("li") ?? [])].find((n) => /LOT-STALE-1/.test(n.textContent ?? ""));
      return { meta: li?.querySelector(".meta")?.textContent?.trim() ?? null, button: li?.querySelector("button[data-write-off]") !== null };`);
    is(/waiting to send|dealt with/.test(String(afterQueue.meta)), true,
      `the obligation says it has been dealt with rather than showing a deadline (${String(afterQueue.meta).slice(0, 70)})`);
    is(afterQueue.meta !== null && afterQueue.button === false, true,
      "and offers no second disposal, which would be refused or hit a different carton");

    await page.offline(false);
    await page.waitFor(`(async () => { ${READ_OUTBOX} return rows.every((r) => r.kind !== "write_off"); })()`, { timeoutMs: 25_000, label: "the write-off to land" });

    const written = writeOffRows();
    is(written.length, 1, "one write-off in crm.sample_transaction");
    is(written[0]?.kind, "expiry_writeoff", "of the kind the rep chose");
    is(written[0]?.quantity, "6.000", "for the whole of what they held");
    is(/SOP-14/.test(String(written[0]?.reason)), true, "with the reason stored against the movement");
    is(holding("rep-ada", expiredLot), "0.000|0.000", "and the stock is out of custody");

    // STILL OPEN, and that is correct rather than a bug: the nightly sweep is what closes
    // an obligation, and it attributes the resolution from the ledger rather than trusting
    // whoever says they dealt with it.
    is(obligationRows()[0]?.status === "open" || obligationRows()[0]?.status === "overdue", true,
      "the obligation is still open until the sweep confirms it from the ledger");
    await shot("22-written-off");

    // THE SWEEP, RUN THREE DAYS LATE — a weekend, a paused scheduler, a device that synced
    // slowly. This is the case 0057 exists for.
    const late = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const sweep = sweepAsOf(late);
    is(/"resolved":1/.test(sweep), true, `the late sweep closes the obligation (${sweep.slice(0, 60)})`);
    const settled = obligationRows()[0];
    is(settled?.status, "resolved", "resolved");
    is(settled?.resolution, "written_off", "attributed from the LEDGER — written off, not guessed");
    // The date is the one that matters. Before 0057 this was the sweep's own date, so a
    // disposal done today and swept on Friday was recorded as having happened on Friday —
    // the difference between inside a deadline and past it, in the one field an audit of
    // lateness reads.
    is(settled?.resolved_on, new Date().toISOString().slice(0, 10),
      "and dated the day the material actually left, not the day the sweep noticed");
    is(settled.resolved_on <= String(settled.due_by), true,
      `which is inside the deadline it was given (${settled?.resolved_on} <= ${settled?.due_by})`);

    // ---- 17. back to the warehouse, and the one write the ERP must hear -----
    // Every other thing a rep records here is CRM-only: the material had already left the
    // warehouse, so the ERP's balance was already right. A return puts it back, which the
    // ERP has to be told about — and that message can fail on its own while the return
    // itself is perfectly recorded. This chapter is really about that gap.
    // No refresh first, deliberately: the previous chapter's refresh already loaded the
    // holdings with `last_received_from`, and clicking Refresh here and then immediately
    // going offline left a read in flight whose failure message overwrote the assertion
    // below — which is how the misleading contract-mismatch message was found.
    await page.offline(true);
    await page.click(`button[data-return="${lotId}"]`);
    await page.waitFor(`document.querySelector("#return-form") !== null`, { label: "the return form" });

    // THE DEPOT IS CHOSEN FROM A LIST AND NEVER TYPED. It used not to be a choice at all:
    // with no warehouse list, the only destination a device could name without inventing
    // one was `last_received_from`, so this form showed it and offered nothing. The list
    // (0058) makes it a choice, and the three properties that matter are all on this screen
    // — the open depots are offered, the closed one is not, and the lot's own origin is
    // pre-selected so the common case is still one tap.
    const form = await page.evaluate(`
      const f = document.querySelector("#return-form");
      const sel = f?.querySelector('select[name="warehouse"]');
      return {
        text: f?.textContent?.replace(/\\s+/g, " ").trim() ?? null,
        fields: [...(f?.querySelectorAll("input[name], select[name]") ?? [])].map((e) => e.name),
        options: [...(sel?.options ?? [])].map((o) => o.value),
        labels: [...(sel?.options ?? [])].map((o) => o.textContent?.replace(/\\s+/g, " ").trim()),
        selected: sel?.value ?? null,
      };`);
    is(form.fields.includes("warehouse"), true,
      `the return offers a depot to pick (${JSON.stringify(form.fields)})`);
    is(form.options, ["", "wh-live-1", "wh-live-2"],
      "the open depots the ERP told us about, and no third option");
    is(form.options.includes("wh-live-x"), false,
      "the closed depot is not on offer — the write refuses it, so the screen must not suggest it");
    is(form.selected, "wh-live-1",
      "and the depot this lot came from is pre-selected, so the common case is unchanged");
    is(/where this lot came from/.test(String(form.labels.join(" "))), true,
      `with that option saying why it is the default (${JSON.stringify(form.labels[1])})`);
    is(form.fields.includes("erpWarehouseId"), false,
      "and still no free-text field for an ERP id: the picked value is checked against the list, here and again by the server");

    await page.fill(`#return-form input[name="quantity"]`, "99");
    await page.click("#save-return");
    // Polled and then ASSERTED with what it actually saw, rather than waited for: a
    // `waitFor` on this failed once and told me only that its last value was `false`, which
    // is the shape of failure the deploy-smoke gate taught me not to leave lying around.
    let refusal = null;
    for (let i = 0; i < 50; i += 1) {
      refusal = await page.evaluate(`return document.querySelector("p.error")?.textContent?.trim() ?? null;`);
      if (refusal !== null && /cannot be sent back/.test(String(refusal))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    is(/You are carrying 4\.000 of LOT-FIELD-1, so 99 cannot be sent back/.test(String(refusal)), true,
      `a return of more than the rep holds is refused at the keyboard (${String(refusal)})`);

    await page.fill(`#return-form input[name="quantity"]`, "1");
    await page.fill(`#return-form input[name="reason"]`, "surplus, going back to the depot");
    await page.click("#save-return");
    await page.waitFor(`/Saved on this device/.test(document.querySelector("p.good")?.textContent ?? "")`, { label: "the queued return" });

    const queuedReturn = await page.evaluate(
      `${READ_OUTBOX} const r = rows.find((x) => x.kind === "return_to_warehouse"); return r === undefined ? null : { quantity: r.body.quantity, warehouse: r.body.erpWarehouseId, reason: r.body.reason };`,
    );
    is(queuedReturn?.quantity, "1", "the queued return carries the quantity");
    is(queuedReturn?.warehouse, "wh-live-1", "and the depot, which the form had pre-selected from the lot's own origin");
    is(returnRows().length, 0, "with nothing in the ledger while there is no signal");

    await page.offline(false);
    await page.waitFor(`(async () => { ${READ_OUTBOX} return rows.every((r) => r.kind !== "return_to_warehouse"); })()`, { timeoutMs: 25_000, label: "the return to land" });

    const returned = returnRows();
    is(returned.length, 1, "one return_to_warehouse in crm.sample_transaction");
    is(returned[0]?.quantity, "1.000", "for the quantity the rep sent back");
    is(returned[0]?.warehouse, "wh-live-1", "addressed to the depot it came from");
    is(/surplus/.test(String(returned[0]?.reason)), true, "with the reason, which whoever receives it reads");
    is(holding("rep-ada"), "3.000|0.000", "and the stock has left the rep's balance");

    // THE MIRROR. This is the only movement in the whole run that produces one, and the
    // ERP's own stock figures are wrong until it is delivered.
    const mirror = mirrorRows();
    is(mirror.length, 1, "one ERP write was enqueued for it — a StockMovement the warehouse needs");
    is(mirror[0]?.entity, "StockMovement", "of the entity the ERP knows");
    is(mirror[0]?.state, "pending", "waiting for the relay, which this harness does not run");
    is(mirror[0]?.payload_warehouse, "wh-live-1", "carrying the same warehouse");
    is(mirror[0]?.payload_quantity, "1", "and the quantity as a NUMBER, not the text Postgres hands over");
    await shot("23-returned");

    // ---- 18. when the ERP never hears about it -----------------------------
    // The relay is not running here, so the gate plays its verdict: this is the row marked
    // DEAD after the ERP refused it enough times. A fixture, labelled as one — what is
    // under test is the client's handling, and the relay's own giving-up is covered by its
    // own suites.
    sql(`UPDATE crm.outbox SET state = 'dead', dead_at = now(),
            dead_reason = 'ERP rejected the StockMovement: warehouse wh-live-1 is closed for receipts'
          WHERE tenant_id = '${tenant}' AND entity = 'StockMovement'
            AND payload->>'movement_type' = 'receipt'`);

    await page.click("#refresh");
    await page.waitFor(`/The ERP has not been told/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the failed-write notice" });
    const failed = await page.evaluate(`
      const heading = [...document.querySelectorAll("h2")].find((h) => /The ERP has not been told/.test(h.textContent ?? ""));
      const li = heading?.parentElement?.querySelector("li");
      return { name: li?.querySelector(".name")?.textContent?.trim() ?? null, meta: li?.querySelector(".meta")?.textContent?.trim() ?? null, retry: li?.querySelector("button[data-retry-erp]") !== null };`);
    is(failed.name, "StockMovement create", "the rep is told WHAT the ERP never heard about");
    is(/closed for receipts/.test(String(failed.meta)), true,
      `in the ERP's own words rather than as an error code (${String(failed.meta).slice(0, 60)})`);
    is(failed.retry, true, "with something they can do about it");
    ok("a return that is recorded here but never reaches the ERP is VISIBLE, which is the whole point of the section");
    await shot("24-erp-not-told");

    await page.click("button[data-retry-erp]");
    await page.waitFor(`document.querySelector("button[data-retry-erp]") === null`, { timeoutMs: 20_000, label: "the retry" });
    const revived = mirrorRows();
    is(revived[0]?.state, "pending", "pressing it puts the write back in the queue, with the same payload");
    is(revived[0]?.revive_count, "1", "and counts that somebody has already asked once");
    ok("the retry re-sends rather than edits, which is what helps when the ERP side has changed and nothing else");

    // ---- 19. stock that came from a colleague goes back to a depot ----------
    // THE GAP THE WAREHOUSE LIST CLOSED, measured on the device that had it. Grace holds
    // 3 of LOT-FIELD-1 and every unit of it arrived by TRANSFER — she has no receipt of her
    // own, so `last_received_from` is null for her and there was no destination this app
    // could name. ADR-0001 recorded the consequence: the device offered only the write-off,
    // and said so on screen. A write-off destroys material a depot could have put back on a
    // shelf, so the honest exit was the wasteful one.
    //
    // A third browser, with its own profile — her own IndexedDB and her own localStorage.
    // The earlier one was closed at the end of §13, and reusing this browser's profile
    // would be the shared-device case, which §13 already covers.
    const returnBrowser = await launchBrowser();
    const graceReturns = await newPage(returnBrowser);
    try {
      await graceReturns.goto(appUrl);
      await graceReturns.waitFor(`document.querySelector("#app")?.getAttribute("aria-busy") === "false"`, { label: "Grace's second device to boot" });
      await devSignIn(graceReturns, token2);
      await graceReturns.waitFor(`document.querySelector("button[data-return]") !== null`, { timeoutMs: 20_000, label: "Grace's stock" });

      // The premise, checked rather than assumed: nothing in the ledger names a depot for
      // this rep's stock, because no depot ever sent it to her.
      is(graceReceipts(), 0, "the receiving rep has no receipt of her own — every unit she holds arrived by transfer");
      is(holding("rep-grace"), "3.000|0.000", "and she holds the three she accepted");

      await graceReturns.click("button[data-return]");
      await graceReturns.waitFor(`document.querySelector("#return-form") !== null`, { label: "Grace's return form" });
      const graceForm = await graceReturns.evaluate(`
        const f = document.querySelector("#return-form");
        const sel = f?.querySelector('select[name="warehouse"]');
        return {
          text: f?.textContent?.replace(/\\s+/g, " ").trim() ?? null,
          options: [...(sel?.options ?? [])].map((o) => o.value),
          selected: sel?.value ?? null,
        };`);
      is(graceForm.options, ["", "wh-live-1", "wh-live-2"], "the same two open depots are offered to her");
      is(graceForm.selected, "", "with NOTHING pre-selected, because no depot has a claim to be the default");
      is(/reached you from a colleague/.test(String(graceForm.text)), true,
        `and the screen says why she has to pick (${String(graceForm.text).slice(0, 80)})`);

      // Refused without a pick, which is the whole reason nothing is pre-selected: a
      // default depot would be a guess with a lorry attached.
      await graceReturns.fill(`#return-form input[name="quantity"]`, "1");
      await graceReturns.click("#save-return");
      let unpicked = null;
      for (let i = 0; i < 50; i += 1) {
        unpicked = await graceReturns.evaluate(`return document.querySelector("p.error")?.textContent?.trim() ?? null;`);
        if (unpicked !== null && /Pick the depot/.test(String(unpicked))) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      is(/Pick the depot this material is going back to/.test(String(unpicked)), true,
        `a return with no depot chosen is refused at the keyboard (${String(unpicked)})`);
      // AND THE TYPED QUANTITY SURVIVED the refusal, which is the defect this run found in
      // the write-off form and the reason `formDraft` exists.
      is(await graceReturns.evaluate(`return document.querySelector('#return-form input[name="quantity"]')?.value ?? null;`), "1",
        "and the quantity she typed is still in the box");

      // Offline, like every other decision in this app.
      await graceReturns.offline(true);
      await graceReturns.fill(`#return-form select[name="warehouse"]`, "wh-live-2");
      await graceReturns.fill(`#return-form input[name="reason"]`, "handed over at a congress, going back to my own depot");
      await graceReturns.click("#save-return");
      await graceReturns.waitFor(`/Saved on this device/.test(document.querySelector("p.good")?.textContent ?? "")`, { label: "Grace's queued return" });
      const queuedHers = await graceReturns.evaluate(
        `${READ_OUTBOX} const r = rows.find((x) => x.kind === "return_to_warehouse"); return r === undefined ? null : { quantity: r.body.quantity, warehouse: r.body.erpWarehouseId, by: r.createdBy ?? null };`,
      );
      is(queuedHers?.warehouse, "wh-live-2", "the queued return carries the depot SHE picked, not the one the lot's history names");
      is(/DEPOT-2/.test(String(await graceReturns.evaluate(`return document.querySelector("p.good")?.textContent ?? "";`))), true,
        "and the confirmation names it by its code, which is what she recognises");

      await graceReturns.offline(false);
      await graceReturns.waitFor(`(async () => { ${READ_OUTBOX} return rows.every((r) => r.kind !== "return_to_warehouse"); })()`, { timeoutMs: 25_000, label: "Grace's return to land" });

      const bothReturns = returnRows();
      is(bothReturns.length, 2, "two returns in the ledger for this run");
      is(bothReturns[1]?.warehouse, "wh-live-2",
        "and the second is addressed to a depot that never sent this material anywhere — which was impossible before the list existed");
      is(holding("rep-grace"), "2.000|0.000", "her balance is down by what she sent back");
      // Still no receipt of her own: a RETURN is not a receipt, so the premise this chapter
      // started from is still true after it. The list, not the ledger, is what made the
      // return addressable.
      is(graceReceipts(), 0, "and she still has no receipt of her own — the depot list is what made the return possible, not a backdated history");

      const mirrors = mirrorRows();
      is(mirrors.length, 2, "the ERP has a second StockMovement waiting, because this stock re-enters its books too");
      is(mirrors[1]?.payload_warehouse, "wh-live-2", "posted against the depot she chose");
      is(mirrors[1]?.state, "pending", "and queued, like the first");
      await graceReturns.screenshot(join(work, "app-25-returned-by-transfer.png"));
    } finally {
      await returnBrowser.close();
    }

    // ---- 20. the rule everyone is measured against, and who changed it -----
    // THE FIRST ADMINISTRATIVE SCREEN IN THIS APP, and the first consumer of a route that
    // has existed since 0023 with "so a client can decide which admin screens to show" in
    // its own comment: `GET /v1/me/roles`. Ada holds the compliance grant (granted by
    // Grace — nobody grants themselves one), so she is offered the form; Grace is not, and
    // the server refuses her even if she asks.
    await page.click("#refresh");
    // Waited on the RULE, not on the heading. The section renders either way — with "this
    // device has not been told the tenant's disposal policy yet" until the read answers —
    // so a wait on the heading is true before the fetch that fills it, which is the shape
    // of race this gate has now caught three times. It caught it here too, on Grace's
    // screen below, where the heading was present and the policy was not.
    await page.waitFor(`/day\\(s\\) to dispose of expired stock/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the policy itself" });

    const policyBefore = await page.evaluate(`
      const h = [...document.querySelectorAll("h2")].find((x) => /Disposal policy/.test(x.textContent ?? ""));
      const sec = h?.parentElement;
      return {
        text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null,
        canChange: sec?.querySelector("#edit-policy") !== null,
        history: sec?.querySelector("details") !== null,
      };`);
    is(/30 day\(s\) to dispose of expired stock/.test(String(policyBefore.text)), true,
      `the rep is shown the deadline they are held to (${String(policyBefore.text).slice(0, 70)})`);
    is(/Nobody has changed this/.test(String(policyBefore.text)), true,
      "and told nobody has changed it — printed as itself, not as a blank where a name would go");
    is(policyBefore.history, false, "with no history section, because there is no history yet");
    is(policyBefore.canChange, true, "and the compliance officer is offered the change — the roles route decides, not a guess");

    // Changed with a reason, which is the whole increment. Before 0059 the write was an
    // UPDATE that moved `updated_at` and nothing else.
    await page.click("#edit-policy");
    await page.waitFor(`document.querySelector("#policy-form") !== null`, { label: "the policy form" });
    const prefilled = await page.evaluate(
      `return { grace: document.querySelector('#policy-form input[name="graceDays"]')?.value ?? null,
                promo: document.querySelector('#policy-form select[name="autoWriteoffPromo"]')?.value ?? null };`,
    );
    is(prefilled.grace, "30", "the form opens on what is in force rather than on empty boxes");
    is(prefilled.promo, "no", "including the switch, so changing one knob cannot silently restate the other");

    // A change with no reason is refused ON THE DEVICE, with the typed value still there.
    await page.fill(`#policy-form input[name="graceDays"]`, "7");
    await page.click("#save-policy");
    let noReason = null;
    for (let i = 0; i < 50; i += 1) {
      noReason = await page.evaluate(`return document.querySelector("p.error")?.textContent?.trim() ?? null;`);
      if (noReason !== null && /Say why/.test(String(noReason))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    is(/Say why, in a sentence/.test(String(noReason)), true,
      `a change with no reason is refused at the keyboard (${String(noReason).slice(0, 60)})`);
    is(await page.evaluate(`return document.querySelector('#policy-form input[name="graceDays"]')?.value ?? null;`), "7",
      "and the typed grace period is still in the box");
    is(policyChangeRows().length, 0, "with nothing recorded, so a refused change leaves no trace to explain away");

    await page.fill(`#policy-form input[name="reason"]`, "seven days from now on, after the Q3 inspection finding");
    await page.click("#save-policy");
    await page.waitFor(`/Recorded, with your name/.test(document.querySelector("p.good")?.textContent ?? "")`, { timeoutMs: 20_000, label: "the recorded change" });

    const changes = policyChangeRows();
    is(changes.length, 1, "one row in crm.disposal_policy_change");
    is(changes[0]?.from, "30", "carrying what the grace period WAS — stamped by the database, not claimed by the client");
    is(changes[0]?.to, "7", "and what it became");
    is(changes[0]?.who, "Ada Lovelace", "attributed to the officer in the token, never to a name in the body");
    is(/Q3 inspection/.test(String(changes[0]?.reason)), true, "with the reason she gave, which is the authority the deadline now rests on");
    is(policyRow()?.grace, "7", "and crm.disposal_policy agrees, because it is a projection of that row");

    // The direct UPDATE the old write used to be, refused by the database itself. This
    // harness's psql runs as the SUPERUSER, which bypasses RLS — and the refusal still
    // lands, because a trigger is not a permission. That is exactly the guarantee being
    // measured: the policy cannot be changed without a change row by anybody, including
    // whoever holds the application password, which is the hole 0023's header named.
    let direct = "ACCEPTED";
    try {
      sql(`UPDATE crm.disposal_policy SET grace_days = 1 WHERE tenant_id = '${tenant}'`);
    } catch (err) {
      direct = String(err.stderr ?? err.message ?? "");
    }
    is(/cannot be updated directly/.test(direct), true,
      `the UPDATE this write used to be is refused by the database (${direct.replace(/\s+/g, " ").slice(0, 80)})`);
    is(policyRow()?.grace, "7", "so the policy still equals the last row of its log");

    const policyAfter = await page.evaluate(`
      const h = [...document.querySelectorAll("h2")].find((x) => /Disposal policy/.test(x.textContent ?? ""));
      const sec = h?.parentElement;
      return { text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null };`);
    is(/7 day\(s\) to dispose/.test(String(policyAfter.text)), true, "the screen shows the new deadline");
    is(/Set by Ada Lovelace/.test(String(policyAfter.text)), true, "and who set it");
    is(/30 → 7 day\(s\)/.test(String(policyAfter.text)), true, "with the history reading as a change rather than as a value");
    await shot("25-policy");

    // AND THE REP WHO MAY NOT. Grace holds no grant: no form on her screen, and the server
    // refuses her if she asks anyway — which is the half a screen can never enforce.
    const policyBrowser = await launchBrowser();
    const gracePolicy = await newPage(policyBrowser);
    try {
      await gracePolicy.goto(appUrl);
      await gracePolicy.waitFor(`document.querySelector("#app")?.getAttribute("aria-busy") === "false"`, { label: "Grace's third device to boot" });
      await devSignIn(gracePolicy, token2);
      await gracePolicy.waitFor(`/day\\(s\\) to dispose of expired stock/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the policy on Grace's screen" });
      const hers = await gracePolicy.evaluate(`
        const h = [...document.querySelectorAll("h2")].find((x) => /Disposal policy/.test(x.textContent ?? ""));
        const sec = h?.parentElement;
        return { text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null, canChange: sec?.querySelector("#edit-policy") !== null };`);
      is(/7 day\(s\) to dispose/.test(String(hers.text)), true, "a rep with no grant sees the same rule");
      is(/Set by Ada Lovelace/.test(String(hers.text)), true, "and who set it, because it is the rule she is measured against");
      is(hers.canChange, false, "but is offered no way to change it");
      const refused = await gracePolicy.evaluate(`
        const s = JSON.parse(localStorage.getItem("crm.field.session"));
        const res = await fetch("/v1/admin/samples/disposal-policy", {
          method: "PUT",
          headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)}, "content-type": "application/json" },
          body: JSON.stringify({ graceDays: 365, reason: "a rep with no grant trying it on" }),
        });
        return { status: res.status, body: await res.text() };`);
      is(refused.status, 403, "and the server refuses her even when the screen is bypassed — the grant is the rule, not the button");
      is(/compliance/.test(String(refused.body)), true, "naming the role she would need");
      is(policyRow()?.grace, "7", "with the policy untouched");
      is(policyChangeRows().length, 1, "and still exactly one change in the log");
      await gracePolicy.screenshot(join(work, "app-26-policy-readonly.png"));
    } finally {
      await policyBrowser.close();
    }

    // ---- 21. who changed this tenant's SETTINGS, and why -------------------
    // THE SECOND ADMINISTRATIVE SCREEN, and a different guarantee from the one above.
    // 0059 made the disposal policy a PROJECTION of its log: the row cannot be written at
    // all except through a change record. 0061 is the other arrangement — the row is
    // written normally and an AFTER trigger records what moved, refusing the write when
    // nothing has said who is making it. The reason to do it the second way is that it
    // costs one trigger per table instead of one apparatus per table, and the reason to
    // prove it live is that the refusal is a trigger reading a transaction-local setting,
    // which no fake connection can observe.
    //
    // Driven through the API from the browser rather than through a form, because there is
    // no form: the notification horizons have no screen (one of ~70 routes that do not),
    // and inventing one here would be testing a screen rather than the mechanism. What
    // this chapter asserts is the mechanism, the read route, and the screen that renders
    // its result.
    const beforeAnyConfigChange = await page.evaluate(`
      const h = [...document.querySelectorAll("h2")].find((x) => /Configuration history/.test(x.textContent ?? ""));
      const sec = h?.parentElement;
      return { present: h !== undefined, text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null };`);
    is(beforeAnyConfigChange.present, true, "the administrator is shown a configuration-history section");
    is(/Nothing in this tenant's settings has been changed/.test(String(beforeAnyConfigChange.text)), true,
      "saying so in words — a device that printed an empty list would be claiming it had looked");

    // FIRST, THE ROW HAS TO EXIST, and getting it there is itself a check worth making.
    // `crm.notification_policy` is provisioned LAZILY — every read upserts the tenant's row
    // at the column defaults, from the scheduler, with no human anywhere near it — so 0061
    // exempts an insert that holds nothing but what a migration declared. Without that
    // exemption the first background read of a new tenant would be refused for naming
    // nobody. The exemption is asserted here rather than assumed: the row appears and the
    // log stays empty.
    //
    // It is also what makes the refusal below mean anything. A `FOR EACH ROW` trigger
    // cannot refuse an UPDATE that matches zero rows, so an unsigned UPDATE against a
    // tenant with no policy row would be "accepted" having done nothing — which is how the
    // same assertion passed for the wrong reason in 0059's suite, and the reason it is
    // sequenced this way here.
    const provisioning = await page.evaluate(`
      const s = JSON.parse(localStorage.getItem("crm.field.session"));
      const res = await fetch("/v1/admin/notifications/probe-limits", {
        headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)} },
      });
      return { status: res.status, body: await res.text() };`);
    is(provisioning.status, 200, "reading the probe limits provisions the tenant's policy row");
    is(Number(sql(`SELECT count(*) FROM crm.notification_policy WHERE tenant_id = '${tenant}'`).trim()), 1,
      "the row is there");
    is(configChangeRows().length, 0,
      "and nothing was recorded, because a row holding only what a migration declared is not a decision anybody made");

    // The write nobody signed, refused by the database. Through psql as the SUPERUSER,
    // which bypasses row-level security — and the refusal still lands, because a trigger
    // is not a permission. That is the guarantee: the configuration cannot be changed
    // without a record by anybody, including whoever holds the application password.
    let unsigned = "ACCEPTED";
    try {
      sql(`UPDATE crm.notification_policy SET retain_read_days = 5 WHERE tenant_id = '${tenant}'`);
    } catch (err) {
      unsigned = String(err.stderr ?? err.message ?? "");
    }
    is(/config-change-unattributed/.test(unsigned), true,
      `an UPDATE nobody has signed is refused by the database (${unsigned.replace(/\s+/g, " ").slice(0, 90)})`);
    is(configChangeRows().length, 0, "with nothing recorded, so a refused change leaves no trace to explain away");

    // And the route, which signs it. One request, TWO store writes — `setProbeCooldownSeconds`
    // and `setProbeBudget` are two functions over one row — under ONE reason, which is why
    // 0061's attribution is scoped to a block rather than consumed by the first write.
    const signed = await page.evaluate(`
      const s = JSON.parse(localStorage.getItem("crm.field.session"));
      const res = await fetch("/v1/admin/notifications/probe-limits", {
        method: "PUT",
        headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)}, "content-type": "application/json" },
        body: JSON.stringify({ cooldownSeconds: 600, maxProbes: 40, reason: "throttling the probes after the webhook host complained" }),
      });
      return { status: res.status, body: await res.text() };`);
    is(signed.status, 200, `the administrator's signed change is accepted (${String(signed.body).slice(0, 60)})`);

    const configRows = configChangeRows();
    is(configRows.length, 2, "two records for one request — the honest unit is the action, not the statement");
    is(new Set(configRows.map((r) => r.reason)).size, 1, "both under the one sentence the request carried");
    is(configRows.every((r) => r.who === "Ada Lovelace"), true,
      "attributed to the administrator in the TOKEN — the body never named her");
    is(configRows.every((r) => r.table === "notification_policy" && r.action === "amended"), true,
      "naming the table the trigger was attached to, and the row as amended rather than created");
    is(new Set(configRows.flatMap((r) => String(r.columns).split(","))).has("probe_cooldown_seconds"), true,
      "with the column that moved named, not the dozen the table happens to have");
    // The `before` is the DATABASE's: 120 is the column default this row was provisioned at,
    // and no part of the request mentioned it. A log whose previous value is whatever the
    // writer claimed is not evidence of anything.
    const cooldownRow = configRows.find((r) => String(r.columns).includes("probe_cooldown_seconds"));
    is(/"probe_cooldown_seconds": ?120/.test(String(cooldownRow?.before)), true,
      `carrying what the cooldown WAS, read from the row rather than claimed (${String(cooldownRow?.before).replace(/\s+/g, " ").slice(0, 70)})`);

    // A second identical request records NOTHING and still answers 200: the route's verb
    // promises ensure, so refusing a no-op would make an idempotent route non-idempotent.
    const again = await page.evaluate(`
      const s = JSON.parse(localStorage.getItem("crm.field.session"));
      const res = await fetch("/v1/admin/notifications/probe-limits", {
        method: "PUT",
        headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)}, "content-type": "application/json" },
        body: JSON.stringify({ cooldownSeconds: 600, reason: "asking for exactly what is already in force" }),
      });
      return res.status;`);
    is(again, 200, "a request that changes nothing is accepted");
    is(configChangeRows().length, 2, "and recorded nowhere, so the log a reader relies on to be short stays short");

    // Now the screen. The read route existed and was reachable from nothing, which is the
    // defect this repository has shipped five times.
    await page.click("#refresh");
    await page.waitFor(`/probe_cooldown_seconds/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "the configuration history" });
    const historyOnScreen = await page.evaluate(`
      const h = [...document.querySelectorAll("h2")].find((x) => /Configuration history/.test(x.textContent ?? ""));
      const sec = h?.parentElement;
      return { text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null, rows: sec?.querySelectorAll("li").length ?? 0 };`);
    is(historyOnScreen.rows, 2, "both records are on screen");
    is(/probe_cooldown_seconds: 120 → 600/.test(String(historyOnScreen.text)), true,
      `rendered as the change it was, column name and all (${String(historyOnScreen.text).slice(0, 110)})`);
    is(/Ada Lovelace/.test(String(historyOnScreen.text)), true, "with the author");
    is(/webhook host complained/.test(String(historyOnScreen.text)), true, "and the sentence she gave");
    await shot("27-config-history");

    // AND THE REP WHO MAY NOT SEE IT. Grace holds neither grant: no section at all — not an
    // empty one, which would tell her a tenant-wide fact she has not been told — and the
    // route refuses her if she asks anyway.
    const configBrowser = await launchBrowser();
    const graceConfig = await newPage(configBrowser);
    try {
      await graceConfig.goto(appUrl);
      await graceConfig.waitFor(`document.querySelector("#app")?.getAttribute("aria-busy") === "false"`, { label: "Grace's fourth device to boot" });
      await devSignIn(graceConfig, token2);
      await graceConfig.waitFor(`/day\\(s\\) to dispose of expired stock/.test(document.body.textContent ?? "")`, { timeoutMs: 20_000, label: "Grace's reference data" });
      const hersConfig = await graceConfig.evaluate(`
        return { present: [...document.querySelectorAll("h2")].some((x) => /Configuration history/.test(x.textContent ?? "")),
                 leaked: /probe_cooldown_seconds/.test(document.body.textContent ?? "") };`);
      is(hersConfig.present, false, "a rep with no administrator grant gets no configuration-history section at all");
      is(hersConfig.leaked, false, "and nothing from it anywhere else on her screen");
      const refusedRead = await graceConfig.evaluate(`
        const s = JSON.parse(localStorage.getItem("crm.field.session"));
        const res = await fetch("/v1/admin/config-changes", {
          headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)} },
        });
        return { status: res.status, body: await res.text() };`);
      is(refusedRead.status, 403, "and the server refuses her even when the screen is bypassed");
      is(/administrator/.test(String(refusedRead.body)), true, "naming the role she would need");
      await graceConfig.screenshot(join(work, "app-28-config-history-denied.png"));
    } finally {
      await configBrowser.close();
    }

    // ---- 22. the change that takes two people ------------------------------
    // 0062. Everything above this point in the policy chapters is one person's signature: an
    // officer changes the grace period, it is recorded, done. Two settings in this schema are
    // not like that, and arming the automatic promotional write-off is one of them — it is the
    // only setting that lets a scheduled job remove material from a balance with no person
    // involved, which is the very sweep §19 exercised.
    //
    // DRIVEN THROUGH THE SCREENS, on TWO devices, because the rule is about two people and a
    // single browser profile cannot show that. Ada asks on hers; Grace approves on her own,
    // with her own IndexedDB and her own session.
    const bothCompliance = () => {
      // Grace needs the grant too. Granted BY Ada, which is 0023's rule — nobody grants
      // themselves one — and the same bootstrap shape a real tenant has.
      sql(`INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
           SELECT '${tenant}', g.id, 'compliance', a.id, CURRENT_DATE - 1, 'the live gate needs a second officer'
             FROM crm.rep_profile a, crm.rep_profile g
            WHERE a.subject = 'rep-ada' AND g.subject = 'rep-grace'
              AND NOT EXISTS (SELECT 1 FROM crm.rep_role r WHERE r.tenant_id = '${tenant}'
                               AND r.rep_profile_id = g.id AND r.role = 'compliance' AND r.valid_to IS NULL)`);
    };

    is(policyRow()?.promo, "f", "the automatic promotional write-off is off, as it ships");

    // Ada asks for it on her own device, through the same form §20 used.
    await page.click("#refresh");
    await page.waitFor(`document.querySelector("#edit-policy") !== null`, { timeoutMs: 20_000, label: "the change button" });
    await page.click("#edit-policy");
    await page.waitFor(`document.querySelector("#policy-form") !== null`, { label: "the policy form" });
    await page.evaluate(`
      document.querySelector('#policy-form select[name="autoWriteoffPromo"]').value = "yes";
      return true;`);
    await page.fill(`#policy-form input[name="reason"]`, "the leaflet volumes have outgrown the manual process");
    await page.click("#save-policy");
    await page.waitFor(`/Asked for, not yet in force/.test(document.querySelector("p.warn")?.textContent ?? "")`,
      { timeoutMs: 20_000, label: "the proposal's answer" });

    const asked = proposalRows();
    is(asked.length, 1, "one proposal in crm.config_proposal");
    is(asked[0]?.columns, "auto_writeoff_promo", "naming the column that needed a second person");
    is(asked[0]?.who, "Ada Lovelace", "attributed to the officer in the token, never to a name in the body");
    is(asked[0]?.decision, "", "and undecided");
    is(policyRow()?.promo, "f",
      "with the switch STILL OFF — a 202 that had quietly applied the change would be the worst of the three outcomes");

    // SHE CANNOT APPROVE HER OWN, and the screen does not offer it. The server refuses it too,
    // which is the half a screen can never enforce.
    await page.click("#refresh");
    await page.waitFor(`/Waiting for a second signature/.test(document.body.textContent ?? "")`,
      { timeoutMs: 20_000, label: "her own queue" });
    const hers = await page.evaluate(`
      const h = [...document.querySelectorAll("h2")].find((x) => /Waiting for a second signature/.test(x.textContent ?? ""));
      const sec = h?.parentElement;
      return {
        text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null,
        canApprove: sec?.querySelector("button[data-approve]") !== null,
        canWithdraw: sec?.querySelector("button[data-withdraw]") !== null,
      };`);
    is(hers.canApprove, false, "the officer who asked is offered no approve button on her own request");
    is(hers.canWithdraw, true, "only withdraw, which is hers alone — rejecting is somebody else saying no");
    is(/Nobody in this tenant can approve this yet/.test(String(hers.text)), true,
      "and she is told why it cannot move: there is no second compliance officer yet");
    // The id comes from the QUEUE ROUTE rather than from psql, because the next few checks are
    // about what a client holding that id can and cannot do with it.
    const firstProposalId = await page.evaluate(`
      const s = JSON.parse(localStorage.getItem("crm.field.session"));
      const res = await fetch("/v1/admin/four-eyes?pending=true", {
        headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)} },
      });
      return (await res.json()).data[0].id;`);
    const selfApproved = await page.evaluate(`
      const s = JSON.parse(localStorage.getItem("crm.field.session"));
      const res = await fetch("/v1/admin/four-eyes/" + ${JSON.stringify("PROPOSAL_ID")} + "/approve", {
        method: "POST",
        headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)}, "content-type": "application/json" },
        body: JSON.stringify({ reason: "approving my own request, which cannot be right" }),
      });
      return { status: res.status, body: await res.text() };
    `.replace(JSON.stringify("PROPOSAL_ID"), JSON.stringify(firstProposalId)));
    is(selfApproved.status, 409, "and the server refuses her even when the screen is bypassed");
    is(/four-eyes-same-person/.test(String(selfApproved.body)), true, "naming the rule rather than a generic conflict");
    is(policyRow()?.promo, "f", "with the switch still off");
    // NOBODY WAS TOLD, because there was nobody to tell — which is a limitation worth
    // measuring rather than a bug: the signal goes to whoever can approve AT THE MOMENT a
    // proposal is made, so a tenant that appoints its second officer afterwards gets no
    // notification and finds the request in the queue instead. Recorded as open.
    is(Number(sql(`SELECT count(*) FROM crm.notification
                    WHERE tenant_id = '${tenant}' AND kind = 'config_change_awaiting_approval'`).trim()), 0,
      "and nobody was notified, because at that moment nobody in the tenant could approve it");
    await shot("29-four-eyes-asked");

    // SHE TAKES IT BACK, which is hers alone and is the only exit from a request nobody can
    // act on. Rejecting is somebody else saying no; this is a second thought, and the register
    // keeps the two apart.
    await page.evaluate(`
      document.querySelector('[name^="reason-"]').value = "withdrawing it until there is a second officer";
      return true;`);
    await page.click("button[data-withdraw]");
    await page.waitFor(`/Withdrawn\\. Nothing changed/.test(document.querySelector("p.good")?.textContent ?? "")`,
      { timeoutMs: 20_000, label: "the withdrawal" });
    is(proposalRows()[0]?.decision, "withdrawn", "the request is withdrawn");
    is(proposalRows()[0]?.decidedBy, "Ada Lovelace", "by the officer who made it, which is the only person who may");
    is(policyRow()?.promo, "f", "and nothing changed");

    // NOW A SECOND OFFICER EXISTS, and Ada asks again. This time somebody can be told.
    bothCompliance();
    await page.click("#refresh");
    await page.waitFor(`document.querySelector("#edit-policy") !== null`, { timeoutMs: 20_000, label: "the change button again" });
    await page.click("#edit-policy");
    await page.waitFor(`document.querySelector("#policy-form") !== null`, { label: "the policy form again" });
    await page.evaluate(`
      document.querySelector('#policy-form select[name="autoWriteoffPromo"]').value = "yes";
      return true;`);
    await page.fill(`#policy-form input[name="reason"]`, "asking again now there is a second officer to agree");
    await page.click("#save-policy");
    await page.waitFor(`/Asked for, not yet in force/.test(document.querySelector("p.warn")?.textContent ?? "")`,
      { timeoutMs: 20_000, label: "the second proposal" });
    const pending = proposalRows().filter((r) => r.decision === "");
    is(pending.length, 1, "one proposal waiting");
    is(proposalRows().length, 2, "and the withdrawn one is still in the record, because a second thought is a fact too");
    const proposalId = await page.evaluate(`
      const s = JSON.parse(localStorage.getItem("crm.field.session"));
      const res = await fetch("/v1/admin/four-eyes?pending=true", {
        headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)} },
      });
      return (await res.json()).data[0].id;`);

    // GRACE, on her own device, with her own IndexedDB and her own session.
    const approverBrowser = await launchBrowser();
    const graceApproves = await newPage(approverBrowser);
    try {
      await graceApproves.goto(appUrl);
      await graceApproves.waitFor(`document.querySelector("#app")?.getAttribute("aria-busy") === "false"`, { label: "Grace's fifth device to boot" });
      await devSignIn(graceApproves, token2);
      await graceApproves.waitFor(`/Waiting for a second signature/.test(document.body.textContent ?? "")`,
        { timeoutMs: 20_000, label: "the queue on Grace's device" });

      const queue = await graceApproves.evaluate(`
        const h = [...document.querySelectorAll("h2")].find((x) => /Waiting for a second signature/.test(x.textContent ?? ""));
        const sec = h?.parentElement;
        return {
          text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null,
          canApprove: sec?.querySelector("button[data-approve]") !== null,
          canWithdraw: sec?.querySelector("button[data-withdraw]") !== null,
        };`);
      is(queue.canApprove, true, "the second officer is offered the approval");
      is(queue.canWithdraw, false, "and not a withdrawal, which belongs to whoever asked");
      is(/auto_writeoff_promo: true/.test(String(queue.text)), true,
        `with what it would change, spelled as the database spells it (${String(queue.text).slice(0, 90)})`);
      is(/Ada Lovelace/.test(String(queue.text)), true, "who asked");
      is(/now there is a second officer/.test(String(queue.text)), true, "and why, in her own words");
      // 0064. The deadline, on the screen, which is the half of 0063's open note that
      // belonged here rather than in a scheduler log line: "an age in the queue read on a
      // screen rather than pushed". Not overdue yet, and it says the date rather than a mood.
      is(/Due by \d{4}-\d{2}-\d{2}\./.test(String(queue.text)), true,
        `and when it should be decided by (${String(queue.text).slice(-90)})`);
      is(/OVERDUE/.test(String(queue.text)), false, "and it is not overdue, because it is not");

      // NOW MAKE IT LATE. The deadline is frozen by `config_proposal_decided_once` — a
      // deadline that can be moved is not a deadline — so this reaches past that guarantee
      // explicitly, with the trigger off, which is the only honest way for a fixture to
      // simulate the passage of a week. The contract suite does it the other way round, by
      // injecting a clock into the sweep; here what is under test is the SCREEN, and the
      // screen asks the server, which asks `now()`.
      sql(`ALTER TABLE crm.config_proposal DISABLE TRIGGER USER;
           UPDATE crm.config_proposal SET decide_by = now() - interval '2 days'
            WHERE tenant_id = '${tenant}' AND decision IS NULL;
           ALTER TABLE crm.config_proposal ENABLE TRIGGER USER`);
      await graceApproves.click("#refresh");
      await graceApproves.waitFor(`/OVERDUE/.test(document.body.textContent ?? "")`,
        { timeoutMs: 20_000, label: "the overdue marking" });
      const late = await graceApproves.evaluate(`
        const h = [...document.querySelectorAll("h2")].find((x) => /Waiting for a second signature/.test(x.textContent ?? ""));
        const sec = h?.parentElement;
        return { heading: h?.textContent?.trim() ?? null,
                 text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null };`);
      is(/1 overdue/.test(String(late.heading)), true,
        `the heading counts what is late, because a reader scanning three rows does not notice an order (${String(late.heading)})`);
      is(/should have been decided by \d{4}-\d{2}-\d{2}/.test(String(late.text)), true,
        "and the row says since when, because OVERDUE without a date is a scolding");
      is(/nobody will be told again/.test(String(late.text)), true,
        "and says there will be no second reminder, which is the whole design rather than a limitation");
      await graceApproves.screenshot(join(work, "app-31-four-eyes-overdue.png"));

      // AND SHE IS TOLD, rather than having to think to look. A proposal nobody is notified
      // about waits for somebody to go looking, which is how an approval queue becomes a
      // reason to go back to the psql prompt.
      const told = await graceApproves.evaluate(`
        const s = JSON.parse(localStorage.getItem("crm.field.session"));
        const res = await fetch("/v1/notifications", {
          headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)} },
        });
        return (await res.json()).data.map((n) => n.kind + "|" + n.subject);
      `);
      is(told.some((n) => n.startsWith("config_change_awaiting_approval|")), true,
        `the second officer has a notification about it (${String(told.find((n) => n.startsWith("config_change")) ?? "none").slice(0, 80)})`);

      // A decision with no reason is refused at the keyboard, with the typed value kept.
      await graceApproves.click("button[data-approve]");
      let noReason = null;
      for (let i = 0; i < 50; i += 1) {
        noReason = await graceApproves.evaluate(`return document.querySelector("p.error")?.textContent?.trim() ?? null;`);
        if (noReason !== null && /Say why/.test(String(noReason))) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      is(/Say why, in a sentence/.test(String(noReason)), true,
        `an approval with no reason is refused on the device (${String(noReason).slice(0, 60)})`);
      is(proposalRows()[0]?.decision, "", "with nothing decided");

      await graceApproves.evaluate(`
        document.querySelector('[name^="reason-"]').value = "agreed — I checked the volumes with the warehouse";
        return true;`);
      await graceApproves.click("button[data-approve]");
      await graceApproves.waitFor(`/Approved, and the change is made/.test(document.querySelector("p.good")?.textContent ?? "")`,
        { timeoutMs: 20_000, label: "the applied approval" });

      const decided = proposalRows();
      is(decided[0]?.decision, "approved", "the proposal is approved");
      is(decided[0]?.decidedBy, "Grace Hopper", "by the second officer, from her token");
      is(/checked the volumes/.test(String(decided[0]?.decidedWhy)), true, "with her own reason beside Ada's");
      is(decided[0]?.applied, "true",
        "and APPLIED — stamped by the write itself, so an approval and the change it authorised cannot come apart");
      is(policyRow()?.promo, "t", "the switch is on, which it could not be on one signature");

      // The log names the APPROVER and points at the agreement. Before Grace acted, nothing
      // had changed — which is what every other `*_by` column in this schema means.
      const changes = policyChangeRows();
      is(changes[0]?.who, "Grace Hopper", "the policy's own log names whoever made the change true");
      is(Number(sql(`SELECT count(*) FROM crm.disposal_policy_change
                      WHERE tenant_id = '${tenant}' AND proposal_id IS NOT NULL`).trim()), 1,
        "linked to the proposal structurally, not mentioned in prose");

      // AND THE APPROVAL IS SPENT. One person turns it off again — which needs nobody, because
      // that direction only ever means a person must record each write-off — and the same
      // approval cannot put it back.
      const disarmed = await graceApproves.evaluate(`
        const s = JSON.parse(localStorage.getItem("crm.field.session"));
        const res = await fetch("/v1/admin/samples/disposal-policy", {
          method: "PUT",
          headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)}, "content-type": "application/json" },
          body: JSON.stringify({ autoWriteoffPromo: false, reason: "stopping it again after the review" }),
        });
        return res.status;`);
      is(disarmed, 200, "turning it off takes one signature and is applied, not proposed");
      is(policyRow()?.promo, "f", "so it is off again");
      const replay = await graceApproves.evaluate(`
        const s = JSON.parse(localStorage.getItem("crm.field.session"));
        const res = await fetch("/v1/admin/four-eyes/" + ${JSON.stringify(proposalId)} + "/approve", {
          method: "POST",
          headers: { authorization: "Bearer " + s.accessToken, "x-tenant-id": ${JSON.stringify(tenant)}, "content-type": "application/json" },
          body: JSON.stringify({ reason: "trying to re-arm it on the approval we already used" }),
        });
        return { status: res.status, body: await res.text() };`);
      // 409, and naming WHICH rule: a decision cannot be retaken, and the approval it carried
      // was spent by the write it let through.
      is(replay.status, 409, `the spent approval cannot re-arm it (${String(replay.status)})`);
      is(/four-eyes-decided|config-proposal/.test(String(replay.body)), true,
        `naming the rule rather than a generic conflict (${String(replay.body).slice(0, 90)})`);
      is(policyRow()?.promo, "f", "with the switch still off");
      await graceApproves.screenshot(join(work, "app-30-four-eyes-approved.png"));
    } finally {
      await approverBrowser.close();
    }

    // ---- 23. where a person's notifications are emailed --------------------
    // THE GAP THIS CLOSES, in one sentence: `crm.notification` names a PERSON and a delivery
    // names an ENDPOINT, and endpoints are per tenant — so an `email` endpoint mailed every
    // rep's signals to one frozen `mailto:`, which is the wrong destination for exactly the
    // signal chapter 22 just built (an `urgent` escalation whose case is reaching somebody who
    // has not opened the app in a week).
    //
    // WHY IT IS A BROWSER CHAPTER AND NOT ONLY A CONTRACT TEST. Two of the three things it
    // asserts can only be seen here. `crm.rep_profile.work_email_hint` has sat in the schema
    // since 0003 with no consumer in any TypeScript and 0003 forbids it being load-bearing —
    // so what has to be proven is that the hint reaches a BOX A HUMAN PRESSES rather than a
    // code path that sends to it. And the button is inside a form: a `<button>` with no `type`
    // defaults to `submit`, which 0062 learned here by watching the page navigate and the
    // write never leave the device.
    await page.click("#refresh");
    await page.waitFor(`/Notification addresses/.test(document.body.textContent ?? "")`,
      { label: "the notification-address to-do list" });

    const addressSection = await page.evaluate(`
      const h = [...document.querySelectorAll("h2")].find((x) => /Notification addresses/.test(x.textContent ?? ""));
      const sec = h?.parentElement;
      return {
        heading: h?.textContent?.trim() ?? null,
        text: sec?.textContent?.replace(/\\s+/g, " ").trim() ?? null,
        // The value the box is PRE-FILLED with, which is the whole mechanism: the ERP's guess
        // is offered, and an administrator's press is what makes it a decision.
        prefilled: [...(sec?.querySelectorAll("input[name^=address-]") ?? [])]
          .filter((i) => !i.name.startsWith("address-reason-"))
          .map((i) => ({ name: i.name, value: i.value })),
      };`);
    is(/Notification addresses \(0\//.test(String(addressSection.heading)), true,
      `the administrator is shown how many reps can be emailed, and it is none (${String(addressSection.heading)})`);
    // THE SENTENCE THAT KEEPS THE LIST FROM BEING IGNORED. Nothing in this tenant is on the
    // per-recipient channel yet, so nobody is unreachable — said out loud rather than left to
    // a red count a reader learns to scroll past.
    is(/nothing is unreachable yet/.test(String(addressSection.text)), true,
      "and told that no endpoint uses one yet, so the list is work and not an alarm");
    is(/The ERP has ada@erp.example.test/.test(String(addressSection.text)), true,
      "with the ERP's guess named as a guess, for her to confirm or replace");
    is(addressSection.prefilled.some((i) => i.value === "ada@erp.example.test"), true,
      `and the guess fills the box, which is where 0003's hint is allowed to go (${JSON.stringify(addressSection.prefilled)})`);

    const adaRepId = sql(`SELECT id FROM crm.rep_profile WHERE tenant_id = '${tenant}' AND subject = 'rep-ada'`).trim();
    const notifyAddressRows = () => {
      const out = sql(
        `SELECT r.display_name, coalesce(a.address, 'NULL')
           FROM crm.rep_notify_address a
           JOIN crm.rep_profile r ON r.tenant_id = a.tenant_id AND r.id = a.rep_profile_id
          WHERE a.tenant_id = '${tenant}' ORDER BY r.display_name`,
      );
      return out === "" ? [] : out.split("\n").map((line) => {
        const [who, address] = line.split("|");
        return { who, address };
      });
    };

    // PRESSED WITH NO REASON, which the device refuses before any request leaves it. The point
    // is not the validation — the route refuses it too — but that the page STAYS, with the
    // typed address still in the box: a form that navigated would lose both.
    await page.click(`button[data-set-address="${adaRepId}"]`);
    await page.waitFor(`/Say how you confirmed it/.test(document.body.textContent ?? "")`,
      { label: "the device's own refusal of a change with no reason" });
    const afterRefusal = await page.evaluate(`
      const box = document.querySelector("input[name='address-${adaRepId}']");
      return { still: box?.value ?? null, heading: [...document.querySelectorAll("h2")]
        .find((x) => /Notification addresses/.test(x.textContent ?? ""))?.textContent?.trim() ?? null };`);
    is(afterRefusal.still, "ada@erp.example.test",
      "the typed address survives the refusal, so nobody retypes twelve of them");
    is(notifyAddressRows().length, 0, "and nothing was written");

    // AND NOW THE DECISION, with a sentence. The address is deliberately NOT the ERP's guess:
    // an administrator correcting what the Employee record says is the ordinary case, and a
    // chapter that only ever confirmed the hint would not have shown that the box is a box.
    await page.fill(`input[name="address-${adaRepId}"]`, "ada.lovelace@field.example.test");
    await page.fill(`input[name="address-reason-${adaRepId}"]`,
      "confirmed the mailbox with her in person, the ERP has an old domain");

    // A RE-RENDER BETWEEN TYPING AND PRESSING SET, which is the state CI found and this run
    // never did. The app re-renders on an `online` event (a phone regaining signal mid-round),
    // and the input is re-rendered carrying the ERP's hint as its value — so unless the draft
    // is restored, what goes out is the GUESS. It was not restored: `captureFormDraft` took
    // `document.querySelector("form[id]")`, the FIRST form with an id, and this screen has the
    // approvals list before the addresses. One form's typing survived and this one's did not.
    //
    // Fired deliberately rather than waited for, because a race that only shows up on a slower
    // machine is a race nobody can assert against. The assertions below are unchanged.
    await page.evaluate(`window.dispatchEvent(new Event("online")); return true;`);
    await page.waitFor(`document.querySelector("input[name='address-${adaRepId}']") !== null`,
      { label: "the address form after a re-render" });
    const afterRerender = await page.evaluate(`
      const box = document.querySelector("input[name='address-${adaRepId}']");
      const why = document.querySelector("input[name='address-reason-${adaRepId}']");
      return { address: box?.value ?? null, reason: why?.value ?? null };`);
    is(afterRerender.address, "ada.lovelace@field.example.test",
      "a re-render between typing and pressing Set keeps what was typed, not the ERP's guess");
    is(/confirmed the mailbox with her in person/.test(String(afterRerender.reason)), true,
      "and keeps the reason with it, which the database will not take the write without");

    await page.click(`button[data-set-address="${adaRepId}"]`);
    await page.waitFor(`/Signals your tenant sends by email now reach that person/.test(document.body.textContent ?? "")`,
      { label: "the device's confirmation that the address was set" });

    is(JSON.stringify(notifyAddressRows()), JSON.stringify([{ who: "Ada Lovelace", address: "ada.lovelace@field.example.test" }]),
      "the destination is a row, and it is what she typed rather than what the ERP guessed");
    const addressChange = configChangeRows().find((c) => c.table === "rep_notify_address");
    is(addressChange?.action, "created", "recorded as a configuration change (0061)");
    is(addressChange?.who, "Ada Lovelace", "attributed to the rep in the token, never a name in a body");
    is(/confirmed the mailbox with her in person/.test(String(addressChange?.reason)), true,
      "with her own sentence, which the database refused to take the write without");

    // THE REP'S OWN LINE, which is the half an administrator cannot see. Any rep may ask, and
    // the id comes from the token, so there is nobody else to name.
    //
    // POLLED, because the confirmation above does not certify this section. `setNotifyAddress`
    // sets the message and then awaits `refreshReference()` WITHOUT rendering in between, so
    // the sentence reaches the screen on whichever render comes first — and any concurrent
    // render will do, including the one `drain()` performs when it sets `syncing` (this chapter
    // dispatches an `online` event a few lines above, which starts exactly that drain). Under
    // CPU contention that render lands before the refresh and this section still reads
    // "Nowhere", which is a true statement about a snapshot and a false one about the tenant.
    // Reproduced four attempts into a contended loop, and the app is not at fault: it refreshes,
    // and the assertions after this one — the count moving to 1/2 — were passing on the same run.
    let mine = null;
    for (let i = 0; i < 100; i += 1) {
      mine = await page.evaluate(`
        const h = [...document.querySelectorAll("h2")].find((x) => /Where your notifications are emailed/.test(x.textContent ?? ""));
        return h?.parentElement?.textContent?.replace(/\\s+/g, " ").trim() ?? null;`);
      if (/ada\.lovelace@field\.example\.test/.test(String(mine))) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    is(/ada\.lovelace@field\.example\.test/.test(String(mine)), true,
      `the rep is told where their own signals go (${String(mine).slice(0, 120)})`);
    is(/cannot set your own/.test(String(mine)), false,
      "and the \"nowhere\" wording is gone now that there is somewhere");

    // AND THE LIST SHORTENS, which is the number somebody watches go to zero.
    const shortened = await page.evaluate(`
      const h = [...document.querySelectorAll("h2")].find((x) => /Notification addresses/.test(x.textContent ?? ""));
      const sec = h?.parentElement;
      return {
        heading: h?.textContent?.trim() ?? null,
        rows: [...(sec?.querySelectorAll("li") ?? [])].map((li) => li.textContent?.replace(/\\s+/g, " ").trim() ?? ""),
      };`);
    is(/Notification addresses \(1\//.test(String(shortened.heading)), true,
      `the count moved (${String(shortened.heading)})`);
    is(shortened.rows.some((r) => /Ada Lovelace/.test(r)), false,
      "and she is off the to-do list, because she is no longer a gap");
    await page.screenshot(join(work, "app-32-notify-addresses.png"));

    // ---- 20. the ERP deletes the tenant, and the queue STOPS ---------------
    // The whole chain, end to end, for the first time: the ERP signs a tombstone, 0050's
    // watcher marks the registry row, the API refuses every request for that tenant with
    // `tenant_deleted`, and the client — which is the only part of this that had never
    // existed — stops retrying and says so. `problems.ts` asked for exactly this
    // behaviour in as many words: "an offline client holding a queue of unsent visits
    // needs to stop retrying and say so rather than spin on a refusal it reads as
    // transient permissions."
    await page.offline(true);
    await page.click(`button[data-visit="acc-live-1"]`);
    await page.waitFor(`document.querySelector("#visit-form") !== null`);
    await page.fill(`textarea[name="notes"]`, "recorded just before the tenant was deleted");
    await page.click("#save-visit");
    await page.waitFor(`document.querySelector("#visit-form") === null`);
    const beforeDeletion = visitRows().length;

    // The registry row the ERP's deletion would produce. `tenant_erp_deleted_needs_receipt`
    // makes the status unreachable without a receipt, so the fixture has to carry one —
    // which is the constraint doing its job even here.
    //
    // AN UPDATE SINCE 0075, not an INSERT. The row already exists: every tenant-scoped table
    // references `crm.tenant (tenant_id)`, so the gate's seed had to register this tenant
    // before it could write a single rep — which is what this chapter has always been about,
    // arriving one step earlier. The INSERT it used to be now takes `tenant_pkey` instead.
    sql(`UPDATE crm.tenant
            SET status = 'erp_deleted', erp_tombstone_id = 'tomb_live_tenant_0001',
                erp_tombstone_kind = 'tenant_deletion', erp_tombstone_deleted_at = now(),
                erp_tombstone_proof_sha256 = repeat('a', 64), erp_tombstone_observed_at = now()
          WHERE tenant_id = '${tenant}'`);
    ok("the ERP's tombstone is recorded against the tenant, which is the only way to reach that status");

    await page.offline(false);
    await page.waitFor(`document.querySelector("header.bar .pill.blocked") !== null`, { timeoutMs: 20_000, label: "the stopped pill" });
    const stopped = await page.evaluate(`
      const heading = [...document.querySelectorAll("h2")].find((h) => /Syncing has stopped/.test(h.textContent ?? ""));
      return heading === undefined ? null : heading.closest("section")?.textContent?.replace(/\\s+/g, " ").trim() ?? null;`);
    is(stopped !== null, true, "the app says syncing has STOPPED, rather than showing a spinner forever");
    is(/deleted/i.test(String(stopped)), true, `and says why, in the server's words (${String(stopped).slice(0, 90)})`);
    is(/will not be sent/.test(String(stopped)), true, "and that the records are held rather than sent");
    is(/Nothing is deleted/.test(String(stopped)), true, "and that nothing on the device has been thrown away");

    const blocked = await page.evaluate(`
      const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
      const rows = await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").getAll(); t.onsuccess = () => res(t.result); });
      return rows.map((r) => r.state).sort();`);
    is(blocked.includes("blocked"), true, "the queue is blocked on the device, not drained and not dropped");
    is(visitRows().length, beforeDeletion, "and no further visit reached the database after the deletion");

    const syncDisabled = await page.evaluate(`return document.querySelector("#sync")?.disabled === true;`);
    is(syncDisabled, true, "Sync now is disabled, so a rep cannot be told to keep trying something that cannot work");
    await shot("10-tenant-deleted");

    if (page.pageErrors.length > 0) {
      fail(`the page threw ${page.pageErrors.length} error(s): ${page.pageErrors.join(" | ")}`);
    } else {
      ok("the page threw no uncaught errors throughout");
    }
  } finally {
    writeFileSync(join(work, "app-console.log"), page.consoleLines.join("\n") + "\n");
    await browser.close();
  }

  console.log(`\n${checks} checks, ${failures} failure(s)`);
  if (failures > 0) process.exit(1);
}

await main();
