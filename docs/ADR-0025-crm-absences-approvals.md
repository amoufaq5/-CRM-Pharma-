# ADR-0025: Absences by the hour, a delegate per kind of approval, marketing and four-eyes approvals that read the calendar, and a proposal re-confirmed when the policy moved under it

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-24) |
| **Date** | 2026-12-24 |
| **Closes** | ADR-0023's open items *an absence is a date range, not hours*, *a delegate is named per absence, not per kind of approval* (with *nothing else reads the absence calendar*) and *a proposal applies the policy as asked* |
| **Related** | ADR-0015 (marketing requests), ADR-0018 (count approval), ADR-0023 (the absence calendar, two administrators for a looser count policy); 0062 (two people for the dangerous changes), 0146 (marketing approval steps) |
| **Migrations** | `0250_absences_by_the_hour_and_a_delegate_per_kind.sql` |
| **Verified** | contract tests on PostgreSQL 16 as `crm_app` with RLS on; the real API and scheduler binaries against a fresh database, authenticated by an identity-provider stand-in (below) |

ADR-0023 gave stock-count approval an absence calendar and left three gaps around it. An absence was
whole days only. One delegate took over every kind of approval, and only stock counts read the
calendar at all. And approving a policy proposal wrote back every figure it carried, even one
somebody had changed since. This ADR closes all three.

## 1. An absence may cover part of a day

**What was missing.** `crm.rep_absence` held a first and a last day. A manager away for an
afternoon had to be recorded away for the whole day, or not at all.

**The rule.** An absence now covers instants: `starts_at` (included) and `ends_at` (excluded). It
is recorded either as whole days or with times.

- **Whole days.** `startsOn` and `endsOn`, both included, as before. They become midnight at the
  start of the first day and midnight after the last day, in the company's time zone. `all_day` is
  true.
- **Part of a day.** `startsAt` and `endsAt` as wall-clock times, `YYYY-MM-DDTHH:MM`, with no
  offset. The database reads them in the company's time zone. `all_day` is false, and the end must
  be after the start. An absence can run across midnight (22:00 to 06:00 the next day).
- **One or the other.** Giving both days and times, or only one time, is refused (`dates`, 422).
- **The company's time zone.** `crm.company_calendar` (0250) holds one IANA zone per company.
  Absent means UTC. An administrator sets it with `PUT /v1/admin/company-calendar` and a reason;
  the change is attributed. A name the server does not know is refused (`time_zone`, 422). Each
  absence stamps the zone its times were read in (`time_zone`), so changing the company's zone later
  moves no absence already recorded.
- **Days are derived.** `starts_on` and `ends_on` remain, as the local days the absence touches.
  `crm.rep_absent_on(rep, day)` answers whether any part of that day is covered.
  `crm.rep_absent_at(rep, instant)` is the new question every approval rule asks.
- **Overlaps are judged on the instants.** An absence ending at 13:00 and one starting at 13:00 do
  not overlap. The advisory lock on the person is unchanged.
- **Who records, never edited, cancelled with a reason**: unchanged from ADR-0023. The new columns
  are frozen with the rest.

So a manager away from 13:00 to 18:00 is passed over from 13:00 and is the approver again from
18:00, with nothing to cancel.

## 2. A delegate per kind of approval, with one default

**What was missing.** One delegate per absence took every stock-count request. There was no way to
send marketing requests to one person and stock counts to another.

**The rule.** An absence names a default delegate (`delegate_rep_profile_id`, as before) and may
name one per kind:

| Kind | Column | Reads it |
|---|---|---|
| `stock_count` | `delegate_stock_count_rep_profile_id` | count approval (0230) |
| `marketing` | `delegate_marketing_rep_profile_id` | both steps of a marketing request |
| `four_eyes` | `delegate_four_eyes_rep_profile_id` | four-eyes configuration proposals |

`crm.absence_delegate(rep, instant, kind)` answers the kind's delegate, else the default one. A
person cannot be their own delegate for any kind. Every named delegate must be an active rep when the
absence is recorded. The kinds are listed by `crm.approval_kinds()`.

**"Nobody for this kind" cannot be said.** A kind left empty takes the default delegate. An absence
that names a default delegate and wants stock counts to go up a level instead cannot express it.
This is an open item.

## 3. Marketing requests and four-eyes proposals read the calendar

**What was missing.** Only count approval read the absence calendar. A marketing request waited for
its approver however long they were away, and so did a four-eyes proposal.

**The rule.** Each kind now has a function that answers who may decide right now, and the routes,
the queues and the notices all read it. So who is told and who is allowed cannot disagree. The rule
is the one 0230 gave a stock count:

1. Somebody away does not decide while somebody else can.
2. Their delegate for that kind decides, where the kind allows a delegate (below).
3. When everybody who could decide is away, they all stay deciders, marked away, rather than leave a
   request nobody may decide.

### Marketing requests

`crm.marketing_request_deciders(request, instant)` lists the deciders of the pending step: the
requester's supervisors for the manager step, the active marketing approvers for the marketing step.
As before, never the requester, and never whoever signed the manager step for the marketing step.

- **A delegate decides in the absent person's place.** A supervisor or marketing approver is a
  standing, not a grant an administrator gave, so it passes to their marketing delegate, as a
  stock-count approval does. The request records on whose behalf: `manager_decided_for`,
  `marketing_decided_for`, `refused_for`.
- **The row holds it.** A trigger checks that, when the decision is written, the person named in
  `*_for` is away and names the decider as their marketing delegate. It freezes `*_for` with the
  decision, and refuses a request filed already decided. A CHECK keeps four eyes through a delegate:
  one person's authority does not sign both steps, whether they sign in person or somebody signs for
  them.
- **An absent approver's refusal.** `POST .../approve` or `.../refuse` by someone who has the
  standing but is away while another can decide is **403**, saying until when, in the company's zone.
- **The queue** (`GET /v1/marketing/queue`) lists what the caller may decide now. Each row carries
  `queueStanding` (`supervisor`, `marketing_approver` or `delegate`), `queueOnBehalfOfName` for a
  delegate, and `queueAway` when the caller is away too and only asked because everybody else is.
  A delegate can read the request they were asked to decide, and keeps reading it after deciding.
- **Notices.** `notifyPendingMarketingApprovals` (in `@crm/notify`) tells every decider once per
  request and step. A delegate's notice says whom they decide for, and an away decider's notice says
  everybody else is away too. The routes ask at once when a request is filed or decided, and when an
  absence is recorded or cancelled. The scheduler asks on every `notify_approvals` pass, because an
  absence can begin at 13:00, not only at midnight. The line adds `marketingPending=`,
  `marketingApprovers=` and `MARKETING-ALL-AWAY=` when there is something to say.

**Escalation.** The marketing steps have no escalation period, so "up a level after the escalation
period" does not arise. Every supervisor of the requester, at every level, can already decide the
manager step, so an absent direct manager passes the step to the level above at once. Nothing tells
administrators when every marketing decider is away: there is no notice kind for it, and adding one
would need a new push title. This is an open item.

**Expense claims are not routed by the calendar.** An expense claim has no approval queue and no
notice: any supervisor of the claimant may approve it, and the binding approval happens in the ERP
(ADR-0003). There is nothing to pass to a delegate, so the `marketing` kind covers marketing requests
only. Routing expense claims is an open item.

### Four-eyes proposals

`crm.config_proposal_deciders(proposal, instant)` lists every holder of the proposal's grant except
its proposer, with absence applied.

- **A delegate never carries a grant.** A four-eyes proposal answers to a grant an administrator
  gave (0062). An absence is recorded by the person or their manager. Letting an absence hand the
  grant to whoever it names would let a manager make anyone a compliance approver by recording a
  compliance officer away. So a four-eyes delegate who does not hold the grant is passed over, and
  one who does could decide anyway. What naming them does is point the proposal at them: they are
  listed as `delegate`, on behalf of the absent holder, and their notice says they were named.
- **An absent holder's decision.** `crm.decide_config_proposal` refuses an approval or rejection by
  a holder who is away while another holder can decide (`four-eyes-approver-away`, 409), naming
  when the absence ends in the company's zone.
- **Everybody away.** The holders stay deciders, marked away. The proposal shows
  `deciders_away: true`, and the administrators are told at once (`ALL-AWAY=` on the scheduler line),
  because nobody is expected to act until somebody is back. The sentence says what moves it sooner:
  granting the role to somebody who is here, or a holder cancelling their absence. The existing
  overdue escalation (0064) is unchanged and still fires when the proposal passes its deadline.

## 4. A proposal approved after its row moved is re-confirmed

**What was missing.** A proposal carries the whole row as asked: a count-approval policy proposal
carries all three figures. If an administrator shortened the escalation period while a raise of the
threshold waited, approving the raise wrote the old period back, and nothing said so.

**The choice: warn and require re-confirmation, not refuse.** Refusing every proposal whose row moved
would make a waiting proposal stale the moment anybody touched an unrelated figure, and the proposer
would have to ask again for the same change. Requiring the approver to see and confirm what they are
overwriting keeps the request alive and keeps the overwrite a decision somebody made.

**The rule.**

- When a proposal is made, the row as it stood (or the table's declared defaults, when there is no
  row yet) is stamped on it: `row_at_proposal`. It is frozen with the proposal.
- `crm.config_proposal_drift(proposal)` lists every column that has moved since and that approving
  would overwrite: `{column: {atProposal, now, proposed}}`. A column the proposal does not change, or
  one that has moved to the proposed value, is not drift.
- Approving a proposal with drift needs `confirmChangedSince` on `POST /v1/admin/four-eyes/:id/approve`,
  naming for every moved column the value in force now. Otherwise it is refused
  `four-eyes-changed-since-proposed` (409), naming each column with its three values. A confirmation
  of a value that has moved again since the approver looked is refused the same way, so a screen read
  an hour ago cannot confirm what it never showed.
- What was confirmed is kept on the proposal (`confirmed_drift`), only on an approved one, and frozen.
- Approving still writes the proposed values. An approver who wants to keep the new figure rejects the
  proposal and asks for a new one.
- Rejecting and withdrawing need no confirmation: they write nothing.
- The proposal read (`GET /v1/admin/four-eyes`) carries `drift` on a pending proposal and
  `confirmed_drift` on an approved one. The field app shows each moved figure with its three values
  and a box the approver ticks before approving.

**Proposals made before 0250** have no snapshot. For those, a column outside the proposal's
four-eyes columns counts as drift when approving would change it. The four-eyes columns themselves
are what the proposal is for, so they are never drift.

## English and Arabic

Every new screen string is in both catalogs: the absence form's times, the company zone note, the
per-kind delegate fields and their descriptions on an absence, the company time-zone setting on the
policy screen, the queue's delegate and away lines, a delegate's decision on a request, and the
four-eyes drift block and its confirmation. The i18n parity tests pass. Server notice sentences are
English, as every other server notice is (closed by ADR-0027 §1: they are now written in the reader's
language). No new notification kind was added, so the push titles
(bilingual, per kind) are unchanged.

## Upgrade

Apply 0250. Existing absences become instants read in UTC: the first day's midnight to the midnight
after the last day, `all_day` true, `time_zone` `UTC`. Set the company's time zone before recording
part-day absences. Existing proposals have no `row_at_proposal`, so the fallback rule in §4 applies to
them. `crm.decide_config_proposal` gained a fifth argument with a default; the four-argument form is
dropped and recreated with it, so existing callers keep working.

## Verified

**Contract tests**, on PostgreSQL 16 as `crm_app` with RLS on, against a database built from
scratch by `scripts/setup-test-db.sh` (126 migrations, 0250 last). Sixteen new tests:

- `packages/sample/src/four-eyes-absence.contract.test.ts` (7): an absent holder is refused while
  another can decide and a four-eyes delegate without the grant is passed over; a holder named by an
  absent one is asked by name; everybody away leaves the holders deciding, marks the proposal and
  tells the administrators once; an afternoon absence recorded in advance passes nobody over until it
  begins; a kind with no delegate takes the default, and nobody is their own delegate for any kind;
  times read in Asia/Riyadh, a later change of zone moving no absence, overlaps judged on instants,
  half or mixed or backwards times refused; drift re-confirmation, including a stale confirmation and
  the frozen `row_at_proposal`.
- `packages/sample/src/count-approval.contract.test.ts` (2): a manager away for an afternoon is passed
  over only during it, to their stock-count delegate; a marketing-only delegate leaves a stock count to
  go up a level.
- `packages/api/src/marketing.contract.test.ts` (1): through HTTP, a part-day absence with a marketing
  delegate makes the absent manager's approval a 403, puts the request in the delegate's queue and
  notices with whom it is for, records the delegate's approval with `for`; when everybody is away they
  are all deciders again, marked away.
- `packages/api/src/count-approval-routes.contract.test.ts` (2): drift through HTTP (409 without a
  confirmation, 200 with one, `confirmed_drift` stored); the company calendar route (a rep refused, an
  unknown zone refused, a part-day absence stored as `06:00Z` from `09:00` in Riyadh).
- `apps/field/src/screens/config/approvals.test.ts` (2) and the count-approvals screen tests: the drift
  block with its three values and the confirmation box, the absence form's object form, part-day
  validation and the listing in English and Arabic.

`pnpm test`: **4,217 passed, 13 failed** of 4,230. Two are the SMTP connect-timeout tests that always
fail in this sandbox. The other eleven are one test and its fallout: *notification retention never
exceeds the column's cap* makes 220 HTTP calls and takes 8–9 s here against vitest's 5 s default, and
it does on the base commit too (measured there at 8.3 s); the rest of its file then fails because the
timed-out loop keeps writing. Run alone with `--testTimeout 60000`, `api.contract.test.ts` is 237 of
237. `pnpm typecheck` (the project build and every test file) is clean.

The scheduler's tick slowed past its tests' 5 s on a database of 115 tenants while this change ran the
marketing sweep in a transaction of its own. It now runs in the stock counts' transaction, and both
sweeps skip their decider query when nothing is waiting: a tick there takes 3.3 s, where the base
commit's takes 9.3 s against the same database.

**Live**, against a fresh database: the real API (`pnpm api`) as `crm_app`, authenticated by an
identity-provider stand-in, and the real scheduler.

- *Time zone*: a rep setting it is 403; an unknown zone 422; an administrator sets Asia/Riyadh, 200.
- *Marketing*: a rep files a request; the manager's queue shows it as supervisor (the positive
  control). The manager is recorded away for the afternoon in Riyadh time (stored `04:26Z` from
  `07:26`), marketing delegate Keeper, default delegate Basel; one approver is told. The manager's
  approval is 403, naming when the absence ends in Riyadh time. Keeper's queue shows the request as
  delegate, on the manager's behalf; Basel is not asked. Keeper approves, 200, with `for` naming the
  manager. Once the absence is cancelled, the manager approves a request as themself, `for` null.
- *Four-eyes*: a proposal loosening the count policy to 4 units auto-approved is made, carrying the
  escalation period of 48 hours in force (`drift` empty). The second administrator is recorded away
  for the day; their approval is 409 `four-eyes-approver-away`. The first administrator lowers the
  escalation period to 8. A third administrator sees `drift` naming
  the escalation period (48 when proposed, 8 now, 48 if approved); approving without a confirmation is
  409 `four-eyes-changed-since-proposed`, with a stale one also 409, and with the current value 200,
  `confirmed_drift` stored and the policy at 4 units / 48 hours.
- *Notices*: Keeper's notice says whom they decide for; nobody was told twice.
- *Scheduler*: a pass with everybody who could decide a marketing request away logged
  `marketingPending=1 marketingApprovers=2 MARKETING-ALL-AWAY=1`, and each away decider got the
  everybody-else-is-away notice.

**Browser** (`pnpm client:verify`) does not reach these screens, and is not evidence either way. Two
runs on this change stopped at 85 and 235 passing checks: once at a second browser's sign-in, once in
the stock-count section, which expects a count to commit without approval and was last changed
before count approval (0180) existed, so it fails on any tree after it. The base commit's own run
stopped earlier still, at 48, on the signature canvas. The new screens are covered by the field
app's tests above and were exercised through the API they call.

## Open

ADR-0028 closes the first six items below and drives the absences screen in a browser; the
marketing queue's cost, the four-eyes block in a browser and the drift computation stay open.

- **"Nobody for this kind" cannot be said.** A kind left empty takes the default delegate.
- **Expense claims are not routed by the calendar.** They have no queue or notice to route.
- **No administrator notice when every marketing decider is away.** The scheduler line counts it
  (`MARKETING-ALL-AWAY=`), and each away decider is told, but nobody else is.
- **A person told once is not told again.** A holder already told about a proposal, who is later named
  as an absent holder's four-eyes delegate, keeps the first notice. The queue shows the new standing.
- **A delegate's standing is checked by the route, not the row.** The trigger checks that the decider
  was the absent person's marketing delegate at that moment. It does not check that the absent person
  had the standing to decide that step; the route does.
- **The company has one time zone.** A company spanning zones reads every part-day absence in one of
  them.
- ~~**The marketing queue asks for every waiting request's deciders.** It is one function call per
  pending request in the company, before the 500-row limit. Cheap at today's volumes; a company with
  thousands of requests waiting would want the deciders filtered first.~~ Closed by ADR-0031 §1.
- **The new screens were not driven in a browser.** The browser harness has no step for absences,
  the marketing queue or the four-eyes block, and its stock-count section needs updating for count
  approval before it can reach them.
- **Drift is computed on every proposal listing.** One row read per pending proposal, which is the
  queue's length (two columns in the schema need two people).
