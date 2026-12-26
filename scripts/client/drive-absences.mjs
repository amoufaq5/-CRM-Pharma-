// The absence screens (docs/ADR-0025, docs/ADR-0028), driven in a real Chromium against the real API.
//
// Four people: Ada files an expense claim; Maya manages her; Dina is who Maya names for expense
// claims while away; Omar is Maya's default delegate. Maya keeps her own time zone, records a
// part-day absence in it through the app — Dina for expense claims, NOBODY for changes that take
// two people — and reads it back in English and Arabic. Dina then finds Ada's claim waiting for
// her decision, opens it (receipt and all), and approves it in Maya's place. Maya cancels the
// absence and goes back to the company's time zone.
//
// docs/ADR-0031 adds the two approvals ADR-0028 left to the contract tests. A marketing request of
// Ada's waits for Maya, who is away; Omar, the default delegate her absence names, finds it in his
// marketing queue and approves it through the request screen. And a change that takes two people
// (the count policy): Faisal proposes it and is offered no approve button; Hana, away, is refused by
// the server and the screen says so; Hadi sees the figure that moved since, is refused at the
// keyboard until he ticks the box, and then makes the change.
//
// Usage: node drive-absences.mjs <app-url> <work-dir> <api-url>
//   env: ABS_TOKEN_ADA / _MAYA / _DINA / _OMAR / _FAISAL / _HANA / _HADI, CRM_FIELD_TENANT, CRM_PGDATABASE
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
  const tokens = {
    ada: env("ABS_TOKEN_ADA"),
    maya: env("ABS_TOKEN_MAYA"),
    dina: env("ABS_TOKEN_DINA"),
    omar: env("ABS_TOKEN_OMAR"),
    faisal: env("ABS_TOKEN_FAISAL"),
    hana: env("ABS_TOKEN_HANA"),
    hadi: env("ABS_TOKEN_HADI"),
  };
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

  // ---- 3a. A marketing request waiting for Maya goes to Omar, who approves it in the app ------
  // docs/ADR-0031. Maya's absence names Omar as her default delegate and nobody for marketing in
  // particular, so Omar decides her marketing approvals while she is away.
  const omarId = id("rep-omar");
  const filedRequest = await api(tokens.ada, "POST", "/v1/marketing/requests", {
    erpAccountId: "acct_live",
    erpContactId: "contact_live",
    hcpName: "Dr Live",
    erpItemId: "item_live",
    requestType: "materials",
    plannedOn: local(7 * 1440, "UTC").day,
    estimatedCost: "25.00",
    currency: "AED",
    justification: "printed material for the clinic's patient education corner",
  });
  is(filedRequest.status, 201, "Ada files a marketing request");
  const requestId = filedRequest.body?.id;
  is(filedRequest.body?.requiredSteps, ["manager"], "it waits for her manager's step only");
  is(
    sql(`SELECT dedup_key FROM crm.notification WHERE kind = 'marketing_request_awaiting_decision' AND recipient_rep_profile_id = '${omarId}'`),
    `marketing_request:${requestId}:manager:for:${maya}`,
    "Omar is told at once, in Maya's name",
  );
  is(
    (await api(tokens.maya, "POST", `/v1/marketing/requests/${requestId}/approve`, {})).status,
    403,
    "Maya, away, may not approve it while Omar can",
  );
  browser = await launchBrowser();
  page = await newPage(browser);
  try {
    await signIn(page, tokens.omar, "Omar Other");
    await go(page, "#/marketing/approvals");
    await page.waitFor(bodyHas("/Maya Manager is away and named you to decide their marketing approvals/"), {
      timeoutMs: 15_000,
      label: "Omar's marketing queue",
    });
    ok("Omar's marketing queue lists Ada's request, saying he decides it for Maya, who is away");
    (/Dr Live/.test(await textOfBody(page)) ? ok : fail)("the queue line names the doctor");
    await page.screenshot(join(work, "marketing-queue-en.png"));
    await page.click("#locale-toggle");
    await page.waitFor(bodyHas("/Maya Manager غائب وسمّاك لتقرّر موافقاته التسويقية/"), { timeoutMs: 15_000, label: "the Arabic queue" });
    ok("in Arabic: Maya is away and named Omar for her marketing approvals");
    await page.screenshot(join(work, "marketing-queue-ar.png"));
    await page.click("#locale-toggle");
    await page.waitFor(bodyHas("/Waiting for my decision/"), { timeoutMs: 15_000, label: "back in English" });

    await go(page, `#/marketing/requests/${requestId}`);
    await page.waitFor(`document.querySelector("#mkt-approve") !== null`, { timeoutMs: 15_000, label: "the approve button" });
    await page.fill('input[name="mkt-note"]', "fine for the clinic, approved for Maya");
    await page.click("#mkt-approve");
    await page.waitFor(`${bodyHas("/Approved\\./")} && document.querySelector("#mkt-approve") === null`, {
      timeoutMs: 15_000,
      label: "the marketing approval",
    });
    ok("Omar approves it from the request screen");
    is(
      sql(`SELECT state || '|' || manager_decided_by || '|' || manager_decided_for || '|' || manager_note FROM crm.marketing_request WHERE id = '${requestId}'`),
      `approved|${omarId}|${maya}|fine for the clinic, approved for Maya`,
      "the request is approved by Omar, recorded as for Maya, with his note",
    );
    await go(page, "#/marketing/approvals");
    await page.waitFor(bodyHas("/Nothing is waiting for you|لا شيء بانتظارك/"), { timeoutMs: 15_000, label: "the empty queue" });
    ok("and his queue is empty again");
  } finally {
    await browser.close();
  }

  // ---- 3b. A change that takes two people, and the refusals a person sees ------------------
  // docs/ADR-0031. Raising the count policy's auto-approve threshold lets more differences through,
  // so it takes two administrators (0230).
  const faisal = id("rep-faisal");
  const hadi = id("rep-hadi");
  const policyNow = (await api(tokens.faisal, "GET", "/v1/admin/samples/count-approval-policy")).body;
  const units = Number(policyNow?.autoApproveUnits ?? policyNow?.auto_approve_units ?? 0);
  const controlled = policyNow?.controlledAlways ?? policyNow?.controlled_always ?? true;
  const hours = Number(policyNow?.escalateAfterHours ?? policyNow?.escalate_after_hours ?? 48);
  const proposed = await api(tokens.faisal, "PUT", "/v1/admin/samples/count-approval-policy", {
    autoApproveUnits: units + 3,
    controlledAlways: controlled,
    escalateAfterHours: hours,
    reason: "three units is a miscount, not a loss worth a manager's time",
  });
  is(proposed.status, 202, "Faisal's raise of the threshold is filed as a proposal, not made");
  const proposalId = proposed.body?.id;
  const selfApproval = await api(tokens.faisal, "POST", `/v1/admin/four-eyes/${proposalId}/approve`, { reason: "approving my own change" });
  ((selfApproval.status === 403 || selfApproval.status === 409) ? ok : fail)(`the server refuses Faisal approving his own proposal (${selfApproval.status})`);

  // Hana is away for the afternoon, while Hadi can decide.
  const hanaFrom = local(-30, "Asia/Riyadh");
  const hanaTo = local(240, "Asia/Riyadh");
  is(
    (await api(tokens.hana, "POST", "/v1/absences", {
      startsAt: `${hanaFrom.day}T${hanaFrom.time}`,
      endsAt: `${hanaTo.day}T${hanaTo.time}`,
      reason: "a supplier audit this afternoon",
    })).status,
    201,
    "Hana records herself away for the afternoon",
  );

  browser = await launchBrowser();
  page = await newPage(browser);
  try {
    // The proposer is offered withdraw, never approve: the four-eyes block, as he sees it.
    await signIn(page, tokens.faisal, "Faisal Proposer");
    await go(page, "#/config");
    await page.waitFor(`document.querySelector('button[data-withdraw="${proposalId}"]') !== null`, {
      timeoutMs: 15_000,
      label: "Faisal's own proposal",
    });
    is(
      await page.evaluate(`return document.querySelector('button[data-approve="${proposalId}"]') === null;`),
      true,
      "Faisal sees his proposal with withdraw and no approve button",
    );
  } finally {
    await browser.close();
  }

  browser = await launchBrowser();
  page = await newPage(browser);
  try {
    // Hana, away while Hadi can decide, is refused by the server, and the screen says so.
    await signIn(page, tokens.hana, "Hana Holder");
    await go(page, "#/config");
    await page.waitFor(`document.querySelector('button[data-approve="${proposalId}"]') !== null`, {
      timeoutMs: 15_000,
      label: "Hana's approve button",
    });
    await page.fill(`input[name="reason-${proposalId}"]`, "three units is fine by me");
    await page.click(`button[data-approve="${proposalId}"]`);
    await page.waitFor(bodyHas("/The server said: four-eyes-approver-away: .*recorded as away until/"), { timeoutMs: 15_000, label: "the away refusal" });
    const said = (await textOfBody(page)).match(/The server said: .*?meanwhile/)?.[0] ?? "";
    ok(`Hana's approval is refused and the screen shows why: ${said}`);
    await page.screenshot(join(work, "four-eyes-away.png"));
    is(sql(`SELECT coalesce(decision, 'pending') FROM crm.config_proposal WHERE id = '${proposalId}'`), "pending", "the proposal still waits");
  } finally {
    await browser.close();
  }

  // Faisal shortens the escalation period meanwhile: one signature, written at once.
  is(
    (await api(tokens.faisal, "PUT", "/v1/admin/samples/count-approval-policy", {
      autoApproveUnits: units,
      controlledAlways: controlled,
      escalateAfterHours: 8,
      reason: "managers should hear about a stuck count sooner",
    })).status,
    200,
    "Faisal shortens the escalation period to 8 hours, at once",
  );

  browser = await launchBrowser();
  page = await newPage(browser);
  try {
    // Hadi sees the figure that moved, is refused at the keyboard without the box, and approves with it.
    await signIn(page, tokens.hadi, "Hadi Holder");
    await go(page, "#/config");
    await page.waitFor(bodyHas("/Changed since it was proposed/"), { timeoutMs: 15_000, label: "the drift block" });
    const driftText = await page.evaluate(`return document.querySelector("ul.drift")?.textContent ?? "";`);
    (/escalate_after_hours/.test(driftText) && /8/.test(driftText) && new RegExp(String(hours)).test(driftText) ? ok : fail)(
      `the drift block names the escalation period with its values: ${driftText.trim()}`,
    );
    await page.fill(`input[name="reason-${proposalId}"]`, "three units is a fair miscount allowance");
    await page.click(`button[data-approve="${proposalId}"]`);
    await page.waitFor(bodyHas("/Tick the box|tick the box/"), { timeoutMs: 15_000, label: "the keyboard refusal" });
    ok("approving without ticking the box is refused before anything is sent");
    is(sql(`SELECT coalesce(decision, 'pending') FROM crm.config_proposal WHERE id = '${proposalId}'`), "pending", "so the proposal still waits");
    await page.click(`input[name="confirm-drift-${proposalId}"]`);
    await page.click(`button[data-approve="${proposalId}"]`);
    await page.waitFor(bodyHas("/Approved, and the change is made/"), { timeoutMs: 15_000, label: "the four-eyes approval" });
    ok("with the box ticked, Hadi's approval makes the change");
    is(
      sql(`SELECT decision || '|' || decided_by || '|' || (confirmed_drift ? 'escalate_after_hours')::text FROM crm.config_proposal WHERE id = '${proposalId}'`),
      `approved|${hadi}|true`,
      "the proposal is approved by Hadi, with what he confirmed kept",
    );
    is(
      sql(`SELECT auto_approve_units::int || '|' || escalate_after_hours FROM crm.count_approval_policy`),
      `${units + 3}|${hours}`,
      "and the policy holds the proposed figures",
    );
    is(sql(`SELECT proposed_by FROM crm.config_proposal WHERE id = '${proposalId}'`), faisal, "proposed by Faisal");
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
