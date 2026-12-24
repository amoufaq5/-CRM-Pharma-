# ADR-0023: Absences, a second administrator for a looser count policy, count adjustments in the reconciliation, rates through a third currency, and subjects for the new notices

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-24) |
| **Date** | 2026-12-24 |
| **Closes** | ADR-0018's open items *no absence calendar*, *a policy change needs one signature*, *the reconciliation does not compare adjustments* and *the new notification kinds have no subject check*; ADR-0019's open item *no triangulation* |
| **Related** | ADR-0005 (the reconciliation), ADR-0009 (custody and the ERP mirror), ADR-0015 (marketing), ADR-0018 (count approval and the licence register), ADR-0019 (rates for the planned date); 0062 (two people for the dangerous changes) |
| **Migrations** | `0230_an_absent_approver_is_passed_at_once.sql`, `0231_a_rate_through_a_third_currency.sql`, `0232_a_count_request_and_a_licence_are_subjects.sql` |
| **Verified** | contract tests on PostgreSQL 16 as `crm_app` with RLS on; the real API binary against a fresh database, authenticated by an identity-provider stand-in (below) |

ADR-0018 shipped stock-count approval with four known gaps, and ADR-0019 shipped exchange rates with
one. This ADR closes all five.

## 1. An absent approver is passed over at once

**What was missing.** A count whose difference needs a manager waited for the rep's manager. The
CRM knew a manager was away only from the clock (no decision within `escalate_after_hours`) or from
a suspended profile. A manager on two weeks' leave held every request for one full period first.

**The rule.** `crm.rep_absence` (0230) records a date range for one person: first and last day
inclusive, an optional delegate, a reason, who recorded it and when. It is never edited. A wrong one
is cancelled with a reason and recorded again, and the cancellation is attributed too. Nothing
deletes one.

- **Who records it.** The person, a manager over them on that day, or an administrator. The trigger
  checks this (`crm.may_record_absence_for`), so the route is not the only guard. A rep cannot record
  their own manager away (live: **403**).
- **No overlaps.** Two open absences for one person may not share a day. The check takes an advisory
  lock on the person first, so two concurrent recordings cannot both pass it.
- **A delegate.** The delegate must be active and is never the absent person. A delegate cannot be
  the rep whose count it is, or whoever took the count. A delegate who is away too is passed over.
- **What it does to a request.** While an approver is away, `crm.count_adjustment_approvers` replaces
  them with their delegate, who decides with the standing `delegate`. With no delegate, the level is
  skipped at once and the next level up is asked, without waiting for the escalation period. This
  applies at every level, administrators included.
- **The floor.** If every administrator is away and nobody can take over, the administrators stay
  approvers. A request never ends with nobody able to decide it.
- **Four-eyes is untouched.** The database still refuses the rep and whoever counted, whatever list
  the chain produces (`four_eyes`). An absent approver is no longer an approver while away, so their
  own approval is refused (live: **403 `not_approver`**).
- **Who is told.** Recording or cancelling an absence re-asks the chain for every pending request at
  once and tells whoever it now names. The scheduler's existing tick does the same, so an absence
  recorded in advance reaches the delegate on its first day.
- **Which day.** Dates are compared with the database's date, as the territory history already is.

The approval routes and the queue are unchanged. `decided_as` gains `delegate`. Routes:
`GET /v1/absences[?rep=&upcoming=true]`, `GET /v1/absences/people`, `POST /v1/absences`,
`POST /v1/absences/:id/cancel`. The field app gains **Team → Absences** (English and Arabic), and the
approval queue says when the reader decides as somebody's delegate.

## 2. Letting more differences through takes two administrators

**What was missing.** One administrator could raise `auto_approve_units` or turn `controlled_always`
off, and so let differences through unreviewed. The change was attributed, but nobody had to agree.

**The rule.** These two changes now take two administrators, through 0062's proposal machinery: the
same `crm.config_proposal`, the same apply on approval, the same refusal of self-approval, the same
re-check of both people's grants. Raising the threshold (`increase`) and turning the controlled check
off (`to_false`) are four-eyes rules on `count_approval_policy`.

`PUT /v1/admin/samples/count-approval-policy` asks the database whether the change needs a second
person. If it does, it files a proposal for the whole policy as asked and answers **202**. The change
happens when another administrator approves it at `/v1/admin/four-eyes/:id/approve`. If it does
not, the change is written at once (**200**).

**Why lowering is a single signature.** Lowering the threshold, turning the controlled check back on,
and changing `escalate_after_hours` all make more counts wait, or change only how soon the next level
is asked. None of them stops somebody looking. The rule protects review, so a change that adds review
needs no second reviewer. Requiring one would slow down exactly the change a company makes after
finding a problem. This is the same reason 0062's write-off switch is four-eyed only when turned on.

**Two things the rule needed.**

- **A direction that compares with the value in force.** 0062's rules were `any_change`, `to_true`
  and `to_false`. 0091 noted it had no way to say "only an increase". 0230 adds `increase` and
  `decrease`. They compare the value being written with the row as it stands. When the value in force
  is unknown, the answer is "two people", which is the direction to fail in.
- **A first write judged against the defaults.** 0062 exempts a row's creation from four-eyes, on the
  grounds that a creation changes nothing. That is true of a mapping that did not exist. It is not
  true of a policy row whose absence *means* its declared defaults (threshold 0, controlled check on).
  Creating it at threshold 1000 raises the threshold. So a directional rule judges an INSERT against
  the table's declared defaults (`crm.config_change_declared_defaults`). An `any_change` rule keeps
  0062's exemption for a creation. The question a route asks before writing
  (`crm.four_eyes_required_for`) reads the row in force, or its defaults if it does not exist. In that
  case every rule applies, `any_change` included. The route cannot know whether the store will INSERT
  the row or seed it and UPDATE it (0091's offline policy does the second). Of the two possible
  mistakes, "needs two people" is the one to make.

The proposal is notified like any other (0063). The field app's settings screen says that raising the
threshold takes a second administrator, and shows "Proposed" when the server answers 202. Live: admin
1's raise to 5 was **202** with the policy still at 0. Admin 1's own approval was **409
`four-eyes-same-person`**. Admin 2's approval was 200, and the policy became 5. Lowering it to 2 was
**200** at once. Turning the controlled check off was **202**.

## 3. The reconciliation counts the count adjustments

**What was missing.** An approved count's adjustment is mirrored to the ERP as a signed `adjustment`
at the rep's custody location (0180). ADR-0005's reconciliation did not account for it. Worse, a
count that found units missing reached the ERP as a negative adjustment, and the write-off comparison
(ADR-0019) took every negative adjustment the CRM had mirrored as a write-off. So an approved count
showed up as a write-off nobody made.

**The rule.**

- **Write-offs.** The ERP side of the write-off comparison now counts only mirrors of the CRM's
  write-offs (`expiry_writeoff`), not every CRM mirror.
- **Count adjustments.** They get their own comparison, net per item:
  - the ERP side is what the ERP recorded at the location for the CRM's count mirrors;
  - the CRM side is what the CRM applied and sent to that location;
  - a mirror still on its way, within the usual grace period, is held aside.
  A difference is **`count_adjustment_differs`**, with both figures.
- **Dead letters.** A count adjustment the outbox gave up on is left out of the CRM side and reported
  on its own line, **`count_adjustment_not_delivered`**. The line names the transaction, the ERP's
  refusal code (and its shortfall, when the ERP named one) and whether units were found or missing.
  The existing `erp_refused_stock_*` line no longer lists it again.

The team screen shows both kinds in English and Arabic. Live, the approved adjustment of −3 was read
back from the ERP's movements. The reconciliation then reported nothing about counts or write-offs,
only the declared receipt the fixture used. A second approved count, of 8 units found, was marked
dead-lettered `stock_lot_required`, as the relay records a 422. The next run reported exactly one
`count_adjustment_not_delivered`, naming the refusal.

## 4. A rate through a third currency

**What was missing.** `crm.fx_quote` (0191) answered only from a rate between the two currencies
themselves. A company reporting in USD, with a request in KWD and rates KWD→EUR and EUR→USD, got no
conversion. The request was left out of every total and sent to marketing unconverted.

**The rule** (0231).

- **A direct rate wins.** 0191's answer, when there is one, is unchanged.
- **One third currency.** Otherwise the pair converts through one third currency, tried in order:
  1. the company's functional currency, a new optional marketing setting
     (`PUT /v1/admin/marketing/policy` `functionalCurrency`; omitted leaves it, `null` clears it);
  2. USD;
  3. EUR.
  There is no second hop.
- **One date for both legs.** Both legs must have a rate on the same date. The date used is the latest
  such date on or before the day asked. A cross rate built from two days' rates was quoted on no day.
  Each leg on that date is chosen by 0191's own precedence.
- **Exact arithmetic.** Numeric, never floating point. An inverse leg is `1 / rate` at numeric
  precision, and the product is rounded to the ten places every rate is stored at.
- **No path.** A pair with no path stays unconverted, as before, and is still named wherever it is
  left out.

**The basis is recorded.** `crm.fx_quote` returns `source = 'triangulated'`, `via` and both legs:
from, to, the rate as used, whether it was inverted, its source and its date.

- The budget list's reporting conversion and every cost line carry them.
- A marketing request's threshold stamp stores them, frozen with the rest of the stamp
  (`threshold_rate_basis`, and a CHECK that they are present exactly when the source is
  `triangulated`).
- The request screen and the budget screen show both legs, in English and Arabic.

Live:

- A 1000 KWD budget for October and November was shown as **3240.00 USD** at **3.24** through EUR.
  The legs were KWD→EUR 3.0 and EUR→USD 1.08, both of 2026-11-01. A later EUR→USD rate of 1.09 on
  2026-12-01 was correctly not used for a period that ends on 30 November.
- GBP→SAR, with a path through both USD and EUR on one date, went through USD (**4.6869141357**).
  With the functional currency set to EUR it went through EUR (**4.6938775510**).
- JPY→SAR had no answer.

## 5. The new notices have subjects

**What was missing.** `sample_count_awaiting_approval`, `sample_count_adjustment_decided` and
`hcp_licence_expiring` were raised with no subject. Retention therefore pruned them at the normal
horizon even while the request was still waiting or the licence still running out.

ADR-0018 described the gap as "the inbox does not hide a notice…". For every notification kind, the
subject check is retention's, not the inbox's: the inbox shows what it holds, and
`crm.notification_subject_open` decides whether a notice outlives its horizon. This closes it the
way every other kind is closed.

- **The count notices' subject is the request** (`crm.sample_count_adjustment`). It is open while
  the request is pending, or rejected with the count still open for a recount and no newer request.
- **The licence notice's subject is the licence** (`crm.hcp_licence`). It is open while
  `crm.hcp_licences_expiring` still lists it at the company's warning window, so a renewal on the
  register closes it.
- **0084's two branches.** 0232 also restates `crm.notification_subject_unknown`, which 0084's two
  branches (`sample_issue`, `sample_reconciliation`) had not been added to. Retention had been counting
  their notices as pointing at an unknown table.

The existing coverage test compares every producer's `subjectTable:` with the branches the database
runs. It now covers the three kinds, and it gains a check that `notification_subject_unknown` calls
no branched table unknown.

## Upgrade

Apply 0230, 0231 and 0232 in order. Existing tenants keep their policy as it is. The first raise after
the upgrade needs a second administrator. Existing marketing requests keep their stamp, with no basis
(they were never triangulated). No functional currency is set, so triangulation tries USD, then EUR.

## Verified

- **Contract tests on PostgreSQL 16 as `crm_app` with RLS on.** Every migration applied from an empty
  database (`scripts/setup-test-db.sh`, 123 migrations). New tests cover:
  - absences: a level skipped at once and given back on cancellation; a delegate deciding and being
    told; a delegate who is the rep, the counter, or away themself, passed over; every manager away,
    then the administrator away too; and who may record, overlaps, freezing and deletion;
  - the two-person rule: raise and turn-off refused alone and applied with a second administrator;
    lower and turn-on at once; through the API, a self-approval refused;
  - count adjustments: not a difference once recorded or while on the way; a different ERP quantity
    reported as its own line, not as a write-off; a dead-lettered one named with its refusal;
  - triangulation: the latest common date rather than two days' rates; USD before EUR, and the
    functional currency before both; no path unconverted; the KWD request's stamped legs and their
    freezing; and the existing budget test, whose AED request under a EUR budget now converts through
    USD (750.00 EUR) where it used to be listed as unconvertible;
  - subjects: the count request open while pending and while a rejected count awaits a recount, and
    closed once recounted; the licence open while running out and closed by a renewal; the coverage
    test over every producer.
  - Composite foreign keys probed for `rep_absence`'s four references.
- **The full suite** (`pnpm test`): 4139 of 4141 tests pass, in 201 files. The two failures are the
  SMTP "connect that never completes" tests, which fail in this sandbox before and after this change.
  In one earlier run two scheduler tests timed out under the sweep's load; they pass on their own and
  passed in the final run.
- **The field app**: the absence form's body and refusals, the absence list and the delegate standing
  in English and Arabic, both legs of a triangulated rate on a request and a budget, and the two new
  reconciliation lines.
- **Typecheck.** `tsc --build`, the field app's typecheck and `scripts/typecheck-tests.sh` are clean.
- **Live**, on PostgreSQL 16, a throwaway database with every migration:
  - the real API binary, as `crm_app`, authenticated by an identity-provider stand-in that publishes
    an RSA key as a JWKS;
  - a rep with stock and an ERP custody location, a supervisor managing the rep's territory, a senior
    manager over the region, a stock keeper, two administrators and a marketing approver;
  - the ERP's side of the reconciliation played by the library calls the scheduler makes (ingesting
    the location's movements, marking an outbox row dead as the relay does, `reconcileAll`), with the
    result read through the API's team reconciliation route.

  The live run showed:
  - A count of 17 of 20 waited, in the supervisor's queue as `supervisor`. The rep's attempt to record
    the supervisor away was 403. The supervisor's own absence was 201 and told one approver. The
    request moved to the senior manager as `escalated`, the senior manager had the notice (subject
    `crm.sample_count_adjustment`), and the absent supervisor's approval was 403.
  - The absence was cancelled. Naming oneself as delegate was 422. An absence naming the stock keeper
    put the request in the stock keeper's queue as `delegate`, and out of the senior manager's. The
    rep's own approval was 403. The stock keeper's approval was 200, `decided_as: delegate`, with the
    ERP mirror enqueued.
  - The policy and reconciliation results are in §2 and §3, the conversions in §4. The API logged no
    error.
- **Not verified:** anything against a real ERP; the relay's own delivery of a count adjustment (it is
  ADR-0018's live result and unchanged here); the field screens in a browser (their strings and logic
  are unit-tested).

## Open

- **An absence is a date range, not hours.** A manager away for an afternoon still holds a request
  until the escalation period passes.
- **A delegate is named per absence, not per kind of approval.** The same person takes over every
  stock-count request. Nothing else in the CRM reads the absence calendar yet. Marketing approvals
  and four-eyes proposals still wait for whoever is named.
- **A proposal applies the policy as asked.** If one administrator changes the escalation period while
  a raise waits, approving the raise writes the period the proposal carried. The approver sees all
  three figures, but nothing warns that the period has changed since.
- **Aggregates show no basis.** A total that includes triangulated amounts (the doctor's annual cap
  check, the pending estimate on the cost card, report totals) shows the total, not each conversion's
  legs. Each line and each request's stamp do.
- **The disclosure export** (ADR-0021) converts with `crm.marketing_fx`, which now triangulates, but
  it stores no basis for a triangulated amount.
- **One hop.** A pair that needs two third currencies stays unconverted.
- **A stand-in ERP for the count reconciliation.** The live run played the ERP's read-back with the
  library calls the scheduler makes, not with the scheduler and a stand-in ERP.
