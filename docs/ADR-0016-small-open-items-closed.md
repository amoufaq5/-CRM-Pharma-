# ADR-0016: Small open items, closed or answered

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-21) |
| **Date** | 2026-12-21 |
| **Closes** | open items of ADR-0002, ADR-0003, ADR-0004, ADR-0005, ADR-0007, ADR-0008, ADR-0009, ADR-0010 and ADR-0011 (the table below) |
| **Related** | CrossEngin ADR-0501/0502 (agents and their requests), ADR-0522 (stock movements: lot, expiry, serials, a witnessed `destruction`), ADR-0524–0526 (the CRM's line in the shared subscription) |
| **Migrations** | `0150_a_closed_claim_and_a_stuck_trial_are_told.sql`, `0151_a_contact_the_crm_can_name.sql`, `0152_a_serial_differing_only_in_case.sql`, `0153_an_unwitnessed_write_off_is_named.sql` |
| **Verified** | unit and contract tests on PostgreSQL 16 (`crm_app`, RLS on); the API binary run live against that database for the sign-in items; every test file typechecks |

Each earlier ADR ends with an *Open* list. Most items are small and were left because the
increment that found them was about something else. This ADR takes each one, re-reads it against
the code as it is now (several were already closed by a later ADR and never marked), and either
closes it or says exactly why it stays open. Each closed item is struck through in its own ADR.

## The items

| From | Item | Result |
|---|---|---|
| ADR-0003 | A step a person rejects leaves the claim `posted` with no CRM state, and no route abandons it | **Already closed by ADR-0004**: the derived stage `refused_in_erp` and `POST /v1/expenses/:id/withdraw`. Struck through, pointing there. |
| ADR-0003 | An `Expense` moved by hand in the ERP between steps dead-letters with a confusing `invalid_transition` | **Closed, §1.** |
| ADR-0003 | The CRM never files the ERP's `reject` | **Left** — a decision, not a gap: ADR-0004 records why (a person would have to approve a rejection of a record a person just declined to move). |
| ADR-0003 | The live gate runs the ERP as the cluster superuser | **Already closed by ADR-0008 §3.** Struck through. |
| ADR-0004 | No `expense_withdrawn` notification | **Closed, §2.** |
| ADR-0004 | No contact mirror; `erp_contact_id` is checked by shape and territory only | **Closed, §3.** |
| ADR-0007 | The outbox's reauthenticate path does not try a refresh first | **Closed, §4.** |
| ADR-0007 | No per-address rate limit on the reset email | **Closed, §5.** |
| ADR-0007 | No admin list of a rep's sessions; revocation all-or-nothing | **Closed, §6.** |
| ADR-0007 | Sign-in activity shows only the latest events | **Closed, §7.** |
| ADR-0008 | The agent key file is read at boot; a rotation needs a scheduler restart | **Closed, §8.** |
| ADR-0005 | A manager's approval for a count's adjustment of a non-controlled lot | **Left, §9.** Closed since by ADR-0018. |
| ADR-0005 | Nothing compares a custody route's response with the client schema that reads it | **Closed, §10.** |
| ADR-0005 | ERP follow-ups F1, F2, F3 | **Already closed by ADR-0009** (which closes F1–F5). Struck through. |
| ADR-0005 | A prescriber licence register | **Left, §11.** Closed since by ADR-0018. |
| ADR-0009 | Serial formats: case and whitespace | **Closed, §12.** |
| ADR-0009 | Expiry write-offs are not mirrored; the ERP had no type | **Answered, §13**: still not mirrored, now named in the reconciliation. |
| ADR-0010 | A trial step that keeps failing escalates nothing | **Closed, §14.** |
| ADR-0010 | The scheduler needs the webhook secret although it never verifies one | **Closed, §15.** |
| ADR-0011 | ADR-0010 cites the ERP's old ADR numbers (0530–0532) | **Already closed by commit `bb79afb`**, which moved ADR-0010 and the billing sources to 0524–0526. Migration 0120 keeps the old numbers on purpose: an applied migration's text is checksummed. Struck through. |
| ADR-0002 | The service-token gate's drivers assume a role that can write `LeaveRequest` | **Partly closed, §16**: the drivers now carry `hr_manager` by default; ~~the gate itself was not re-run~~ re-run in ADR-0021 §9. |

---

## 1. An expense moved by hand in the ERP is named, not dead-lettered as a puzzle

When a person approves, rejects or finishes an `Expense` in the ERP by hand, the CRM's next proposal
for that record is refused or fails with `invalid_transition`, and the row dead-lettered with a
generic hint to check the record. The CRM now reads the record before it accepts that answer
(`packages/relay/src/transition-reach.ts`, from `resolveAgentApproval`):

- **The record already stands where the transition would have put it, or past it** (approved by
  hand when the CRM asked to submit, or reimbursed when it asked to approve): the step happened, so
  the row is settled `read_back` and the claim moves on. `ERP_LIFECYCLES` holds the `Expense` path
  (`draft → submitted → approved → reimbursed`), checked against the pinned ERP schema in
  `packages/acl/schema/baseline.json` by a test.
- **The record is somewhere the transition cannot reach** (rejected by hand): the row is
  dead-lettered with a sentence naming the state and saying retrying will not help, and a marker
  `[erp-state:<state>]` the expense package reads back. The claim's ERP stage shows
  `movedInErpTo`; the rep is warned and the supervisors get an urgent notice naming the withdraw
  route. Withdrawing such a claim reports `erpRecordLeftIn: "moved"` with the state.
- **The record cannot be read**: the old answer, unchanged.

## 2. A withdrawn claim tells its rep

`expense_withdrawn` (0150) is raised to the claimant in the withdrawal's own transaction, with the
reason, who withdrew it, which step had been refused and where the ERP record was left. Deduplicated
per claim, so a replayed withdrawal tells nobody twice.

## 3. A contact the CRM can name

`crm.contact_snapshot` (0151) mirrors the ERP's `Contact` — its id, its account, its title and
whether it is the account's primary contact, never the name, email or phone, which the ERP classifies
`pii` and the CRM does not need. The sync's `CONTACT_PROJECTION` fills it like the other snapshots.
A trigger on `crm.expense_claim`, `expense_claim_vet_contact`, refuses a named contact that the
mirror does not hold, or that belongs to another account, once the mirror has synced at least once
(before that it cannot tell a typo from a contact it has not read yet, and refuses nothing). The
refusal maps to the existing `InvalidBeneficiaryError`. The reference register now says the four
`erp_contact_id` columns are verifiable against the mirror, so the orphan check covers them; the
table is erased with the tenant.

## 4. A refused token is refreshed before the rep is signed out

`drain()` in the field app, on `report.reauthenticate`, now asks the session keeper for a forced
refresh (registered at boot, so the sync module does not import the sign-in screens). A new token
sends the queue again, once; no network keeps the session and the queue and says so; a refresh the
server refused leaves the keeper's own sign-out; and nothing renewable (an external provider's
session) signs the rep in again as before. The rule is `afterReauthenticate`, which refuses to
refresh twice in a row so a server refusing every token cannot loop.

## 5. A reset email is limited per address

`requestReset` counts `reset_requested` events for the account on the database clock: a fourth within
an hour, or a second within 60 seconds, is recorded as `refused` / `reset_rate_limited` and sends
nothing. The route answers exactly as it does for an unknown address, so the limit does not tell a
caller whether the address exists.

## 6. One session at a time

`GET /v1/admin/sign-in/reps/:id/sessions` lists a rep's live sessions (method, device, when signed
in, last used, expiry, whether it is the caller's own) and never a token.
`POST /v1/admin/sign-in/reps/:id/sessions/:sessionId/revoke` ends exactly one (`admin_revoked`), is
404 for a session that is not this rep's or not live — the administrator's own included — and is
recorded as `signed_out` / `admin_revoked_one`. The administration screen gains a Sessions panel
with a sign-out per session.

## 7. Sign-in activity is filtered and exported

`GET /v1/admin/sign-in/events` takes `outcome` (repeatable or comma-separated), `method`, `from`,
`to` (an exclusive bound) and `format=csv`; an unknown value is 422. The CSV (RFC 4180, CRLF,
formula-leading cells quoted with `'`) holds up to 10,000 events and is sent as an attachment. The
screen has the filter and a download button; a "to" date includes the whole of that day.

## 8. The agent key file is re-read without a restart

The scheduler re-reads `ERP_AGENT_KEYS_FILE` when its size or modification time changes (polled, so
a mounted secret replaced by a symlink swap is seen) and on `SIGHUP`. `reloadAgentKeys` keeps the
keys in use and logs why when the new file does not parse, holds no key, or drops the key of the
agent `crm.erp_service_principal` pins for a tenant or the agent a rotation has staged next — read
fresh, not from the cached pin. A changed secret for the same agent (the ERP's regenerate) is taken.
On success the ring is swapped whole and the client forgets what it learned about each changed
tenant's agent. Keys given inline in `ERP_AGENT_KEYS` cannot be re-read by a running process; the
reload says so. Nothing logs a key.

## 9. Left: a manager's approval for a count's adjustment

*Closed by ADR-0018: a count whose difference is larger than the company allows waits for the rep's supervisor, and the adjustment reaches the ledger and the ERP only once someone other than the rep approves it.*

`crm.commit_sample_count` writes a non-controlled lot's difference as an adjustment in the commit.
Routing it through a manager means a count that commits without moving stock, a pending-adjustment
state with its own four-eyes route, an offline client that can hold a count in that state, and a
decision about what the rep's balance shows meanwhile. ADR-0005 chose the opposite on purpose (a
count that moves nothing leaves the books wrong until somebody acts), so changing it is a product
decision, not a small item.

## 10. The custody routes answer in the client's shapes

`packages/api` now depends on `@crm/client` for tests only, and a contract test reads every custody
list the field app reads — holdings, expiring, ledger, recallable and incoming transfers, transfer
peers, warehouses, obligations and their history, and the disposal policy — and parses each with the
schema the screen uses. Each list is asserted non-empty first, because an empty array parses against
any row schema.

## 11. Left: a prescriber licence register

*Closed by ADR-0018: the company keeps the register (by hand or by CSV import, each with a reason), and a hand-over that needs a licence is refused by name when the prescriber holds no valid one.*

Whether a controlled sample may be handed to a prescriber depends on a licence the CRM has no source
for: the ERP's `Contact` carries none, and a national register is per country. Building a register
means choosing that source and who keeps it current, which is a product decision.

## 12. Serials: whitespace removed, case kept, case-only differences named

A GS1 serial (AI 21) is case-sensitive, so the CRM does **not** uppercase: `a-1001` and `A-1001` may
be two units. What a person types is NFC-normalised and stripped of whitespace and zero-width
characters at the ends; whitespace inside a serial is refused by name rather than removed (a unit's
serial has none, 0083). Two serials in one movement that differ only in case are refused, and a
serial that matches a unit only when case is ignored is named in the refusal ("the lot has A-1001,
which differs only in case"). 0152 refuses registering a unit whose serial differs from one already
on its lot only in case; units registered before stay as they are. Serials that came from the ERP
are never rewritten, because the mirror must send back the text the ERP stored.

## 13. An expiry write-off is named, not mirrored

The ERP's `destruction` (its ADR-0522) is the type for stock destroyed in a rep's custody, and the
CRM mirrors a witnessed destruction to it. It requires a witness — a different, active employee — and
an expiry write-off has none, so mirroring one as a destruction would invent a witness on the ERP's
record. It stays unmirrored, now with the reason `unwitnessed_write_off` (0153), and the
reconciliation says why the ERP still counts that stock and that a witnessed destruction or a return
takes it off. The ERP-side follow-up (a write-off type for custody) stands in ADR-0009.

## 14. A trial step that keeps failing is escalated

After the fifth failed attempt the company's administrators get an urgent `billing_trial_stuck`
notice (0150) naming the count and the last error, and again every 24 further failures (roughly
daily at the hourly backoff ceiling) while it stays stuck. A missing Stripe key is not a failure
(the step is not counted and the boot line already warns) and so is not escalated per company.

## 15. The scheduler does not need the webhook secret

`billingConfigFromEnv(env, { verifiesWebhooks: false })` does not require `CRM_STRIPE_WEBHOOK_SECRET`
and the scheduler passes it; a secret that is set is still checked for shape. The API, which serves
the webhook route, still refuses to start without it, and a service built without it refuses to
ingest.

## 16. The service-token gate's role

The gate's writes are `LeaveRequest`'s create, update and four transitions, and the pinned ERP
manifest grants every one of them to `hr_manager` and to no role but that and `erp_admin`. The
script now defaults `LIVE_ERP_ROLE` to `hr_manager` (still overridable, and still refusing
`erp_admin` and `platform_admin`). The gate was not re-run: it needs a CrossEngin build running with
`--jwks-url`, an arrangement the shipped ERP refuses beside `--credential-login`, and building one
was outside this change's resources. Re-running it stays open in ADR-0002.

## Verified

- Contract tests on PostgreSQL 16 as `crm_app` with RLS on, for every package touched: relay,
  expense, sync, signin, api (including the new custody-schema and sign-in tests), billing, sample,
  credential, notify, db, erasure, scheduler, client and the field app. The only failures are the two
  SMTP "connect that never completes" tests, which fail in this sandbox before and after.
- Every migration applied from an empty database (`scripts/setup-test-db.sh`, 96 application
  migrations), and `tsc --build`, the field app's typecheck and `scripts/typecheck-tests.sh` clean.
- Live, the API binary against that database: a rep signed in twice, the sessions listed, one
  revoked (that token then 401, the other still valid, a second revoke 404), the activity filtered
  by outcome and method (an unknown outcome 422), and the CSV downloaded with its headers.
- Not verified live: the reset-email limit (no SMTP relay here; contract-tested), the scheduler's key
  reload (unit-tested), and anything against a real ERP.

## Open

- ~~A manager's approval for a count's adjustment (§9) and a prescriber licence register (§11).~~ Closed by ADR-0018.
- ~~The service-token gate has not been re-run (§16).~~ Closed by ADR-0021 §9: re-run and passing, once
  what it found was fixed.
- A mirror only validates once it has synced; a tenant whose `Contact` sync never succeeds keeps the
  shape-only check, and the snapshot's freshness says so. **Answered by ADR-0017**: still so, by
  design, and now every doctor screen and every refusal says how fresh the mirror is.
- ~~An expiry write-off of promotional material by the expiry sweep is not passed through the mirror
  at all, so it is not named in the reconciliation either.~~ Closed by ADR-0019 §4: it reaches the ERP
  as a negative `adjustment` and the reconciliation compares it.
