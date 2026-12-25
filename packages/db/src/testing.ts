import { readdirSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import { Pool, type PoolClient } from "pg";

import { withAttribution } from "./attribution.js";
import { decideConfigProposal, proposeConfigChange } from "./four-eyes.js";

/**
 * The FIXTURE connection. Connects as the admin role.
 *
 * Contract tests need a REAL Postgres: RLS, ownership and type coercion cannot be
 * asserted against a fake, and every finding these tests encode was found by running
 * SQL rather than by reading it. CI provides a service container; locally, point PG* at
 * any throwaway cluster.
 *
 * A test takes ONE client from here and immediately `SET ROLE crm_app`, which is what
 * makes RLS apply to it — a superuser bypasses the policy even under `FORCE`. Use this
 * for setting up and tearing down rows, and for the few assertions that need to look at
 * the catalog or prove the bypass itself.
 *
 * Do NOT hand this pool to code under test that connects its own clients: it would take
 * fresh superuser connections with no `SET ROLE`, and nothing it does would be subject
 * to a policy. Use `appPool()` for that. See the comment there — this distinction cost
 * a real cross-tenant write before it was drawn.
 */
export function testPool(): Pool {
  return new Pool({ ...connection(), max: 4 });
}

/**
 * The APPLICATION connection. Connects as `crm_app`, exactly as the deployed API and
 * scheduler do (`deploy/README.md`, "Two database identities").
 *
 * This is the pool to hand to anything under test that connects clients of its own —
 * `startApi`, `Scheduler`, `OutboxRelay`, `SnapshotRefresher`. Those open their own
 * connections and set only the tenant GUC, so the ROLE they inherit from the pool is
 * the one their queries run under.
 *
 * It exists because the API contract suite used to hand them the admin pool. Every
 * route in it therefore ran as a superuser, so row-level security was switched off for
 * the entire suite and no test could have caught a missing tenant predicate. One was
 * missing: `crm.revoke_rep_role` matched on a grant id alone, and a rep of one tenant
 * ended a grant in another. The suite passed. Connecting as `crm_app` is what makes a
 * tenant-isolation assertion mean anything here.
 *
 * `PGAPPUSER` overrides the role for a cluster that names it differently; the password
 * is whatever the migration runner set, supplied as `PGAPPPASSWORD`. Over a unix socket
 * with local trust, neither is needed.
 */
export function appPool(): Pool {
  return new Pool({
    ...connection(),
    user: process.env["PGAPPUSER"] ?? "crm_app",
    ...(process.env["PGAPPPASSWORD"] !== undefined ? { password: process.env["PGAPPPASSWORD"] } : {}),
    max: 8,
  });
}

function connection(): {
  host: string;
  database: string;
  user: string;
  password?: string;
  port?: number;
} {
  return {
    host: process.env["PGHOST"] ?? "/var/run/postgresql",
    database: process.env["PGDATABASE"] ?? "crm_test",
    user: process.env["PGUSER"] ?? "postgres",
    ...(process.env["PGPASSWORD"] !== undefined ? { password: process.env["PGPASSWORD"] } : {}),
    ...(process.env["PGPORT"] !== undefined ? { port: Number(process.env["PGPORT"]) } : {}),
  };
}

/**
 * Reserved tenant ids, ONE BLOCK PER TEST FILE.
 *
 * Test files share a database and run sequentially (`fileParallelism: false`),
 * so two files using the same tenant id see each other's rows — and the failure
 * is maddening, because each file passes on its own. That has bitten three
 * times now, so the ids are handed out here rather than chosen per file:
 * a collision is visible in one place instead of being discovered at runtime.
 *
 * Adding a test file means adding a block here, not inventing a UUID.
 */
/** packages/db — rls.contract. Read-only against its own fixture table. */
export const TENANT_A = "11111111-1111-4111-8111-111111111111";
export const TENANT_B = "22222222-2222-4222-8222-222222222222";

/** packages/db — schema.contract. */
export const TENANT_DB_SCHEMA_A = "1a111111-1111-4111-8111-111111111111";
export const TENANT_DB_SCHEMA_B = "1b222222-2222-4222-8222-222222222222";

/** packages/db — expense.contract. */
export const TENANT_DB_EXPENSE = "1c333333-3333-4333-8333-333333333333";

/** packages/relay. */
export const TENANT_RELAY = "88888888-8888-4888-8888-888888888888";

/** packages/scheduler. */
export const TENANT_SCHEDULER_A = "99999999-9999-4999-8999-999999999991";
export const TENANT_SCHEDULER_B = "99999999-9999-4999-8999-999999999992";

/** packages/scheduler — the loop and recordResult suites. */
export const TENANT_SCHEDULER_LOOP = "33333333-3333-4333-8333-333333333333";
export const TENANT_SCHEDULER_RESULT = "44444444-4444-4444-8444-444444444444";

/** packages/territory. */
export const TENANT_TERRITORY_A = "55555555-5555-4555-8555-555555555555";
export const TENANT_TERRITORY_B = "66666666-6666-4666-8666-666666666666";

/** packages/api. */
export const TENANT_API = "8a111111-1111-4111-8111-111111111111";
export const TENANT_API_OTHER = "8b222222-2222-4222-8222-222222222222";

/** packages/visit. */
export const TENANT_VISIT = "7a111111-1111-4111-8111-111111111111";

/** packages/sync — snapshot refresh. */
export const TENANT_SYNC = "77777777-7777-4777-8777-777777777777";

/** packages/credential — role-source.contract. */
export const TENANT_CREDENTIAL_A = "9a111111-1111-4111-8111-111111111111";
export const TENANT_CREDENTIAL_B = "9b222222-2222-4222-8222-222222222222";

/** packages/credential — boot.contract. */
export const TENANT_CREDENTIAL_BOOT = "9c333333-3333-4333-8333-333333333333";

/** packages/callplan. */
export const TENANT_CALLPLAN = "ca000000-0000-4000-8000-000000000001";

/** packages/sample — custody contract. */
export const TENANT_SAMPLE = "cb000000-0000-4000-8000-000000000002";

/** packages/sample — the ERP mirror contract. */
export const TENANT_SAMPLE_MIRROR = "cc000000-0000-4000-8000-000000000003";

/** packages/territory — supervision.contract. */
export const TENANT_SUPERVISION = "da000000-0000-4000-8000-000000000001";

/** packages/sample — expiry-sweep.contract. */
export const TENANT_EXPIRY_SWEEP = "ce000000-0000-4000-8000-000000000004";

/** packages/notify — raise.contract and dispatch.contract. */
export const TENANT_NOTIFY = "cf000000-0000-4000-8000-000000000005";

/** packages/relay — dead-letters.contract. */
export const TENANT_DEAD_LETTERS = "d1000000-0000-4000-8000-000000000006";

/** packages/role — roles.contract. */
export const TENANT_ROLE = "d2000000-0000-4000-8000-000000000007";

/** packages/notify — endpoints.contract. Separate from TENANT_NOTIFY: the endpoint
 *  suite creates and disables endpoints, which the dispatch suite reads. */
export const TENANT_ENDPOINTS = "d3000000-0000-4000-8000-000000000008";

/** packages/notify — retention.contract. */
export const TENANT_RETENTION = "d4000000-0000-4000-8000-000000000009";

/** packages/sample — recall.contract. */
export const TENANT_RECALL = "d6000000-0000-4000-8000-00000000000a";

/** packages/notify — prune-guard.contract. */
export const TENANT_PRUNE_GUARD = "d7000000-0000-4000-8000-00000000000b";

/** packages/relay — sequence.contract. */
export const TENANT_OUTBOX_SEQ = "d8000000-0000-4000-8000-00000000000c";

/** packages/expense — accounts.contract. */
export const TENANT_EXPENSE_MAP = "d9000000-0000-4000-8000-00000000000d";

/** packages/expense — store.contract. */
export const TENANT_EXPENSE_STORE = "da100000-0000-4000-8000-00000000000e";

/** packages/sample — disposal-reopen.contract. */
export const TENANT_DISPOSAL_REOPEN = "db100000-0000-4000-8000-00000000000f";

/** packages/expense — sweeper.contract. */
export const TENANT_EXPENSE_SWEEP = "dc100000-0000-4000-8000-000000000010";

/** packages/storage — attachment.contract. */
export const TENANT_STORAGE = "dd100000-0000-4000-8000-000000000011";

/** packages/storage — a second tenant, for the cross-tenant blob-reach test. */
export const TENANT_STORAGE_OTHER = "de100000-0000-4000-8000-000000000012";

/** packages/notify — channel-coverage.contract and probe.contract. */
export const TENANT_CHANNEL_COVERAGE = "df100000-0000-4000-8000-000000000013";

/** db/migrations — composite-fk.contract, the tenant that must NOT be reachable. */
export const TENANT_FK_A = "e0100000-0000-4000-8000-000000000014";
export const TENANT_FK_B = "e1100000-0000-4000-8000-000000000015";

/** packages/sample — disposal ordering under one transaction. */
export const TENANT_DISPOSAL_SEQ = "e2100000-0000-4000-8000-000000000016";

/** scripts/live-erp — the live handshake against a running operate-server. */
export const TENANT_LIVE_ERP = "e3100000-0000-4000-8000-000000000017";

/** packages/relay — the dead-letter attempt history. */
export const TENANT_ATTEMPT_HISTORY = "e4100000-0000-4000-8000-000000000018";

/** packages/relay — the outbox store's settle guards. */
export const TENANT_RELAY_STORE = "e5100000-0000-4000-8000-000000000019";

/**
 * packages/expense — lifecycle.contract (migration 0044).
 *
 * The id is derived from the migration number rather than continued from the sequence
 * above: four agents were adding files at once, and "the next one" is not a safe guess for
 * any of them.
 */
export const TENANT_EXPENSE_LIFECYCLE = "e6440000-0000-4000-8000-00000000001a";

/** packages/notify — delivery retention, and the tenant it must not reach (0046). */
export const TENANT_DELIVERY_RETENTION = "e7100000-0000-4000-8000-00000000001a";
export const TENANT_DELIVERY_RETENTION_OTHER = "e8100000-0000-4000-8000-00000000001b";

/**
 * packages/notify — endpoint-rules.contract (migration 0049).
 *
 * Derived from the migration number, as 0044's is, and separate from `TENANT_ENDPOINTS`
 * because this suite's whole subject is UPDATEs that must be refused: a failed statement
 * aborts the transaction, and sharing a tenant with a suite that reads endpoints back
 * would make one file's refusals the other file's missing rows.
 */
export const TENANT_ENDPOINT_RULES = "e9490000-0000-4000-8000-00000000001c";

/**
 * packages/sync — tenant-deletion.contract (migration 0050).
 *
 * Two, and they are not interchangeable: this suite MARKS a tenant `erp_deleted`, which 0050
 * makes terminal, so the tenant it stops can never be reused by a later test in the same
 * database. The second is the one that must stay alive, to prove the mark is per tenant.
 */
export const TENANT_DELETION_STOPPED = "ea500000-0000-4000-8000-00000000001d";
export const TENANT_DELETION_LIVE = "eb500000-0000-4000-8000-00000000001e";

/**
 * packages/erasure — plan.contract (migration 0051).
 *
 * Marked `erp_deleted` by that suite, which 0050 makes terminal, so it is its own tenant and
 * never shared. The live one beside it proves the plan is per tenant.
 */
export const TENANT_ERASURE_STOPPED = "ec510000-0000-4000-8000-00000000001f";
export const TENANT_ERASURE_LIVE = "ed510000-0000-4000-8000-000000000020";

/**
 * packages/erasure — execute.contract (migration 0052).
 *
 * Its own tenant, never shared: this suite really deletes rows, and `erp_deleted` is terminal.
 * The second one stays alive so every assertion that the erasure is per tenant means something.
 */
export const TENANT_ERASE_EXEC = "ee520000-0000-4000-8000-000000000021";
export const TENANT_ERASE_BYSTANDER = "ef520000-0000-4000-8000-000000000022";

/**
 * packages/sample — incoming.contract (migration 0055).
 *
 * Its own tenant because the peer list is tenant-wide by design: a suite sharing a tenant
 * with another would see that suite's reps appear in the picker and the count assertions
 * would drift with whatever else was seeded.
 */
export const TENANT_INCOMING = "f0550000-0000-4000-8000-000000000023";

/**
 * packages/sample — disposal-policy.contract (migration 0059).
 *
 * Its own tenant because this suite's whole subject is the tenant-wide SOP parameters: a
 * suite sharing a tenant would have its grace period changed underneath it, and the
 * sweep suites assert on deadlines computed from exactly that number.
 */
export const TENANT_DISPOSAL_POLICY = "f0590000-0000-4000-8000-000000000026";

/**
 * packages/sample — warehouses.contract (migration 0058).
 *
 * Two, and the second is the subject of a test rather than a spare: `requireActiveWarehouse`
 * answers differently when a tenant's warehouse list is EMPTY (the snapshot has never
 * synced, so nothing can be validated and the refusal is a 503) from when the list exists
 * and the id is simply not in it (422). Proving that needs a tenant whose snapshot stays
 * empty for the whole run, which no suite seeding warehouses can also be.
 */
export const TENANT_WAREHOUSE = "f0580000-0000-4000-8000-000000000024";
export const TENANT_WAREHOUSE_UNSYNCED = "f1580000-0000-4000-8000-000000000025";

/**
 * packages/db — config-change.contract (migration 0061).
 *
 * Two, and the second is the subject of a test: the configuration log is tenant-scoped by
 * row-level security, and the only way to assert that is for another tenant to have a change
 * of its own to not see. Its own pair rather than a shared tenant because the suite attaches
 * the mechanism to a scratch table and then counts the WHOLE log — a count that any other
 * suite's configuration write would make wrong.
 */
export const TENANT_CONFIG_LOG = "f0610000-0000-4000-8000-000000000027";
export const TENANT_CONFIG_LOG_OTHER = "f1610000-0000-4000-8000-000000000028";

/**
 * packages/db — four-eyes.contract (migration 0062).
 *
 * Two, and the second earns its place twice: a proposal is tenant-scoped by row-level
 * security, so the only way to assert that is for another tenant to have one this one cannot
 * see or spend — and `crm.config_proposal_eligible_deciders` returning ZERO is a real answer
 * that needs a tenant with exactly one holder of the grant, which no tenant that also tests
 * the two-person path can be.
 */
export const TENANT_FOUR_EYES = "f0620000-0000-4000-8000-000000000029";
export const TENANT_FOUR_EYES_LONE = "f1620000-0000-4000-8000-00000000002a";

/**
 * packages/notify — approvals.contract (migration 0063).
 *
 * Its own pair for the same reason the suite above needs one, and the second is the subject
 * rather than a spare: the sweep's whole purpose is the moment a tenant's roster CHANGES
 * under a pending proposal, so it needs a tenant whose roster it can change — appointing an
 * officer, revoking a grant — without any other suite's assertions moving with it.
 */
export const TENANT_APPROVAL_SWEEP = "f0630000-0000-4000-8000-00000000002b";
export const TENANT_APPROVAL_SWEEP_OTHER = "f1630000-0000-4000-8000-00000000002c";

/**
 * packages/notify — notify-address.contract (migration 0065).
 *
 * Its own pair, and both earn their place. The coverage report counts EVERY rep in the tenant
 * and every enabled `email_recipient` endpoint, so a suite sharing a tenant would have its
 * numerator and denominator moved by whoever else seeded a profile — and the second tenant is
 * the subject rather than a spare, because an address is tenant-scoped by row-level security
 * and the only way to assert that is for another tenant to have one this one cannot see.
 */
export const TENANT_NOTIFY_ADDRESS = "f0650000-0000-4000-8000-00000000002d";
export const TENANT_NOTIFY_ADDRESS_OTHER = "f1650000-0000-4000-8000-00000000002e";

/**
 * packages/sync — referential.contract (migration 0066).
 *
 * Its own pair, and the second is the subject rather than a spare. The orphan check counts EVERY
 * row of a tenant against that tenant's snapshots, so a suite sharing a tenant would have both
 * sides of every assertion moved by whoever else seeded a visit — and the whole point of the
 * check is a tenant-scoped anti-join, which can only be proven by a second tenant holding the
 * record the first one's rows must NOT resolve against.
 */
export const TENANT_REFERENTIAL = "f0660000-0000-4000-8000-00000000002f";
export const TENANT_REFERENTIAL_OTHER = "f1660000-0000-4000-8000-000000000030";

/**
 * packages/erasure — verify-receipts.contract (migration 0067).
 *
 * Its own pair, and the sweep is the reason both are needed rather than one: the verification is
 * PLATFORM-WIDE — it enumerates `crm.tenant` and reads every tenant's receipts — so it sees
 * whatever any other suite left behind, and the cohort arithmetic that tells a hashing bug from a
 * rewritten row is exactly what a stray receipt would corrupt. The suite therefore counts its own
 * two tenants' receipts out of the sweep's totals rather than asserting on the totals, and the
 * second tenant is what makes "some failed and their siblings passed" expressible at all.
 */
export const TENANT_RECEIPT_VERIFY = "f0670000-0000-4000-8000-000000000031";
export const TENANT_RECEIPT_VERIFY_OTHER = "f1670000-0000-4000-8000-000000000032";

/**
 * packages/sync — abandon.contract (migration 0068).
 *
 * Two, and neither is a spare. The first is STOPPED — `erp_deleted`, which 0050 makes terminal,
 * so it can never be reused by a later test in the same database — and the second stays alive to
 * prove the settle is per tenant and, more importantly, that it REFUSES a live one: a function
 * whose job is to make queued work unsendable must not be callable against a tenant that is still
 * being served, and the only way to assert that is to have one.
 */
export const TENANT_ABANDON_STOPPED = "f0680000-0000-4000-8000-000000000033";
export const TENANT_ABANDON_LIVE = "f1680000-0000-4000-8000-000000000034";

/**
 * packages/notify — the endpoint cap (migration 0071).
 *
 * Its own tenant rather than `TENANT_ENDPOINTS`, and the reason is the cap itself: this suite
 * fills a tenant to its ceiling and then asserts a refusal, so sharing would make one file's
 * fifty rows another file's unexplained 409 — and the cap counts rows that a `beforeEach` wipe
 * removes, so the two would also race on anything parallel. The second is the control: a cap is
 * per tenant, and a ceiling one tenant has reached must say nothing about another's.
 */
export const TENANT_ENDPOINT_CAP = "f2710000-0000-4000-8000-000000000035";
export const TENANT_ENDPOINT_CAP_OTHER = "f3710000-0000-4000-8000-000000000036";

/**
 * packages/erasure — the storage-backend guard (migration 0074).
 *
 * Its own tenant because the guard's probes REGISTER A BACKEND, which is a platform-wide row
 * with a primary key: two files doing that in parallel collide on the key rather than on data,
 * and a file that shared a tenant with the plan suite would also change what that suite's plan
 * refuses. Every probe here runs inside a transaction that rolls back, so the registry is a
 * single seeded row again by the time anything else looks — which the file asserts rather than
 * assumes, because an escaped probe row would make the next suite's plan refuse for a reason
 * nobody wrote.
 */
export const TENANT_STORAGE_BACKEND = "f4740000-0000-4000-8000-000000000037";

/**
 * packages/relay — which mechanism settled a delivery (migration 0076).
 *
 * Its own pair, because `crm.outbox_settlement_exceptions` counts a TENANT's whole delivered
 * history, not one batch: a suite sharing a tenant with another would count that suite's
 * settlements and the assertions would move with whatever ran first. The second tenant is the
 * control — the count is per tenant, and one tenant's `duplicate_key_text` must say nothing
 * about another's.
 */
export const TENANT_SETTLED_BY = "f5760000-0000-4000-8000-000000000038";
export const TENANT_SETTLED_BY_OTHER = "f6760000-0000-4000-8000-000000000039";

/**
 * packages/expense — a posted claim's ERP `Expense` taken to `approved` one person-approved
 * step at a time (migration 0078, docs/ADR-0003). Its own tenant, because the pass reads every
 * posted claim in the tenant and its counts would move with whatever another suite left there.
 */
export const TENANT_ERP_APPROVAL = "f7780000-0000-4000-8000-00000000003a";

/** packages/sample — custody-issues.contract (ADR-0005: issues, controlled units, reconciliation). */
export const TENANT_SAMPLE_CUSTODY = "f8790000-0000-4000-8000-00000000003b";

/**
 * packages/expense — an ERP-refused claim withdrawn and corrected (0080, docs/ADR-0004), and who
 * a claim's spend was for (0079). Two suites, two tenants: the HCP spend report sums every claim
 * in its tenant, so a withdrawal fixture beside it would move its totals.
 */
export const TENANT_EXPENSE_WITHDRAWAL = "e7900000-0000-4000-8000-0000000000e1";
export const TENANT_EXPENSE_BENEFICIARY = "e7910000-0000-4000-8000-0000000000e2";

/** packages/api — expenses.contract: the claim, withdrawal, report and mapping routes (ADR-0004). */
export const TENANT_API_EXPENSES = "e7920000-0000-4000-8000-0000000000e3";

/**
 * The hardening slice (migrations 0092–0094), ids derived from the migration number as 0044's
 * are, so another slice adding files at the same time cannot pick the same "next" one.
 *   - 0092: an ERP agent rotation (packages/credential — rotation.contract).
 *   - 0093: an ERP tenant's standing (packages/relay — standing.contract).
 *   - 0094: the therapeutic taxonomy, and the tenant it must not reach (packages/api).
 */
export const TENANT_AGENT_ROTATION = "f9920000-0000-4000-8000-000000000092";
export const TENANT_ERP_STANDING = "f9930000-0000-4000-8000-000000000093";
export const TENANT_TAXONOMY = "f9940000-0000-4000-8000-000000000094";
export const TENANT_TAXONOMY_OTHER = "f9940001-0000-4000-8000-000000000094";

/**
 * The CRM bills its own module (migration 0120, packages/billing — billing.contract), ids derived
 * from the migration number as 0092–0094's are. Three companies, because the access rule, the
 * trial and the band mover each want a company in a different state, and one bystander the RLS
 * assertion must not reach.
 */
export const TENANT_BILLING = "fa120000-0000-4000-8000-000000000120";
export const TENANT_BILLING_ERP = "fa120001-0000-4000-8000-000000000120";
export const TENANT_BILLING_BAND = "fa120002-0000-4000-8000-000000000120";
export const TENANT_BILLING_OTHER = "fa120003-0000-4000-8000-000000000120";

/** packages/api — billing.contract: the gate, the webhook and the three routes. */
export const TENANT_API_BILLING = "fa120004-0000-4000-8000-000000000120";

/**
 * packages/territory — organisation.contract, and packages/api — organisation.contract
 * (0130–0133, docs/ADR-0012). Own blocks, because a tenant whose organisation has been changed
 * from the app is MANAGED (0133) and refuses an unattributed write to its tree — a fixture in
 * another file sharing one of these would start failing for a reason it could not see.
 */
export const TENANT_ORGANISATION = "fb120000-0000-4000-8000-000000000130";
export const TENANT_ORGANISATION_OTHER = "fb120001-0000-4000-8000-000000000130";
export const TENANT_API_ORGANISATION = "fb120002-0000-4000-8000-000000000130";

/**
 * packages/api — content.contract (0140-0143, docs/ADR-0014): the content library, its review and
 * what was shown at a visit. Its own pair: the library and the usage report read every approved
 * item and every presentation in the tenant, so another suite's rows would move every count.
 */
export const TENANT_CONTENT = "fb140000-0000-4000-8000-000000000140";
export const TENANT_CONTENT_OTHER = "fb140001-0000-4000-8000-000000000140";

/**
 * Marketing requests, adoption stages and cost per doctor (migrations 0145–0148, packages/api —
 * marketing.contract; docs/ADR-0015), ids derived from the migration number as 0120's are. One
 * company, and one bystander the RLS assertion must not reach.
 */
export const TENANT_MARKETING = "fa145000-0000-4000-8000-000000000145";
export const TENANT_MARKETING_OTHER = "fa145001-0000-4000-8000-000000000145";

/**
 * A count's difference waits for a manager, and the prescriber licence register (migrations
 * 0180–0181, packages/sample — count-approval.contract and licences.contract, packages/api —
 * count-approval-routes.contract; docs/ADR-0018). Ids derived from the migration numbers.
 */
export const TENANT_COUNT_APPROVAL = "fa180000-0000-4000-8000-000000000180";
export const TENANT_LICENCE = "fa181000-0000-4000-8000-000000000181";
export const TENANT_API_COUNT_APPROVAL = "fa180002-0000-4000-8000-000000000180";

/**
 * Absences by the hour, a delegate per kind, and four-eyes proposals that read the absence calendar
 * and re-confirm a moved policy (migration 0250, packages/sample — four-eyes-absence.contract;
 * docs/ADR-0025). Id derived from the migration number.
 */
export const TENANT_ABSENCE = "fa250000-0000-4000-8000-000000000250";

/**
 * Expense claims routed by the absence calendar, "nobody for this kind" and a person's own time
 * zone, through the API (migration 0280, packages/api — absence-follow-ups.contract;
 * docs/ADR-0028). Id derived from the migration number.
 */
export const TENANT_API_ABSENCE_FOLLOW_UPS = "fa280000-0000-4000-8000-000000000280";

/**
 * The transfers-of-value disclosure (migration 0210, packages/api — disclosure.contract;
 * docs/ADR-0021). Ids derived from the migration number. One company, and one bystander the RLS
 * assertion must not reach.
 */
export const TENANT_DISCLOSURE = "fa210000-0000-4000-8000-000000000210";
export const TENANT_DISCLOSURE_OTHER = "fa210001-0000-4000-8000-000000000210";

/**
 * A rep to attribute a fixture's configuration write to.
 *
 * Two rules need one. 0060 refuses a notification endpoint that names nobody, because adding
 * one opens a route out of the tenant for records carrying a rep's name; 0061 refuses any
 * write to a table under `crm.require_config_attribution` that nothing has claimed. A dozen
 * suites need such a row to exist and none of them is ABOUT authorship, so the one upsert
 * lives here rather than as a dozen slightly different copies, each of which would have to
 * seed a profile in whichever tenants it uses.
 *
 * Idempotent on `(tenant_id, subject)`, so a `beforeEach` that wipes rows and leaves profiles
 * alone can call it every time. It is deliberately NOT a suite's main rep: a fixture author
 * with its own subject cannot be mistaken for one of the people a test is actually about.
 */
/**
 * Registers a fixture tenant, because since 0075 a tenant-scoped row cannot exist without one.
 *
 * Every tenant-scoped table now references `crm.tenant (tenant_id)`, which closed the ADR-0001
 * row carried since 0035: a row for a tenant the registry has never heard of is unscanned by
 * the cross-tenant pre-flight, unserved by every per-tenant job, and UNERASABLE, since
 * `planTenantErasure` reads the registry for the status and the ERP tombstone.
 *
 * TWENTY-FIVE SUITES NEEDED THIS, which is the finding rather than the chore. They were writing
 * reps, outbox rows and policies for tenants that did not exist — the production hole in
 * miniature, and none of them noticed, because nothing could notice. A fixture modelling a
 * state the schema now forbids is a fixture kinder than reality, and this is the repair.
 *
 * Idempotent, and deliberately does NOT update an existing row: a suite that has set its
 * tenant's status to `erp_deleted` (which 0050 makes terminal) must not have it quietly reset
 * by a later `beforeEach` — the whole point of that status is that nothing walks it back.
 */
export async function registerFixtureTenant(
  client: PoolClient,
  tenantId: string,
  displayName = "fixture tenant",
): Promise<void> {
  await client.query(
    `INSERT INTO crm.tenant (tenant_id, display_name, status)
     VALUES ($1, $2, 'active') ON CONFLICT (tenant_id) DO NOTHING`,
    [tenantId, displayName],
  );
}

export async function fixtureAuthor(tx: PoolClient, tenantId: string): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
     VALUES ($1, 'fixture-endpoint-author', 'FIXTURE-EP', 'A Fixture Administrator', 'active')
     ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id`,
    [tenantId],
  );
  return rows[0]!.id;
}

/**
 * Runs a fixture's configuration write under attribution (0061).
 *
 * The honest shape for a suite whose subject is something else: it seeds an author, states a
 * reason that says it is a fixture, and runs the write through the same `withAttribution` the
 * routes use — so the guard stays ON for every suite rather than being disabled around the
 * inconvenient parts.
 *
 * A suite whose subject IS the attribution does not use this: it names its own authors and its
 * own sentences, because those are what it is asserting about.
 */
export async function withFixtureAttribution<T>(
  tx: PoolClient,
  tenantId: string,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const author = await fixtureAuthor(tx, tenantId);
  return withAttribution(
    tx,
    { repProfileId: author, reason: "a fixture setting the configuration under test" },
    fn,
  );
}

/**
 * Two reps holding a grant, so a fixture can do what takes two people (0062).
 *
 * The four-eyes rule needs two DIFFERENT holders of the governing grant, and `fixtureAuthor`
 * above gives one. These are a pair, each granted the role BY THE OTHER — which is 0023's
 * own rule (`rep_role_no_self_grant`) and the shape a real tenant bootstraps into.
 *
 * `WHERE NOT EXISTS` rather than `ON CONFLICT DO NOTHING`, because the constraint that would
 * fire on a second call is an EXCLUDE over a daterange (`rep_role_no_overlap`) and
 * `ON CONFLICT` does not cover one. A fixture that called this twice would otherwise fail on
 * its second call with a constraint nobody reading it would expect.
 */
export async function fixtureApprovers(
  tx: PoolClient,
  tenantId: string,
  role: "administrator" | "compliance" | "sales_operations",
): Promise<{ readonly proposer: string; readonly approver: string }> {
  const ids: string[] = [];
  for (const which of ["proposer", "approver"] as const) {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
       VALUES ($1, $2, $3, $4, 'active')
       ON CONFLICT (tenant_id, subject) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [
        tenantId,
        `fixture-four-eyes-${role}-${which}`,
        `FIXTURE-4E-${which === "proposer" ? "P" : "A"}`,
        which === "proposer" ? "A Fixture Proposer" : "A Fixture Approver",
      ],
    );
    ids.push(rows[0]!.id);
  }
  const [proposer, approver] = ids as [string, string];
  for (const [holder, grantor] of [
    [proposer, approver],
    [approver, proposer],
  ] as const) {
    await tx.query(
      `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
       SELECT $1, $2, $3, $4, CURRENT_DATE - 1, 'a fixture needs two people who may make this change'
        WHERE NOT EXISTS (
          SELECT 1 FROM crm.rep_role r
           WHERE r.tenant_id = $1 AND r.rep_profile_id = $2 AND r.role = $3
             AND r.valid_from <= CURRENT_DATE AND (r.valid_to IS NULL OR r.valid_to > CURRENT_DATE))`,
      [tenantId, holder, role, grantor],
    );
  }
  return { proposer, approver };
}

/**
 * Runs a fixture's write as a change two people agreed to (0062).
 *
 * The companion to `withFixtureAttribution` for the handful of changes a single signature
 * cannot make: arming the unattended promo write-off, and re-pointing an expense category's
 * ledger account. A suite whose subject is the expiry sweep needs the switch ON and is not
 * about how it got there, so it says so in one line.
 *
 * IT GOES THE WHOLE WAY ROUND rather than reaching past the rule. Two reps are seeded, one
 * proposes through the same store function the route uses, the other approves through the
 * same database function, and `fn` runs with that proposal named — so every suite that needs
 * a four-eyed value exercises the real path to it, and the guard is never disabled. A fixture
 * that inserted an approved proposal directly would be a fixture asserting the mechanism it
 * depends on.
 *
 * `changes` must name exactly what `fn` will write for the columns under the rule, because
 * `crm.require_four_eyes` compares the two. That is the point rather than an inconvenience:
 * a fixture whose approval said one thing while its write did another is the case the check
 * exists for.
 */
export async function withFourEyes<T>(
  tx: PoolClient,
  tenantId: string,
  input: {
    readonly tableName: string;
    readonly rowKey: Readonly<Record<string, unknown>>;
    readonly changes: Readonly<Record<string, unknown>>;
    readonly role: "administrator" | "compliance" | "sales_operations";
  },
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const { proposer, approver } = await fixtureApprovers(tx, tenantId, input.role);
  const { proposal } = await proposeConfigChange(tx, tenantId, {
    tableName: input.tableName,
    rowKey: input.rowKey,
    changes: input.changes,
    proposedBy: proposer,
    reason: "a fixture asking for the change under test",
  });
  await decideConfigProposal(
    tx,
    tenantId,
    proposal.id,
    "approved",
    approver,
    "a fixture agreeing to the change under test",
  );
  return withAttribution(
    tx,
    {
      repProfileId: approver,
      reason: "a fixture applying the change two people agreed to",
      proposalId: proposal.id,
    },
    fn,
  );
}

/**
 * Wipes a tenant's proposals, for test cleanup only.
 *
 * Same shape and same reason as `wipeConfigChanges`: a proposal names both actors ON DELETE
 * RESTRICT, so a suite that deletes its reps retires the proposals first — and the two logs
 * reference the proposal, so they go before it. The decided-once trigger comes off because it
 * governs an UPDATE and not a DELETE, but `crm.config_change`'s append-only one does, so this
 * calls `wipeConfigChanges` rather than repeating it.
 */
export async function wipeProposals(tx: PoolClient, tenantId: string): Promise<void> {
  await wipeConfigChanges(tx, tenantId);
  await tx.query("ALTER TABLE crm.disposal_policy_change DISABLE TRIGGER USER");
  try {
    await tx.query("DELETE FROM crm.disposal_policy_change WHERE tenant_id = $1", [tenantId]);
  } finally {
    await tx.query("ALTER TABLE crm.disposal_policy_change ENABLE TRIGGER USER");
  }
  await tx.query("DELETE FROM crm.config_proposal WHERE tenant_id = $1", [tenantId]);
}

/**
 * Wipes a tenant's notification endpoints, the amendment log that pins them, and their probes.
 *
 * Three statements and a disabled trigger, which is the shape of a fixture undoing a
 * guarantee rather than working around one. 0060's log references the endpoint `ON DELETE
 * RESTRICT` — the convention for an audit child in this schema — and refuses a DELETE on
 * itself, so wiping endpoints means retiring the history first and saying so. A tenant
 * erasure does not need this: `eraseOrder` derives children-before-parents from the live
 * foreign-key graph, so it removes the log and then the endpoints with the triggers on.
 *
 * THE PROBES ARE DELETED EXPLICITLY SINCE 0070, and the day that migration landed this
 * function was the only thing in the repository that noticed. They used to go with the
 * endpoint by `ON DELETE CASCADE`; 0070 drops that key so a probe outlives the destination it
 * tested, which is the whole point of it — and the hourly probe budget counts rows in that
 * table, so a fixture leaving them behind made every budget assertion in the next test read
 * `used = 78` against a ceiling of three. A borrowed tenant has to be handed back empty.
 *
 * Shared because seven suites wipe endpoints and seven copies of a trigger-disable is how
 * one of them ends up missing the re-enable.
 */
export async function wipeEndpoints(tx: PoolClient, tenantId: string): Promise<void> {
  await tx.query("ALTER TABLE crm.notification_endpoint_change DISABLE TRIGGER USER");
  try {
    await tx.query("DELETE FROM crm.notification_endpoint_change WHERE tenant_id = $1", [tenantId]);
  } finally {
    await tx.query("ALTER TABLE crm.notification_endpoint_change ENABLE TRIGGER USER");
  }
  await tx.query("DELETE FROM crm.notification_endpoint_probe WHERE tenant_id = $1", [tenantId]);
  await tx.query("DELETE FROM crm.notification_endpoint WHERE tenant_id = $1", [tenantId]);
}

/**
 * Wipes a tenant's configuration-change log, for test cleanup only.
 *
 * Migration 0061's log names its author `ON DELETE RESTRICT` — the convention for an audit
 * child here, and the right one: a configuration change whose author has been deleted is a
 * change nobody made. So a suite that seeds a rep, writes configuration through it and then
 * deletes the rep in teardown has to retire the history first, explicitly, where it is named.
 *
 * The append-only trigger has to come off for that: 0061 refuses a DELETE on its own log, and
 * it refuses it to a fixture for the same reason it refuses it to a route. A tenant ERASURE
 * does not need this — `eraseOrder` derives children-before-parents from the live foreign-key
 * graph and removes the log before the reps with the triggers on — so this is strictly the
 * borrowed-tenant case.
 *
 * Shared, like `wipeEndpoints`, because several suites need it and several copies of a
 * trigger-disable is how one of them ends up missing the re-enable.
 */
export async function wipeConfigChanges(tx: PoolClient, tenantId: string): Promise<void> {
  await tx.query("ALTER TABLE crm.config_change DISABLE TRIGGER USER");
  try {
    await tx.query("DELETE FROM crm.config_change WHERE tenant_id = $1", [tenantId]);
  } finally {
    await tx.query("ALTER TABLE crm.config_change ENABLE TRIGGER USER");
  }
}

/**
 * Runs `fn` with `crm.tenant`'s protective triggers off, for test cleanup only.
 *
 * Migration 0053 made a stopped tenant's registry row undeletable, because deleting it
 * un-stopped the tenant (the API serves an unlisted tenant by design) and orphaned its
 * erasure receipt. That is a guarantee, so the only legitimate way around it is a fixture
 * handing back a tenant id it borrowed — and the only honest way to do that is to turn the
 * guarantee off explicitly, here, where it is named and commented, rather than for a test to
 * quietly find a statement that works.
 *
 * Shared because four suites need it and four copies of a trigger-disable is how one of them
 * ends up missing the re-enable. `crm_app` owns the table, so it may do this; the `finally`
 * puts both triggers back even when `fn` throws.
 *
 * A suite that asserts the REFUSAL must not use this — see `tenant-deletion.contract.test.ts`,
 * which tests the delete is refused with the triggers on and only then cleans up with them off.
 */
export async function withRegistryTriggersOff<T>(
  client: PoolClient,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("ALTER TABLE crm.tenant DISABLE TRIGGER tenant_erp_deleted_is_terminal");
  try {
    return await fn();
  } finally {
    await client.query("ALTER TABLE crm.tenant ENABLE TRIGGER tenant_erp_deleted_is_terminal");
  }
}

/**
 * Grep the repository, in Node, because `rg` is not everywhere.
 *
 * Two coverage suites derived their claim by shelling out to ripgrep —
 * every `src` file of every package for every `subjectTable` argument, `db/migrations`
 * for every `CREATE TABLE crm.attachment`. Both worked on the machine they were written
 * on and neither works on a GitHub runner, which has no ripgrep: `spawnSync rg ENOENT`.
 * That is
 * the fixture-kinder-than-reality failure in its purest form — a test whose verdict
 * depends on a binary nobody declared — and it was one of the two reasons CI stayed red
 * for 33 consecutive runs.
 *
 * The name above is written without its colon on purpose: the notify suite greps for
 * that exact token in non-test source, and this file is non-test source. It found this
 * very comment, which is the test working.
 *
 * Installing ripgrep in the workflow would have fixed the symptom. This removes the
 * dependency: a directory walk and a RegExp, output in ripgrep's `path:line:text` shape
 * so the call sites parse it unchanged.
 *
 * IT THROWS ON ZERO MATCHES, and that is deliberate rather than tidy. `rg` exits 1 when
 * it finds nothing, which made `execFileSync` throw — so a scan that found nothing failed
 * the test. A Node implementation returning `[]` would instead hand a coverage test an
 * empty producer set, which it would pass vacuously: the single worst outcome available
 * here, worse than ENOENT, because it is green. Scanning zero files throws for the same
 * reason, and names the root it was given.
 */
export function grepRepo(opts: {
  readonly root: string;
  readonly dir: string;
  readonly pattern: RegExp;
  readonly include?: (relativePath: string) => boolean;
}): readonly string[] {
  const { root, dir, pattern } = opts;
  const include = opts.include ?? ((): boolean => true);
  const skip = new Set(["node_modules", ".git", "dist", "coverage"]);
  const hits: string[] = [];
  let scanned = 0;

  const walk = (relative: string): void => {
    const entries = readdirSync(resolvePath(root, relative), { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const rel = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(rel);
        continue;
      }
      if (!entry.isFile() || !include(rel)) continue;
      scanned += 1;
      const lines = readFileSync(resolvePath(root, rel), "utf8").split("\n");
      lines.forEach((text, i) => {
        // A fresh lastIndex per line: a /g pattern from a caller would otherwise skip
        // lines depending on where the previous match ended.
        pattern.lastIndex = 0;
        if (pattern.test(text)) hits.push(`${rel}:${i + 1}:${text}`);
      });
    }
  };

  // "." is the repository root, and it must not become a "./" prefix on every path:
  // ripgrep printed one, these call sites do not want one, and a caller matching on
  // `rel === "package.json"` would silently see nothing. Normalised here rather than at
  // each site.
  walk(dir === "." ? "" : dir);
  if (scanned === 0) {
    throw new Error(`grepRepo scanned no files under ${root}/${dir} — wrong root, or an include() that matches nothing`);
  }
  if (hits.length === 0) {
    throw new Error(
      `grepRepo found no match for ${String(pattern)} in ${scanned} file(s) under ${root}/${dir} — ` +
        `ripgrep exited 1 here and failed the test, and so does this`,
    );
  }
  return hits;
}
