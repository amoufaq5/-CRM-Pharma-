# ADR-0028: Nobody for a kind, expense claims that read the absence calendar, an administrator told when every marketing decider is away, and a person's own time zone

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-25) |
| **Date** | 2026-12-25 |
| **Closes** | ADR-0025's open items *"nobody for this kind" cannot be said*, *expense claims are not routed by the calendar*, *no administrator notice when every marketing decider is away*, *a person told once is not told again*, *a delegate's standing is checked by the route, not the row*, *the company has one time zone*, and the absences-screen half of *the new screens were not driven in a browser* |
| **Related** | ADR-0004 (withdrawing a refused claim), ADR-0015 (marketing requests), ADR-0023 (the absence calendar), ADR-0025 (absences by the hour, a delegate per kind); 0033 (attachments), 0044 (the expense claim lifecycle), 0080 (sealed claim columns), 0250 |
| **Migrations** | `0280_absences_follow_ups.sql` |
| **Verified** | contract tests on PostgreSQL 16 as `crm_app` with RLS on; a new browser harness (`pnpm client:verify:absences`) driving the real API and scheduler binaries in Chromium against a fresh database, authenticated by an identity-provider stand-in (below) |

ADR-0025 routed stock counts, marketing requests and four-eyes proposals through the absence
calendar and left seven gaps. This ADR closes them.

## 1. "Nobody for this kind" can be said

**What was missing.** An absence names a default delegate and may name one per kind. A kind left
empty took the default, so there was no way to say "the person I named takes my stock counts, but
nobody takes my four-eyes proposals".

**Decision.** `crm.rep_absence.no_delegate_kinds` lists the kinds the absence hands to nobody. For a
kind in that list `crm.absence_delegate` answers `NULL`, exactly as for an absence that names no
delegate at all: a stock count goes up a level, a marketing step or an expense claim waits for
another supervisor or approver, a four-eyes proposal for another holder. The API takes it as
`noDelegateFor: ["stock_count" | "marketing" | "four_eyes" | "expense"]`.

**Rule.** A kind is either given a delegate or left with nobody, never both. Omitting a per-kind
delegate still means "the default takes it". The route refuses both at once (422), and the row's
trigger refuses it again (`rep-absence-kind-named-and-nobody`), with a CHECK that the list names only
known kinds (`crm.approval_kinds()`). The list is stored sorted and without repeats.

In the form each per-kind select gains "Nobody — leave this kind with nobody standing in" beside
"The person named above", with a sentence saying the two differ. The listing says
"Nobody stands in for …".

## 2. Expense claims read the calendar

**What was missing.** A submitted claim waited for any supervisor of the claimant, away or not, and
nobody was told it was waiting. There was no queue: a manager looked at "My team's claims".

**Decision.** `expense` is a fourth approval kind with its own delegate
(`delegate_expense_rep_profile_id`), and `crm.expense_claim_deciders(claim, at)` answers who may
decide a submitted claim now, by the rule the other kinds already use:

- every active supervisor of the claimant on the day, never the claimant;
- one who is away does not decide while somebody else can;
- the delegate an away supervisor named for expense claims (else their default delegate, unless
  expense is in their "nobody" list) decides in their place, as `delegate`;
- when every supervisor is away with nobody standing in, they all stay deciders, marked `away`.

`POST /v1/expenses/:id/{approve,reject}` asks that function. An away supervisor who could decide is
403 with when they are back (`you are recorded as away until 2026-12-26 04:00 (Asia/Dubai), and
someone else can decide …`); somebody who is neither a supervisor nor a decider still gets the
byte-identical 404 the route always gave. A delegate's decision writes `approved_for` /
`rejected_for`, naming the absent supervisor. Both columns are sealed (write-once, 0080's list).

The minimum queue and notice that needed:

- **A queue.** `GET /v1/team/expenses/queue` lists the submitted claims the caller can decide now,
  with `queue_standing`, `queue_on_behalf_of(_name)` and `queue_away`. It asks the same function the
  approve route enforces, so the queue and the refusal cannot disagree. The team screen shows it
  first, under "Waiting for your decision", with "You decide it for Maya Manager, who is away".
- **A notice.** `expense_claim_awaiting_decision`, raised to each decider at submit, by the absence
  routes when an absence starts or ends, and on every scheduler pass (`notify_approvals`, in the
  stock counts' transaction). The scheduler's line gains `expensesPending=` / `expenseApprovers=`
  and `EXPENSES-ALL-AWAY=`.
- **The evidence.** A delegate could not read the receipt of the claim they were asked to decide:
  attachment reading was supervision alone. `crm.attachment_readable_by` and
  `crm.attachments_for_subject` now also admit, for an expense receipt only, whoever can decide that
  claim now or decided it (`crm.expense_receipt_decider`). `GET /v1/expenses/:id` follows the same
  rule.

**Rule.** A delegate decides in place of an absent supervisor, never in place of the claimant, and
only while the absence names them. The row's trigger (`crm.expense_claim_decided_for_guard`) holds
that: the person in `approved_for` / `rejected_for` is away at that moment, names the decider as
their expense delegate (`expense-claim-delegate`), and could have decided the claim themself
(`expense-claim-delegate-standing`). A claim is never filed already decided on somebody's behalf.

## 3. An administrator hears when every marketing decider is away

**What was missing.** With every decider of a marketing step away, each of them was told and the
scheduler counted it (`MARKETING-ALL-AWAY=`), but nobody who could fix it was.

**Decision.** `crm.marketing_all_away_episode` records each spell of a step with every decider away.
A sweep that finds a pending step all away opens an episode (one open per request and step,
`uq_marketing_all_away_episode_open`) and tells every administrator but the requester
(`marketing_deciders_all_away`, severity `warning`). A sweep that finds somebody present again, or
the step decided, closes it.

**Rule.** Once per episode. The notice's dedup key names the episode, so the same spell is told once
however many sweeps see it, and a later spell about the same step is told again. The notice says
when the first decider is back and what moves it sooner (another marketing approver, a delegate, a
cancelled absence; for the manager step, the requester's manager acting). The scheduler line gains
`MARKETING-ADMINS-TOLD=`.

## 4. Who is told again

**What was missing.** A holder already told about a proposal as a holder, who was later named as an
absent holder's four-eyes delegate, kept the first notice and was not told they now decide it in
somebody's name.

**Rule.** A person is told again when they are named to decide in somebody's place, once per absent
person they stand in for. They are not told again when their standing moves back to their own or to
`away`: those are not new obligations. The dedup key of a delegate's notice names whom it is for
(`…:awaiting:for:<absent holder>`); a holder's notice keeps its key. The same rule applies to the
three kinds that notify: four-eyes proposals, marketing steps (`…:<step>:for:<absent>`) and expense
claims (`expense_claim:<id>:for:<absent>`).

## 5. A delegate's standing is checked by the row

**What was missing.** 0250's marketing trigger checked that the person named in `*_for` was away and
named the decider as their marketing delegate. It did not check that the absent person could have
decided that step; only the route did.

**Decision.** `crm.marketing_step_standing(requester, step, manager_by, manager_for, rep, at)` is that
question asked of one person: for the manager step, an active supervisor of the requester; for the
marketing step, an active marketing approver who is not the requester and did not sign (or have
signed for them) the manager step. The trigger asks it of the row as it stood before the update
(`marketing-request-delegate-standing`). Expense claims get the same check from the start (§2).
Four-eyes proposals already checked the grant in `crm.decide_config_proposal`.

## 6. A person's own time zone

**What was missing.** A company spanning zones read every part-day absence in the company's.

**Decision.** `crm.rep_calendar` holds one IANA zone per person who keeps one, with who set it.
`crm.rep_time_zone(rep)` is that zone, else the company's. A part-day absence's times are read in it
and the zone is stamped on the absence, as before; an absence already recorded keeps its zone when
either zone changes. `GET|PUT /v1/absences/time-zone` reads and sets it (`timeZone: null` goes back to
the company's); `/v1/absences/people` carries each recordable person's zone, so the form's times
note names the subject's. Every refusal of an away approver now reads the end of the absence in the
zone it was recorded in (`crm.absence_until`): marketing, four-eyes and expense claims alike.

**Rule.** The absence rule decides who sets it: the person, a manager over them on the day, or an
administrator. The route asks, and the row's trigger asks again (`rep-calendar-not-allowed`). An
unknown zone is refused (`rep-calendar-zone`). Unlike the company calendar, a person's zone needs no
reason and no configuration attribution: it changes how their next absence is read, nothing more,
and `set_by` records who set it.

## 7. The absence screens are driven in a browser

`scripts/verify-absences-live.sh` (`pnpm client:verify:absences`) builds the app, the API and the
scheduler, makes a fresh database, and drives four people in Chromium (§Verified). It is separate
from `pnpm client:verify` because that harness stops early on this tree for reasons ADR-0025
recorded, and would never reach these screens.

## English and Arabic

Every new screen string is in both catalogs: the expense delegate field, "Nobody" and its note, the
"nobody stands in for …" line, the subject's own or company zone, the personal zone setting and its
two confirmations, and the decision queue (heading, empty, delegate and away lines, note). The two
new notices (`expense_claim_awaiting_decision`, `marketing_deciders_all_away`) are written in English
and Arabic in the reader's language (ADR-0027), with push titles in both. The i18n parity tests and
the notice-text tests (every fact in the English appears in the Arabic) pass.

## Upgrade

Apply 0280. Existing absences get an empty "nobody" list and no expense delegate, so nothing changes
for them. Existing claims have no `approved_for` / `rejected_for`. A claim submitted before 0280 is
announced to its deciders by the next scheduler pass. Nobody keeps an own time zone until one is set.
`crm.attachment_readable_by` and `crm.attachments_for_subject` are replaced with the same signatures.

## Verified

**Contract tests**, on PostgreSQL 16 as `crm_app` with RLS on, against a database built from scratch
by `scripts/setup-test-db.sh` (0280 last). New and extended tests:

- `packages/api/src/absence-follow-ups.contract.test.ts` (3), through HTTP: a submitted claim tells
  the supervisor; the supervisor records an absence naming an expense delegate and the delegate is
  told at once, in the supervisor's name; the delegate's queue shows the claim as `delegate`, the
  supervisor's and an outsider's are empty; the delegate reads the claim and its receipt, the outsider
  gets 404 for both; the away supervisor's approval is 403 naming when they are back, the outsider's
  404; the delegate's approval is 200 with `approved_for`; erasing `approved_for` is refused; a raw
  update in the name of somebody who did not delegate is refused, and one in the name of somebody
  who delegated but does not supervise the claimant is refused for standing; a rejection by the
  delegate records `rejected_for`. Then "nobody" for expense claims leaves the away supervisor
  deciding, marked away, and naming a delegate and nobody at once is 422. Then a person's own zone:
  an unknown zone 422, set to Asia/Dubai, unreadable and unsettable by an outsider (404), readable by
  their manager and named in the people list, a part-day absence stored as `05:00Z` from `09:00`,
  cleared by the manager.
- `packages/sample/src/four-eyes-absence.contract.test.ts` (+3, one updated): nobody for four-eyes and
  expense leaves the default delegate for the others and the second holder deciding as a holder, not
  as a delegate; a kind both named and nobody and an unknown kind are refused by the store and by the
  row; a holder told as a holder is told again, once, when named as an absent holder's delegate; a
  person's own zone reads their absence and not their colleague's, `crm.absence_until` names their
  zone, an outsider and an unknown zone are refused, an administrator may set it, clearing keeps the
  absence's zone. The per-kind test now lists `expense` too.
- `packages/api/src/marketing.contract.test.ts` (extended): with every decider of the manager step
  away, every administrator is told once; a second sweep tells nobody; the decider back closes the
  episode; away again opens a new one and the administrators are told again.
- `packages/notify/src/notice-text.test.ts`: both new kinds in English and Arabic, for each standing,
  step and the one-decider wording.
- The field app (`count-approvals.test.ts` +2, `expenses/screens.test.ts` +1): the body sends
  `noDelegateFor` and the expense delegate; the listing and the zone section in English and Arabic;
  the queue first on the team screen, with the delegate line in both languages.
- Schema registers updated: `composite-fk.contract.test.ts` (six new tenant-composite references,
  each with a cross-tenant probe, and `crm.marketing_request`'s new `(tenant_id, id)` key),
  `unique-index-tenant.contract.test.ts` (the episode's partial unique index), and
  `lifecycle.contract.test.ts` (the sealed columns and the new trigger's place in the firing order).

`pnpm test`: 4,315 passed and 2 failed of 4,317 (214 files), against 4,298 of 4,300 before this
change; the two failures are the SMTP connect-timeout tests that always fail in this sandbox
(`probe.contract.test.ts`, `smtp.contract.test.ts`). `pnpm typecheck` (the project build, the
field app and every test file) is clean.

**Browser** (`pnpm client:verify:absences`, 24 checks, all passing), the real API and scheduler
binaries as `crm_app` against a fresh database, authenticated by an identity-provider stand-in:

- Ada files a claim with a receipt and submits it; Maya, her manager, is told.
- Maya opens Absences: the form names the company's zone, Asia/Riyadh. She saves Asia/Dubai as her
  own zone through the form; the row is stored with her as setter and the times note names Dubai.
- She records an absence from half an hour ago for three and a half hours, Omar as default delegate,
  Dina for expense claims, nobody for changes that take two people. The row is `Asia/Dubai`, names
  both and lists `four_eyes`; the listing says so in English and, after switching language, in Arabic.
- Dina was told once, in Maya's name. Signed in, her team screen lists the claim under "Waiting for
  your decision", for Maya; she opens it (it is not on her team), reads its receipt, approves it; the
  row says approved by Dina, for Maya.
- A second claim: Maya's approval is 403, "away until 2026-12-26 04:00 (Asia/Dubai)".
- Maya cancels the absence with a reason and clears her zone; the form names Asia/Riyadh again and the
  cancelled absence keeps `Asia/Dubai`.
- The negative control: Omar setting Maya's zone is 404.
- The scheduler, started afterwards, logged `expensesPending=1 expenseApprovers=0`: the second claim
  is waiting, and Maya was already told when her absence ended.

## Open

- **No email or push was observed.** The notices are written and their push titles exist; the harness
  configures no SMTP server or push credentials, so delivery is covered by the existing channel tests
  only.
- ~~**The away floor is not refused by the row for expense claims.** The trigger checks a delegate's
  decision; a supervisor who is away while somebody else could decide is refused by the route only,
  as for stock counts and marketing. Refusing it in the row would need the row to know whether the
  approver is away at decision time and that others were present, which `crm.expense_claim_deciders`
  answers but no CHECK can.~~ Closed by ADR-0030 §2: a trigger asks the same deciders function at the moment of the decision.
- **Withdrawing, posting and reimbursing still ask supervision alone.** They are not decisions a
  delegate stands in for: withdrawing needs the ERP's refusal first, and posting is a hand-over.
  Reviewed and kept by ADR-0031 §4.
- ~~**A person's zone has no history.** `set_by` and `updated_at` say who set the current one; the
  previous zone is not kept. Each absence keeps the zone it was read in, which is what matters for
  reading it later.~~ Closed by ADR-0030 §3.
- ~~**The expense queue asks the deciders function per candidate claim.** It is narrowed first to the
  caller's team and to absences naming them, so it is one call per claim the caller could plausibly
  decide; a company with thousands of claims waiting on one manager would want it set-based.~~ Closed by ADR-0030 §4: asked once per claimant, measured before and after.
- ~~**The marketing queue's per-request cost** (ADR-0025) is unchanged.~~ Closed by ADR-0031 §1: asked once per distinct step, measured before and after.
- ~~**The browser harness covers the absences screen and the expense decision queue, not the marketing
  queue or the four-eyes block.** Those are exercised through HTTP in the contract tests only.~~ Closed by ADR-0031 §3.
- ~~**An all-away episode ends only on a sweep.** A decider who comes back closes the episode at the
  next scheduler pass (or the next absence route call that re-asks), not at the instant they return.~~ Closed by ADR-0031 §2: the episode carries the end the calendar gives it, and a write that lets somebody decide ends it at once.
