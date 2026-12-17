// The scenarios of scripts/verify-billing-live.sh, against the real API, the real scheduler, the
// real field app in Chromium and the Stripe stand-in. Every claim is checked against what the
// database (read as its owner, so RLS is not the thing being tested) and the stand-in hold
// afterwards — never against what the API said it did.
//
// Reads its wiring from the environment the harness exports (BILLING_*, PGDATABASE).
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { launchBrowser, newPage } from "../client/cdp.mjs";

const env = (name) => {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`drive.mjs needs ${name}`);
  return v;
};
const API = env("BILLING_API");
const APP = env("BILLING_APP");
const STRIPE = env("BILLING_STRIPE");
const ACME = env("BILLING_ACME");
const BETA = env("BILLING_BETA");
const GAMMA = env("BILLING_GAMMA");
const ACME_SUB = env("BILLING_ACME_SUB");
const OUT = env("BILLING_OUT");
const TOKEN_ADA = env("BILLING_TOKEN_ADA");
const TOKEN_REP = env("BILLING_TOKEN_REP");
const DELTA = env("BILLING_DELTA");
const DELTA_SUB = env("BILLING_DELTA_SUB");
const EPSILON = env("BILLING_EPSILON");
const EPSILON_SUB = env("BILLING_EPSILON_SUB");
const TOKEN_DARA = env("BILLING_TOKEN_DARA");
env("PGDATABASE");

let failures = 0;
function ok(what) {
  console.log(`ok: ${what}`);
}
function check(cond, what, detail) {
  if (cond) ok(what);
  else {
    failures += 1;
    console.log(`FAIL: ${what}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  }
}
function is(actual, expected, what) {
  check(JSON.stringify(actual) === JSON.stringify(expected), what, { actual, expected });
}

/** As the database's owner: the harness's PGUSER. */
function sql(query) {
  return execFileSync("psql", ["-At", "-v", "ON_ERROR_STOP=1", "-c", query], { encoding: "utf8" }).trim();
}
function sqlRows(query) {
  const out = sql(query);
  return out === "" ? [] : out.split("\n").map((l) => l.split("|"));
}

async function api(method, path, token, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, type: res.headers.get("content-type"), body: json };
}

async function control(path, body) {
  const res = await fetch(`${STRIPE}/__control/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return res.json();
}

/** Stripe delivers a signed event to the CRM's own endpoint. */
async function deliver(subscription, type, createdSeconds) {
  const ev = await control("event", { subscription, type, ...(createdSeconds !== undefined ? { createdSeconds } : {}) });
  const res = await fetch(`${API}/v1/billing/stripe/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": ev.signature },
    body: ev.payload,
  });
  return { status: res.status, body: await res.json() };
}

async function until(fn, { timeoutMs, stepMs = 1000, label }) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${label}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function trialRow(tenant) {
  const [row] = sqlRows(
    `SELECT status, coalesce(outcome,''), attempts, coalesce(last_error,''), coalesce(stripe_customer_id,''), coalesce(stripe_subscription_id,'')
       FROM crm.billing_trial_start WHERE tenant_id = '${tenant}'`,
  );
  return row === undefined ? null : { status: row[0], outcome: row[1], attempts: Number(row[2]), lastError: row[3], customer: row[4], subscription: row[5] };
}

function accountRow(tenant) {
  const [row] = sqlRows(
    `SELECT subscription_status, coalesce(crm_band,''), coalesce(crm_lookup_key,''), coalesce(crm_max_users::text,''), coalesce(lapsed_at::text,''), stripe_subscription_id
       FROM crm.billing_account WHERE tenant_id = '${tenant}'`,
  );
  return row === undefined ? null : { status: row[0], band: row[1], lookupKey: row[2], maxUsers: row[3], lapsedAt: row[4], subscription: row[5] };
}

function companyIn(state, tenant) {
  const customers = state.customers.filter((c) => c.metadata?.crm_tenant_id === tenant || c.metadata?.erp_tenant_id === tenant);
  const ids = new Set(customers.map((c) => c.id));
  const subs = state.subscriptions.filter((s) => ids.has(s.customer));
  return { customers, subs };
}

const lineKeys = (sub) => sub.items.data.map((i) => i.price.lookup_key).sort();
const crmItemOf = (sub) => sub.items.data.find((i) => i.price.lookup_key?.startsWith("crossengin_crm_pharma_"));
/** A company's invoices that carry a CRM line, oldest first. */
function crmInvoicesOf(state, customer) {
  return state.invoices
    .filter((i) => i.customer === customer && i.lines.data.some((l) => l.description.includes("Pharma CRM")))
    .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
}
const crmNet = (inv) =>
  inv.lines.data.filter((l) => l.description.includes("Pharma CRM")).reduce((a, l) => a + l.amount - l.discount_amounts.reduce((x, d) => x + d.amount, 0), 0);

function freeMonthRow(tenant) {
  const [row] = sqlRows(
    `SELECT status, floor(extract(epoch FROM granted_at))::bigint, floor(extract(epoch FROM free_until))::bigint,
            coalesce(receipt_invoice_id,''), coalesce(charge_invoice_id,''), coalesce(charged_cents::text,'')
       FROM crm.billing_free_month WHERE tenant_id = '${tenant}'`,
  );
  return row === undefined
    ? null
    : { status: row[0], grantedAt: Number(row[1]), freeUntil: Number(row[2]), receipt: row[3], chargeInvoice: row[4], chargedCents: row[5] === "" ? null : Number(row[5]) };
}

async function main() {
  // ---- 1. Acme: the ERP's subscription with a CRM line is adopted; the webhook records the CRM line only
  console.log("--- Acme: the ERP sold the CRM first ---");
  await until(() => trialRow(ACME)?.status === "adopted", { timeoutMs: 60_000, label: "the scheduler to adopt Acme's subscription" });
  const acmeTrial = trialRow(ACME);
  is([acmeTrial.status, acmeTrial.outcome, acmeTrial.subscription], ["adopted", "adopted_existing", ACME_SUB], "the trial step ADOPTED the ERP's subscription and created nothing");

  const hook = await deliver(ACME_SUB, "customer.subscription.updated");
  is(hook.status, 200, "the CRM's own webhook endpoint accepts a correctly signed event");
  is([hook.body.applied, hook.body.hasCrmLine], [true, true], "and records it, finding a CRM line");
  const acme = accountRow(ACME);
  is([acme.status, acme.band, acme.lookupKey, acme.maxUsers], ["active", "u10", "crossengin_crm_pharma_u10_month", "10"],
    "a subscription carrying erp_core u25 AND crm_pharma u10 is recorded as the CRM's u10 line only — the ERP's u25 is not read");

  const forged = await fetch(`${API}/v1/billing/stripe/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=00" },
    body: JSON.stringify({ id: "evt_forged", type: "customer.subscription.deleted", data: { object: {} } }),
  });
  is(forged.status, 422, "an event that does not carry this endpoint's signature is refused");
  is(accountRow(ACME).status, "active", "and changed nothing");

  let st = await control("state");
  let a = companyIn(st, ACME);
  is([a.customers.length, a.subs.length], [1, 1], "Acme is still one Stripe customer with one subscription");
  is(a.customers[0].metadata.crm_tenant_id, ACME, "and the customer now carries the CRM's tenant id beside the ERP's");
  is(a.subs[0].metadata.crm_tenant_id, ACME, "and so does the subscription");

  const status0 = await api("GET", "/v1/billing/status", TOKEN_REP);
  is([status0.status, status0.body.access], [200, "full"], "a rep's app is told: full access");

  // ---- 2. Beta: a 30-day trial at u10 on one customer and one subscription
  console.log("--- Beta: a new company gets the trial ---");
  await until(() => trialRow(BETA)?.status === "started", { timeoutMs: 60_000, label: "Beta's trial" });
  const betaTrial = trialRow(BETA);
  is(betaTrial.outcome, "new_subscription", "Beta's trial is a new subscription");
  st = await control("state");
  const b = companyIn(st, BETA);
  is([b.customers.length, b.subs.length], [1, 1], "exactly one customer and one subscription for Beta");
  is(lineKeys(b.subs[0] ?? { items: { data: [] } }), ["crossengin_crm_pharma_u10_month"], "carrying one item: crm_pharma at u10, monthly");
  const days = b.subs[0] === undefined ? null : Math.round((b.subs[0].trial_end - Math.floor(Date.now() / 1000)) / 86400);
  is([b.subs[0]?.status, days], ["trialing", 30], "trialing, for 30 days, with no card");
  is([b.customers[0]?.metadata.crm_tenant_id, b.customers[0]?.metadata.erp_tenant_id], [BETA, BETA],
    "the customer is linked by the CRM's AND the ERP's tenant ids, so the ERP can find this company rather than creating a second");
  is([b.subs[0]?.metadata.crm_tenant_id, b.subs[0]?.metadata.erp_tenant_id, b.subs[0]?.metadata.tenant_id], [BETA, BETA, BETA],
    "and the subscription carries `tenant_id` too, the key the ERP's webhook attributes a subscription by");
  const createCall = st.calls.find((c) => c.method === "POST" && c.path === "/v1/subscriptions" && c.params.metadata?.crm_tenant_id === BETA);
  is(createCall?.params.trial_settings?.end_behavior?.missing_payment_method, "cancel", "the trial is asked to CANCEL at its end if no card was added");
  const beta = accountRow(BETA);
  is([beta?.status, beta?.band], ["trialing", "u10"], "and the CRM recorded its own line as trialing at u10");

  // ---- 3. the 11th enabled login moves the band at once, prorated, and tells the one administrator once
  console.log("--- Acme: an 11th enabled login ---");
  const ids = Object.fromEntries(sqlRows(`SELECT subject, id FROM crm.rep_profile WHERE tenant_id = '${ACME}'`));
  const callsBefore = st.calls.length;
  const en11 = await api("POST", `/v1/admin/sign-in/reps/${ids["rep-u11"]}/enable`, TOKEN_ADA, {});
  is(en11.status, 200, "Ada enables the 11th login and is answered at once");
  await until(() => accountRow(ACME)?.band === "u25", { timeoutMs: 20_000, stepMs: 500, label: "Acme's band to move to u25" });
  ok("the CRM line moved to u25 straight after the enable");
  st = await control("state");
  a = companyIn(st, ACME);
  is(lineKeys(a.subs[0]), ["crossengin_crm_pharma_u25_month", "crossengin_erp_core_u25_month"], "in Stripe: the CRM item is now u25 and the ERP's item is untouched");
  const moves = st.calls.slice(callsBefore).filter((c) => c.method === "POST" && c.path.startsWith("/v1/subscription_items/"));
  is(moves.map((c) => [c.params.price, c.params.proration_behavior]), [["price_crossengin_crm_pharma_u25_month", "always_invoice"]],
    "one item update, to the u25 price, prorated and invoiced now");
  is([a.customers.length, a.subs.length], [1, 1], "still one customer and one subscription");
  const noticeCount = () => Number(sql(`SELECT count(*) FROM crm.notification WHERE tenant_id = '${ACME}' AND kind = 'billing_band_changed'`));
  await until(() => noticeCount() >= 1, { timeoutMs: 10_000, stepMs: 500, label: "the band notice" });
  const notices = sqlRows(
    `SELECT r.subject FROM crm.notification n JOIN crm.rep_profile r ON r.id = n.recipient_rep_profile_id
      WHERE n.tenant_id = '${ACME}' AND n.kind = 'billing_band_changed'`,
  ).map((r) => r[0]);
  is(notices, ["rep-ada"], "exactly one notice, to the company's one administrator");

  const callsBefore12 = st.calls.length;
  const en12 = await api("POST", `/v1/admin/sign-in/reps/${ids["rep-u12"]}/enable`, TOKEN_ADA, {});
  is(en12.status, 200, "a 12th login is enabled too");
  await sleep(4000);
  st = await control("state");
  is(st.calls.slice(callsBefore12).filter((c) => c.method === "POST" && c.path.startsWith("/v1/subscription_items/")).length, 0,
    "12 users fit u25: nothing is moved");
  is(noticeCount(), 1, "and nobody is told again");
  const summary = await api("GET", "/v1/admin/billing", TOKEN_ADA);
  is([summary.body.users, summary.body.plan?.band, summary.body.plan?.maxUsers, summary.body.overBand], [12, "u25", 25, false],
    "the administrator's summary: 12 users of 25 on u25");
  const repSummary = await api("GET", "/v1/admin/billing", TOKEN_REP);
  is(repSummary.status, 403, "and a rep cannot read it");

  // ---- 4. Gamma is provisioned while Stripe is unreachable; the retry creates its trial
  console.log("--- Gamma: provisioned while Stripe is down ---");
  await control("reachable", { reachable: false });
  sql(`INSERT INTO crm.tenant (tenant_id, display_name, status) VALUES ('${GAMMA}', 'Gamma Pharma', 'active')`);
  ok("Gamma is provisioned by hand, as deploy/README.md says, with Stripe unreachable");
  await until(() => (trialRow(GAMMA)?.attempts ?? 0) >= 1, { timeoutMs: 60_000, label: "Gamma's first attempt" });
  const gFail = trialRow(GAMMA);
  is([gFail.status, gFail.attempts >= 1, gFail.lastError !== ""], ["pending", true, true], `the first attempt failed and was recorded for a retry (${gFail.lastError.slice(0, 80)}…)`);
  is(sql(`SELECT status FROM crm.tenant WHERE tenant_id = '${GAMMA}'`), "active", "and the company is provisioned regardless");
  st = await control("state");
  is(companyIn(st, GAMMA).customers.length, 0, "nothing reached Stripe");
  await control("reachable", { reachable: true });
  await until(() => trialRow(GAMMA)?.status === "started", { timeoutMs: 240_000, stepMs: 2000, label: "Gamma's retry" });
  const gDone = trialRow(GAMMA);
  ok(`the retry created Gamma's trial after ${gDone.attempts} recorded attempt(s)`);
  st = await control("state");
  const g = companyIn(st, GAMMA);
  is([g.customers.length, g.subs.length, g.subs[0]?.status], [1, 1, "trialing"], "exactly one customer and one trialing subscription for Gamma");

  // ---- 4b. Delta pays for the ERP annually and gets the CRM's first month free (0121, ADR-0011)
  console.log("--- Delta: an annual customer adds the CRM, and its first month is free ---");
  await until(() => trialRow(DELTA)?.status === "started", { timeoutMs: 60_000, label: "the CRM line added to Delta's subscription" });
  is(trialRow(DELTA).outcome, "added_to_subscription", "the trial step ADDED the CRM to Delta's existing annual subscription");
  await until(() => (freeMonthRow(DELTA)?.receipt ?? "") !== "", { timeoutMs: 60_000, label: "Delta's free-month receipt" });
  let fm = freeMonthRow(DELTA);
  check(fm.status === "granted" && Math.abs(fm.freeUntil - fm.grantedAt - 30 * 86400) <= 1, "a free month of thirty days is recorded, granted", fm);
  st = await control("state");
  const delta = companyIn(st, DELTA);
  is([delta.customers.length, delta.subs.length], [1, 1], "still one customer and one subscription for Delta");
  const dSub = delta.subs[0];
  is(lineKeys(dSub), ["crossengin_crm_pharma_u10_year", "crossengin_erp_core_u25_year"], "the CRM line joined at the 10-user band, annual like the ERP's");
  const dItem = crmItemOf(dSub);
  is(dItem.discounts.map((d) => d.coupon.id), ["crossengin_crm_pharma_first_month_free"], "the CRM item carries the free month's coupon as its OWN discount");
  const addCall = st.calls.find((c) => c.method === "POST" && c.path === "/v1/subscription_items" && c.params.subscription === DELTA_SUB);
  is([addCall?.params.proration_behavior, addCall?.params.discounts?.["0"]?.coupon], ["none", "crossengin_crm_pharma_first_month_free"],
    "added unprorated, with the coupon — nothing is charged for it now");
  const coupon = st.coupons.find((c) => c.id === "crossengin_crm_pharma_first_month_free");
  is([coupon?.percent_off, coupon?.duration, coupon?.applies_to?.products], [100, "forever", ["crossengin_crm_pharma"]],
    "the coupon is 100% off, ended by the CRM rather than a clock, and restricted to the CRM's product");
  let dInvoices = crmInvoicesOf(st, delta.customers[0].id);
  is(dInvoices.map((i) => [i.total, i.status]), [[0, "paid"]], "Delta's FIRST CRM invoice is $0, for the free month");
  check(/first month free, \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d$/.test(dInvoices[0]?.lines.data[0]?.description ?? ""), "and its line names the thirty days",
    dInvoices[0]?.lines.data[0]?.description);

  // A band move inside the free month: Dara enables an eleventh login.
  const dIds = Object.fromEntries(sqlRows(`SELECT subject, id FROM crm.rep_profile WHERE tenant_id = '${DELTA}'`));
  const callsBeforeMove = st.calls.length;
  const en = await fetch(`${API}/v1/admin/sign-in/reps/${dIds["delta-u11"]}/enable`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN_DARA}`, "content-type": "application/json" },
    body: "{}",
  });
  is(en.status, 200, "Dara enables Delta's 11th login");
  await until(() => accountRow(DELTA)?.band === "u25", { timeoutMs: 20_000, stepMs: 500, label: "Delta's band to move to u25" });
  st = await control("state");
  const dMoves = st.calls.slice(callsBeforeMove).filter((c) => c.method === "POST" && c.path.startsWith("/v1/subscription_items/"));
  is(dMoves.map((c) => [c.params.price, c.params.proration_behavior]), [["price_crossengin_crm_pharma_u25_year", "none"]],
    "the move to u25 inside the free month is UNPRORATED: the free time is not charged at either band");
  dInvoices = crmInvoicesOf(st, companyIn(st, DELTA).customers[0].id);
  is(dInvoices.length, 1, "and no invoice was made for it");
  is(crmItemOf(companyIn(st, DELTA).subs[0]).discounts.length, 1, "the free month's discount is still on the item: the move did not end it");
  is(freeMonthRow(DELTA).status, "granted", "and the free month is still open");
  const dNotice = sqlRows(`SELECT subject, body FROM crm.notification WHERE tenant_id = '${DELTA}' AND kind = 'billing_band_changed'`);
  check(dNotice.length === 1 && /first CRM month is free until/.test(dNotice[0][1]) && /nothing is charged for the move now/.test(dNotice[0][1]),
    "Dara is told the plan moved, that the month is free, and that nothing is charged for the move now", dNotice);

  // The administrator's screen while the month is free, at 390px, English and Arabic.
  const dSummary = await api("GET", "/v1/admin/billing", TOKEN_DARA);
  is([dSummary.body.freeMonth?.open, dSummary.body.plan?.band, dSummary.body.plan?.interval], [true, "u25", "year"], "Dara's summary: the free month is open, on u25 annual");
  {
    const browser = await launchBrowser();
    try {
      const page = await newPage(browser);
      await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await page.goto(APP);
      await page.waitFor(`document.querySelector("#dev-token") !== null`, { label: "the sign-in" });
      await page.fill("#dev-token", TOKEN_DARA);
      await page.fill("#dev-tenant", DELTA);
      await page.click("#dev-login");
      await page.waitFor(`document.querySelector("#dev-token") === null`, { label: "Dara signed in", timeoutMs: 20_000 });
      // The billing screen loads its summary only for an administrator, and Dara's roles arrive
      // with the first reference refresh after sign-in. Delta has no accounts to wait on, so
      // reopen the screen in a fresh document until the roles are in and the meter is drawn.
      const showBilling = async () => {
        const deadline = Date.now() + 30_000;
        for (;;) {
          await page.goto("about:blank");
          await page.goto(`${APP}#/admin/billing`);
          try {
            await page.waitFor(`document.querySelector("progress.billing-meter") !== null`, { label: "Delta's billing screen", timeoutMs: 5_000 });
            return;
          } catch (err) {
            if (Date.now() > deadline) throw err;
          }
        }
      };
      await showBilling();
      const text = await page.evaluate(`return document.querySelector("main")?.textContent ?? document.body.textContent;`);
      check(/First month free, until \d{4}-\d\d-\d\d\./.test(text) && /invoiced at \$3,990\.00 per year/.test(text),
        "the billing screen says the first month is free, until when, and what the rest of the year is invoiced at", text.slice(0, 400));
      await page.evaluate(`document.querySelector("p.good strong")?.scrollIntoView({ block: "center" }); return true;`);
      await page.screenshot(join(OUT, "billing-free-month-en.png"));
      await page.evaluate(`localStorage.setItem("crm.field.locale", "ar"); return true;`);
      await page.goto("about:blank");
      await page.goto(`${APP}#/admin/billing`);
      await page.waitFor(`document.querySelector("progress.billing-meter") !== null && document.documentElement.dir === "rtl"`, { label: "the Arabic billing screen", timeoutMs: 15_000 });
      const arText = await page.evaluate(`return document.querySelector("main")?.textContent ?? document.body.textContent;`);
      check(/الشهر الأول مجاني حتى/.test(arText), "and in Arabic, right-to-left", arText.slice(0, 300));
      await page.evaluate(`document.querySelector("p.good strong")?.scrollIntoView({ block: "center" }); return true;`);
      await page.screenshot(join(OUT, "billing-free-month-ar.png"));
      await page.evaluate(`localStorage.setItem("crm.field.locale", "en"); return true;`);
      if (page.pageErrors.length > 0) {
        failures += 1;
        console.log(`FAIL: the page threw: ${page.pageErrors.join(" | ")}`);
      }
    } finally {
      await browser.close();
    }
  }

  // Thirty days on (the free month moved back in the row): the rest of the year is invoiced.
  sql(`UPDATE crm.billing_free_month SET granted_at = now() - interval '30 days' - interval '1 minute', free_until = now() - interval '1 minute' WHERE tenant_id = '${DELTA}'`);
  sql(`UPDATE crm.scheduled_job SET next_run_at = now() WHERE tenant_id = '${DELTA}' AND job = 'billing_trial'`);
  await until(() => freeMonthRow(DELTA)?.status === "settled", { timeoutMs: 60_000, label: "Delta's free month to be settled" });
  fm = freeMonthRow(DELTA);
  st = await control("state");
  const dSubNow = companyIn(st, DELTA).subs[0];
  const dItemNow = crmItemOf(dSubNow);
  is(dItemNow.discounts.length, 0, "the free month's discount is removed from the CRM item");
  const ps = dItemNow.current_period_start;
  const pe = dItemNow.current_period_end;
  const expected = Math.round((399_000 * (pe - fm.freeUntil)) / (pe - ps));
  dInvoices = crmInvoicesOf(st, companyIn(st, DELTA).customers[0].id);
  is(dInvoices.map((i) => [i.total, i.status]), [[0, "paid"], [expected, "paid"]],
    `then ONE invoice for the rest of the year at u25: ${(expected / 100).toFixed(2)} = 3,990.00 × ${((pe - fm.freeUntil) / 86400).toFixed(2)} of ${((pe - ps) / 86400).toFixed(0)} days`);
  check(/^Pharma CRM, up to 25 users — \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d, after the first month free$/.test(dInvoices[1]?.lines.data[0]?.description ?? ""),
    "its line says what it is for", dInvoices[1]?.lines.data[0]?.description);
  is([fm.chargedCents, fm.chargeInvoice], [expected, dInvoices[1]?.id], "the CRM wrote down what it charged and where");
  const renewalD = await control("renew", { subscription: DELTA_SUB });
  const renewalCrm = renewalD.lines.data.filter((l) => l.description.includes("Pharma CRM"));
  is(renewalCrm.map((l) => [l.amount, l.discount_amounts.length]), [[399_000, 0]], "and the renewal bills a full, undiscounted year of u25, beside the ERP's line");

  // ---- 4c. Epsilon pays monthly: the renewal inside the thirty days bills the CRM $0
  console.log("--- Epsilon: a monthly customer adds the CRM ---");
  await until(() => (freeMonthRow(EPSILON)?.receipt ?? "") !== "", { timeoutMs: 60_000, label: "Epsilon's free-month receipt" });
  is(trialRow(EPSILON).outcome, "added_to_subscription", "the CRM is added to Epsilon's monthly subscription");
  let eFm = freeMonthRow(EPSILON);
  check(Math.abs(eFm.freeUntil - eFm.grantedAt - 30 * 86400) <= 1, "with a free month of thirty days — not the nine left before its renewal", eFm);
  const eRenewal = await control("renew", { subscription: EPSILON_SUB });
  const eLines = eRenewal.lines.data.map((l) => [l.description.split(" (")[0], l.amount, l.amount - l.discount_amounts.reduce((a, d) => a + d.amount, 0)]);
  is(eLines, [["1 × ERP Core", 19_900, 19_900], ["1 × Pharma CRM", 19_900, 0]], "the renewal inside the thirty days bills the ERP in full and the CRM $0");
  sql(`UPDATE crm.billing_free_month SET granted_at = now() - interval '30 days' - interval '1 minute', free_until = now() - interval '1 minute' WHERE tenant_id = '${EPSILON}'`);
  sql(`UPDATE crm.scheduled_job SET next_run_at = now() WHERE tenant_id = '${EPSILON}' AND job = 'billing_trial'`);
  await until(() => freeMonthRow(EPSILON)?.status === "settled", { timeoutMs: 60_000, label: "Epsilon's free month to be settled" });
  eFm = freeMonthRow(EPSILON);
  st = await control("state");
  const eItem = crmItemOf(companyIn(st, EPSILON).subs[0]);
  const eExpected = Math.round((19_900 * (eItem.current_period_end - eFm.freeUntil)) / (eItem.current_period_end - eItem.current_period_start));
  const eInvoices = crmInvoicesOf(st, companyIn(st, EPSILON).customers[0].id);
  is(eInvoices.map(crmNet), [0, 0, eExpected], `the receipt, the $0 renewal, then the rest of the month: ${(eExpected / 100).toFixed(2)}`);
  const eNext = await control("renew", { subscription: EPSILON_SUB });
  is(eNext.lines.data.map((l) => l.amount - l.discount_amounts.reduce((a, d) => a + d.amount, 0)), [19_900, 19_900], "and the month after is billed in full for both");

  // ---- 5. the billing screen, EN and AR, at 390px
  console.log("--- the field app ---");
  const browser = await launchBrowser();
  try {
    const page = await newPage(browser);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    const shot = (name) => page.screenshot(join(OUT, `${name}.png`));
    // A fresh document every time: navigating to a URL that differs only by its fragment is a
    // same-document navigation and never fires a load event.
    const fresh = async (url) => {
      await page.goto("about:blank");
      await page.goto(url);
    };
    await page.goto(APP);
    await page.waitFor(`document.querySelector("#dev-token") !== null`, { label: "the sign-in" });
    await page.fill("#dev-token", TOKEN_ADA);
    await page.fill("#dev-tenant", ACME);
    await page.click("#dev-login");
    await page.waitFor(`document.querySelectorAll("button[data-visit]").length > 0`, { label: "the account list", timeoutMs: 20_000 });

    const openBilling = async () => {
      await page.evaluate(`location.hash = "#/admin/billing"; return true;`);
      await page.waitFor(`document.querySelector("progress.billing-meter") !== null`, { label: "the billing screen", timeoutMs: 15_000 });
    };
    await openBilling();
    const screenText = await page.evaluate(`return document.querySelector("main")?.textContent ?? document.body.textContent;`);
    check(/u25|25 users/.test(screenText) && /12/.test(screenText), "the billing screen shows the plan, the band and 12 users against its cap", screenText.slice(0, 300));
    check(await page.evaluate(`return document.querySelector("#billing-portal") !== null;`), "and offers the Stripe billing portal");
    await shot("billing-screen-en");
    await page.evaluate(`localStorage.setItem("crm.field.locale", "ar"); return true;`);
    await fresh(`${APP}#/admin/billing`);
    await page.waitFor(`document.querySelector("progress.billing-meter") !== null`, { label: "the Arabic billing screen", timeoutMs: 15_000 });
    is(await page.evaluate(`return document.documentElement.dir;`), "rtl", "in Arabic the screen is right-to-left");
    await shot("billing-screen-ar");
    await page.evaluate(`localStorage.setItem("crm.field.locale", "en"); return true;`);

    // ---- 6. past_due: read-only; the banner shows; a visit recorded on the phone is HELD
    console.log("--- Acme falls behind ---");
    await control("status", { subscription: ACME_SUB, status: "past_due" });
    const due = await deliver(ACME_SUB, "customer.subscription.updated");
    is([due.status, due.body.status], [200, "past_due"], "Stripe says past_due, and the CRM records it");
    const lapsed = accountRow(ACME);
    check(lapsed.lapsedAt !== "", "the lapse is stamped", lapsed);
    // An `active` description from an hour ago, signed now and delivered late: Stripe does not
    // promise order, and it must not undo the newer past_due.
    await control("status", { subscription: ACME_SUB, status: "active" });
    const stale = await control("event", { subscription: ACME_SUB, type: "customer.subscription.updated", createdSeconds: Math.floor(Date.now() / 1000) - 3600 });
    await control("status", { subscription: ACME_SUB, status: "past_due" });
    const lateRes = await fetch(`${API}/v1/billing/stripe/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": stale.signature },
      body: stale.payload,
    });
    const late = { status: lateRes.status, body: await lateRes.json() };
    is([late.status, late.body.status, late.body.record], [200, "active", "older_than_stored"], "an OLDER `active` event delivered late is answered and recorded as older");
    is(accountRow(ACME).status, "past_due", "so it cannot overwrite the newer standing");

    const ro = await api("GET", "/v1/billing/status", TOKEN_REP);
    is([ro.body.access, ro.body.reason], ["read_only", "lapsed_read_only"], "the status every rep reads: read-only");
    check(typeof ro.body.graceEndsAt === "string", "with the day it stops", ro.body);
    is((await api("GET", "/v1/accounts", TOKEN_ADA)).status, 200, "reads are still answered");
    const w = await api("POST", "/v1/visits", TOKEN_ADA, {});
    is([w.status, w.type?.startsWith("application/problem+json")], [402, true], "a write is refused 402 as a problem document");
    check(/subscription-read-only/.test(w.body.type ?? ""), "named subscription-read-only", w.body);
    is((await api("GET", "/v1/admin/billing", TOKEN_ADA)).status, 200, "the administrator can still read why");

    await fresh(APP);
    await page.waitFor(`document.querySelector("#billing-banner") !== null`, { label: "the lapsed banner", timeoutMs: 20_000 });
    ok("the app shows the lapsed banner");
    await page.click(`button[data-visit="acc-acme-1"]`);
    await page.waitFor(`document.querySelector("#visit-form") !== null`, { label: "the visit form" });
    await page.fill(`select[name="visitType"]`, "detailing");
    await page.fill(`select[name="outcome"]`, "successful");
    await page.fill(`input[name="durationMinutes"]`, "20");
    await page.fill(`textarea[name="notes"]`, "Recorded while the subscription was past due.");
    await page.click("#save-visit");
    await page.waitFor(`/Not sent: your company's CRM subscription/.test(document.body.textContent ?? "")`, {
      label: "the held message",
      timeoutMs: 20_000,
    });
    ok("the app tried to send the visit and says it is held, not lost");
    const outbox = await page.evaluate(`
      const db = await new Promise((res, rej) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const rows = await new Promise((res, rej) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").getAll(); t.onsuccess = () => res(t.result); t.onerror = () => rej(t.error); });
      return rows.map((r) => ({ id: r.id, state: r.state, attempts: r.attempts }));`);
    is(outbox.map((r) => [r.state, r.attempts]), [["pending", 0]], "the visit is still pending on the phone, with no attempt counted against it");
    const heldId = outbox[0]?.id;
    is(sql(`SELECT count(*) FROM crm.visit WHERE tenant_id = '${ACME}'`), "0", "and nothing reached crm.visit");
    await page.evaluate(`location.hash = "#/"; return true;`);
    await page.waitFor(`document.querySelector("#billing-banner") !== null`, { label: "the banner on the home screen" });
    await shot("lapsed-banner-en");
    await page.evaluate(`localStorage.setItem("crm.field.locale", "ar"); return true;`);
    await fresh(APP);
    await page.waitFor(`document.querySelector("#billing-banner") !== null && document.documentElement.dir === "rtl"`, { label: "the Arabic banner", timeoutMs: 20_000 });
    await shot("lapsed-banner-ar");
    await page.evaluate(`localStorage.setItem("crm.field.locale", "en"); return true;`);

    // ---- 7. fourteen days on: blocked
    console.log("--- fourteen days later ---");
    sql(`UPDATE crm.billing_account SET lapsed_at = lapsed_at - interval '15 days', stripe_event_at = stripe_event_at - interval '15 days' WHERE tenant_id = '${ACME}'`);
    await sleep(11_000); // the API's access cache is ten seconds
    const bl = await api("GET", "/v1/billing/status", TOKEN_REP);
    is([bl.body.access, bl.body.reason], ["blocked", "grace_expired"], "fourteen days after the lapse the company is blocked");
    const r2 = await api("GET", "/v1/accounts", TOKEN_ADA);
    is(r2.status, 402, "reads are refused too");
    check(/subscription-blocked/.test(r2.body.type ?? ""), "named subscription-blocked", r2.body);
    is((await api("GET", "/v1/admin/billing", TOKEN_ADA)).status, 200, "the billing screen is still reachable, so the administrator can pay");
    await fresh(APP);
    await page.waitFor(`/blocked/i.test(document.querySelector("#billing-banner")?.textContent ?? "")`, { label: "the blocked banner", timeoutMs: 20_000 });
    await shot("blocked-banner-en");
    const stillHeld = await page.evaluate(`
      const db = await new Promise((res) => { const r = indexedDB.open("crm-field", 1); r.onsuccess = () => res(r.result); });
      return await new Promise((res) => { const t = db.transaction("outbox", "readonly").objectStore("outbox").count(); t.onsuccess = () => res(t.result); });`);
    is(stillHeld, 1, "the held visit is still on the phone");

    // ---- 8. paid: the app sees it and sends what it held
    console.log("--- Acme pays ---");
    await control("status", { subscription: ACME_SUB, status: "active" });
    const paid = await deliver(ACME_SUB, "customer.subscription.updated");
    is([paid.status, paid.body.status], [200, "active"], "Stripe says active again, and the CRM records it");
    is(accountRow(ACME).lapsedAt, "", "the lapse is cleared");
    is((await api("GET", "/v1/billing/status", TOKEN_REP)).body.access, "full", "full access again");
    // No reload: the device's own poll (every minute while lapsed) must notice and revive the queue.
    await until(() => sql(`SELECT count(*) FROM crm.visit WHERE tenant_id = '${ACME}' AND id = '${heldId}'`) === "1", {
      timeoutMs: 90_000,
      stepMs: 2000,
      label: "the held visit to be sent",
    });
    ok("the app noticed on its own poll and sent the held visit — the row's id is the one the phone minted");
    await page.waitFor(`document.querySelector("#billing-banner") === null`, { label: "the banner to go" });
    ok("and the banner is gone");
    is(sql(`SELECT count(*) FROM crm.visit WHERE tenant_id = '${ACME}'`), "1", "exactly once");

    if (page.pageErrors.length > 0) {
      failures += 1;
      console.log(`FAIL: the page threw: ${page.pageErrors.join(" | ")}`);
    }
  } finally {
    await browser.close();
  }

  console.log(failures === 0 ? "\nall billing scenarios passed" : `\n${failures} check(s) failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`FAIL: ${err instanceof Error ? err.stack : String(err)}`);
  process.exitCode = 1;
});
