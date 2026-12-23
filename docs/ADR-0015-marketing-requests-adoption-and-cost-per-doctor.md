# ADR-0015: Marketing requests, adoption stages, and what a doctor costs

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-21) |
| **Date** | 2026-12-21 |
| **Related** | ADR-0004 (call plans), ADR-0009 (sample custody), the expense claims of 0079, the notification stack (0040s), CrossEngin's ERP `Item` standard cost |
| **Migration** | `0145_marketing_configuration.sql`, `0146_marketing_requests.sql`, `0147_adoption_stages.sql`, `0148_cost_per_doctor_registers.sql` |
| **Verified** | contract tests on PostgreSQL 16 as `crm_app`; the real API binary against a fresh cluster, end to end (below) |

A rep who wants to put a doctor on a congress, a CME meeting or a speaker programme had no way to
ask in the CRM: the request went by mail, the approval lived in someone's inbox, and nothing joined
what was spent on a doctor to whether the doctor came to prescribe. This records three things the
CRM now holds, and the two figures it computes from them.

1. **A marketing request** for a doctor, approved by the rep's manager and then by marketing, never
   by the person who asked, inside a budget, and closed with what it actually cost.
2. **An adoption stage** per doctor and product, recorded by the rep with a date and a reason, kept
   as history.
3. **What a doctor costs** in a period, and **what converting one costs**: doctors targeted,
   converted, the rate, the spend, CAC and the time it took.

---

## 1. Marketing requests

### What a request is

`crm.marketing_request`: the rep, the account and the doctor (ERP Account and Contact ids, with the
doctor's name as the rep typed it), the product (ERP `Item`), optionally the visit it came out of,
a type (`congress_sponsorship`, `cme_meeting`, `speaker_programme`, `materials`, `extra_samples`,
`other`), a planned date, an estimated cost and its currency, and a justification.

It also carries the **transfer-of-value** fields a disclosure needs: the EFPIA category
(`donation_grant`, `event_registration`, `event_travel_accommodation`, `event_sponsorship`,
`fee_for_service`, `fee_for_service_expenses`, `other`), who is paid (`hcp`, `hco`, `third_party`)
and the doctor's country. The category defaults from the type (a congress is a registration, a
speaker is a fee for service) and the rep may change it: a congress paid as a grant to the hospital
is a grant.

States: `submitted` → `approved` → `completed`, with `refused` and `cancelled`. A request is never
deleted; the one exception is the erasure of a tenant the ERP has deleted.

The database decides what it can: when a request is filed, a trigger checks that the rep covers the
account today, that a named visit is the rep's own visit to that account and doctor, stamps the
account's territory, and stamps the approval chain (below). The API checks the product is in the ERP
mirror. Filing is **online only**: the form generates the request id in the browser so a retried
submit files once, but a request is not queued in the outbox, because every refusal that matters
(budget, cap, chain) needs the server's answer at the moment of filing.

### The approval chain

`crm.marketing_policy` (one row per company, written by an administrator with a reason) says whether
the **manager** step and the **marketing** step are required, and optionally a **threshold**: the
marketing step only for estimates at or above it, in the reporting currency. A policy with no step is
refused by a CHECK, and a threshold that takes the only step away leaves the manager step.

The chain is **stamped onto the request when it is filed** (`required_steps`), not looked up later,
so changing the policy never moves the goalposts for a request already in it. An estimate the
threshold cannot convert (no rate) is sent to marketing: failing open would let a currency nobody
entered a rate for skip a step.

- **Manager step:** anyone who supervises the requester today (`crm.rep_can_supervise`, the same
  supervision every other team read uses).
- **Marketing step:** an active **marketing approver**. There is no new role; `crm.marketing_approver`
  is a list of reps an administrator names (with a reason), because the people who sign marketing
  spend are a company's choice and the role set is shared with the ERP.

**Four-eyes is held in the table, not in the handler.** CHECKs refuse a manager decision or a
marketing decision by the requester, and a marketing decision by the person who signed the manager
step. So a manager who is also a marketing approver signs one step, not both. Refusing takes a
reason (10 characters or more); a refusal ends the request. Live, a self-approval is
`403 "a marketing request may not be approved or refused by the rep who filed it"`, and a marketer
who tries to sign before the manager is told whose step it is.

**Notifications.** Filing, and each approval that leaves a step, raises
`marketing_request_awaiting_decision` to whoever can decide the next step (the requester's
supervisors, or the marketing approvers); a refusal or the final approval raises
`marketing_request_decided` to the requester. Both are added to `NOTIFICATION_KINDS` and to the
database's `crm.notification_kinds()`, and have English and Arabic push titles.

### Budgets

`crm.marketing_budget`: an amount and currency for a **product**, optionally for one **territory**,
over a **period** (start and end dates). Two active budgets for the same product and territory may
not overlap (a trigger), so "the budget" a request draws on is never ambiguous. Administrators and
marketing approvers manage them, with a reason.

A request draws on every active budget whose product, period and territory (or no territory) cover
it. What a budget has **committed** is every request in a committed state (`submitted`, `approved`,
`completed`) under it, at its **actual** cost once recorded and its **estimate** until then, each
converted into the budget's currency at the rate for the request's date. Filing locks the matching
budgets (`FOR UPDATE`) first, so two requests filed at once against the last of a budget queue and
the second sees the first. A request that would take a budget past its amount is refused naming
what is left:

> `409 marketing budget exceeded: the product budget has 1000.00 USD left of 3000.00 and this asks for 1650.00`

With `require_budget` on, a request no budget covers is refused; it is off by default, because a
company that has not entered budgets must still be able to ask. A request (or another request under
the same budget) whose currency has no rate into the budget's currency is refused too — a ceiling
that cannot be added up is not one, and the remedy is to enter the rate.

### The annual cap per doctor

`hcp_annual_cap` (optional, in the reporting currency) limits the value transferred to one doctor in
a calendar year (the year of the request's planned date). It counts every committed request for the
doctor that year, at actual cost once recorded and estimate until then, plus the expense claims that
name the doctor in a reportable state that year and are not the evidence of a request (counting
those would count one payment twice). **Samples are not counted**: they are not a transfer of value
under the EFPIA code. Live: `409 this would take the value transferred to the doctor in 2026 to
2610.00 USD, above the company's annual cap of 2500.00`.

### The actual cost

Once an approved request has happened, the requester (or someone who supervises them) records the
actual cost, its currency, the date it was spent (not in the future), an optional invoice reference,
and optionally **the expense claim that paid it**. That claim must name the same doctor and be in a
state the company has agreed to bear (approved, posted, reimbursed); the receipt is the claim's own
attachment (0033), so the request carries no attachment of its own. A claim evidences at most one
request (`UNIQUE (tenant_id, expense_claim_id)`). Recording the actual completes the request.

## 2. Adoption stages

**"Converted" is the stage the rep records, not a sales figure.** The CRM has no prescription data,
and the ERP's sales are to pharmacies and distributors, not to the doctor who wrote the
prescription. The rep's judgement is what the company has, and the report says that is what it
counts.

The default ladder per doctor and product is `not_aware → aware → trial → occasional → regular`,
with `regular` the converted stage, plus `lost`. A company may replace it (`crm.adoption_stage`,
administrator with a reason): codes, an order, English and Arabic names, exactly one active
converted stage (a deferred constraint trigger, so the flag can move within one replacement), and a
lost stage that is not converted. `crm.adoption_stages()` answers the company's list or the default,
so no reader needs to know which.

**History, not a current value.** `crm.hcp_adoption_event` is append-only: each stage recorded is a
row with the date it took effect (not in the future), a reason, and who recorded it, and the current
stage is the latest. A conversion is a dated fact — "moved into the converted stage on 2026-11-04" —
which is what a rate and a time to conversion are computed from. Whether a stage counts as converted
is **stamped on the event** when it is recorded, so editing the list later does not rewrite who was
converted last quarter. Only a rep who covers the doctor's account may record a stage. Managers see
their team's stages (`GET /v1/marketing/team/stages`) and the doctor page shows the full history to
anyone who can see it.

## 3. What a doctor costs

One function produces the **spend lines**; the cost card is the lines for one doctor and the report
is the lines for the targeted doctors, so a doctor's card always agrees with the doctor's share of
the report. Three kinds, each read where it already lives and none copied, all read-only:

| Kind | Read from | Amount |
|---|---|---|
| **Sample** | sample disbursements naming the doctor (0017) | quantity × the item's **standard cost** from the ERP mirror (`crm.product_snapshot.standard_cost`, synced from ERP `Item`), in the item's cost currency |
| **Expense** | expense claims naming the doctor (0079) in a state the company bears (approved, posted, reimbursed) | the claim's amount, unless it is the evidence of a marketing request — then counted once, as the request |
| **Marketing** | completed marketing requests for the doctor | the **actual** cost, on the day it was spent |

Approved requests not yet spent are shown beside the total as **committed**, at their estimates, and
are never added into it.

**Currency.** Each company picks a **reporting currency** (the policy); until it does, the card and
the report refuse, naming the setting, rather than add dirhams to dollars. Exchange rates are entered
by an administrator (`crm.marketing_fx_rate`: from, to, valid from, rate); the rate for a line is the
latest one valid on the line's date, and an inverse rate is used when only the reverse pair was
entered. Each line is converted at the rate for its own date and rounded to the cent. A line with no
rate is **unconverted**: listed per currency and left out of every total, never converted at a
guess. A sample whose item has no standard cost is **uncosted** and listed likewise.

**Standard cost is today's.** The mirror holds the ERP's current standard cost, not its history, so a
sample handed out in March is costed at today's figure. The card says so.

## 4. Acquisition cost and conversion

`GET /v1/reports/acquisition?from&to[&itemId][&scope=team|tenant][&format=csv]` and the definitions
at `GET /v1/reports/acquisition/definitions`, which the report screen shows as its help text, in both
languages. The figures:

- **Unit:** a doctor–product pair (an ERP Contact and a product).
- **Targeted:** pairs where an approved call plan (approved, or approved and later superseded) whose
  cycle overlaps the period names the doctor as a target and lists the product.
- **Converted:** targeted pairs whose stage moved *into* the converted stage on a date inside the
  period (from any other stage, or as the first stage recorded). A pair converted twice counts once.
  Conversions of pairs no plan targeted are reported as a count and not counted.
- **Conversion rate:** converted ÷ targeted, four decimal places; blank when nothing was targeted.
- **Product spend:** samples of the product to the doctor plus completed marketing requests for the
  product for the doctor, dated inside the period, in the reporting currency.
- **Other spend:** expense claims naming a targeted doctor in the period. A claim names no product,
  so it is counted per doctor in the totals and in the rep and territory rows, and not in product
  rows.
- **Total spend:** product + other.
- **CAC:** product spend ÷ converted pairs; **CAC (total):** total spend ÷ converted pairs. Blank when
  nothing converted.
- **Average days to conversion:** for each converted pair, the days from the first stage recorded
  after its previous conversion (or ever) to the conversion, averaged. A pair whose first record is
  already the converted stage has no start and is left out of the average (and counted as such).
- **By rep:** a rep's row covers the pairs that rep's own approved plans targeted, and only the spend
  that rep recorded on them. A pair targeted by two reps appears in both rows; the total counts it
  once.
- **By territory:** the territory the target account belonged to at the end of the cycle (or of the
  period, if earlier). **By product:** the product's pairs.

**Who sees what.** `scope=team` (the default) is the caller and everyone they supervise today;
`scope=tenant` is for administrators, compliance and marketing approvers, and refused for anyone
else.

**CSV.** `format=csv` answers `{filename, contentType: "text/csv", csv}` rather than raw bytes,
because the router answers JSON on every route; the screen turns it into a download. Each row carries
its section (total, rep, territory, product), and the currency is in the column names.

## 5. Screens

In `apps/field`, English and Arabic: **My requests**, **Approvals** (the queue), the **request form**
(from a doctor's page, or "Ask for marketing support" on a visit, which carries the visit and the
account), a request's page (approve, refuse, cancel, record the actual cost), a **doctor page**
(`/doctors/:account/:contact` — current stage per product, record a stage, the history, the cost
card with its own period, and the doctor's requests), a **doctor finder**, the **report** (with the
definitions, the team's recent stage changes and the CSV download), and **Marketing settings** for
administrators and approvers (policy, approvers, rates, stage list, budgets).

There is no contact mirror in the CRM yet, so a doctor is opened by account and ERP contact id, with
the name as typed. The finder says so.

## 6. Data

All seven tables are tenant-scoped with RLS, composite `(tenant_id, …)` foreign keys, and
`crm.data_disposition` = `erase` (a request and a stage history are personal data about a doctor and
go with the tenant). The configuration tables (policy, approvers, rates, budgets, stage list) require
a change reason. The ERP ids they hold (account, contact, item) are in the ERP reference register.

## Verified live

The real API binary as `crm_app` against a fresh PostgreSQL 16 cluster, OIDC sign-in against a local
JWKS, one tenant seeded with a rep, their manager, a marketer, two administrators, an account, a
product at a standard cost of 2.50 USD, an approved call plan targeting two doctors for that product,
a disbursement of 4 to doctor 1 and an expense claim of 100 EUR naming them:

- the policy (reporting currency USD) and an approver set by one administrator, a EUR→USD rate of
  1.1, a budget of 3000 USD by the marketer; a rep refused when trying to create a budget;
- a request of 2000 USD stamped `[manager, marketing]`; the rep's own approval refused (403); the
  marketer refused before the manager signed (403, naming the step); the manager's approval leaving
  the marketing step; the marketer's approval completing the chain; three notifications to the
  manager, the marketer and the rep;
- a request of 1500 EUR refused: **1000.00 USD left of 3000.00, this asks for 1650.00** (1500 × 1.1);
- a request of 500 USD for the same doctor refused by the cap: 2000 committed + 110 (the 100 EUR
  claim) + 500 = **2610.00 > 2500.00**;
- the actual cost of 1800 USD recorded; the request `completed`; the budget then **1800.00
  committed, 1200.00 left**;
- stages aware (2026-10-01) → trial (2026-10-20) → regular (2026-11-10), the last converted; a future
  date refused (422); the manager seeing the history;
- the cost card: samples **10.00** (4 × 2.50), expenses **110.00** (100 EUR × 1.1), marketing
  **1800.00**, total **1920.00**;
- the report for Q4: 2 targeted, 1 converted, rate **0.5000**, product spend **1810.00** (10 + 1800),
  other spend **110.00**, total **1920.00**, CAC **1810.00**, CAC (total) **1920.00**, **40.0** days
  to conversion (2026-10-01 to 2026-11-10); the same figures in the CSV; `scope=tenant` refused to
  the rep.

The contract tests (`packages/api/src/marketing.contract.test.ts`) assert the same figures, and the
composite-FK test probes all eleven new tenant-scoped references.

## Open

- ~~**No cost history.** Samples are costed at today's standard cost. A sample cost snapshotted at
  disbursement, or the ERP's cost history, would fix it.~~ Closed by ADR-0019 §1: each disbursement
  keeps the cost it was recorded at, and one recorded before keeps being costed at today's cost, by
  name.
- ~~**No contact mirror.** Doctors are opened by ERP contact id; a doctor list, search and the doctor's
  name from the ERP wait for one.~~ Closed by ADR-0017 (0170): the mirror holds names, and the doctor
  list replaces the finder that asked for an id.
- ~~**The threshold uses today's rate** for the estimate, not the planned date's.~~ Closed by ADR-0019
  §2: the ERP's rate for the planned date, or the nearest earlier one, stamped on the request.
- **A rep with no supervisor** cannot get past a manager step; the request waits and can be
  cancelled. A company in that shape should turn the manager step off.
- ~~**Budgets are not converted when the reporting currency changes**; each keeps its own currency.~~
  Answered by ADR-0019 §3: a budget keeps its own currency on purpose, and every budget is also shown,
  and totalled, in the reporting currency.
- ~~**The visit link does not carry the doctor**: the visit screen's model does not hold its contact,
  so the form asks for it.~~ Closed by ADR-0017: the visit carries its `erp_contact_id`, and the
  request form opened from it names the doctor instead of asking.
- ~~**Disclosure export** (the EFPIA template) is not built; the fields it needs are recorded.~~ Closed by
  ADR-0021: a per-year, per-country export in the template's structure, with consent, an approval step
  and final exports that never change.
- **Expense claims carry no product**, so they are counted per doctor and never per product.
