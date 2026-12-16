// Drives the CRM's shipped dist at a RUNNING operate-server the way the ERP ships it: with
// --credential-login, so no JWKS is trusted, and the CRM reaching it as an ERP AGENT
// (docs/ADR-0002).
//
// Everything on the CRM side is the SHIPPED dist of @crm/credential, @crm/acl, @crm/relay,
// @crm/sample and @crm/expense. Nothing here builds the CRM's credential header, its query
// strings, its proposal or its classification. The one thing it does by hand is act as the
// ERP PERSON who approves or rejects what the agent asked for — that is the ERP's console's
// job, and the CRM has no business doing it.
//
// Inputs, all from the environment (the agent key arrives in a FILE, as production's does):
//   ERP_BASE_URL, LIVE_TENANT_ID           the ERP and the tenant id the ERP minted
//   ERP_AGENT_KEYS_FILE                    the CRM's agent key for that tenant
//   LIVE_AGENT_ID                          that agent's id (for the admin's policy change)
//   LIVE_ADMIN_SESSION_FILE                an erp_admin PERSON's session token
//   LIVE_ADMIN_AGENT_KEY_FILE              a key for a SECOND agent holding erp_admin (control)
//   LIVE_REP_TOKEN                         a CRM rep's login token (the CRM's IdP signed it)
//   LIVE_AGENT_PRIMARY_ROLE                the agent's primary ERP role (to restate its policy)
//   PGHOST, PGDATABASE, CRM_PGUSER, CRM_PGPASSWORD   the CRM database, as crm_app
import { readFileSync } from "node:fs";

import pg from "pg";

import {
  AgentIdentityRefusedError,
  ErpClient,
  parseAgentKey,
} from "../../packages/acl/dist/index.js";
import { buildServiceCredential } from "../../packages/credential/dist/index.js";
import { withTenantContext } from "../../packages/db/dist/index.js";
import { withFixtureAttribution } from "../../packages/db/dist/testing.js";
import {
  ErpApprovalPendingError,
  advanceErpApprovals,
  approveClaim,
  createClaim,
  erpApprovalStatus,
  expenseRecordId,
  getClaim,
  reimburseClaim,
  submitClaim,
  sweepApprovedExpenseClaims,
  upsertAccountMapping,
} from "../../packages/expense/dist/index.js";
import { inbox } from "../../packages/notify/dist/index.js";
import { OutboxRelay, enqueueOutbox, proposalMarker, reviveDeadLetter } from "../../packages/relay/dist/index.js";
import { erpMirrorFor } from "../../packages/sample/dist/index.js";

const ERP_BASE = process.env["ERP_BASE_URL"];
const TENANT = process.env["LIVE_TENANT_ID"];
const AGENT_ID = process.env["LIVE_AGENT_ID"];
const ADMIN_SESSION = readFileSync(process.env["LIVE_ADMIN_SESSION_FILE"], "utf8").trim();
const ADMIN_AGENT_KEY = readFileSync(process.env["LIVE_ADMIN_AGENT_KEY_FILE"], "utf8").trim();
const AGENT_KEY = readFileSync(process.env["ERP_AGENT_KEYS_FILE"], "utf8").trim();
const REP_TOKEN = process.env["LIVE_REP_TOKEN"];
const AGENT_PRIMARY_ROLE = process.env["LIVE_AGENT_PRIMARY_ROLE"];
// A SECOND ERP person (controller + ap_clerk), who approves where the ERP's segregation of
// duties refuses the first one (docs/ADR-0003).
const APPROVER_SESSION = readFileSync(process.env["LIVE_APPROVER_SESSION_FILE"], "utf8").trim();
const SOD = process.env["LIVE_SEGREGATION_OF_DUTIES"] === "1";

let failures = 0;
let checks = 0;
const ok = (msg) => {
  checks += 1;
  process.stdout.write(`ok: ${msg}\n`);
};
const fail = (msg) => {
  checks += 1;
  failures += 1;
  process.stdout.write(`FAIL: ${msg}\n`);
};
const expect = (cond, msg, evidence) =>
  cond ? ok(evidence === undefined ? msg : `${msg} — ${evidence}`) : fail(`${msg} — got ${evidence}`);
const section = (t) => process.stdout.write(`\n--- ${t} ---\n`);

/** Every request the CRM's client sent, with its headers, so the credential on the wire is a fact. */
const wire = [];
const recordingFetch = (url, init) => {
  wire.push({ url: String(url), method: init?.method ?? "GET", headers: { ...(init?.headers ?? {}) } });
  return fetch(url, init);
};

/** A raw request, for what the ERP does with a credential the CRM would never send. */
async function raw(path, headers, init = {}) {
  const res = await fetch(`${ERP_BASE}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...headers,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let body = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const asAdmin = (path, init) =>
  raw(path, { authorization: `Bearer ${ADMIN_SESSION}`, "x-tenant-id": TENANT }, init);
const asApprover = (path, init) =>
  raw(path, { authorization: `Bearer ${APPROVER_SESSION}`, "x-tenant-id": TENANT }, init);
const asAgent = (path, init, tenant = TENANT) => raw(path, { "x-api-key": AGENT_KEY, "x-tenant-id": tenant }, init);

const pool = new pg.Pool({
  host: process.env["PGHOST"],
  database: process.env["PGDATABASE"],
  user: process.env["CRM_PGUSER"] ?? "crm_app",
  password: process.env["CRM_PGPASSWORD"] ?? "crm_app",
});

/** One transaction in the tenant's context on the CRM database, as crm_app. */
const inCrm = async (fn) => {
  const conn = await pool.connect();
  try {
    return await withTenantContext(conn, TENANT, fn);
  } finally {
    conn.release();
  }
};

// ---------------------------------------------------------------------------
section("A. the credential the scheduler builds from the environment");
const env = { ...process.env };
delete env["ERP_TOKEN"];
delete env["CRM_SIGNING_KEY_FILE"];
delete env["CRM_SIGNING_KEY_PEM"];
const built = await buildServiceCredential({ pool, env });
expect(built.kind === "per_tenant", "ERP_AGENT_KEYS_FILE alone builds the per-tenant credential", built.kind);
expect(built.kid === null, "and no signing key is needed for it", `kid=${built.kid}`);
expect(
  built.agentKeys.length === 1 && built.agentKeys[0].tenantId === TENANT && built.agentKeys[0].agentId === AGENT_ID,
  "the key self-identifies its tenant and agent",
  JSON.stringify(built.agentKeys),
);
const secret = AGENT_KEY.split("_").slice(3).join("_");
expect(
  secret.length === 43 && !JSON.stringify(built).includes(secret),
  "and nothing the builder hands back carries the key's secret",
  `secret length ${secret.length}`,
);

const identities = [];
const client = new ErpClient({
  baseUrl: ERP_BASE,
  credential: built.credential,
  fetch: recordingFetch,
  onAgentIdentity: (e) => identities.push(e),
});

// ---------------------------------------------------------------------------
section("B. the agent the CRM is, as the ERP says it is");
const self = await client.agentSelf(TENANT);
const allRoles = self.roles;
expect(self.agentId === AGENT_ID, "GET /v1/agent/self answers for the configured agent", self.agentId);
expect(
  !allRoles.includes("erp_admin") && !allRoles.includes("platform_admin"),
  "the CRM's ERP identity holds no administrator role",
  allRoles.join(","),
);
const schema = await client.schema(TENANT);
const entityCount = schema.schema.entities.length;
expect(entityCount > 0, "the agent reads /v1/meta/schema (meta.schema.read is automatic)", `${entityCount} entities`);
expect(
  identities.length === 1 && !JSON.stringify(identities).includes(secret),
  "the identity was confirmed once, and the event carries ids and roles, never the key",
  JSON.stringify(identities[0]),
);

// ---------------------------------------------------------------------------
section("C. fixtures, created by the ERP PERSON (not by the CRM)");
const stamp = Date.now().toString(36);
const mk = async (path, body) => {
  const r = await asAdmin(path, { method: "POST", body });
  if (r.status !== 201) throw new Error(`POST ${path} as the admin: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const item = await mk("/v1/items", { sku: `SKU-${stamp}`, name: "Live sample", standard_cost: 12.5 });
const wh = await mk("/v1/warehouses", { code: `WH-${stamp}`, name: "Live depot" });
const emp = await mk("/v1/employees", {
  employee_number: `E-${stamp}`,
  given_name: "Ada",
  family_name: "Rep",
  work_email: `ada.${stamp}@live.test`,
  hire_date: "2026-01-05",
});
ok(`the admin created Item ${item.id}, Warehouse ${wh.id} and Employee ${emp.id}`);

// ---------------------------------------------------------------------------
section("D. every read the CRM makes is automatic for the agent");
for (const entity of ["Item", "Warehouse", "Account", "Employee"]) {
  try {
    const page = await client.list(TENANT, entity, { limit: 5 });
    ok(`${entity} list as the agent — ${page.data.length} row(s)`);
  } catch (err) {
    fail(`${entity} list as the agent — ${err instanceof Error ? err.message : String(err)}`);
  }
}
const itemAsAgent = await client.get(TENANT, "Item", item.id);
const itemAsAdmin = await asAdmin(`/v1/items/${item.id}`);
expect(
  itemAsAgent !== null && !("standard_cost" in itemAsAgent) && itemAsAdmin.body?.standard_cost !== undefined,
  "Item.standard_cost is redacted for the agent's roles and present for the admin",
  `agent keys: ${Object.keys(itemAsAgent ?? {}).includes("standard_cost")}, admin: ${itemAsAdmin.body?.standard_cost}`,
);
const empAsAgent = await client.get(TENANT, "Employee", emp.id);
expect(
  empAsAgent !== null && !("work_email" in empAsAgent),
  "Employee.work_email is redacted for the agent unless it is given hr_manager",
  Object.keys(empAsAgent ?? {}).join(","),
);

// ---------------------------------------------------------------------------
section("E. the isolation rule on the wire");
const sent = wire.filter((w) => w.url.startsWith(ERP_BASE));
const lower = (h) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
expect(
  sent.length > 0 && sent.every((w) => lower(w.headers)["x-api-key"] === AGENT_KEY && !("authorization" in lower(w.headers))),
  "every request the CRM sent carried the agent key as x-api-key and no authorization header",
  `${sent.length} request(s)`,
);
const repRefused = await raw("/v1/items", { authorization: `Bearer ${REP_TOKEN}`, "x-tenant-id": TENANT });
const agentControl = await asAgent("/v1/items");
expect(
  repRefused.status === 401 && agentControl.status === 200,
  "a CRM rep's login token is refused by the ERP, where the agent key on the same path is served",
  `rep=${repRefused.status} ${JSON.stringify(repRefused.body)?.slice(0, 80)}, agent=${agentControl.status}`,
);
const otherTenant = "22222222-2222-4222-8222-222222222222";
const wrongTenant = await asAgent("/v1/items", {}, otherTenant);
expect(wrongTenant.status === 401, "the agent key named for another tenant is refused", `${wrongTenant.status} ${JSON.stringify(wrongTenant.body)}`);
const personOnly = await asAgent("/v1/admin/agents");
expect(
  personOnly.status === 403 && personOnly.body?.error === "agent_person_only",
  "a non-entity route is person-only for an agent",
  `${personOnly.status} ${personOnly.body?.error}`,
);
const parsed = parseAgentKey(ADMIN_AGENT_KEY);
const adminWire = [];
const adminClient = new ErpClient({
  baseUrl: ERP_BASE,
  credential: { authorization: () => Promise.resolve({ scheme: "agent_key", key: ADMIN_AGENT_KEY }) },
  fetch: (url, init) => {
    adminWire.push(String(url));
    return fetch(url, init);
  },
});
try {
  await adminClient.list(TENANT, "Item", { limit: 1 });
  fail("the CRM used an agent that holds erp_admin");
} catch (err) {
  expect(
    err instanceof AgentIdentityRefusedError && adminWire.length === 1 && adminWire[0].endsWith("/v1/agent/self"),
    "the CRM refuses an agent holding erp_admin before any record request",
    `${err instanceof Error ? err.constructor.name : typeof err}; requests: ${adminWire.map((u) => new URL(u).pathname).join(",")}; agent ${parsed?.agentId}`,
  );
}

// ---------------------------------------------------------------------------
section("F. a write the agent may not make alone becomes a request a person decides");
let offsetMs = 0;
const events = [];
const relay = new OutboxRelay({
  pool,
  client,
  workerId: "live-erp-agent",
  now: () => new Date(Date.now() + offsetMs),
  onEvent: (e) => events.push(e),
});
const enqueue = async (input) => {
  const conn = await pool.connect();
  try {
    return await withTenantContext(conn, TENANT, (tx) => enqueueOutbox(tx, TENANT, input));
  } finally {
    conn.release();
  }
};
const rowOf = async (id) => {
  const conn = await pool.connect();
  try {
    return await withTenantContext(conn, TENANT, async (tx) => {
      const { rows } = await tx.query(
        `SELECT id, state, attempts, revive_count, last_error, dead_reason, settled_by
           FROM crm.outbox WHERE id = $1`,
        [id],
      );
      return rows[0];
    });
  } finally {
    conn.release();
  }
};
const drain = async () => {
  offsetMs += 2 * 60 * 60 * 1000;
  await relay.drainTenant(TENANT);
};
const proposalsFor = async (row) => {
  const listed = await client.agentProposals(TENANT);
  const marker = proposalMarker(row);
  return [...listed.pending, ...listed.decided].filter((p) => p.rationale.includes(marker));
};

const mirror = (txId) =>
  erpMirrorFor(
    {
      id: txId,
      kind: "return_to_warehouse",
      quantity: "3",
      occurred_at: new Date(),
      erp_warehouse_id: wh.id,
    },
    { erp_item_id: item.id, lot_number: `LOT-${stamp}`, expiry_date: null },
  );
const enqueueMirror = async () => {
  const m = mirror(crypto.randomUUID());
  const r = await enqueue({
    entity: m.entity,
    operation: m.operation,
    payload: m.payload,
    targetRecordId: m.targetRecordId,
    sourceTable: "crm.sample_transaction",
    sourceId: crypto.randomUUID(),
  });
  return { outboxId: r.id, target: m.targetRecordId };
};

const first = await enqueueMirror();
await drain();
let row = await rowOf(first.outboxId);
let filed = await proposalsFor(row);
expect(
  row.state === "pending" && /approve agent proposal/.test(row.last_error ?? "") && filed.length === 1 && filed[0].status === "pending",
  "a StockMovement create without a grant files ONE proposal and waits",
  `outbox=${row.state} "${(row.last_error ?? "").slice(0, 90)}" proposals=${filed.map((p) => p.status).join(",")}`,
);
expect(
  filed[0]?.operationId === "stockMovement.create" || /create$/i.test(filed[0]?.operationId ?? ""),
  "the proposal names the create the agent was refused",
  filed[0]?.operationId,
);
const absent = await asAdmin(`/v1/stock-movements/${first.target}`);
expect(absent.status === 404, "and nothing was written to the ERP while it waits", String(absent.status));
await drain();
row = await rowOf(first.outboxId);
filed = await proposalsFor(row);
expect(
  row.state === "pending" && filed.length === 1,
  "a second attempt files nothing new — it finds its own request by the row's marker",
  `outbox=${row.state} proposals=${filed.length}`,
);
const approve = await asAdmin(`/v1/approvals/${filed[0].id}/approve`, { method: "POST", body: { note: "live gate" } });
expect(approve.status === 200, "the ERP person approves it", `${approve.status} ${JSON.stringify(approve.body)?.slice(0, 120)}`);
const landed = await asAdmin(`/v1/stock-movements/${first.target}`);
expect(
  landed.status === 200 && landed.body?.movement_type === "receipt",
  "the approved request ran AS THE PERSON and the record exists under the CRM's id",
  `${landed.status} created_by=${landed.body?.created_by}`,
);
await drain();
row = await rowOf(first.outboxId);
expect(
  row.state === "delivered" && row.settled_by === "read_back",
  "the next attempt sees the record and settles the row as a read-back",
  `outbox=${row.state} settled_by=${row.settled_by}`,
);

const second = await enqueueMirror();
await drain();
row = await rowOf(second.outboxId);
const toReject = await proposalsFor(row);
const reject = await asAdmin(`/v1/approvals/${toReject[0]?.id}/reject`, {
  method: "POST",
  body: { note: "not this one" },
});
await drain();
row = await rowOf(second.outboxId);
expect(
  reject.status === 200 && row.state === "dead" && /rejected/.test(row.dead_reason ?? "") && /not this one/.test(row.dead_reason ?? ""),
  "a rejected request dead-letters the row with the person's note",
  `reject=${reject.status} outbox=${row.state} "${(row.dead_reason ?? "").slice(0, 120)}"`,
);

// ---------------------------------------------------------------------------
section("G. a granted write goes straight through");
const policy = await asAdmin(`/v1/admin/agents/${AGENT_ID}/policy`, {
  method: "POST",
  body: {
    primaryRole: AGENT_PRIMARY_ROLE,
    secondaryRoles: allRoles.filter((r) => r !== AGENT_PRIMARY_ROLE),
    automaticWrites: ["StockMovement.create"],
  },
});
expect(policy.status === 200, "the admin grants the agent StockMovement.create", `${policy.status} ${JSON.stringify(policy.body)?.slice(0, 120)}`);
client.forgetAgentIdentity(TENANT);
const third = await enqueueMirror();
const before = (await client.agentProposals(TENANT)).pending.length;
await drain();
row = await rowOf(third.outboxId);
const after = (await client.agentProposals(TENANT)).pending.length;
expect(
  row.state === "delivered" && row.settled_by === "accepted" && after === before,
  "with the grant the relay delivers it directly and files nothing",
  `outbox=${row.state} settled_by=${row.settled_by} pending ${before}→${after}`,
);

// ---------------------------------------------------------------------------
section(`H. an expense claim, draft to approved in the ERP by person approvals${SOD ? " (segregation of duties ON)" : ""}`);
// The CRM's own expense code, end to end (docs/ADR-0003): a claim filed, submitted and approved
// in the CRM, posted by the `expense_post` sweep, and then taken to `approved` in the ERP one
// person-approved step at a time by the same job's second pass. Nothing below files a proposal
// or a transition by hand: the sweep, the progression and the relay do, and this driver only
// plays the ERP PEOPLE who approve.
const REP = crypto.randomUUID();
const MGR = crypto.randomUUID();
const TERRITORY = crypto.randomUUID();
await inCrm(async (tx) => {
  for (const [id, subject, num, name, erpId] of [
    [REP, `live-rep-${stamp}`, `E-${stamp}`, "Ada Rep", emp.id],
    [MGR, `live-mgr-${stamp}`, `M-${stamp}`, "Max Manager", null],
  ]) {
    await tx.query(
      `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name, erp_employee_id)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, TENANT, subject, num, name, erpId],
    );
  }
  await tx.query(`INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1,$2,$3,'Live')`, [
    TERRITORY,
    TENANT,
    `LIVE-${stamp}`,
  ]);
  for (const [rep, role] of [
    [REP, "primary"],
    [MGR, "manager"],
  ]) {
    await tx.query(
      `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
       VALUES ($1,$2,$3,$4,'2026-01-01')`,
      [TENANT, TERRITORY, rep, role],
    );
  }
  await withFixtureAttribution(tx, TENANT, (t) =>
    upsertAccountMapping(t, TENANT, { crmCategory: "congress", erpLedgerAccountCode: "6200" }),
  );
});
const claimId = await inCrm(async (tx) => {
  const c = await createClaim(tx, TENANT, {
    repProfileId: REP,
    crmCategory: "congress",
    amount: "42.50",
    currency: "USD",
    incurredOn: "2026-12-01",
    description: "Live gate claim",
  });
  await submitClaim(tx, TENANT, c.id, new Date());
  await approveClaim(tx, TENANT, c.id, MGR, new Date());
  return c.id;
});
const expenseId = expenseRecordId(claimId);

const withConn = async (fn) => {
  const conn = await pool.connect();
  try {
    return await fn(conn);
  } finally {
    conn.release();
  }
};
const postSweep = () => withConn((c) => sweepApprovedExpenseClaims(c, TENANT));
const progress = () => withConn((c) => advanceErpApprovals(c, TENANT));
const claimNow = () => inCrm((tx) => getClaim(tx, TENANT, claimId));
const approvalNow = () => inCrm(async (tx) => erpApprovalStatus(tx, TENANT, await getClaim(tx, TENANT, claimId)));
const stepRow = (operation) =>
  inCrm(async (tx) => {
    const { rows } = await tx.query(
      `SELECT id, state, attempts, revive_count, last_error, dead_reason, settled_by, operation,
              payload ->> 'state' AS payload_state
         FROM crm.outbox WHERE tenant_id = $1 AND target_record_id = $2 AND operation = $3`,
      [TENANT, expenseId, operation],
    );
    return rows[0];
  });
const erpExpenseState = async () => (await asAdmin(`/v1/expenses/${expenseId}`)).body?.state;
/** The one pending proposal for this step's row, as the ERP lists it to the agent. */
const askFor = async (operation) => {
  const r = await stepRow(operation);
  const ps = await proposalsFor(r);
  return { row: r, pending: ps.filter((p) => p.status === "pending"), all: ps };
};
const decide = (as, proposal, verb = "approve") =>
  as(`/v1/approvals/${proposal?.id}/${verb}`, { method: "POST", body: {} });

const swept = await postSweep();
let createRow = await stepRow("create");
expect(
  swept.posted === 1 && (await claimNow()).state === "posted" && createRow?.payload_state === "draft",
  "the expense_post sweep posts the claim, queueing an Expense create in the ERP's initial state",
  `posted=${swept.posted} payload.state=${createRow?.payload_state}`,
);

await drain();
let ask = await askFor("create");
expect(
  ask.row.state === "pending" && ask.pending.length === 1 && ask.pending[0].operationId === "expense.create",
  "the create (no grant) becomes a request a person decides",
  `outbox=${ask.row.state} pending=${ask.pending.length}`,
);
let pass = await progress();
expect(
  pass.outcomes[0]?.status === "waiting" && pass.outcomes[0]?.step === "create" && (await approvalNow()).stage === "waiting_for_erp_approval",
  "the claim reads 'waiting for ERP approval' and nothing further is filed while the create waits",
  JSON.stringify(pass.outcomes[0]),
);
const early = await inCrm((tx) => reimburseClaim(tx, TENANT, claimId)).catch((e) => e);
expect(
  early instanceof ErpApprovalPendingError,
  "and the CRM refuses to reimburse it, by name, before the ERP has approved it",
  early?.name ?? "no refusal",
);

const createDecision = await decide(asAdmin, ask.pending[0]);
await drain();
createRow = await stepRow("create");
expect(
  // `read_back` and not `person_approved`: for a CREATE the relay asks the ERP whether the record
  // exists before it looks at proposals, and after the person's approval it does.
  createDecision.status === 200 && createRow.state === "delivered" && ["read_back", "person_approved"].includes(createRow.settled_by) && (await erpExpenseState()) === "draft",
  "person 1 approves the create: the ERP holds the Expense in draft and the row settles delivered",
  `approve=${createDecision.status} outbox=${createRow.state}/${createRow.settled_by} erp=${await erpExpenseState()}`,
);

pass = await progress();
expect(
  pass.outcomes[0]?.status === "requested" && pass.outcomes[0]?.step === "transition:submit" && (await stepRow("transition:approve")) === undefined,
  "only now does the next pass ask for submit — and not yet for approve",
  JSON.stringify(pass.outcomes[0]),
);
await drain();
ask = await askFor("transition:submit");
expect(
  ask.pending.length === 1 && ask.pending[0].operationId === "expense.submit" && ask.pending[0].params?.id === expenseId,
  "submit is a request naming the ERP record",
  `pending=${ask.pending.length} op=${ask.pending[0]?.operationId}`,
);
const submitDecision = await decide(asAdmin, ask.pending[0]);
await drain();
pass = await progress();
expect(
  submitDecision.status === 200 && (await erpExpenseState()) === "submitted" && pass.outcomes[0]?.step === "transition:approve",
  "person approval #1 (submit) executes; the next pass asks for approve",
  `approve=${submitDecision.status} erp=${await erpExpenseState()} next=${JSON.stringify(pass.outcomes[0])}`,
);
await drain();
ask = await askFor("transition:approve");
expect(
  ask.pending.length === 1 && ask.pending[0].operationId === "expense.approve",
  "approve is a request too (the agent holds `controller`, so it may ask for it)",
  `pending=${ask.pending.length} op=${ask.pending[0]?.operationId}`,
);

let finalApprover = asAdmin;
if (SOD) {
  // The person who approved the CREATE is the ERP record's creator. Under the ERP's
  // segregation of duties that person may not approve it.
  const selfApprove = await decide(asAdmin, ask.pending[0]);
  await drain();
  const dead = await stepRow("transition:approve");
  process.stdout.write(
    `    finding: the creator approving 'approve' answered ${selfApprove.status} ` +
      `${JSON.stringify(selfApprove.body)?.slice(0, 160)}; the row is ${dead.state} — "${(dead.dead_reason ?? "").slice(0, 220)}"\n`,
  );
  expect(
    dead.state === "dead" && /maker_cannot_approve/.test(dead.dead_reason ?? "") && /second person/.test(dead.dead_reason ?? ""),
    "SoD: the creator's approval is refused maker_cannot_approve, and the dead reason says a second person must approve",
    dead.state,
  );
  pass = await progress();
  const status = await approvalNow();
  expect(
    pass.outcomes[0]?.status === "refused" && pass.outcomes[0]?.secondPersonRequired === true &&
      status.stage === "refused_in_erp" && status.secondPersonRequired === true && (await claimNow()).erp_approved_at === null,
    "the claim says the ERP refused it and that a second person is required; it is still not approved",
    JSON.stringify(status).slice(0, 200),
  );
  const told = await inCrm((tx) => inbox(tx, MGR));
  expect(
    told.some((n) => n.subject_id === claimId && /second approver/.test(n.subject)),
    "the rep's manager is told a second approver is needed",
    told.map((n) => n.subject).join(" | "),
  );
  expect(await inCrm((tx) => reviveDeadLetter(tx, dead.id, MGR, new Date(Date.now() + offsetMs))), "the dead approve is retried (revived)");
  await drain();
  ask = await askFor("transition:approve");
  expect(
    ask.pending.length === 1 && ask.all.length === 1,
    "the retry files ONE fresh request (the refused one is a different episode's marker)",
    `pending=${ask.pending.length} matching=${ask.all.length}`,
  );
  finalApprover = asApprover;
}
const approveDecision = await decide(finalApprover, ask.pending[0]);
await drain();
const approveRow = await stepRow("transition:approve");
expect(
  approveDecision.status === 200 && approveRow.state === "delivered" && (await erpExpenseState()) === "approved",
  `person approval #2 (approve${SOD ? ", by a second person" : ""}) executes: the ERP record is approved`,
  `approve=${approveDecision.status} outbox=${approveRow.state} erp=${await erpExpenseState()}`,
);
pass = await progress();
const recorded = await claimNow();
expect(
  pass.outcomes[0]?.status === "approved" && recorded.state === "posted" && recorded.erp_approved_at !== null &&
    (await approvalNow()).stage === "approved_in_erp",
  "the next pass records the ERP approval on the claim",
  `erp_approved_at=${recorded.erp_approved_at?.toISOString?.()}`,
);

// Idempotence: more passes and more sweeps change nothing.
for (let i = 0; i < 2; i += 1) {
  await postSweep();
  await progress();
  await drain();
}
const allRows = await inCrm(async (tx) => {
  const { rows } = await tx.query(`SELECT operation FROM crm.outbox WHERE tenant_id = $1 AND target_record_id = $2 ORDER BY seq`, [TENANT, expenseId]);
  return rows.map((r) => r.operation);
});
const createCount = (await asAdmin(`/v1/expenses?limit=200`)).body?.data?.filter((e) => e.id === expenseId).length;
expect(
  JSON.stringify(allRows) === JSON.stringify(["create", "transition:submit", "transition:approve"]) && createCount === 1,
  "repeated sweeps and passes file nothing twice: one row per step, one ERP Expense",
  `${allRows.join(",")} erpRecords=${createCount}`,
);

const reimbursed = await inCrm((tx) => reimburseClaim(tx, TENANT, claimId));
await drain();
ask = await askFor("transition:reimburse");
expect(
  reimbursed.claim.state === "reimbursed" && ask.pending.length === 1 && ask.pending[0].operationId === "expense.reimburse",
  "now the CRM reimburses, and the reimburse becomes a request",
  `claim=${reimbursed.claim.state} pending=${ask.pending.length}`,
);
// Under SoD the creator may not reimburse either (reimburse is approve-class), so the second
// person does it there too.
const reimburseDecision = await decide(SOD ? asApprover : asAdmin, ask.pending[0]);
await drain();
const reimbRow = await stepRow("transition:reimburse");
expect(
  reimburseDecision.status === 200 && reimbRow.state === "delivered" && reimbRow.settled_by === "person_approved" && (await erpExpenseState()) === "reimbursed",
  "the person approves the reimburse: the ERP Expense is reimbursed",
  `approve=${reimburseDecision.status} outbox=${reimbRow.state}/${reimbRow.settled_by} erp=${await erpExpenseState()}`,
);

// ---------------------------------------------------------------------------
section("I. a suspended agent stops the CRM loudly");
const suspend = await asAdmin(`/v1/admin/agents/${AGENT_ID}/status`, { method: "POST", body: { status: "suspended" } });
expect(suspend.status === 200, "the admin suspends the agent", String(suspend.status));
const fresh = new ErpClient({ baseUrl: ERP_BASE, credential: built.credential, fetch });
try {
  await fresh.list(TENANT, "Item", { limit: 1 });
  fail("a suspended agent was served");
} catch (err) {
  expect(
    err instanceof AgentIdentityRefusedError && /suspended or revoked/.test(err.message),
    "a suspended agent is refused, and the error says what to do",
    err instanceof Error ? err.message.slice(0, 140) : String(err),
  );
}
const restore = await asAdmin(`/v1/admin/agents/${AGENT_ID}/status`, { method: "POST", body: { status: "active" } });
expect(restore.status === 200, "and reactivates it", String(restore.status));

await pool.end();
process.stdout.write(`\n${checks} checks, ${failures} failure(s)\n`);
if (failures > 0) process.exit(1);
