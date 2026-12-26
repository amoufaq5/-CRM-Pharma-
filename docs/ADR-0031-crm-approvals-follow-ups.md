# ADR-0031: A marketing queue asked once per step, an all-away episode that ends at the return, and the marketing and four-eyes approvals in a browser

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-26) |
| **Date** | 2026-12-26 |
| **Closes** | ADR-0028's open items *the marketing queue's per-request cost* (first raised in ADR-0025), *the browser harness covers the absences screen and the expense decision queue, not the marketing queue or the four-eyes block* and *an all-away episode ends only on a sweep*; and decides ADR-0028's *withdrawing, posting and reimbursing still ask supervision alone* |
| **Related** | ADR-0015 (marketing requests), ADR-0025 (marketing and four-eyes approvals read the calendar), ADR-0028 (all-away episodes, the absences browser run), ADR-0030 (the expense queue asked once per claimant) |
| **Migrations** | `0310_approvals_follow_ups_marketing.sql` |
| **Verified** | contract tests on PostgreSQL 16 as `crm_app`; the absences browser run (`pnpm client:verify:absences`) end to end, now with the marketing queue and the four-eyes block; a timing of the marketing queue before and after (below) |

## 1. The marketing queue asks the deciders once per step

**What was missing.** `GET /v1/marketing/queue` called `crm.marketing_request_deciders(request)` for
every waiting request in the company before its 500-row limit. ADR-0025 noted it; ADR-0030 fixed the
same shape for expense claims and left this one.

**The answer depends on four facts.** Who may decide a request's pending step depends only on who
filed it, which step waits, who signed the manager step and for whom it was signed (the marketing
step excludes both), and the moment. A queue of thousands of requests from fifty people asks a few
hundred distinct questions.

**Decision.**

- `crm.marketing_step_deciders(requester, step, manager_by, manager_for, at)` is 0250's function
  restated against those facts. `crm.marketing_request_deciders(request, at)` now wraps it, so the
  decide route, the read check, the sweep and the queue read one definition. The marketing approvers
  it lists are now also confined to the requester's tenant by the query itself, not only by row
  security.
- The queue first picks the distinct questions among the waiting requests (`keys`), asks each once
  (`mine`, both `MATERIALIZED`), and joins the answers back to the requests. A NULL signer is
  compared through a fixed all-zero uuid so the join can hash. The administrators' sweep
  (`notifyPendingMarketingApprovals`) uses the same form.
- The queue's order gains the request id as a last key, so two requests planned on the same day and
  filed in the same instant come in a stable order and the 500-row cut is the same on every read.

**Why not ADR-0030's lateral join.** It was tried first and did nothing here: the planner inlined the
SQL function into the lateral subquery and evaluated it once per request, with no Memoize node (7.7 to
8.7 s at 20,000 requests, the same as before). Materializing the distinct questions is what makes it
once per question, which ADR-0030 found slower for expense claims at its sizes; at these sizes it is
the form that works.

**Measured.** One tenant with 50 reps under two managers in one region, three marketing approvers
and one delegate; both managers and the first approver away for the day naming the delegate for
marketing. Half the requests wait on the manager step, half on the marketing step (signed by the first
manager). Times are the queue's SQL as the route runs it, in `psql` as `crm_app`, three runs each,
on a machine with a load average of 25 to 40 throughout, so they vary by tens of percent:

| Whose queue | 2,000 before | 2,000 after | 20,000 before | 20,000 after |
|---|---|---|---|---|
| the delegate (gets 500) | 302 to 401 ms | 42 to 54 ms | 6.5 to 6.6 s | 105 to 209 ms |
| a present approver (gets 500) | 338 to 407 ms | 47 to 52 ms | 5.8 to 8.0 s | 96 to 202 ms |
| an outsider (empty) | 384 to 438 ms | 30 to 42 ms | 5.7 to 6.4 s | 87 to 148 ms |
| an away manager (empty) | 306 to 426 ms | 29 to 39 ms | 5.5 to 5.8 s | 73 to 87 ms |

The "after" 2,000 column was measured on a second tenant in the same database as the 20,000-row one,
so its table scan reads 22,000 rows. Through the route function itself (Node, with the 500 rows
mapped), the 20,000 case took 186 to 302 ms for the delegate and 46 to 60 ms for the empty queues.
The full result sets, without the 500-row cut, were compared before and after with a checksum: equal
for the delegate (20,000 rows) and the approver (10,000 rows), empty for the other two.

## 2. An all-away episode ends at the moment somebody can decide again

**What was missing.** 0280 opened an episode when a sweep found every decider of a step away, and
ended it when a sweep (or an absence route that re-asked) found somebody present. So the recorded end
was when somebody looked, not when the decider came back; and a decider who came back at 18:00 and
left again at 18:20, with no sweep between, never ended the episode, so the administrators were not
told about the second spell.

**Decision: the end is the database's, and it is known when the episode opens.**

- `crm.marketing_step_away_until(...)` answers, from the absence calendar as recorded, the first
  moment the step stops being all-away. It walks the calendar: while every decider is away, the next
  moment anything can change is the earliest end of a current absence of one of them or of the
  marketing delegate one of them names; it asks the deciders again there. So an absence followed at
  once by another is one spell, and an absence followed by one naming a present delegate ends it.
  It answers NULL when the step is not all-away now, and "unknown" after 64 steps.
- An episode's `ended_at` is written when it opens, as that moment. The row is right at every instant
  without anybody looking: once `ended_at` has passed, the episode is over, and it ended when the
  decider came back. It is NULL only when no end is known (then a sweep ends it, as before).
- `crm.settle_marketing_all_away_episodes(tenant, request, at)` brings every episode covering `at` up
  to date: it ends it at `at` when the step is no longer all-away (an absence cancelled, an approver
  added, the step decided), and moves its planned end when the calendar moved the return (an absence
  recorded straight after the current one). An episode whose end has passed is not touched.
- **Triggers** on `crm.rep_absence` (insert, update), `crm.marketing_approver` (insert, update,
  delete) and `crm.marketing_request` (a change of the pending step or of the manager step's signer)
  call it at the moment of the write. A recorded return ends the spell in the transaction that records
  it, whatever writes it: a route, the store, a script.
- `crm.open_marketing_all_away_episode(tenant, request, step, at)` returns the episode covering `at`,
  opening one (with its planned end) when the step is all-away and none does. The sweep settles first,
  then opens, then tells the administrators naming the episode, so a spell is told once and a later one
  again. An exclusion constraint keeps two episodes of one request and step from overlapping.

**The rule.** An episode is the interval during which nobody present could decide, by the calendar.
Its end is when somebody can decide again: in the future, as the calendar says now; or the moment of
the write that made it so.

**What still ends only at a sweep.** A change the calendar does not hold: supervision that takes
effect on a later date (a territory assignment starting tomorrow), or a person made active again. The
walk asks the deciders on each step's date, but a date boundary is not itself a step, and no trigger
watches territories or people. The next scheduler pass ends such an episode, as before.

**A cost.** The absence trigger locks the tenant's covering episodes (`FOR UPDATE`, in id order), so
an absence write in a tenant with an open episode waits for a scheduler pass that is settling the same
episodes. A tenant with no open episode pays one index lookup per absence write.

## 3. The marketing queue and the four-eyes block in a browser

`scripts/client/drive-absences.mjs` (`pnpm client:verify:absences`) gains two sections, between the
expense delegate's approval and Maya cancelling her absence, and the harness three administrators
(Faisal, Hana, Hadi), a doctor's account in Ada's patch, a product, and a marketing policy whose
marketing step starts at 1,000 AED.

- **The marketing queue.** Ada files a 25 AED request; it waits for the manager's step only. Maya is
  away and her absence names Omar as default delegate, so Omar is told at once in her name and Maya's
  own approval is 403. Omar signs in, opens the marketing approvals, and reads "Maya Manager is away
  and named you to decide their marketing approvals", and its Arabic. He opens the request, approves it
  with a note, and the row reads approved by Omar, for Maya, with his note; his queue is empty again.
- **The four-eyes block.** Faisal raises the count policy's auto-approve threshold by three units; it
  is filed as a proposal (202), and his own approval is refused by the server (409). Signed in, he
  sees his proposal with withdraw and no approve button. Hana records herself away for the afternoon;
  signed in, she presses approve and the screen shows the server's refusal (`four-eyes-approver-away`,
  with when she is back), and the proposal still waits. Faisal shortens the escalation period to 8
  hours (one signature, 200). Hadi sees the drift block naming the escalation period, "48 when
  proposed, 8 now, 48 if you approve"; approving without ticking the box is refused before anything is
  sent and the proposal still waits; with the box ticked his approval makes the change, the proposal
  keeps what he confirmed, and the policy holds the proposed figures.

## 4. Withdrawing, posting and reimbursing keep supervision alone

ADR-0028 recorded that these three acts ask supervision only and do not follow delegation. Reviewed,
that stays, for three reasons:

- **Delegation stands in for somebody refused for being away.** An away supervisor is refused a
  decision on a claim while somebody else can decide; the delegate is who decides instead. Nobody is
  refused a withdrawal, a posting or a reimbursement for being away: any supervisor of the claimant may
  do them whether or not they are away. There is nobody for a delegate to stand in for.
- **Posting does not wait for a person.** The `expense_post` sweep hands approved claims to the ERP on
  its own (the gap ADR-0001 recorded, since closed); the route is the manual path. Withdrawing waits for the ERP's refusal first, not
  for a supervisor.
- **Two of the three record no actor.** `posted` and `reimbursed` write no `*_by`, so the supervision
  check is the only four-eyes protection those acts have (0044). Admitting a delegate, who supervises
  nobody, would let somebody outside the claimant's line move a claim on with nothing in the row saying
  who did it or for whom. Doing it honestly would first need actor and on-behalf-of columns and a guard
  like 0280's; nothing waiting on them justifies that today.

## English and Arabic

No new screen string. The browser run checks the existing marketing queue line in both languages.

## Upgrade

- Run migration 0310. It adds five functions, one trigger function and three triggers, replaces
  `crm.marketing_request_deciders` with a wrapper that answers the same, and adds an exclusion
  constraint to `crm.marketing_all_away_episode`. It changes no row.
- The constraint fails to add if two episodes of one request and step already overlap. 0280's sweep
  could not produce that; a hand-written row could. Check first with
  `SELECT a.id, b.id FROM crm.marketing_all_away_episode a JOIN crm.marketing_all_away_episode b ON a.tenant_id = b.tenant_id AND a.marketing_request_id = b.marketing_request_id AND a.step = b.step AND a.id < b.id AND tstzrange(a.started_at, a.ended_at, '[)') && tstzrange(b.started_at, b.ended_at, '[)')`.
- `marketing_all_away_episode.ended_at` changes meaning: it is set when the episode opens (the planned
  end) rather than when it closes. Anything reading "ended" as `ended_at IS NOT NULL` must read
  `ended_at <= now()`. Nothing in the CRM reads it except the sweep. Episodes open at the upgrade
  (`ended_at` NULL) get their planned end from the next sweep, which settles before it reads; the
  migration cannot, because it has no tenant and every episode is behind row security.

## Verified

- **Contract tests on PostgreSQL 16 as `crm_app`**, in `packages/api/src/marketing.contract.test.ts`:
  - The existing all-away test now reads "ended" as an end that has passed, and still passes: one
    episode while everybody is away, a second sweep tells nobody, the outsider's cancellation through
    the route ends it, away again opens a second, the administrators are told again.
  - A new test, "ends an all-away episode at the moment somebody can decide again": with the manager
    away for two hours naming the outsider, and the outsider away for twenty minutes, one episode
    opens and its `ended_at` is exactly the end of the outsider's absence. An absence of the
    outsider's starting the moment the first ends moves the planned end to its own end at once, and a
    sweep in the middle tells nobody again. Cancelling the first absence by a direct `UPDATE` (not the
    route) ends the episode in that statement, at that moment, and the outsider then has the request
    in his queue. Away again for ten minutes opens a second episode ending at that absence's end, told
    again. With the outsider back at +10 and away again from +20, and no sweep between, a sweep at +30
    finds the second episode over at exactly +10 and opens a third, told again; a sweep at +45, the
    outsider back for good, opens none. On the marketing step, with the only approver away naming
    nobody, an administrator making somebody present an approver through
    `PUT /v1/admin/marketing/approvers/:id`, which does not re-ask, ends the episode through the
    approver write's trigger.
- **The absences browser run**, `pnpm client:verify:absences`: **exit 0**, 52 checks in the browser
  and the scheduler check after them, against the real API and scheduler binaries as `crm_app` on a
  fresh database: the 28 it had plus the marketing queue and the four-eyes block of §3. The first run
  failed at "it waits for her manager's step only" because a tenant with no marketing policy requires
  both steps; the harness now sets one.
- **Timing** of the marketing queue, §1.
- `pnpm test`: **4336 passed**; the two SMTP "connect that never completes" tests fail in this
  sandbox, as before. `pnpm typecheck` (packages, the field app and the test typecheck): clean.

## Open

- **Supervision that changes on a later date, and a person made active again, end an episode only at
  the next sweep** (§2). Watching territory assignments and people too would close it; the walk would
  also need date boundaries as steps.
- **The walk gives up after 64 absences in a row.** Such an episode stays open until a sweep finds
  somebody present.
- **The administrators' notice is still raised by a sweep.** The episode ends at the moment of the
  return; the notice about a new spell waits for the next pass (or the absence route that started it).
- **The four-eyes refusal shows the server's sentence as it is**, with its `four-eyes-approver-away:`
  prefix. That is the screen as it was; translating the server's refusals is ADR-0027's subject.
- **Withdrawing, posting and reimbursing record no actor** (0044); §4 keeps delegation out of them for
  that reason among others.
