# ADR-0004: A claim the ERP refused can be closed, and a claim names the healthcare professional it was for

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-16) |
| **Date** | 2026-12-16 |
| **Closes** | ADR-0003's first open end ("abandoning it is an operator decision with no CRM-side route") |
| **Related** | ADR-0001 item 11, ADR-0003; migrations 0006 (claims), 0044/0047 (lifecycle and frozen substance), 0061 (audited configuration), 0066 (reference register), 0068/0069 (abandoned ERP writes) |
| **Migrations** | `db/migrations/0079_who_the_spend_was_for.sql`, `db/migrations/0080_a_claim_the_erp_refused_can_be_closed.sql` |
| **Verified** | Contract tests against PostgreSQL 16 (lifecycle, withdrawal, beneficiary, composite foreign keys, the API routes); field-app unit tests; screenshots at 390px in English and Arabic. **Not** run against a live ERP. |

## Context

Four things were missing from expense claims, and the field app had no expense screens at all.

1. **A claim the ERP refused had no way out.** ADR-0003 made a person in the ERP approve each
   claim. When that person declines a step, the claim stays `posted` for ever: its dead ERP write
   sits in both failed-writes lists, `crm.notification_subject_open` keeps the warning about it
   alive (so retention never prunes it), and the rep cannot file a corrected claim without the old
   one still reading as money they are owed. The only route was *ask again*, which is wrong when
   the person in the ERP was right — the wrong amount, a personal dinner, a duplicate.
2. **A claim said nothing about whom the money was spent on.** Transparency rules (the EFPIA
   disclosure code, the US Sunshine Act and national equivalents) report transfers of value per
   healthcare professional. The CRM recorded amount, category and day, and a compliance officer
   asked "what did we spend on Dr X this year" had to read descriptions by hand.
3. **An administrator setting up the category → ERP account map started from an empty page.**
   The owner decided the default: one ERP account per category, from five accounts the ERP's
   starter chart is gaining.
4. **A rep could not file, photograph, submit or follow a claim from the phone**, and a manager
   could not approve, post, reimburse or close one there.

## Decision

### 1. A seventh state, `withdrawn` (0080)

`posted → withdrawn` is the only new edge. It means *the CRM has decided this claim will not be
paid, after the ERP refused it*. Terminal, like `rejected` and `reimbursed`.

- **Why not `rejected`.** `rejected` means a CRM manager declined a *submitted* claim; 0006's
  CHECKs say it carries no approval and no ERP record. A withdrawn claim *was* approved by a
  manager and *was* handed to the ERP. Reusing `rejected` would make the record say a manager
  declined something two people in fact approved.
- **Only after a refusal, and the database says so.** `expense_claim_check_withdrawal` refuses the
  transition unless the claim's ERP chain has *stopped*: `erp_approved_at` is null, nothing for the
  claim is `pending` or `in_flight` in `crm.outbox`, and at least one row is `dead`. That is exactly
  what `erpApprovalStatus` reports as `refused_in_erp`. Withdrawing a claim that is still waiting
  would race the person in front of the live proposal; withdrawing one the ERP approved would
  leave an approved ERP record behind a claim the CRM says will never be paid. The store checks
  first so the 409 can say what the claim is actually waiting for.
- **Who.** The same gate as approve, post and reimburse: the caller supervises the claimant and is
  not them (`expense_claim_withdraw_four_eyes` in the database, `requireExpenseApprover` on the
  route). A reason of 10–1000 characters is required — it is the record of why a claim two people
  approved will not be paid, and the rep reads it.
- **The audit trail** is three things, all of which stay:
  - `withdrawn_at`, `withdrawn_by`, `withdrawal_reason` on the claim, write-once (0044's sealed
    columns), `withdrawn_by` a composite foreign key to the tenant's own `rep_profile`;
  - the claim's `dead` ERP writes become `abandoned` in the same transaction, with a reason naming
    the withdrawal and quoting why. `abandoned` means "nobody will ever send this" (0068/0069),
    which is now true, and it takes them out of the retry path: a stale retry cannot file a step
    for a claim the CRM has closed (`reviveDeadLetter` answers `false`). Delivered rows are history and are
    left as they are;
  - the response says how many writes were abandoned and **which state the ERP `Expense` was left
    in** (`erpRecordLeftIn`: `none` if the create was declined, `draft` if the submit was,
    `submitted` if the approve was).
- **The warning goes away by itself.** `crm.notification_subject_open` treats an expense claim as
  open only while it is `approved`, or `posted` without `erp_approved_at`; a withdrawn claim is
  neither, and its outbox rows are no longer `dead`. So the notification becomes prunable with no
  change to that function.

### 2. A correction is a new claim (0080)

A rep corrects a withdrawn **or** rejected claim of their own by filing a new claim with
`correctsClaimId`. Not by re-opening the old one: 0044 and 0047 hold that a decision once recorded
is not rewritten and that a claim's substance is frozen once it leaves draft, and re-opening would
let the amount change under approvals given against the old amount. The correction carries its
own approvals, its own receipt and its own ERP record (the ERP id is deterministic per claim, so it
cannot collide with the refused one).

- `corrects_claim_id` is a composite foreign key to the tenant's own claim and **unique**: one
  correction per claim, so the chain cannot fork.
- `expense_claim_check_correction` refuses a correction of another rep's claim, or of a claim that
  is not `withdrawn` or `rejected` (one that may still be paid).
- `GET /v1/expenses/:id` answers `correctedBy`, so the old claim links forward as the new one
  links back. The field app offers "Correct it" once, and not after a correction exists.

### 3. A claim names whom it was for (0079)

Three nullable columns, with the names and meanings a visit (0012) and a sample disbursement (0017)
already use:

| column | meaning | rule |
|---|---|---|
| `erp_account_id` | the account the spend related to | in the rep's territory **on `incurred_on`**, as a visit is on the day it happened |
| `erp_contact_id` | the healthcare professional it benefited | requires an account (the HCP is reached through the institution the rep covers) |
| `hcp_name` | who that is, in words, as recorded | required exactly when the contact is named; 1–200 characters, already trimmed |

All three are nullable because a taxi, a hotel for a cycle meeting or a stationery order benefits
no professional, and a forced name would put spend that was never a transfer of value on a
disclosure. All three are in 0047's frozen substance: re-pointing a decided claim would move a
transfer of value from one doctor's disclosure to another's.

The territory check is a trigger, `expense_claim_vet_account`. **The name is deliberate:**
PostgreSQL fires same-event triggers in name order, and it must sort *after*
`expense_claim_freeze_substance`, so an edit to a decided claim's account is reported as an edit to
frozen substance rather than as a territory refusal.

`GET /v1/reports/hcp-spend?from=&to=` (role `compliance`, at most 400 days) answers, per
professional and currency, the total, the reimbursed part, the claim count, every name the reps
spelled them as, and the accounts involved — counting only spend the company agreed to bear
(`approved`, `posted`, `reimbursed`). It ends with the spend in the period that names **nobody**,
so a report cannot read as complete when reps have not been recording whom spend was for.

### 4. The default category → ERP account mapping (proposals only)

The owner's decision: one ERP account per category, from the five accounts the ERP's starter chart
is gaining. The CRM's standard categories map to the closest; everything else to 6250.

| CRM category | ERP account | name |
|---|---|---|
| `travel` | 6210 | Travel and accommodation |
| `accommodation` | 6210 | Travel and accommodation |
| `mileage` | 6210 | Travel and accommodation |
| `hcp_meal` | 6220 | Meals and hospitality with healthcare professionals |
| `hospitality` | 6220 | Meals and hospitality with healthcare professionals |
| `congress` | 6230 | Congresses and events |
| `event` | 6230 | Congresses and events |
| `promotional_material` | 6240 | Promotional materials |
| `other` | 6250 | Other sales and marketing expenses |
| any other category a tenant uses | 6250 | Other sales and marketing expenses |

**Nothing posts from this table.** 0006's rule stands: a claim posts to the code snapshotted from
`crm.expense_account_map` at submit, and an unmapped category refuses to submit.
`GET /v1/admin/expense-accounts` returns `suggestions` for every category with **no mapping row** —
categories reps have already claimed in first (`because: "claimed"`), then the standard ones.
Accepting one on the admin screen opens the ordinary form prefilled with the code and a default
reason the administrator can edit, and saves through `PUT /v1/admin/expense-accounts/:category`:
the audited path of 0061, the same row a typed code writes, editable and deactivatable afterwards.
A category whose row exists — even deactivated — is not proposed again, because deactivation was a
decision with a reason in the log. A tenant whose chart differs types its own code.

`GET /v1/expense-categories` gives every rep the mapped category *names* (never the accounts), so
the form offers what Finance has mapped rather than letting a rep discover an unmapped category at
submit.

### 5. The field app's expenses area

Six routes under `/expenses`, offline-first through the existing outbox:

| route | who | what |
|---|---|---|
| `/expenses` | every rep | own claims, unsent ones first and marked as on this phone |
| `/expenses/new` (`?corrects=`) | every rep | category, amount, currency, date, description, account, HCP |
| `/expenses/:id` | owner, supervisors | the claim, its receipt chain, submit, the ERP's progress in sentences, manager actions, close, correct |
| `/expenses/team` | managers | filtered by what to do: approve, send to Finance, follow with Finance, all |
| `/expenses/accounts` | `administrator` | the map, unmapped categories with draft counts, the proposals above |
| `/expenses/hcp-spend` | `compliance` | the report above, with the unattributed spend |

- **Writes a rep makes away from a desk are queued**: three outbox kinds, `expense`,
  `expense_receipt` and `expense_submit`, with dependencies so a receipt waits for its claim and a
  submission waits for the claim and every queued receipt — a manager never opens a claim whose
  photo is still on the rep's phone. The claim id is minted on the device, so a replay is the same
  claim (`ClaimIdReusedError` if the id was used for different content).
- **A submit replay is recognised, not refused.** The submit route answers 409 to a second submit;
  if the first landed and its answer was lost, the transport reads the claim back and treats any
  state past `draft` as delivered, so the queue does not hold a refused row for something that
  happened.
- **The receipt photo** comes from `<input type="file" accept="image/*" capture="environment">`,
  re-encoded on a canvas to a JPEG under the 512 KiB attachment cap (which also strips EXIF,
  including the location). A first receipt may be added in `draft` or `submitted`, a replacement
  (with a reason) only in `draft`, as the server enforces.
- **Decisions made at a desk are not queued**: approve, reject, post, reimburse, retry and close
  need the network and say so, for `decideProposal`'s reason — a decision about somebody else's
  money landing hours later is one its author may no longer stand behind.
- **The ERP's state is said plainly**: waiting for which step; approved on which day; refused, with
  the reason, and — when the ERP's segregation of duties refused it — that *a different person* in
  the ERP must approve it; or closed, with who and why. No outbox rows are shown.
- Every string is in English and Modern Standard Arabic; layout uses logical properties only and
  every control is at least 44px.

## Routes added

| route | what |
|---|---|
| `GET /v1/expenses/:id` | one claim, with `correctedBy` |
| `POST /v1/expenses` | now accepts `id`, `erpAccountId`, `erpContactId`, `hcpName`, `correctsClaimId` |
| `POST /v1/expenses/:id/withdraw` | `{ reason }`; close a claim the ERP refused |
| `GET /v1/team/expenses` | the claims of reps the caller supervises; `?state=` repeats |
| `GET /v1/expense-categories` | mapped category names, for every rep |
| `GET /v1/reports/hcp-spend` | spend per HCP per currency for a period (`compliance`) |
| `GET /v1/admin/expense-accounts` | now also answers `suggestions` |

## Upgrade

Apply 0079 and 0080. Both are additive: new nullable columns, a new state, restated CHECKs and
triggers. No existing row changes. Claims refused in the ERP before the upgrade can be closed from
the claim's screen (or the route) once applied.

## Open

- **The ERP record a withdrawal leaves behind is not tidied by the CRM.** It stays in `draft` or
  `submitted`; the route names which. Filing the ERP's `reject` would be one more proposal a person
  must approve against a record a person just declined to move. A finance user rejects or deletes
  it in the ERP.
- ~~**No notification on withdrawal.** The rep sees the state and the reason on the claim; there is
  no `expense_withdrawn` notification kind yet, so a rep who is not looking does not hear about it.~~
  Closed by ADR-0016 §2.
- **The abandon reason is the only place on an ERP write that says the claim was withdrawn.** A
  write that was revived and died again keeps its attempt history, which is correct, and gains one
  `abandoned_reason` quoting the withdrawal; the failed-writes lists read that sentence.
- ~~**There is no contact mirror** (0066's open question), so `erp_contact_id` is checked only by
  shape and by its account's territory. The report groups by contact id and shows every spelling of
  the name, which makes a mistyped id visible but does not prevent it.~~ Closed by ADR-0016 §3
  (`crm.contact_snapshot`, 0151).
- **The HCP report is per currency**, not converted: the CRM holds no exchange rates, and a
  disclosure is filed in the currency the regime asks for. Converting belongs to the ERP's rates.
- **Categories are free text**, so a tenant using its own vocabulary gets 6250 proposed for each new
  category until an administrator types the right code.
- Not exercised against a live ERP: the withdrawal's effect on the ERP side was reasoned from the
  outbox and ADR-0003's measured behaviour, and the field app was checked with screenshots against a
  local build rather than against a deployed API.
