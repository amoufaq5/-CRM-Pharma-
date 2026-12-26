# ADR-0030: The browser gate passes again, the away floor is refused by the row, zone history, a set-based expense queue, and a durable "told it is late"

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-25) |
| **Date** | 2026-12-25 |
| **Closes** | ADR-0028's open items *the away floor is not refused by the row for expense claims*, *a person's zone has no history* and *the expense queue asks the deciders function per candidate claim*; ADR-0029's open items *"already told it is late" is read from notices* and *the browser gate did not pass* |
| **Related** | ADR-0018 (count approvals), ADR-0028 (absences and the expense decision queue), ADR-0029 (the disclosure reminder) |
| **Migrations** | `0300_approvals_follow_ups.sql` |
| **Verified** | unit and contract tests on PostgreSQL 16 as `crm_app`; the browser gate (`pnpm client:verify`) and the absences browser run (`pnpm client:verify:absences`) end to end; a timing of the expense queue before and after (below) |

ADR-0028 and ADR-0029 left five things open. One was that the browser gate had fallen behind the
app; the other four were about what the database keeps and refuses. This closes all five.

## 1. The browser gate follows the count approval

**What was missing.** `scripts/client/drive-app.mjs` expected a stock count with a difference to
commit on its own. Since ADR-0018 a difference over the company's threshold waits for the rep's
manager, so the gate failed at the count and at every later step that read the balance it expected
(the return refusal, starting another count). The disposal policy wording, which ADR-0029 also
named, did not fail in this tree: the driver's text already matched the screen.

**Decision.** The driver now walks the flow as it is:

- Just before the count lands, a manager (`rep-maya`) is added for the rep's territory. She is added
  there and not in the seed because the transfer picker earlier in the run must offer exactly one
  colleague. Her token is minted by `scripts/verify-client-live.sh` (`CRM_FIELD_TOKEN_MANAGER`).
- After the count syncs, the driver checks that it is `awaiting_approval`, that one pending
  adjustment request exists for that count, requested by the rep, for `over_threshold`, that the
  ledger has no adjustment yet and the balance still reads 7, that the manager was told once, and
  that the rep's screen says the count is waiting and will not start another.
- A second browser signs in as the manager, opens the approval queue, checks the line shows what was
  counted, what was expected and the difference, approves with a note, and waits for the queue to
  empty. The driver then checks the request is approved by her as supervisor with that note, the
  count is `committed`, and exactly one `adjustment_out` of 3 is in the ledger, linked to the count.
- The shell script checks the approval too (`approved|rep-maya|supervisor|1`).

**Sign-in under load.** Running the gate while the machine was busy (load average near 40) showed a
second, older fault: the development sign-in form can render again while the app loads its config,
which empties what was typed, so the press reads "Paste a token first" and nothing signs in. It hit
the first rep's second device and the manager's device in different runs. Every sign-in in the
driver now goes through one helper that fills and presses again until the form is gone, up to five
times, and fails with the screen's text if it never goes. The app is unchanged: this is the
development token path, compiled out of a production bundle.

## 2. The expense away floor is refused by the row

**What was missing.** ADR-0028's rule for expense claims is that a supervisor who is away while
somebody else can decide is not asked, and may not decide. The route refused it
(`expense_claim_away`); the row did not, so any other writer of `crm.expense_claim` (a store call, a
script, a future route) could record an approval by an away manager.

**Why it can be done soundly.** ADR-0028 said no CHECK can answer it, which is true: the answer
depends on other tables (absences, territories, delegates) and on the moment. A trigger can, because
the decision is made at one moment and `crm.expense_claim_deciders` already answers "who may decide
this claim now" from those tables. The trigger asks the same function at the moment of the update, so
the row and the route cannot disagree about who was away.

**Decision.** `crm.expense_claim_decider_guard`, a `BEFORE UPDATE` trigger on `crm.expense_claim`,
runs when a submitted claim becomes approved or rejected. It refuses two things and nothing else:

- **The away floor**: the decider is not among the claim's deciders now, is recorded as away now, and
  stands to the claimant (would otherwise be asked). Refused with `expense-claim-away`, naming until
  when they are away.
- **A delegate who names nobody**: the decider stands as a delegate now and the decision does not
  say whom they stand in for (`approved_for`/`rejected_for`). Refused with
  `expense-claim-delegate-unnamed`.

It deliberately does not refuse a decider who simply does not supervise the claimant. That rule
(supervision) stays the route's, as it is for every other approval in the CRM: the first version of
the trigger refused it too and broke 52 existing tests whose fixtures approve with a
supervisor the territory data does not name, which showed that rule is a route policy rather than an
invariant the rows already keep. The four-eyes rule (nobody decides their own claim) is already a
CHECK and is left to it.

A refusal raised by the row reaches the API as `ExpenseDeciderError`, answered 403 like the route's
own refusal. With nobody else able to decide (everybody away), the away manager is a decider again
and the row allows them, exactly as the route does.

**What remains a race.** Like the existing delegate guard, the trigger reads the absence calendar
under READ COMMITTED: an absence recorded in a transaction that commits while the decision's
transaction is running is not seen by it. The route has the same window. Closing it would need the
decision and every absence write to lock a common row, which nothing else in the CRM does.

## 3. A person's time zone keeps its history

**What was missing.** `crm.rep_calendar` held one zone per person with `set_by` and `updated_at`, so
who set the current zone was known and the previous one was not. Clearing a zone deleted the row,
so even who cleared it was lost.

**Decision.**

- `crm.rep_calendar_change` records every change: the person, the previous zone, the new zone, who
  changed it and when. A trigger on `crm.rep_calendar` writes it on insert and update, and only when
  the zone actually changes; it takes who and when from the row itself (`set_by`, `updated_at`), so
  the history cannot disagree with the current setting. A change row cannot be edited
  (`rep-calendar-change-frozen`); it can be deleted, for erasure.
- Clearing a zone no longer deletes the row: it sets `time_zone` to NULL with `set_by`, so the clear
  is attributed. A NULL zone means the company's, which `crm.rep_time_zone` already falls back to.
- `GET /v1/absences/time-zone` (for oneself, or `?rep=` for somebody one may record absences for)
  returns the last 50 changes, newest first, with the changer's name.
- The absences screen shows them under the zone setting, as "Earlier changes to their time zone"
  ("التغييرات السابقة على منطقتهم الزمنية"), each line reading when, from what, to what and by whom,
  with "the company's time zone" for a cleared one. A person whose zone was never changed reads
  "Their time zone has not been changed." A server without the history route shows nothing.
- Zones set before the upgrade get one history row each, with the previous zone marked unknown
  (`previous_known = false`), because it was never kept.

## 4. The expense queue asks the deciders once per claimant

**What was missing.** `GET /v1/expenses/decisions` called `crm.expense_claim_deciders(claim, now())`
for each candidate claim. The answer depends only on the claimant and the moment, so a queue of many
claims from a few people asked the same question many times.

**Measured.** A tenant with 50 reps under two managers in one region, both managers away naming one
delegate, with 2,000 and then 20,000 submitted claims; the delegate's queue, on this machine (busy,
so the numbers vary by tens of percent between runs):

| | 2,000 claims | 20,000 claims |
|---|---|---|
| Before (per claim) | 1.5 to 2.1 s | 4.2 to 6.7 s |
| After (per claimant) | 13 to 25 ms | 34 to 41 ms |

The manager's own queue, before anyone was away, took about 0.3 s at 2,000 claims before. The
results were compared row for row (checksums equal) before and after.

**Decision.** `crm.expense_claimant_deciders(claimant, at)` answers the question for a claimant;
`crm.expense_claim_deciders(claim, at)` is now a wrapper over it, so the trigger, the routes and the
reminder sweep all read one definition. The queue and the reminder sweep join it laterally on the
claimant. The planner then evaluates it once per claimant and reuses the answer for that claimant's
other claims (a Memoize node: 50 evaluations and 1,950 reuses at 2,000 claims). A form that first
picked the distinct claimants in a separate step was tried and was slower (110 to 150 ms).

## 5. "Already told it is late" is stored

**What was missing.** The disclosure reminder decided whether a person had already been told that a
year was late by looking for the notice it sent. The notification prune removes old read notices, so
after a prune the person could be told again.

**Decision.** `crm.tov_late_told` keeps, per tenant, year and person, the countries they were told
about, whether unplaced transfers were included, and when they were first and last told. The reminder
writes it whenever it tells somebody a year is late (whether the notice was new or already there) and
reads it, not the notices, to decide. It is the reminder's own record, so the prune does not touch it.
Rows for existing late-year notices are written by the migration, so a deployment that upgrades does
not tell anybody again. It is registered in `crm.data_disposition` as erased with the tenant's
other data, as the zone history is.

## Upgrade

- Run migration 0300. It adds two tables, three functions and two triggers, lets `rep_calendar.time_zone`
  be NULL, and writes history rows for existing zones and "told" rows for existing late notices. It
  changes no existing row.
- Clearing a person's zone now leaves the row with no zone instead of deleting it. Anything that
  counted rows in `crm.rep_calendar` to mean "has an own zone" must check `time_zone IS NOT NULL`;
  the CRM's own code and scripts do.
- An approval or rejection of an expense claim by an away manager while somebody else can decide is
  now refused by the database, not only by the route. A script that wrote such decisions directly will
  get `expense-claim-away`.

## Verified

- **Unit tests** (field app): the zone history renders in English and Arabic, a person with no
  changes reads "not changed", and a server without the history route shows nothing.
- **Contract tests on PostgreSQL 16 as `crm_app`**:
  - **Away floor**: the route refuses an away manager (403, with when they are back); the same
    approval and rejection written straight to the row are refused `expense-claim-away`; the store's
    `approveClaim` gets `ExpenseDeciderError`; a delegate who names nobody is refused
    `expense-claim-delegate-unnamed`; a delegate naming the manager succeeds (positive control); with
    nobody else able to decide, the away manager's direct approval succeeds; a non-supervisor's direct
    rejection is not refused by the trigger and the route answers 404. The trigger order test now
    lists the new trigger after `expense_claim_decided_for_guard`.
  - **Zone history**: setting a zone writes one row by the person; setting the same zone again
    writes none; a refused zone (422) writes none; a manager clearing it writes a second row, newest
    first, by the manager, and the people list then says the person has no own zone; clearing again
    writes nothing; editing a history row is refused; somebody outside the chain gets 404.
  - **Told it is late**: the reminder writes `{countries: ["AE"], unplaced: false}`; another tenant
    sees none of it; with the person's notice deleted (as the prune does) nobody is told again; with
    the record deleted the person is told once and recorded again, and the next pass tells nobody.
  - The composite foreign key registry lists the three new references.
- **The browser gate**, `pnpm client:verify`: **exit 0**, 351 checks in the browser and the shell
  checks around them, including the count waiting (`awaiting_approval`, one pending request for
  `over_threshold`, balance still 7, the manager told once, the rep's screen saying it waits), the
  manager approving from her own device with a note, and then `committed`, one `adjustment_out` of 3
  linked to the count, and `approved|rep-maya|supervisor|1`. Two earlier runs under a load average
  near 40 failed at sign-in ("Paste a token first", §1); the run after the sign-in helper passed.
- **The absences browser run**, `pnpm client:verify:absences`: **exit 0**, 28 checks, including the
  zone history (`set` then `clear`, both by Maya, shown under the zone setting as two changes) and the
  away approval written straight to the row being refused `expense-claim-away` against the real API's
  database, with the claim still submitted.
- **Upgrade**, by hand on a database built to 0290: two tenants with own zones and three late notices
  (one with a malformed country entry and a non-numeric `unplaced`) were given 0300 as `crm_app`. Each
  zone got one history row with the previous zone unknown, in its own tenant; Mona was recorded as told
  `{AE,SA}` with unplaced, Samir `{AE}` without, and the malformed entry was not taken for a country.
- **Timing** of the expense queue, §4.
- `pnpm test`: **4335 passed**; the two SMTP "connect that never completes" tests fail in this sandbox,
  as before. `pnpm typecheck` (packages, the field app and the test typecheck): clean.

## Open

- **Supervision for expense decisions is still the route's rule.** The row refuses the away floor and
  an unnamed delegate, not a decider who does not supervise the claimant (§2).
- **The decider check reads the calendar under READ COMMITTED**, as the delegate guard does (§2).
- **History written at the upgrade does not know the previous zone.** Those rows say so.
- **A person keeps "told it is late" after losing the role that made them a recipient.** The record
  is about what they were told, not what they should be told now; a person who regains the role is not
  told again for a year already recorded.
- **The development sign-in form can still render twice while the app loads.** The driver now presses
  again; the app's own form is unchanged, because a person typing does not meet the race.
