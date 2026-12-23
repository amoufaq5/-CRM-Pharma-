# ADR-0002: The CRM reaches the ERP as an ERP agent

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-16) |
| **Date** | 2026-12-16 |
| **Supersedes** | the *credential* half of ADR-0001 item 10 (the two-tier rule itself stands) |
| **Related** | ADR-0001; CrossEngin ADR-0501 (agents), ADR-0502 (agent proposals), ADR-0419 (lifecycle initial state) |
| **Migration** | `db/migrations/0077_the_crm_is_an_erp_agent.sql` |
| **Verified** | `scripts/verify-live-erp.sh` against CrossEngin `1dcc386` (2026-12-16) |

## Context

ADR-0001 item 10 made the CRM sign its own Ed25519 service token per tenant and had the ERP
trust the CRM's JWKS (`--jwks-url`). Two things changed under it.

**The shipped ERP cannot be configured that way.** CrossEngin's `deploy/docker-compose.yml`
runs `--credential-login`, and its CLI refuses `--jwks-url` beside it ("mutually exclusive";
measured: the live gate boots the ERP both ways and the combination exits non-zero). So against
the ERP as it ships, the CRM had no working credential at all.

**The ERP now has the identity this integration wanted.** CrossEngin ADR-0501 added *agents*:
a non-human identity an ERP administrator creates in `meta.agents`, with its own roles, its own
token `cea_<tenant>_<agent>_<secret>` sent as `x-api-key`, and a server-side autonomy gate:

- list and read are automatic;
- `create`/`update` need a per-`Entity.action` grant (`automaticWrites`), otherwise the gate
  answers `403 agent_approval_required` naming the operation;
- `delete` and every transition always need a person;
- every non-entity route is person-only (`403 agent_person_only`) except `GET /v1/meta/schema`,
  `GET /v1/meta/openapi`, `GET /v1/agent/self` and the agent's own proposal routes.

ADR-0502 added proposals: the agent files the exact request (`POST /v1/agent/proposals`), a
person approves it (`POST /v1/approvals/{id}/approve`), and the ERP runs it **as that person**.

And the CRM's default service role was `erp_admin` — in a process that sits beside the one
reps' tokens arrive at, with every write the ERP exposes. That is the opposite of the isolation
rule this integration exists to keep: **a rep never reaches the ERP, and the CRM reaches it with
the narrowest identity that does the CRM's job.**

## What the CRM calls, under the agent rule

Inventoried from the code (`packages/acl`, `packages/sync`, `packages/sample`,
`packages/expense`, `packages/relay`, the scheduler binary) and measured live:

| CRM caller | ERP operation | entity / action | agent rule |
|---|---|---|---|
| `ErpClient.schema` (every list, codegen) | `GET /v1/meta/schema` (`meta.schema.read`) | — | automatic |
| `SnapshotRefresher`, `PollingChangeSource` | `GET /v1/items`, `/warehouses`, `/accounts`, `/employees` | Item, Warehouse, Account, Employee · list | automatic |
| relay probe (`probeTargetRecord`) | `GET /v1/stock-movements/{id}`, `/expenses/{id}` | read | automatic |
| sample receipt/return mirror (`erp-mirror.ts`) | `POST /v1/stock-movements` | StockMovement · create | needs grant `StockMovement.create`; else proposal |
| expense posting (`posting.ts`) | `POST /v1/expenses` (in `draft`) | Expense · create | needs grant `Expense.create`; else proposal |
| expense approval (`erp-approval.ts`, ADR-0003) | `POST /v1/expenses/{id}/submit`, then `/approve` | Expense · transition | always a person → proposal, one after the other |
| expense reimbursement | `POST /v1/expenses/{id}/reimburse` | Expense · transition | always a person → proposal |
| tenant-deletion watch (`tombstones.ts`) | `GET /v1/platform/tenants/{id}/tombstones` | platform route | never (`agent_person_only`); not mounted on the shipped ERP either |
| identity check | `GET /v1/agent/self` | — | automatic |
| approval handling | `GET`/`POST /v1/agent/proposals` | — | automatic |

No CRM producer enqueues a delete or an update. The relay can dispatch an `update`; one would need
the `Entity.update` grant or become a proposal, exactly as a create does (unit-tested, not driven live).

## Decision

**1. The default credential is an ERP agent key per tenant.** `crm.erp_service_principal`
gains `credential` (`agent_key` | `service_token`, default `agent_key` for new rows; existing
rows were back-filled `service_token` so nothing changed under a running deployment) and
`agent_id`, under a CHECK that an `agent_key` row carries an `agent_id` and no `erp_role` and a
`service_token` row the reverse. The keys themselves live only in the scheduler's environment —
`ERP_AGENT_KEYS` or, preferred, `ERP_AGENT_KEYS_FILE` — never in the database and never in a log.
A key names its own tenant and agent, so the variable is a flat list; two keys for one tenant is
a boot refusal naming both agent ids (never a key). The row **pins** the agent id, so a key for a
different agent — a stale file after a rotation, a paste from the wrong company — is refused
rather than used.

**2. The CRM refuses an administrator identity, at runtime, in both modes.**
`CRM_REFUSED_ERP_ROLES = ["erp_admin", "platform_admin"]`. On the agent path the client asks
`GET /v1/agent/self` before the first call per tenant (cached five minutes) and refuses —
before any record request — an agent holding either role, an agent whose id is not the pinned
one, or a key the ERP rejects (suspended, revoked, rotated). On the service-token path the mint
refuses those roles whatever the row says. Not a CHECK on the row: a `NOT VALID` CHECK would also
block *disabling* a row that already holds `erp_admin`, which is the one change such a row needs.

**3. Exactly one module sets an ERP credential header**, `packages/acl/src/client.ts`. It sends
an agent key as `x-api-key` and never as a bearer token, refuses a `cea_` value offered as a
bearer, refuses a key whose tenant is not the request's tenant (nothing is sent), and takes the
credential only from its configured `TenantCredential`, never from a call.

**4. `agent_approval_required` is filed, not surfaced as a failure.** The relay files the exact
request at `POST /v1/agent/proposals` with a rationale carrying the marker
`[crm-outbox <row id> r<revive count>]`, keeps the row `pending` (`retry_approval`, backoff one
minute to one hour, 400 attempts), and on later attempts finds its own proposal by the marker
rather than filing again. Approved → the next attempt settles the row (`read_back` for a create,
whose record now exists; `person_approved` — new in 0077's `settled_by` vocabulary — for a
transition). Rejected, expired, or approved-and-then-refused → dead-letter with the ERP's
reason and the person's note. Filing refusals are classified by code: `proposal_not_permitted`,
`agent_person_only`, `proposal_params_mismatch` and `proposal_operation_unknown` dead-letter
with a sentence naming the remedy; `proposal_not_needed` (granted in between) and
`proposal_queue_full` retry. **Chosen over surfacing the refusal** because the alternative
leaves the CRM's write un-done with nobody in the ERP told; filing puts the decision in front of
the person the ERP says must make it, which is the ERP's own design.

**5. The old Ed25519 service-token path stays, as an option.** It is the only path for an ERP
deliberately run without `--credential-login`, it shares nothing with the agent path at runtime
(a tenant's row chooses), and deleting it would strand anybody on it. It is not the default,
cannot be configured against a shipped ERP, and its gate
(`scripts/verify-live-erp-service-token.sh`) was **not re-run** in this increment.

**6. The isolation rule is fenced.** `packages/db/src/erp-isolation.contract.test.ts` reads the
repository: only the scheduler binary and the offline codegen tool construct an `ErpClient`; the
API's source names no ERP client, credential builder or ERP credential variable; only
`client.ts` sets `x-api-key` or a `Bearer` header; the compose file gives ERP credentials to the
`scheduler` service and to no other; nothing in `scripts/` or `deploy/` defaults to
`erp_admin`/`platform_admin`. The ERP's half — a rep's token is refused — is measured live.

## Verified

`scripts/verify-live-erp.sh`, 2026-12-16, against CrossEngin `1dcc386` (dist built from
`cb87a3c`; the later commit touches no non-test source), PostgreSQL 16, booted with the shipped
compose's flags except the AI, FX-rate, record-import, unusual-entries and agent-runs flags.
Everything provisioned through the ERP's own routes (tenant, starter chart, an `erp_admin` person
with a password and a session, the CRM's agent, a control agent holding `erp_admin`). 37 driver
checks plus the shell's, 0 failures, among them:

- the ERP refuses `--credential-login` with `--jwks-url`;
- the CRM's credential built from `ERP_AGENT_KEYS_FILE` alone, no signing key; nothing it
  returns carries the secret; the scheduler binary under `NODE_ENV=production` confirmed its
  identity, refreshed a snapshot, and its secret appears nowhere in its output;
- every request the CRM sent carried `x-api-key` and no `authorization`; a rep's token is 401 at
  the ERP where the agent key on the same path is 200; the key with another tenant's
  `x-tenant-id` is 401 `tenant_mismatch`; `/v1/admin/agents` is 403 `agent_person_only`; the
  `erp_admin` agent is refused by the CRM after one request (`/v1/agent/self`);
- `Item.standard_cost` and `Employee.work_email` come back redacted for the agent's roles;
- a StockMovement create with no grant files **one** proposal, writes nothing, files nothing new
  on retry, runs as the approving person (`created_by` is the person), and settles `read_back`;
  a rejected one dead-letters with the person's note; with the grant it is delivered directly;
- the `reimburse` transition files a proposal, the person approves, the expense is reimbursed,
  the row settles `person_approved`;
- a suspended agent is refused with an error saying so.

`packages/acl/schema/baseline.json` was recaptured as the agent from that ERP: **54 entities**
(was 51 — `BankAccount`, `BankStatementLine`, `PaymentBankLine` added), `updated_at` filterable on
0 of 54, 36 of 54 with no sortable field; `src/generated/erp.ts` regenerated from it.

## Known defect at the time — closed by ADR-0003

*Closed the same day: the create now lands in `draft` and a person in the ERP approves `submit`
and `approve` (docs/ADR-0003). The text below is what this ADR recorded.*

**Expense posting is refused by the current ERP.** `buildExpenseCreate` creates the `Expense` in
state `approved` (ADR-0001 item 11: the CRM's approval is the record of truth, so it does not
fire `submit`/`approve`). CrossEngin ADR-0419 refuses any create outside a lifecycle's initial
state (`lifecycle_state_not_initial`). Measured live: the approved proposal fails in the ERP and
the outbox row dead-letters with that reason. This is pre-existing — it fails the same way on any
credential — and it is an **owner decision**: create in `draft` and have the agent propose
`submit` and `approve` (each needing a person in the ERP, which puts a second human approval on
every claim), or post the claim another way. Until then, expense claims do not reach the ERP.

## Per-company setup (the ERP administrator's steps)

1. A person holding `erp_admin` **and every role the agent will hold** (an agent may only hold
   roles its creator holds).
2. ERP Settings → Agents, or `POST /v1/admin/agents`: name, `primaryRole: "erp_viewer"`,
   `secondaryRoles: ["warehouse_clerk", "erp_accountant", "controller"]` (`controller` since
   ADR-0003, to ask for an expense `approve`; add `hr_manager` only for `Employee.work_email`),
   `automaticWrites`: the company's choice from `StockMovement.create` and `Expense.create`.
   `warehouse_clerk` is also what lets the agent mirror a disbursement and a witnessed
   destruction and read a disbursement's `recipient_reference` back (docs/ADR-0009).
   Never `erp_admin`/`platform_admin`. The token is shown once.
3. Give the CRM operator the token and the agent id. The CRM side is `deploy/README.md`,
   "The ERP credential".
4. Requests the CRM files appear in the ERP's Agent requests inbox; whoever approves must hold a
   role that may perform the act. Per expense claim that is create (unless granted), submit,
   approve and later reimburse — see ADR-0003 for the roles, and for the second person the ERP's
   segregation of duties requires.

## Open

- ~~`Expense.create` in `approved`, above.~~ Closed by ADR-0003.
- ~~The tenant-deletion watch has no agent-reachable route.~~ Answered by ADR-0008 §2: the CRM
  reads the ERP's tenant-status gate through a write-path probe, holds the relay and tells its
  administrators. An agent-readable lifecycle (and a distinct refusal for an erased tenant's key)
  is still an ERP change, recorded there.
- ~~An agent-key rotation has no overlap.~~ Closed by ADR-0008 §1: the CRM moves to a second
  agent, verified and confirmed before the first is revoked.
- ~~The service-token gate was not re-run. Its drivers still assume a role that can write
  `LeaveRequest`.~~ Answered by ADR-0016 §16 (the drivers default to `hr_manager`) and closed by
  ADR-0021 §9: the gate was re-run and passes, with a service token now carrying `hr_manager` plus
  the secondary roles that let it read what it reads.
- ~~The live gate runs the ERP as the cluster superuser.~~ Closed by ADR-0008 §3: it runs as
  `crossengin_app`, created by the ERP's own `app-role.sql`.
