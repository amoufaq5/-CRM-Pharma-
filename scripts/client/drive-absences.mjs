// The absence screens (docs/ADR-0025, docs/ADR-0028), driven in a real Chromium against the real API.
//
// Four people: Ada files an expense claim; Maya manages her; Dina is who Maya names for expense
// claims while away; Omar is Maya's default delegate. Maya keeps her own time zone, records a
// part-day absence in it through the app — Dina for expense claims, NOBODY for changes that take
// two people — and reads it back in English and Arabic. Dina then finds Ada's claim waiting for
// her decision, opens it (receipt and all), and approves it in Maya's place. Maya cancels the
// absence and goes back to the company's time zone.
//
// Usage: node drive-absences.mjs <app-url> <work-dir> <api-url>
//   env: ABS_TOKEN_ADA / _MAYA / _DINA / _OMAR, CRM_FIELD_TENANT, CRM_PGDATABASE
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { launchBrowser, newPage } from "./cdp.mjs";

const [appUrl, work = ".", apiUrl] = process.argv.slice(2);
const env = (name) => {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`drive-absences.mjs needs ${name}`);
  return v;
};
const tenant = env("CRM_FIELD_TENANT");
const database = env("CRM_PGDATABASE");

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
const textOfBody = (page) => page.evaluate(`return document.body.textContent ?? "";`);

async function signIn(page, token, name) {
  await page.goto(appUrl);
  await page.waitFor(`document.querySelector("#dev-token") !== null`, { label: "the sign-in" });
  // The sign-in form can render a second time while the app loads its config, which empties what
  // was typed ("Paste a token first" under load). Press again until the form is gone, at most five
  // times, as drive-app.mjs does.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    if (await page.evaluate(`return document.querySelector("#dev-login") === null;`)) break;
    await page.fill("#dev-token", token);
    await page.fill("#dev-tenant", tenant);
    await page.click("#dev-login");
    try {
      await page.waitFor(`document.querySelector("#dev-login") === null`, { timeoutMs: 6_000, label: `${name} past the sign-in form` });
    } catch (err) {
      if (attempt === 5) throw err;
    }
  }
  await page.waitFor(`document.querySelector("header.bar .who")?.textContent?.trim() === ${JSON.stringify(name)}`, {
    timeoutMs: 20_000,
    label: `${name} signed in`,
  });
}

async function go(page, hash) {
  await page.evaluate(`location.hash = ${JSON.stringify(hash)}; return true;`);
}

/** A wall-clock `YYYY-MM-DD` and `HH:MM` in `zone`, `offsetMinutes` from now. */
function local(offsetMinutes, zone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(Date.now() + offsetMinutes * 60_000));
  const get = (t) => parts.find((p) => p.type === t).value;
  return { day: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

// A 1x1 PNG: the receipt the delegate has to be able to open.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

async function main() {
  const tokens = { ada: env("ABS_TOKEN_ADA"), maya: env("ABS_TOKEN_MAYA"), dina: env("ABS_TOKEN_DINA"), omar: env("ABS_TOKEN_OMAR") };
  const id = (subject) => sql(`SELECT id FROM crm.rep_profile WHERE tenant_id = '${tenant}' AND subject = '${subject}'`);
  const maya = id("rep-maya");
  const dina = id("rep-dina");

  // ---- 0. Ada files and submits a claim, with a receipt, through the API ---------------------
  const filed = await api(tokens.ada, "POST", "/v1/expenses", { crmCategory: "hcp_meal", amount: "185.00", currency: "AED", incurredOn: local(-2 * 1440, "UTC").day });
  is(filed.status, 201, "Ada files a claim");
  const claimId = filed.body.id;
  is((await api(tokens.ada, "POST", `/v1/expenses/${claimId}/receipt`, { id: randomUUID(), contentType: "image/png", contentBase64: PNG })).status, 201, "with a receipt");
  is((await api(tokens.ada, "POST", `/v1/expenses/${claimId}/submit`, {})).status, 200, "and submits it");
  is(
    sql(`SELECT recipient_rep_profile_id FROM crm.notification WHERE kind = 'expense_claim_awaiting_decision' AND payload->>'expenseClaimId' = '${claimId}'`),
    maya,
    "Maya, her manager, is told at submit",
  );

  let browser = await launchBrowser();
  let page = await newPage(browser);
  try {
    // ---- 1. Maya keeps her own time zone, through the app -------------------------------------
    await signIn(page, tokens.maya, "Maya Manager");
    await go(page, "#/team/absences");
    await page.waitFor(`document.querySelector("#ab-form") !== null`, { timeoutMs: 15_000, label: "the absence form" });
    await page.waitFor(bodyHas("/read in Asia\\/Riyadh, the company's time zone/"), { label: "the company's zone named" });
    ok("the form says part-day times are read in the company's zone, Asia/Riyadh");
    await page.fill('input[name="ab-zone"]', "Asia/Dubai");
    await page.click("#ab-zone-save");
    await page.waitFor(bodyHas("/read in Asia\\/Dubai, their own time zone/"), { timeoutMs: 15_000, label: "her own zone saved" });
    is(sql(`SELECT time_zone || '|' || CASE WHEN set_by = rep_profile_id THEN 't' ELSE 'f' END FROM crm.rep_calendar WHERE rep_profile_id = '${maya}'`), "Asia/Dubai|t", "her own zone is stored, set by herself");
    await page.waitFor(bodyHas("/time zone \\(Asia\\/Dubai\\)/"), { label: "the times note names her zone" });
    ok("the times note now names Asia/Dubai");

    // ---- 2. A part-day absence: Dina for expense claims, nobody for four-eyes -----------------
    const from = local(-30, "Asia/Dubai");
    const to = local(180, "Asia/Dubai");
    await page.fill('input[name="ab-from"]', from.day);
    await page.fill('input[name="ab-from-time"]', from.time);
    await page.fill('input[name="ab-to"]', to.day);
    await page.fill('input[name="ab-to-time"]', to.time);
    const omar = id("rep-omar");
    await page.fill('select[name="ab-delegate"]', omar);
    await page.fill('select[name="ab-delegate-expense"]', dina);
    await page.fill('select[name="ab-delegate-four-eyes"]', "none");
    await page.fill('input[name="ab-reason"]', "a client visit this afternoon");
    await page.click("#ab-save");
    await page.waitFor(bodyHas("/Recorded\\. What waits for them now/"), { timeoutMs: 15_000, label: "the absence recorded" });
    const row = sql(
      `SELECT time_zone, delegate_rep_profile_id, delegate_expense_rep_profile_id, array_to_string(no_delegate_kinds, ','), all_day
         FROM crm.rep_absence WHERE rep_profile_id = '${maya}' AND cancelled_at IS NULL`,
    );
    is(row, `Asia/Dubai|${omar}|${dina}|four_eyes|f`, "the absence is read in her zone, names Dina for expense claims and nobody for four-eyes");
    const body = await textOfBody(page);
    (body.includes("Dina Delegate decides expense claims") ? ok : fail)("the listing names Dina for expense claims");
    (body.includes("Nobody stands in for changes that take two people") ? ok : fail)("and nobody for changes that take two people");
    (body.includes(`${to.time} (Asia/Dubai)`) ? ok : fail)(`with its hours in Asia/Dubai, ending ${to.time}`);
    await page.screenshot(join(work, "absences-en.png"));

    // Arabic, the same screen.
    await page.click("#locale-toggle");
    await page.waitFor(bodyHas("/يقرّر Dina Delegate في مطالبات المصروفات/"), { timeoutMs: 15_000, label: "the Arabic listing" });
    ok("in Arabic: Dina decides expense claims");
    (/(لا ينوب أحد في التغييرات التي تتطلب شخصين)/.test(await textOfBody(page)) ? ok : fail)("in Arabic: nobody stands in for four-eyes changes");
    await page.screenshot(join(work, "absences-ar.png"));
    await page.click("#locale-toggle");

    // The delegate was told at once, in Maya's name.
    is(
      sql(`SELECT dedup_key FROM crm.notification WHERE kind = 'expense_claim_awaiting_decision' AND recipient_rep_profile_id = '${dina}'`),
      `expense_claim:${claimId}:for:${maya}`,
      "Dina is told as the absence lands, once, in Maya's name",
    );
  } finally {
    await browser.close();
  }

  // ---- 3. Dina finds the claim waiting for her, reads the receipt, and approves it ------------
  browser = await launchBrowser();
  page = await newPage(browser);
  try {
    await signIn(page, tokens.dina, "Dina Delegate");
    await go(page, "#/expenses/team");
    await page.waitFor(bodyHas("/You decide it for Maya Manager, who is away/"), { timeoutMs: 15_000, label: "the decision queue" });
    ok("Dina's team screen lists Ada's claim under Waiting for your decision, for Maya");
    await page.screenshot(join(work, "queue.png"));
    await go(page, `#/expenses/${claimId}`);
    await page.waitFor(`document.querySelector('button[data-expense-decide="approve"]') !== null`, { timeoutMs: 15_000, label: "the approve button" });
    ok("Dina can open the claim, which is not on her team");
    is(
      (await api(tokens.dina, "GET", `/v1/expenses/${claimId}/receipts`)).body.data.length,
      1,
      "and read its receipt",
    );
    await page.click('button[data-expense-decide="approve"]');
    await page.waitFor(`${bodyHas("/approved/i")} && document.querySelector('button[data-expense-decide="approve"]') === null`, {
      timeoutMs: 15_000,
      label: "the approval",
    });
    is(
      sql(`SELECT state || '|' || approved_by || '|' || approved_for FROM crm.expense_claim WHERE id = '${claimId}'`),
      `approved|${dina}|${maya}`,
      "the claim is approved by Dina, recorded as for Maya",
    );
    // Maya, away, is refused with when she is back, in her own zone.
    const second = await api(tokens.ada, "POST", "/v1/expenses", { crmCategory: "hcp_meal", amount: "40.00", currency: "AED", incurredOn: local(-1440, "UTC").day });
    await api(tokens.ada, "POST", `/v1/expenses/${second.body.id}/submit`, {});
    const refused = await api(tokens.maya, "POST", `/v1/expenses/${second.body.id}/approve`, {});
    is(refused.status, 403, "Maya, away, may not approve while Dina can");
    (/away until \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(Asia\/Dubai\)/.test(refused.body?.detail ?? "") ? ok : fail)(
      `and is told when she is back in her own zone: ${refused.body?.detail ?? ""}`,
    );
    // docs/ADR-0030: the row refuses it too, so a writer that is not the route cannot record it.
    let rowRefusal = "";
    try {
      sql(`UPDATE crm.expense_claim SET state = 'approved', approved_by = '${maya}', approved_at = now() WHERE id = '${second.body.id}'`);
    } catch (err) {
      rowRefusal = String(err.stderr ?? err.message ?? err);
    }
    (/expense-claim-away/.test(rowRefusal) ? ok : fail)(`and the database refuses the same approval written directly: ${rowRefusal.trim().split("\n")[0]}`);
    is(sql(`SELECT state FROM crm.expense_claim WHERE id = '${second.body.id}'`), "submitted", "so the claim still waits");
  } finally {
    await browser.close();
  }

  // ---- 4. Maya cancels the absence and goes back to the company's zone ----------------------
  browser = await launchBrowser();
  page = await newPage(browser);
  try {
    await signIn(page, tokens.maya, "Maya Manager");
    await go(page, "#/team/absences");
    await page.waitFor(`document.querySelector("button[data-ab-cancel]") !== null`, { timeoutMs: 15_000, label: "the cancel button" });
    const absenceId = sql(`SELECT id FROM crm.rep_absence WHERE rep_profile_id = '${maya}' AND cancelled_at IS NULL`);
    await page.fill(`input[name="ab-cancel-${absenceId}"]`, "back early");
    await page.click(`button[data-ab-cancel="${absenceId}"]`);
    await page.waitFor(bodyHas("/Cancelled\\./"), { timeoutMs: 15_000, label: "the cancellation" });
    is(sql(`SELECT cancel_reason FROM crm.rep_absence WHERE id = '${absenceId}'`), "back early", "the absence is cancelled with its reason");
    await page.waitFor(`document.querySelector("#ab-zone-clear") !== null`, { label: "the clear-zone button" });
    await page.click("#ab-zone-clear");
    await page.waitFor(bodyHas("/read in Asia\\/Riyadh, the company's time zone/"), { timeoutMs: 15_000, label: "back on the company's zone" });
    is(sql(`SELECT count(*) FROM crm.rep_calendar WHERE rep_profile_id = '${maya}' AND time_zone IS NOT NULL`), "0", "her own zone is cleared");
    // docs/ADR-0030: clearing keeps the row with no zone, so the change is attributed and kept
    is(
      sql(`SELECT string_agg(coalesce(h.previous_time_zone, '-') || '>' || coalesce(h.new_time_zone, '-') || '>' || CASE WHEN h.changed_by = '${maya}' THEN 'maya' ELSE 'other' END, ',' ORDER BY h.changed_at, h.id) FROM crm.rep_calendar_change h WHERE h.rep_profile_id = '${maya}'`),
      "->Asia/Dubai>maya,Asia/Dubai>->maya",
      "her zone history holds the set and the clear, both by her",
    );
    await page.waitFor(`document.querySelector("#ab-zone-history") !== null`, { timeoutMs: 15_000, label: "the zone history" });
    const historyText = await page.evaluate(`return document.querySelector("#ab-zone-history")?.textContent ?? "";`);
    if (/\(2\)/.test(historyText) && /Asia\/Dubai/.test(historyText) && /the company's time zone/.test(historyText)) {
      ok("the zone history is shown where the zone is set, both changes listed");
    } else {
      fail(`the zone history is shown where the zone is set — got ${JSON.stringify(historyText)}`);
    }
    is(sql(`SELECT time_zone FROM crm.rep_absence WHERE id = '${absenceId}'`), "Asia/Dubai", "and the absence keeps the zone it was read in");
  } finally {
    await browser.close();
  }

  // ---- 5. the negative control: Omar may not set Maya's zone ---------------------------------
  is((await api(tokens.omar, "PUT", "/v1/absences/time-zone", { repProfileId: maya, timeZone: "Europe/London" })).status, 404, "Omar may not set Maya's zone");

  console.log(`${checks} checks, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  console.log(`${checks} checks, ${failures + 1} failed`);
  process.exit(1);
});
