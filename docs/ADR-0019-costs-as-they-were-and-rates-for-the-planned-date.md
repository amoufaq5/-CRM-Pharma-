# ADR-0019: Costs as they were, rates for the planned date, budgets across currency changes, and expired promotional material through the mirror

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-23) |
| **Date** | 2026-12-23 |
| **Closes** | ADR-0015's open items *no cost history*, *the threshold uses today's rate* and *budgets are not converted when the reporting currency changes*; ADR-0016's open item *an expiry write-off of promotional material is not passed through the mirror* |
| **Related** | ADR-0009 (sample custody and the ERP mirror), ADR-0015 (marketing requests and cost per doctor), ADR-0016 §13 (an unwitnessed write-off is named); CrossEngin's `Currency` and `ExchangeRate` (its ADR-0503, ADR-0529) and `StockMovement` `adjustment` (its ADR-0522) |
| **Migrations** | `0190_a_disbursement_keeps_its_cost.sql`, `0191_the_erp_rates_reach_the_crm.sql` |
| **Verified** | contract tests on PostgreSQL 16 as `crm_app` with RLS on; the real API and scheduler binaries against a fresh cluster and a stand-in ERP, upgrading a database that already held a disbursement (below) |

ADR-0015 shipped three figures with a known flaw each: a sample was costed at today's standard cost,
a marketing request's threshold was judged at today's exchange rate, and a budget was never shown in
the reporting currency. ADR-0016 left one custody gap: the nightly sweep wrote off expired
promotional material and never told the ERP, so the ERP went on counting it. This ADR closes all four.

## 1. A disbursement keeps its cost

`crm.sample_transaction` gains `unit_cost` and `unit_cost_currency` (0190). A trigger fills them when
a **disbursement** is inserted, from the product mirror's standard cost and currency at that moment,
and ignores whatever the caller sent: the cost is a fact about the mirror at the time of recording,
not something a client may supply. Any other movement keeps both null, and a CHECK holds that the
two columns are set together and only on a disbursement. The mirror's figure is the ERP's standard
cost as last synced; the ERP keeps no cost history the CRM can read, so this is the closest record
there is of "what it cost when it was given".

The cost card and the acquisition report value a sample at its recorded cost. A disbursement recorded
before 0190 has none, and is valued at today's cost, as before — but it is no longer mixed in silently.
Each sample line carries `costBasis: "at_disbursement" | "current"`, and the card and the report carry
`costedAtCurrentCost: {lines, amount}`, which the phone screens state ("1 sample line(s), 12.00 of
the total, were recorded before the CRM kept a sample's cost and are costed at today's standard
cost"), in English and Arabic. Nothing back-fills the old
rows: a guessed historical cost would be presented as a recorded one.

## 2. The threshold is judged at the planned date's rate

The ERP's `Currency` and `ExchangeRate` now reach the CRM through the sync, as `crm.currency_snapshot`
and `crm.exchange_rate_snapshot` (0191), read with the client's served slug, so `currencys` and the
ERP's newer `currencies` both work. `crm.fx_quote(from, to, on)` answers the rate for a day and says
where it came from:

- the same currency is rate 1;
- otherwise the latest rate dated on or before the day, from the ERP's mirror or from the rates the
  company entered under marketing settings, in either direction (an inverse rate is used as `1/rate`);
- on the same date the ERP's rate wins over the company's, a direct rate over an inverse, a `manual`
  ERP rate over a provider's and a peg last, `spot` over the other rate types;
- no row when nothing exists on or before the day. There is no triangulation through a third currency.

`crm.marketing_fx` now answers through it, so every conversion that already used the company's rates
(the cost card, the report, the budget and cap checks) also sees the ERP's. That changes one earlier
behaviour on purpose: a newer inverse rate now beats an older direct one, where before the direct
company rate always won.

When a request is filed and the policy sets a threshold, the request is stamped with the quote for its
**planned date**: `threshold_estimate`, `threshold_rate`, `threshold_rate_on` and
`threshold_rate_source`, all or none. A planned date in the future has no rate yet, so the latest rate
is used, and the request says so (`plannedInFuture`). An estimate that cannot be converted still sends
the request to marketing, as before. The stamp is frozen with the request: an update that changes it is
refused. The API returns `threshold: {estimate, rate, rateOn, source, plannedInFuture, nearestEarlier}`
and the request screen shows the sentence.

## 3. Budgets keep their own currency, and are shown in the reporting currency

Two answers were possible when a company changes its reporting currency: convert every budget, with an
audit row per conversion, or keep each budget in the currency it was set in and convert when reporting.
**We keep each budget in its own currency.** A budget is money someone approved in a currency; rewriting
it at whatever rate held on the day of a settings change would change the approved figure and lose the
original, and a second settings change would compound the rounding. Converting at read time is
consistent with how every other figure in ADR-0015 is reported.

Each budget in `GET /v1/marketing/budgets` gains `reporting: {currency, rate, rateOn, source, amount,
committed, remaining}`, converted at the rate for the period's end, or today if the period has not
ended. The response gains `totals`: the active budgets that convert, summed in the reporting currency,
and `unconverted`, the ones no rate converts, listed by currency rather than left out silently.
Committed amounts stay as before, each request converted into the budget's own currency at its planned
date; a request no rate converts is still listed as unconvertible on that budget.

## 4. Expired promotional material reaches the ERP

When the sweep writes off promotional material past its date, under the tenant's two-person setting
(0062), the write-off now goes through the same mirror as every other movement: an outbox row for the
ERP's `StockMovement` of type `adjustment`, with a **negative** quantity, at the rep's custody location,
naming the lot in the reason (the ERP permits no lot, expiry or serial fields on an adjustment). A
person's write-off of promotional material is mirrored the same way. The sweep's log line gains
`writeOffsMirrored`. A rep with no custody location is not mirrored, as for any other movement: the
ERP's books stopped at the warehouse door for that rep.

Not a `destruction`: the ERP requires a witness for that, and promotional material has none and needs
none. A drug sample's write-off is unchanged from ADR-0016 §13: still unmirrored, still named
`unwitnessed_write_off`, now worded as a drug sample's.

The reconciliation compares write-offs as it compares disbursements and destructions: the CRM's mirrored
write-offs against the ERP's adjustments **that are the CRM's own mirrors** at the location. An
adjustment the ERP made itself (a stock count) is already in the balance comparison and is not counted
twice. A difference is the new finding `write_off_differs`, shown to the manager in English and Arabic.
The ERP may refuse an adjustment on an item with per-lot rules; that surfaces as an ordinary refused
mirror, the same as any other.

## Upgrade order

The migrations must run before the new scheduler starts, as they always do in the deploy: the new
binary against a database without 0191 fails the two new snapshots (`relation
"crm.currency_snapshot" does not exist`) while the other snapshots still sync, seen in the live run
below.

## Verified

- Contract tests on PostgreSQL 16 as `crm_app` with RLS on: the cost snapshot and the
  current-cost labelling through the API, the threshold at the planned date and at the latest rate
  for a future date, the frozen stamp, `crm.fx_quote` (company rate before the ERP's first rate, an
  inverse ERP rate, no rate), budgets in their own currency with converted totals and an unconverted
  budget, the sweep mirroring a promotional write-off and not a rep with no location, and the
  reconciliation's `write_off_differs` ignoring an ERP adjustment that is not the CRM's. The full
  suite: 3947 passed; the two SMTP "connect that never completes" tests fail in this sandbox before
  and after, and two scheduler tests time out only under the full sweep's load and pass on their own.
- `tsc --build`, `scripts/typecheck-tests.sh` and the field app's typecheck clean.
- Live, the real API and scheduler binaries as `crm_app` against a fresh cluster, the scheduler on the
  static development ERP token against a stand-in ERP serving the CRM's committed schema capture (on
  ports 45733/45734, because another run held 45723):
  1. The database was built **without** 0190/0191 and a disbursement of 4 leaflets recorded; then the
     migrations were applied. A second disbursement of 2 was stamped `2.5000 USD` from the mirror; the
     first kept no cost. The ERP's standard cost was raised to 3.00 and resynced. The cost card:
     samples **17.00** — the old line **12.00** (4 × 3.00) marked `current`, the new **5.00**
     (2 × 2.50) marked `at_disbursement` — and `costedAtCurrentCost` `{lines: 1, amount: "12.00"}`.
  2. The sync brought three currencies and three ERP rates (AED→USD 0.27 on 2026-11-01 and 0.2723 on
     2026-12-01, EUR→USD 1.08). AED 3000 planned 2026-11-20: **810.00** at 0.27 of 2026-11-01, manager
     only. AED 3700 planned in April 2027: **1007.51** at 0.2723, `plannedInFuture`, manager and
     marketing. AED 3000 planned 2026-10-20, before any ERP rate: no estimate, both steps.
  3. Budgets: 3000 USD (committed **810.00** from the AED request), 1000 EUR for Q3 shown as **1100.00**
     at the company's 1.1 (the ERP's first EUR rate is later than the period's end), and 500 SEK left
     unconverted; totals **4100.00** USD, committed 810.00, remaining 3290.00, SEK listed by name.
  4. The sweep wrote off 20 expired leaflets (`autoWrittenOff=1 writeOffsMirrored=1`), the relay
     delivered an `adjustment` of **−20** at the rep's custody location, the issue poll read it back
     and the reconciliation found no write-off difference. A second box of 20 was written off with the
     stand-in recording 3 fewer: the reconciliation reported **`write_off_differs`, the ERP 37, the
     CRM 40**, and notified the manager.
- Not verified: anything against a real ERP; whether a real ERP accepts the adjustment for an item it
  tracks per lot (ADR-0522's guards); the screens in a browser (their strings and logic are tested).

## Open

- **Costs before 0190 stay at today's cost.** They are named, not corrected; the ERP has no cost history
  to read them from.
- **The recorded cost is the mirror's**, so a disbursement synced against a stale product mirror keeps
  a stale cost. The snapshot's freshness says how old it was; the cost does not.
- **No triangulation.** A pair with no rate in either direction, directly, is unconverted even if both
  currencies have a rate into a third.
- **An adjustment the ERP refuses** for a per-lot item leaves the write-off as a refused mirror; the ERP
  side has no custody write-off type, which stays open in ADR-0009.
- **A budget's converted figure moves with the rate** until its period ends. That is the decision above,
  and it means last month's dashboard and this month's can differ for an open period.
