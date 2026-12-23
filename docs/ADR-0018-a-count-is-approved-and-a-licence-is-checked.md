# ADR-0018: A manager approves a count's adjustment; a prescriber licence register

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-23) |
| **Date** | 2026-12-23 |
| **Closes** | ADR-0016 §9 and §11 (open items of ADR-0005) |
| **Related** | ADR-0005 (custody and counts), ADR-0009 (the rep's ERP custody location), ADR-0012 (the sales organisation), CrossEngin ADR-0522 (`StockMovement` of type `adjustment`) |
| **Migrations** | `0180_a_count_adjustment_is_approved.sql`, `0181_a_prescriber_licence_register.sql` |
| **Verified** | unit and contract tests on PostgreSQL 16 as `crm_app` with RLS on; the API binary and the relay run live against PostgreSQL 16 and a stand-in ERP (below); every test file typechecks |

ADR-0016 left two items open as product decisions. Both are now decided.

1. **A count's difference is a request.** A rep who adjusts their own custody is creating or
   destroying stock, which ADR-0005 forbids everywhere else. So a count whose difference is
   larger than the company allows no longer writes the adjustment when the rep commits it.
   - The count waits, frozen, for a manager.
   - The adjustment reaches the ledger, and the ERP, only after that manager approves it.
2. **The company keeps the licence register.** Whether a sample may be handed to a prescriber
   depends on their licence to practise. The ERP's `Contact` carries no licence, and no national
   register (the DHA, DOH and MOHAP in the Emirates, the SCFHS in Saudi Arabia, the medical
   syndicate in Egypt) gives the CRM an interface it can rely on.
   - The company's compliance officers or administrators keep the register, by hand or by
     importing a file.
   - Each import or change records who made it and why.
   - The check at the hand-over reads the register.

---

## 1. A count with a difference waits for a manager

`POST /v1/samples/counts/:id/commit` now does one of two things:

- If no line needs approval, it commits exactly as before, answering `{status: "committed", adjustments}`.
- If any line needs approval, it creates one `crm.sample_count_adjustment` and moves the count to
  `awaiting_approval`, answering `{status: "awaiting_approval", adjustments: 0, adjustmentId}`.

A waiting count behaves as follows:

- **It is frozen.** No lines or units can be added or changed.
- **It still blocks a second count for the same rep.** A second count's expected figures would not
  include the pending difference, so the difference would be counted twice.
- **The rep's balance is unchanged until approval.** The bag shows what the books say, and the
  difference is visible on the request.

**What needs approval.** The company sets this in `crm.count_approval_policy`, one row per
company. Without a row, every default below applies.

| Setting | Default | Meaning |
|---|---|---|
| `auto_approve_units` | 0 | A difference of up to this many units on a line is applied without approval. A count with no difference always commits. |
| `controlled_always` | true | Any difference on a controlled lot waits, whatever its size. |
| `escalate_after_hours` | 48 | After each such period undecided, the request also reaches the next level up. |

An administrator changes the policy with `PUT /v1/admin/samples/count-approval-policy` and a reason.
The change is attributed like every configuration write.

**What is applied on approval** is exactly the difference the approver saw:

- **A non-controlled lot:** the counted quantity minus the balance snapshotted when the line arrived.
  Using "counted minus the balance now" instead would absorb every hand-over made while the request
  waited, and adjust the bag by a figure nobody approved.
- **A controlled lot:** the units still held and not seen are written off, as before.
- **If an adjustment would drive a balance below zero,** the ledger refuses it and the approval with
  it. The approver then rejects, and the rep recounts.

**A rejection sends the count back.** The request closes `rejected` with a reason (required), the
count returns to `open`, and the rep is told. The rep can then correct a line and commit again,
which raises a new request, or cancel the count. Cancelling a waiting count withdraws its request.

## 2. Who approves — the rule

`crm.count_adjustment_approvers` computes the approvers. The API, the queue and the database's own
check on the decision all read this one function.

1. **Walk up the chain.** Start at the territories the counted rep is assigned to, then go up through
   their parents in the dated sales organisation (ADR-0012). The managers assigned at each level on
   the day are that level's people.
2. **Who is available.** A manager is *available* when their profile is `active`, they are not the
   rep whose bag was counted, and they are not the person who committed the count. **Four eyes: the
   rep can never approve their own count**, even if they manage a territory above their own.
3. **The supervisor level.** The first level with any manager at all is the rep's *supervisor*
   level. The approvers are the available managers at the nearest level that has any:
   - the supervisor level, recorded as `supervisor`, when one of its managers is available;
   - otherwise the next level up, recorded as `escalated`.

   A level with no manager, or only unavailable ones (suspended, departed, or the requester), is
   skipped. **This is how a missing or departed supervisor is passed.**
4. **Waiting adds a level.** Each full `escalate_after_hours` period a request waits undecided adds
   the next available level as well (`escalated`). **This is how an absent supervisor is passed.**
   The CRM has no absence calendar, so absence is read from the clock. The supervisor keeps the
   right to decide.
5. **Administrators last.** When no level has an available manager, or the waiting has passed every
   level, the company's administrators approve (`administrator`). They too exclude the rep and the
   requester.

The decision is refused by name in two cases:

- the rep is the decider: `four_eyes`, 403;
- anyone else outside the computed set: `not_approver`, 403.

The database refuses either case even when the route is bypassed. A request already decided is
`decided`, 409.

**Notifications.** In-app notices go out as follows:

- When a request is raised, each approver gets `sample_count_awaiting_approval`, once per approver.
- The `notify_approvals` job (every 15 minutes) tells anyone who becomes an approver through escalation.
- When the request is decided, the rep gets `sample_count_adjustment_decided`.

Push titles exist in English and Arabic.

**The audit trail.** `crm.sample_count_adjustment` keeps who counted whose bag, who committed the
count, the lines as the approver saw them (decimal strings), why approval was needed, who decided,
at which level (`supervisor`, `escalated`, `administrator`) and with what note or reason. Rows are
frozen once decided and are never deleted, except by the erasure of a tenant the ERP deleted.

## 3. The adjustment reaches the ERP

Until now, count adjustments were never mirrored. They are mirrored now, both the automatic ones and
the approved ones:

- The mirror is a `StockMovement` of type `adjustment` at the rep's ERP custody location.
- Its quantity is **signed**: negative for a count that found less, positive for one that found more.
- It goes through the outbox like every other custody mirror (`erpCountAdjustmentMirror`).
- Only a count's adjustment is mirrored (`count_id` set). A rep with no custody location never held
  the stock in the ERP, so nothing is sent for them.

Because an approved adjustment enters the ledger only at approval, **the ERP never hears of a
difference nobody approved.**

## 4. The prescriber licence register

Four tables hold the register:

- `crm.hcp_licence` holds one row per licence, keyed by issuing authority and number. Each row holds:
  - the prescriber: the ERP `Contact` id and their name in words;
  - the authority, the country (ISO 3166-1), and optionally the emirate or region;
  - the specialty;
  - `valid_from` and `valid_to` (a missing `valid_to` means no end date);
  - a document reference (a register URL or a scan's file name);
  - whether the row was entered by hand or imported.
- A **renewal** amends the same licence with a new `valid_to`.
- A licence withdrawn by the regulator, or recorded by mistake, is **revoked** with a reason and is
  never deleted.
- A licence's authority and number are its identity and cannot be changed. A different number is a
  different licence.
- Every recording, amendment and revocation writes an append-only `crm.hcp_licence_event` with the
  person who made it, the reason, the import (if any), and the row before and after.
- `crm.hcp_licence_import` records each file: its SHA-256, its row count, who imported it and why.

**Import** (`POST /v1/admin/hcp-licences/import`) takes a CSV with the columns `erp_contact_id`,
`hcp_name`, `licence_number`, `issuing_authority` and `country`, and optionally `region`, `specialty`,
`valid_from`, `valid_to` and `document_reference`. It also takes a reason, which is required.

- **All or nothing.** One bad line refuses the whole file. The 422 names every problem by line
  (`line 7: valid_to before valid_from`), so a person can fix the file once.
- **A known licence** (same authority and number) is updated if anything changed, otherwise counted
  `unchanged`.
- **Refused lines:** a licence registered to a different prescriber, or a revoked licence. Both need a
  person.
- **Limits:** at most 5,000 rows.
- `dryRun: true` reports what would happen and writes nothing.
- An import is recorded as one import with a reason, not as one change per row.

## 5. The check at the hand-over

`crm.hcp_licence_policy.required_for` decides which hand-overs need a licence:

| Value | Needs a licence |
|---|---|
| `none` (default) | nothing — a company that keeps no register is not refused |
| `controlled` | a disbursement of a controlled lot |
| `drug_samples` | every drug-sample disbursement |

Promotional material never needs a licence.

A trigger on the ledger refuses a disbursement that needs a licence. The API answers
**409 `licence-invalid`** with `errors.licence` naming the reason:

| Reason | When |
|---|---|
| `prescriber_unnamed` | the hand-over names no doctor |
| `absent` | the doctor has no licence on the register |
| `expired` | the doctor's licence ran out before the hand-over (the detail names the date) |
| `not_yet_valid` | the doctor's licence starts after the hand-over |
| `revoked` | the doctor's licence was revoked, and no other licence is valid |

The check is made on the day of the hand-over (`occurred_at`), not the day it reached the server. So a
hand-over recorded offline before a licence ran out is accepted, and one made after is refused. The
field app treats `licence_invalid` as permanent: the item shows refused rather than retrying for ever.

A rep checks a prescriber before visiting with `GET /v1/hcp-licences?contact=…&on=…`. It answers the
company's policy, the standing on that day, and the doctor's licences.

**Expiry warnings.** The daily `expiry_sweep` job warns before a licence runs out:

- **Which licences:** those that run out within the company's `warn_days` (default 30) and have no
  later licence for the same doctor taking over.
- **Who is told:** the compliance officers, and the reps who own the doctor's institution
  (`hcp_licence_expiring`).
- **How often:** once per licence and end date.

## 6. Screens

The field app, which is also the mobile app (a Capacitor shell), has four new screens:

- `/team/count-approvals`: the requests the caller may decide, each with its lines and the level they
  decide at, plus Approve (an optional note) and Reject (a reason).
- `/admin/count-approval`: the policy, shown to administrators.
- `/hcp-licences/check`: a rep's pre-visit check of a prescriber.
- `/admin/hcp-licences`: the register, for compliance and administrators. It lists, records, amends,
  revokes, imports with a dry run, and shows licences that are expiring.

The rep's counts screen shows a waiting count in its own section, and holdings explain why a new
count is blocked. Every string is in both the English and the Arabic catalog.

## 7. Routes

| Route | |
|---|---|
| `GET /v1/team/samples/count-adjustments` | the requests the caller may decide now, with the level they decide at |
| `GET /v1/samples/count-adjustments` | the caller's own requests, or `?rep=` a supervised rep's; `?status=` |
| `GET /v1/samples/count-adjustments/:id` | one request, its approvers and whether the caller may decide it |
| `GET /v1/samples/counts/:id/adjustments` | a count's requests, newest first |
| `POST /v1/team/samples/count-adjustments/:id/approve` | approve (`note` optional); answers what was written and what the ERP mirror did |
| `POST /v1/team/samples/count-adjustments/:id/reject` | reject with a `reason`; the count returns to `open` |
| `GET\|PUT /v1/admin/samples/count-approval-policy` | the company's thresholds (administrator) |
| `GET /v1/hcp-licences?contact=&on=` | a prescriber's licence standing (any rep) |
| `GET\|POST /v1/admin/hcp-licences` | the register / record one (compliance, administrator) |
| `GET\|PATCH /v1/admin/hcp-licences/:id`, `POST …/:id/revoke` | read, amend, revoke, each with a reason |
| `POST /v1/admin/hcp-licences/import` | a CSV import with a reason (`dryRun` optional) |
| `GET /v1/admin/hcp-licences/expiring?days=` | licences running out with no successor |
| `GET\|PUT /v1/admin/hcp-licences/policy` | which hand-overs need a licence, and how early to warn |

## Verified

- **Contract tests on PostgreSQL 16 as `crm_app` with RLS on:**
  - `sample`: 313, including 13 for count approval and 11 for licences;
  - `api`: 237, plus 4 new route tests;
  - `db`: composite foreign keys 163, with every new reference probed;
  - `scheduler` (45), `notify`, `device`, `client`, `erasure`, and the field app (507).
- **The only failures** are the two SMTP connect tests, which fail in this sandbox before and after
  this change.
- **Every migration applied from an empty database** (`scripts/setup-test-db.sh`). `tsc --build`, the
  field app's typecheck and `scripts/typecheck-tests.sh` are clean.
- **Live**, on PostgreSQL 16, a throwaway database with every migration, run as follows:
  - the real API binary, as `crm_app`, authenticated by an IdP stand-in;
  - the real `OutboxRelay` and `ErpClient`, draining to a stand-in ERP on port 45722 that serves the
    captured schema and records every write;
  - a rep with 20 units of a non-controlled lot, a supervisor managing the region above the rep's
    territory, and a peer.

  The live run showed:
  - A count of 17 committed as `awaiting_approval`. The supervisor's queue held it with level
    `supervisor` and variance `-3.000`. The supervisor had the in-app notice, and nothing was in the
    outbox.
  - The rep's own approval was **403 `four_eyes`**, and the peer's **403 `not_approver`**.
  - The supervisor's approval was 200: `decided_as: supervisor`, one adjustment, the ERP mirror
    enqueued. The count became `committed`, the bag showed 17, and the rep was told.
  - The relay delivered the adjustment, and the stand-in ERP received `POST /v1/stock-movements` with
    `{movement_type: "adjustment", quantity: -3, warehouse_id: "wh_rep_ada", item_id: "item_amox"}`.
    The outbox row became `delivered`.
  - With the licence policy set to `drug_samples`, a hand-over to a doctor whose licence ran out on
    2026-06-30 was **409 `licence-invalid`, `errors: {licence: "expired"}`**, and the detail named the
    date. A hand-over to a doctor with a valid licence was 201.
  - A CSV import renewing the expired licence (`updated: 1`) then let the same hand-over through
    (201). The licence history read `recorded` then `amended`, each with its reason.
- **Not verified live:** the escalation by time and the administrators' turn (contract-tested with
  supervisors missing, suspended or departed and with the clock moved), the expiry warnings
  (contract-tested), the field screens in a browser (unit-tested), and anything against the real ERP.

## Open

- **No absence calendar.** Absence is read from the clock and from the profile's status. A
  supervisor on leave holds a request for one `escalate_after_hours` period before the next level
  sees it.
- **A policy change needs one signature.** It is attributed and audited, but not four-eyed. Raising
  `auto_approve_units` is a way to let differences through unreviewed, so it may deserve two people,
  as the expiry write-off switch has.
- **The reconciliation does not compare adjustments.** ADR-0005's reconciliation compares the CRM's
  custody with the ERP location's issues and returns. A mirrored adjustment that dead-letters is
  alarmed like any other dead letter, but the reconciliation does not account for it.
- **The new notification kinds have no subject check.** `sample_count_awaiting_approval`,
  `sample_count_adjustment_decided` and `hcp_licence_expiring` have no `notification_subject_open`
  branch, so the inbox does not hide a notice whose request was decided or whose licence was renewed
  in the meantime.
- **A pending count is not offline-aware.** The field app shows a waiting count only when it can
  reach the server. A device that commits offline learns of the wait at the next sync.
- **One licence check covers all lots.** The register answers "does this doctor hold a valid licence
  today". It does not say which products or schedules a licence covers, and it is not tied to a
  controlled-substance authority. Where a jurisdiction licenses by schedule, the register needs a
  scope column.
- **Nothing reads a national register.** Licences come from the company. An import from a
  regulator's file is only as current as the file, and the expiry warning is the only reminder.
- **Licences are not reported to the ERP.** The ERP's `Contact` still carries no licence, so a hand-over
  recorded in the ERP directly is not checked.
