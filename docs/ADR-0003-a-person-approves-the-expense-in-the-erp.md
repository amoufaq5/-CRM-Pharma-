# ADR-0003: A person approves each expense claim in the ERP

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-16) |
| **Date** | 2026-12-16 |
| **Supersedes** | ADR-0001 item 11's "create the ERP `Expense` already approved"; closes ADR-0002's "Known defect" |
| **Related** | ADR-0001, ADR-0002; CrossEngin ADR-0419 (a create lands only in the initial state), ADR-0421/0433 (segregation of duties), ADR-0501/0502 (agents and proposals) |
| **Migration** | `db/migrations/0078_a_person_approves_the_expense_in_the_erp.sql` |
| **Verified** | `scripts/verify-live-erp.sh`, both with and without `LIVE_SEGREGATION_OF_DUTIES=1`, against CrossEngin `e1884c4` (2026-12-16) |

## Context

The CRM posted an approved expense claim by creating the ERP `Expense` directly in `approved`,
because the CRM's manager approval was meant to be the record of truth (ADR-0001 item 11) and
the ERP's `reimburse` transition accepts only `approved`. The ERP the owner ships refuses any
create outside a lifecycle's initial state (`lifecycle_state_not_initial`, CrossEngin ADR-0419)
whoever sends it, so since that ERP change every posting dead-lettered and no claim could be
reimbursed (ADR-0002, "Known defect").

The owner chose: **a person in the ERP approves each claim.**

### What the ERP's `Expense` lifecycle actually is

Read from `packages/pack-erp-core` in the CrossEngin checkout (not modified):

| | |
|---|---|
| initial state | `draft` |
| `submit` | `draft → submitted`; roles `erp_admin`, `erp_accountant`, `hr_manager` |
| `approve` | `submitted → approved`; roles `erp_admin`, `hr_manager`, `controller` |
| `reimburse` | `approved → reimbursed`; roles `erp_admin`, `ap_clerk`, `erp_accountant` |
| `reject` | `submitted` or `approved` → `rejected`; roles `erp_admin`, `hr_manager`, `controller` |
| create / update | `erp_admin`, `erp_accountant`, `hr_manager` |

Every transition is a user action, and an agent may fire **no** transition on its own: each one
is a proposal a person approves, and the approved proposal runs **as that person** (ADR-0502).
An agent may only *ask* for an act its own roles permit (`proposal_not_permitted` otherwise).

### Segregation of duties

With the ERP's `--segregation-of-duties` (off by default; **not** in the shipped compose),
`approve`, `post`, `mark_paid` and `reimburse` are approve-class: the ERP refuses one run by the
record's `created_by` with `422 maker_cannot_approve`. `submit` is not approve-class, and the
submitter is not checked (`updated_by` is read only for states no transition enters), so **the
same person may submit and approve; it is the creator who may not approve**.

Who is the creator: the person who approved the CRM's create proposal (the ERP runs it as
them) — unless the agent holds an automatic `Expense.create` grant, in which case the agent
created it and one person may approve every step. Measured live, the creator's approval of
`approve` answers HTTP 200 and the proposal ends `failed` with `422 maker_cannot_approve`.

## Decision

**1. The create lands in `draft`.** `buildExpenseCreate` sends `state: "draft"`
(`ERP_EXPENSE_INITIAL_STATE`).

**2. `submit` and `approve` are separate proposals, filed in order, each only after the previous
one has executed.** Filing them together would put an `approve` in front of a person while the
record is still `draft`, where the ERP can only refuse it (`invalid_transition`) and the refusal
dead-letters. The ERP offers no single act that takes a record from `draft` to `approved`, so
the chain is the ERP's own: create (a proposal unless granted) → `submit` (a proposal) →
`approve` (a proposal) → later `reimburse` (a proposal).

**3. The progression lives in the `expense_post` job, as its second pass**
(`packages/expense/src/erp-approval.ts`, `advanceErpApprovals`). For each claim that is `posted`
and not yet seen approved, it reads the claim's ERP-write rows in `crm.outbox` and:

- the previous step is not delivered yet → **waiting**, nothing filed;
- the previous step is delivered and this one was never asked for → enqueues it;
- `approve` is delivered → records `crm.expense_claim.erp_approved_at`;
- a step is `dead` → **refused**: the rep is told (warning) and their supervisors (urgent), once
  per dead row per retry, with the person's note or the ERP's reason.

The evidence is the outbox, not an ERP read: a transition row is `delivered` only when the ERP
executed it (`settled_by = 'person_approved'`, or `read_back` for a create the relay finds
already present). No network call per claim per pass, and no dependency on the ERP being up to
decide anything. Folded into `expense_post` rather than a new job because it is the rest of
"hand the claim to the ERP" and the job name is a CHECK-constrained vocabulary.

**4. The claim says where it is.** It stays `posted` (it *has* been handed over); 0078 adds
`erp_approved_at`, write-once, which `reimbursed` now requires. `GET /v1/expenses/:id/erp`
returns, beside the raw rows, `erpApproval`:

- `{stage: "waiting_for_erp_approval", step}` — the step in front of a person now;
- `{stage: "approved_in_erp", at}`;
- `{stage: "refused_in_erp", step, reason, outboxId, secondPersonRequired}`;
- `{stage: "not_posted"}`.

`POST /v1/expenses/:id/reimburse` before the ERP approval is `409` naming that route
(`ErpApprovalPendingError`); the database refuses the state change too.

**5. A second person is named, not discovered.** When the ERP refuses an approved proposal with
`maker_cannot_approve`, the relay's dead reason adds what to do ("the person who created this
ERP record cannot also approve it. Retry this write and have a second person approve the new
request in the ERP"), the progression reports `secondPersonRequired: true`, and the
notifications say "needs a second approver". Retrying the dead row
(`POST /v1/erp-writes/{id}/retry`) files one fresh proposal (the marker carries the revive
count) for a different person to approve; the next pass continues on its own.

**6. Idempotent by construction.** Each step is one outbox row unique on
`(tenant, entity, operation, target)`, so a second pass or a second scheduler collapses onto it;
the relay finds an already-filed proposal by its marker; `erp_approved_at` is written only where
it is null. Measured live: repeated sweeps and passes left one row per step and one ERP
`Expense`.

**7. A claim posted against an older ERP** (create delivered in `approved`) is recorded approved
from that delivered create, and nothing is filed for it.

**8. The agent needs `controller`** (or `hr_manager`) to ask for `approve`. `controller` adds
no unredaction the CRM's reads would see (`Employee.work_email` and `Item.standard_cost` stay
redacted) and is not an administrator role.

## Verified

`scripts/verify-live-erp.sh`, 2026-12-16, CrossEngin `e1884c4` (source identical to `1dcc386`
apart from a deleted stray file; dist built from `cb87a3c`), PostgreSQL 16, the shipped
compose's flags, a second ERP person (`controller` + `ap_clerk`) provisioned beside the
`erp_admin` person:

- **Default (no segregation of duties): 47 driver checks, 0 failures.** A CRM claim filed,
  submitted and approved through the CRM's store, posted by the real sweep with
  `payload.state = draft`; the create is a request; the claim reads waiting and nothing more is
  filed; reimburse is refused by name; person 1 approves the create (ERP record in `draft`, row
  `read_back`); only then is `submit` asked for; approved (ERP `submitted`); only then `approve`;
  approved (ERP `approved`); the pass records `erp_approved_at`; repeated passes file nothing
  twice; the reimburse becomes a request; approved; ERP `reimbursed`, row `person_approved`.
- **`LIVE_SEGREGATION_OF_DUTIES=1`: 52 driver checks, 0 failures.** As above until `approve`:
  person 1 (the record's creator) approves it, the ERP answers 200 and the proposal fails
  `422 maker_cannot_approve`; the row dead-letters with the second-person sentence; the claim
  reads `refused_in_erp` with `secondPersonRequired: true` and is not approved; the rep's manager
  is told "needs a second approver"; the row is revived and files one fresh request; person 2
  approves it (ERP `approved`); recorded; the reimburse is approved by person 2 (ERP
  `reimbursed`).

Tests: unit tests for the decision and the relay hint; contract tests for the progression
against Postgres (ordering, idempotence, refusal, second person, revive, legacy create), the
reimburse refusal in the store and over HTTP, and the 0078 lifecycle and retention changes.

## Per-company setup (the ERP administrator)

1. The CRM agent's roles: `erp_viewer` primary; secondary `warehouse_clerk`, `erp_accountant`,
   `controller`. Its creator must hold all of them.
2. People who will approve the CRM's expense requests in the ERP's Agent requests inbox:
   - **create** and **submit**: `erp_admin`, `erp_accountant` or `hr_manager`;
   - **approve**: `erp_admin`, `hr_manager` or `controller`;
   - **reimburse**: `erp_admin`, `ap_clerk` or `erp_accountant`.
3. With `--segregation-of-duties`: the person who approved the create may not approve
   `approve` or `reimburse`, so at least **two** people are needed. Granting the agent an
   automatic `Expense.create` makes the agent the creator, and then one person may approve
   every step (and there are three requests per claim instead of four).

## Upgrade

- Apply 0078. No data change; the next `expense_post` pass sets `erp_approved_at` on posted
  claims whose create was delivered in `approved` (an older ERP), and starts the chain for the
  rest.
- A claim whose create died `lifecycle_state_not_initial` under the previous CRM is still
  `approved` behind a dead row carrying `state: "approved"`, and a retry re-sends that same
  payload. Fix the stored payload, then retry:
  `UPDATE crm.outbox SET payload = jsonb_set(payload, '{state}', '"draft"') WHERE state = 'dead'
  AND entity = 'Expense' AND operation = 'create' AND dead_reason LIKE '%lifecycle_state_not_initial%';`
  (as the owner, in the tenant's context), then `POST /v1/erp-writes/{id}/retry`.

## Open

- ~~A person rejecting a step leaves the claim `posted` and refused in the ERP; there is no CRM
  state for "the ERP rejected it". Retrying files a fresh request; abandoning it is an operator
  decision with no CRM-side route.~~ Closed by ADR-0004 (the `refused_in_erp` stage and the
  withdraw route), recorded by ADR-0016.
- The ERP's `reject` transition is never filed by the CRM; a person who wants to reject in the
  ERP rejects the proposal instead.
- ~~Nothing measured the ERP's behaviour if somebody moves the `Expense` in the ERP by hand
  between steps; the next proposal would fail `invalid_transition` and dead-letter with a hint
  to check the record.~~ Closed by ADR-0016 §1: the CRM reads the record, settles a step already
  taken and names a record moved where the transition cannot reach.
- ~~The live gate still runs the ERP as the cluster superuser.~~ Closed by ADR-0008 §3.
