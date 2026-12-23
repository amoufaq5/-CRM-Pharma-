# ADR-0005: A rep confirms stock the warehouse issued; they never create it

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-16) |
| **Date** | 2026-12-16 |
| **Supersedes** | the rep-callable `POST /v1/samples/receipts` (0017), which let a rep declare stock into their own bag |
| **Related** | ADR-0001 (the ACL, the outbox and the relay), ADR-0002 (the CRM is an ERP agent; the ERP cannot push) |
| **Migrations** | `0082_a_receipt_confirms_an_issue.sql`, `0083_a_controlled_unit_is_counted_one_by_one.sql`, `0084_what_the_erp_issued_and_what_came_back.sql` |
| **Verified** | contract tests against PostgreSQL 16 (see *Verified*); the field app's screens in Chromium at 390px, English and Arabic |

## Context

Until now a rep put stock into their own custody by saying so: `POST /v1/samples/receipts`
took a lot, a quantity and a depot from the rep's device and wrote a `receipt`. Nothing tied
that to anything the warehouse did. A rep could receive what was never shipped, the CRM then
mirrored the receipt to the ERP as an `issue` at the depot — so the CRM's word became the
warehouse's stock movement — and the only reconciliation was a person noticing.

The owner's decision is short: **reps must not create or adjust stock. They only confirm
receipt of stock issued to them.** The warehouse is the authority for what left it; the rep
is the authority for what physically arrived; a manager decides when the two disagree.

The ERP's `StockMovement` constrains how that can be built, and the constraints are not ours
to remove (this ADR does not change the ERP):

- it carries **no lot, no expiry and no serial** — only item, warehouse, type, quantity,
  `reference` and a free-text `reason`;
- it is filterable by `item_id` and `warehouse_id` only, and sortable by nothing, so there is
  no "since" to poll with;
- the two halves of a transfer between warehouses are two rows linked only by `reference`;
- the ERP refuses a movement that would take a warehouse below zero with
  `422 stock_insufficient`;
- the ERP cannot push (ADR-0002), so the CRM learns of an issue only by polling.

## Decision

### 1. Stock enters a rep's custody only by confirming an ERP issue

- **A rep's custody location is an ERP warehouse.** `crm.rep_stock_location` maps each rep to
  one ERP warehouse (unique per tenant; administrator-only, attributed under 0061). The
  warehouse issues samples to a rep the way it issues anything: a `transfer_out` at the depot
  and a `transfer_in` at the rep's location, sharing a `reference`.
- **The CRM polls each location** (`sample_issue_poll`, every 15 minutes, through the ACL's
  `ErpClient`), copies every movement it sees into `crm.sample_erp_movement`, and turns each
  new `transfer_in` into a pending **issue** (`crm.sample_issue`), with the depot read off
  the paired `transfer_out`. One location the ERP refuses to list does not lose the others:
  each location is its own savepoint.
- **Lot and expiry travel in the movement's `reason`, in one fixed shape:**
  `lot:<number> exp:<YYYY-MM-DD>`. This is a convention the warehouse must follow, because
  the ERP has nowhere else to put them (follow-up **F1**). A lot the CRM already knows is
  matched; a new lot of a known item inherits its kind and its controlled flag. A movement
  without a readable lot, or of an item the CRM has never seen, is still recorded — the
  location really did receive stock — as `awaiting_lot`, and a manager names the lot
  (`POST /v1/team/samples/issues/:id/lot`) before anybody can confirm it.
- **The rep confirms or reports.** `POST /v1/samples/issues/:id/confirm` writes the receipt
  from the **issue's** lot and quantity — the body carries neither — so a confirmation cannot
  receive more, less or other than was issued. `POST /v1/samples/issues/:id/discrepancy`
  reports `short`, `damaged`, `wrong_lot` (naming the lot that came) or `wrong_expiry`
  (naming the expiry on the packs) and writes **nothing** to the ledger; the rep's
  supervisors are notified (`sample_issue_disputed`).
- **A manager resolves a dispute**, never the rep who reported it (enforced by a CHECK and by
  the route): `accept_reported` receives what the rep said arrived, `confirm_issued` receives
  everything issued, `nothing_received` receives nothing. The resolution is written onto the
  issue and the receipt names it.
- **The database refuses a receipt that names no issue**, unless a *different* person
  declared it with a reason (`sample_tx_receipt_provenance`, `sample_tx_declaration_fields`,
  added `NOT VALID` so existing rows stand and every new row is held to it). A trigger checks
  that a receipt naming an issue is for that issue's rep, lot and quantity.
- **The declared receipt survives as the audited exception.** `POST /v1/samples/receipts` is
  now administrator- and compliance-only, requires a `reason` of at least ten characters, and
  refuses a declaration into the caller's **own** custody. It is for stock the warehouse
  issued without a movement the CRM can see (a location not yet mapped, an ERP outage). It is
  still mirrored to the ERP as an `issue` at the depot, because in that case the ERP really
  does not know. An issue-confirmed receipt is **not** mirrored: the ERP's own movements are
  where it came from, and mirroring it would issue the same stock twice.

### 2. Controlled substances are counted unit by unit

A lot flagged `controlled` (only a `drug_sample` may be, by CHECK) is held as units, one row
per serial in `crm.sample_unit`, with an append-only `crm.sample_unit_movement` beside it.

- Every movement of a controlled lot names its serials, and **the serials must number the
  quantity**: a hand-over of 2 names 2 units the rep holds. A receipt names the serials read
  off the packs; a transfer moves those units to the receiver's custody (in transit, then
  held); a recall brings them back; a return, a destruction and an expiry write-off take them
  out of custody.
- **A destruction requires a witness** — a second, different rep — recorded on the unit's
  movement.
- **A deferred constraint trigger reconciles at commit**: for every controlled lot touched by
  a transaction, each rep's `quantity_on_hand` and `quantity_in_transit` equal the count of
  units they hold and have in transit. A transaction cannot leave the ledger and the units
  disagreeing, whichever code path wrote it.
- **A count of a controlled lot is by serial** (`POST /v1/samples/counts/:id/units`), never by
  quantity; at commit, every held unit not found is written off as **missing** by an
  `adjustment_out` naming it.

What this implements, and what it does not, against what a controlled-substance custody
regime usually asks of sample distribution:

| Obligation | Here |
|---|---|
| Know every unit's current holder and state | **Implemented.** `crm.sample_unit.status` and `holder_rep_profile_id`. |
| A complete, append-only history per unit with the accountable person at each step | **Implemented.** `crm.sample_unit_movement`, written by trigger from the ledger; `GET /v1/samples/units/:id/history`. |
| Counts reconcile per unit, and the books cannot disagree with the units | **Implemented.** The deferred reconciliation trigger; counts by serial; missing units written off by name. |
| A witnessed destruction | **Implemented** as a second rep recorded on the movement. Not a signature from the witness, and not a check that the witness was present. |
| A signed receipt from the prescriber | **Implemented as for every hand-over**: the signature image whose digest the ledger committed to. |
| Serials from the manufacturer or the warehouse | **Not implemented.** The ERP carries none (**F2**), so the rep types the serials read off the packs at confirmation, and a manager does at resolution. A mis-typed serial is a unit that will not be found at the next count. |
| Verifying the prescriber's licence to receive a controlled substance | **Implemented since ADR-0018** as a company-kept register checked at the hand-over when the company requires it. It records a licence to practise, not a licence per schedule. |
| Statutory registers, reports to a regulator, or quotas per prescriber | **Not implemented.** No jurisdiction's format is modelled. |
| Two-person control at receipt | **Not implemented.** One rep confirms. |
| Storage conditions (locked container, temperature) | **Not implemented.** |

### 3. The CRM's custody is reconciled against the ERP every day

`sample_reconcile` (daily) compares, per rep and per item, what the ERP moved into and out of
the rep's location with what the rep's ledger received against an issue and returned, after
setting aside issues still pending (not yet confirmed, disputed, or awaiting a lot) — an
issue in a rep's queue is the system working, not a difference. Each run is kept
(`crm.sample_reconciliation`, append-only) with its findings:

`balance_differs`, `issue_unconfirmed` (issued more than three days ago and not confirmed),
`issue_awaiting_lot`, `issue_disputed`, `issue_unpaired` (a `transfer_in` whose depot half
the ERP does not show), `erp_refused_stock_insufficient`, and `declared_receipt` (a declared
receipt in the last thirty days). A run whose findings differ from the previous one notifies
the rep's supervisors (`sample_reconciliation_difference`); an unchanged run does not, so a
standing difference is reported once and not every night.

**`stock_insufficient` is handled as a dead letter with its own reason.** When the ERP
refuses a mirrored movement because the warehouse would go below zero, the relay classifies
it as `stock_insufficient: <detail>` rather than a generic refusal — retrying cannot help,
because the ERP's stock is what it is — and the reconciliation reports it by name, so the
manager sees that a return the CRM recorded was refused by the ERP, rather than a balance
that silently disagrees. A return from a rep with a custody location is mirrored as the
location's `transfer_out` and the depot's `transfer_in` (`crm-sm-<id>-out` / `-in`), so the
ERP's location balance moves with the CRM's.

### 4. The offline rule

**A rep may hand samples out offline only against stock already confirmed, and never more
than they hold.** In the field app this is `@crm/client`'s `checkHandOut`, applied by both
hand-over forms before anything is queued:

- "Confirmed" means on the server (the cached holdings) **or** on this device by a
  confirmation still in the outbox. A hand-over recorded against a queued confirmation
  **depends on it** in the outbox, so the confirmation is sent first; if the server refuses
  the confirmation, the hand-over is refused in the same pass, visibly, rather than sent
  against stock the server never heard of.
- An issue the rep has not confirmed is not in the holdings at all, so it cannot be offered;
  a disputed issue is stock the rep does not hold until a manager says how much.
- A controlled lot's hand-over names the units, ticked from the serials this device knows the
  rep holds; the quantity is the number ticked.
- A rep cannot turn a queued confirmation into a dispute while a hand-over depends on it: the
  screen makes them discard the hand-over first.
- The server enforces the same thing independently: a hand-over of more than is held is
  `insufficient_stock`, and a controlled hand-over whose serials are not held is
  `validation_failed`.

## ERP follow-ups (recorded, not worked around)

**All five were answered by the ERP's ADR-0522 and taken up by docs/ADR-0009**, which says what
the CRM does with each and what is still open. The text below is the record of why they were
asked for.

- **F1 — lot and expiry on `StockMovement`.** The ERP has neither. The CRM reads them from a
  fixed `reason` convention, which a warehouse can break by typing anything else; the issue
  then waits for a manager. The fix is two columns on the ERP's `StockMovement` (or a
  `StockMovementLot` child), and the CRM would read them instead of parsing text.
- **F2 — serials on `StockMovement`.** Controlled units are identified by serials the rep
  types. The ERP should carry the serials it issued, so the CRM can check what the rep
  confirmed against what left the warehouse.
- **F3 — a way to poll incrementally.** `StockMovement` can be filtered by warehouse and item
  only and sorted by nothing, so each poll reads every movement at every rep location. That
  is affordable at a handful of issues per location per month; it stops being affordable at
  roughly thousands of movements per location, at which point the ERP needs a filter or sort
  on `updated_at` (or `id`). The two halves of a transfer are joined by `reference` alone; a
  link from one half to the other would make the depot unambiguous.
- **F4 — `Item.tracking`.** Whether an item is serial-tracked is not in the CRM's product
  snapshot, so "controlled" is a CRM-side flag on the lot, set by a manager or inherited from
  the item's earlier lots.
- **F5 — disbursements are not in the ERP.** The ERP never hears that a sample was handed to a
  prescriber; the reconciliation therefore compares issues and returns only, and cannot see a
  rep whose hand-overs are fictitious. The ERP would need a consumption movement (or the CRM a
  location-level `adjustment`) to close that.

## Known limitations

- **A declared receipt is mirrored at the depot, not the rep's location**, so the rep's
  location balance in the ERP does not include it. A later return of that stock *from the
  location* is then refused `stock_insufficient`, and the reconciliation reports both the
  declared receipt and the refusal. This is the honest outcome of the exception — the ERP did
  not see the stock arrive — and a manager resolves it in the ERP.
- **A count of a non-controlled lot still writes an adjustment** when the rep counts more or
  less than the books. That is a rep adjusting stock, strictly; it is kept because the
  alternative — a count that records a difference and moves nothing — leaves the books wrong
  until somebody acts, and the variance is recorded beside the server's and the device's
  expectation for review. Routing a count's adjustment through a manager's approval is open.
  *Since ADR-0018 a difference larger than the company allows waits for the rep's supervisor.*
- **Reps' custody locations are configured by hand** (`PUT /v1/admin/samples/stock-locations/:repId`).
  *Since ADR-0009 the location is resolved from the ERP by the rep's employee; the hand-set map
  is an override.*
  A rep with no location receives nothing by poll; the reconciliation does not run for them.
- **The issue poll trusts the ERP's `reference`** to pair the halves of a transfer. *Since
  ADR-0009, only for a movement that names no `transfer_out_movement_id`.* Two
  transfers sharing a reference would be paired wrongly; the first one found wins.

## Verified

- Contract tests against PostgreSQL 16: `packages/sample/src/custody-issues.contract.test.ts`
  (the reason convention, ingestion, confirmation and replay, every refusal, disputes and the
  three resolutions, controlled units through every movement, the witness rule, counts by
  serial, the deferred reconciliation, the poll, the daily reconciliation, and the offline
  refusal of an unconfirmed hand-over), the API's `custody that starts in the ERP` suite, the
  relay's `stock_insufficient` classification, the scheduler's two new jobs, and the
  composite-key, partial-index, data-disposition and ERP-reference registers.
- `@crm/client`: the two new outbox kinds, their order (a confirmation before the hand-over
  that depends on it, in one drain; a refused confirmation refusing its hand-over in the same
  pass), and `checkHandOut`.
- The whole workspace on a freshly migrated database: 2,996 of 3,000 tests pass. The four
  that do not are outside this slice and fail without it: a test that grants an administrator
  role ending on 1 November 2026 and so fails on any later date, two SMTP tests that expect a
  connect timeout where this sandbox answers `ECONNREFUSED`, and the relay's sequence test,
  which fails about one run in three on a claim that races its own clock. `pnpm typecheck`
  (every package, every test file, the field app and its service worker) is clean.
- The field app against the real API binary, in Chromium at 390px wide, in English and Arabic:
  sixteen screens (the rep's issues, an issue awaiting receipt and a disputed one, the
  controlled hand-over, the ledger, transfer history, expiring stock, count detail, obligation
  history, signatures, controlled units and one unit's history; the manager's team view, a
  rep's ledger, a disputed issue and one awaiting a lot), on data made through the routes a
  device uses. Every custody read the app makes was then parsed with the schema its screen
  uses, against that live API: 18 of 18 parse, each with rows.

  That run found five defects no unit test had, all fixed here. The unit-history screen
  expected `{ data: [...] }` and the route answers the unit with its `history`, so it could
  never load; the client now parses the server's shape, which also lets the screen show the
  unit's serial, status and holder above its steps. The manager's views worded every issue for
  the rep ("You reported a problem — waiting for your manager"). The reconciliation showed the
  server's English `detail` inside an Arabic screen; the device now writes the line from the
  finding's fields and keeps `detail` only for a kind it does not know. The ledger signed a
  colleague's acceptance of a transfer as `+3` in the sender's bag and named an id instead of
  the colleague; only a rep's own rows are signed now, and `ledgerFor` returns the lot number
  and both reps' names, because a manager's device holds neither. And the reconciliation's
  "unexplained" difference was computed in JavaScript floating point and read "17 more in the
  CRM" of a CRM holding none; it is computed in SQL and worded as what the CRM accounts for.

## Open

- ~~A manager's approval for a count's adjustment of a non-controlled lot. Assessed in ADR-0016 §9:
  a product decision, left open.~~ Closed by ADR-0018.
- ~~The ERP follow-ups above, in the order F1, F2, F3.~~ Closed by ADR-0009, which closes F1–F5.
- ~~A prescriber licence register, if controlled samples are to be handed out where one is
  required. Assessed in ADR-0016 §11: it needs a source for licences, left open.~~ Closed by ADR-0018.
- ~~Nothing compares a route's response with the client schema that reads it: `@crm/api` does
  not depend on `@crm/client`, so the unit-history mismatch above passed both packages' tests.
  The harness that found it (every custody read, parsed with its screen's schema, against the
  live API) is not in the repository; a contract test that imports the client's schemas
  would make it permanent.~~ Closed by ADR-0016 §10.
