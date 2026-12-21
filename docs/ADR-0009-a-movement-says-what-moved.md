# ADR-0009: A movement says what moved, and a sample leaves custody by name

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-16) |
| **Date** | 2026-12-16 |
| **Closes** | ADR-0005's ERP follow-ups F1–F5 (lot and expiry, serials, incremental polling and pairing, item tracking, disbursements), its known limitation "custody locations are configured by hand", and the `reference`-only pairing |
| **Related** | ADR-0002 (the CRM is an ERP agent), ADR-0005 (stock a rep confirms); CrossEngin ADR-0522 (stock movements carry lot, expiry and serials; samples leave custody by name) |
| **Migrations** | `0105_a_movement_says_what_moved.sql` |
| **Verified** | `scripts/verify-live-erp.sh` against CrossEngin `29f4d76` with the ERP connected as `crossengin_app` (64 driver checks); `scripts/verify-client-live.sh`; the whole workspace on a fresh database |

The ERP answered every follow-up ADR-0005 recorded. Its `StockMovement` now carries
`lot_number`, `expiry_date` and `serial_numbers`; a `transfer_in` names its `transfer_out`
(`transfer_out_movement_id`) and a `transfer_out` its destination; the list filters and sorts on
the server's `created_at`; an `Item` says how it is tracked (`tracking`: `none`/`lot`/`serial`,
and `expiry_tracked`); a `Warehouse` of type `field_custody` names the employee whose custody it
is; and there are two movement types for stock leaving a rep's custody, `sample_disbursement`
(with an opaque `recipient_reference`) and `destruction` (with a responsible and a witnessing
employee). A refusal that a warehouse would go negative carries a structured `shortfall`.

This ADR is the CRM taking those up and retiring the workarounds, point by point.

---

## 1. An issue takes its lot, expiry and serials from the movement

**Before.** The lot and expiry were parsed from a `reason` convention (`lot:<lot> exp:<date>`),
which a warehouse broke by typing anything else; controlled units were identified by serials the
rep typed, checked against nothing.

**Now.** `crm.sample_erp_movement` stores the movement's `lot_number`, `expiry_date`,
`serial_numbers`, `transfer_out_movement_id`, `destination_warehouse_id` and `created_at`. When
the poll creates an issue it takes the lot and expiry **from those fields**, and records where they
came from (`sample_issue.lot_source`: `movement`, `reason`, or `manager` once a manager names the
lot). The `reason` parser (`parseIssueReason`) stays as the **legacy fallback**, used only for a
movement that names no lot — a movement recorded before the ERP's ADR-0522, or by an ERP that
does not serve the field. A structured lot always wins over the reason, even when both are set.

A serial-tracked issue arrives with the serials the warehouse issued
(`sample_issue.issued_serials`, frozen by a trigger once written). The rep **confirms those units
without typing**: `POST /v1/samples/issues/:id/confirm` with no `serials` receives exactly the
issued ones. A confirmation that names a different set is refused and the message points to the
new discrepancy kind `wrong_serials`, where the rep lists the serials that arrived
(`observedSerials`, one per unit received). A manager resolving it with `accept_reported` gives the
rep the serials they reported; `confirm_issued` gives them the issued ones. The field app shows the
issued serials, replaces the serial input with a note when they are known, and offers
`wrong_serials` only on an issue that has them.

**When the legacy reason parser can go.** When no issue depends on it and no movement still needs
it. Both are answerable in SQL:

```sql
SELECT count(*) FROM crm.sample_issue
 WHERE lot_source = 'reason' AND status IN ('awaiting_receipt', 'awaiting_lot', 'disputed');
SELECT count(*) FROM crm.sample_erp_movement
 WHERE movement_type = 'transfer_in' AND lot_number IS NULL
   AND recorded_at > now() - interval '90 days';
```

Once both are zero for every tenant (90 days covers the longest an unconfirmed issue has been
seen to wait), `parseIssueReason` and the `reason` branch of `createIssue` can be deleted with
their tests. Until then an ERP that predates ADR-0522 still works.

### Decision: the CRM's `controlled` flag and the ERP's `Item.tracking`

They are **not the same fact**, so the CRM keeps its own:

- `controlled` is a **regulatory** decision — this material is counted unit by unit, a destruction
  needs a witness, a hand-over names every serial. It is the CRM's, set by a manager or inherited
  from the item's earlier lots, and nothing in the ERP says it.
- `Item.tracking = serial` is a **warehouse** fact — the ERP identifies units by serial.

A controlled lot of a lot-tracked item is legitimate (the ERP does not need serials to count it),
and so is a serial-tracked item a company does not regulate. So `Item.tracking` is used for three
narrower things, each sound on its own:

1. It is the **source of the issued serials** above — the ERP only sends them for a serial item.
2. It **breaks a tie**: when an item's earlier lots disagree about `controlled` (so inheritance
   cannot decide), a serial-tracked item's new lot is controlled and a lot- or untracked item's is
   not — but only when the earlier lots agree on the material kind. Otherwise, and for an item the
   CRM has never seen, the issue waits for a manager to name the lot, as before.
3. The daily reconciliation **reports a disagreement** (`tracking_disagrees`): a controlled lot of
   an item the ERP does not track by serial, or a non-controlled lot of an item it does. A
   reconciliation finding and not a block, because either can be correct; it tells a manager to
   look.

`crm.product_snapshot` now carries `tracking` and `expiry_tracked` from the sync.

## 2. Pairing by link, and a poll that reads only what is new

**Pairing.** A `transfer_in` names its `transfer_out` by id, so the depot an issue came from is one
`GET /v1/stock-movements/:id` away and is no longer guessed from a shared `reference`. The
`reference` search stays as the fallback for a movement with no link (`sample_issue.source_pairing`
says which). Two transfers sharing a reference are no longer paired wrongly when they are linked.

**Incremental polling.** `crm.sample_poll_watermark` holds, per tenant and custody location, the
highest `created_at` read. The next poll asks for `created_at >= watermark − 10 minutes`, sorted by
`created_at`, page by page through the ERP's cursor; the overlap covers a movement committed late
with an earlier stamp, and the movements already recorded are skipped by id. The reader asks the
served schema whether `created_at` is filterable and sortable and reads in full when it is not, so
an older ERP still works and the poll's report says which happened (`incremental=` / `full=` in
the scheduler's `sample_issue_poll` summary). A movement the CRM itself wrote (`crm-sm-…`) is
recorded and never made into an issue.

Measured against the live ERP: the first poll of a location reads it in full, across two pages at a
page size of two; the next asks only from the watermark, and the same reader asked from just past
the watermark gets **no rows** — the filter is applied by the ERP, not by the CRM after reading
everything.

## 3. A rep's custody location comes from the ERP

### Decision: how a rep is linked to their ERP employee

By `crm.rep_profile.erp_employee_id`, which already existed (filled by the employee sync and
editable by an administrator). No second mapping table: one link per rep, and it is the same one
that names the rep on a disbursement or a destruction.

### Decision: the hand-set map stays, as an override

The rep's location is resolved from `crm.warehouse_snapshot`: the active `field_custody` warehouse
whose `custodian_employee_id` is the rep's employee. `crm.rep_stock_location` (the
`PUT /v1/admin/samples/stock-locations/:repId` map) is kept as an **override that wins** while it is
set — for the weeks when the ERP's custody locations are being set up, and for a company whose ERP
models a rep's stock another way. Whichever is used, the API and the reconciliation say so
(`source`: `override` or `erp`), and the daily reconciliation reports `location_disagrees` when the
override names a different warehouse from the one the ERP resolves. A manager sees the line in
English and Arabic and clears the override once the ERP is right.

## 4. A shortfall is a fact with fields

When the ERP refuses a movement with `stock_insufficient`, its body carries
`shortfall: {itemId, sku, warehouseId, warehouseCode, available, requested, lotNumber}`. The relay
keeps that object beside the reason (`crm.outbox.dead_facts`), the dead-letter routes return it,
and the reconciliation's `erp_refused_stock_insufficient` finding carries it as `shortfall`. The
field app writes the line from the fields — "BAG-OLD holds 1.000 of LOT-5, lot LOT-0907; this
movement takes 3.000" — in both languages, on the rep's failed-writes list, the manager's team
failures and the reconciliation, instead of showing the ERP's English sentence.

## 5. Custody leaving the rep, mirrored in the ERP

Every movement out of a rep's custody that the ERP has a type for is now mirrored at the rep's
custody location, with the lot, expiry and serials the item's tracking calls for:

| CRM movement | ERP movement(s) | notes |
|---|---|---|
| return to a depot | `transfer_out` at the rep's location (`destination_warehouse_id` = depot) + `transfer_in` at the depot naming it | was a bare receipt at the depot |
| disbursement | `sample_disbursement`, `recipient_reference` = the prescriber's pseudonym, `responsible_employee_id` = the rep's employee | only when the rep has a custody location |
| destruction | `destruction`, responsible = the rep's employee, witness = the witness's employee | only when witnessed and both are linked |
| transfer accepted by another rep | `transfer_out` at the sender's location + `transfer_in` at the receiver's | at acceptance, not at sending |

A destruction that cannot be mirrored — no witness, the rep or the witness not linked to an ERP
employee, a transfer to or from a rep with no custody location — is recorded in
`crm.sample_movement_unmirrored` with the reason, and the reconciliation reports it
(`exit_not_mirrored`) for 30 days. The CRM never sends a movement the ERP would refuse for a
missing field it knows is missing. Mirrors are sent only for a movement recorded in this
transaction or one already known to the outbox, so a replayed offline sync of an old disbursement
does not mirror history.

### Decision: what `recipient_reference` is

`crm:hcp:<uuid>`, from `crm.hcp_reference`: one row per prescriber, keyed by the ERP contact id
when the disbursement names one, otherwise by account and the recipient's name normalised (lower
case, trimmed). Not a name, not the ERP contact id, not a hash of either:

- **Not identifying in the ERP.** The ERP classifies the field as `pii` and keeps its value out of
  its retained audit trail; the CRM still sends nothing a reader of the ERP could resolve without
  the CRM. A hash of a name would be resolvable by anyone who can guess names.
- **Stable.** The same prescriber gets the same reference on every disbursement, so the ERP can
  count what one prescriber received. A row is never re-pointed (a trigger refuses it).
- **Severable.** Deleting the CRM's row (an erasure) leaves the ERP's rows naming a reference that
  resolves to nobody, which is exactly what an erasure should leave. Its retention is
  `undecided` in the data-disposition register, with that question.

### Reconciliation compares exits too (F5)

The balance comparison now counts only movements the ERP originated (not the CRM's own mirrors)
against the CRM's receipts against issues; disbursements and destructions are compared
separately — the ERP's total at the location against what the CRM mirrored there, less what is
still on its way (enqueued within three days and not yet read back). `disbursement_differs` and
`destruction_differs` name the two figures. A hand-over recorded in the ERP that the CRM never
made — or one the CRM made that never reached the ERP — is now visible.

### The ERP's new refusals, by name

The relay names each of ADR-0522's refusals (`stock_tracking_not_declared`, `stock_lot_required`,
`stock_expiry_required`, the serial refusals, `stock_lot_expiry_conflict`, the field
applicability refusals, `stock_destruction_witness_is_responsible`,
`stock_movement_person_not_active`, `stock_transfer_pair_mismatch`) and dead-letters it with
`<code>: <what it means> (<the ERP's detail>)` and the refusal's own fields. They are dead, not
retried: each is a disagreement about a fact, which retrying cannot change. Two are not dead:

- `stock_transfer_already_received` is **already delivered** when the movement that received the
  transfer is this row's own (a replay), and dead otherwise.
- `reference_not_found` on `transfer_out_movement_id` waits for the `transfer_out` half
  (`retry_ordering`), since the two halves are separate rows.

The field app shows each code in English and Arabic; the reconciliation reports a refused mirror
as `erp_refused_stock_movement` with its code.

## 6. The ERP agent's grants

No new role: `warehouse_clerk` already creates `StockMovement` of every type and is one of the
two roles that may read `recipient_reference` back; `erp_viewer` reads items, warehouses and
employees. `StockMovement.create` as an automatic write is strongly advised — without it every
disbursement and destruction waits for a person in the ERP. `deploy/README.md` lists the steps,
including the ERP custody locations themselves.

## Verified

- Contract tests against PostgreSQL 16: `custody-issues.contract.test.ts` gains structured-lot
  ingest and the legacy fallback, the tracking tie-break, link pairing, the CRM-mirror skip, issued
  serials confirmed, refused and disputed, the frozen serials, the watermark and the incremental
  read, the ERP-resolved location and `location_disagrees`, the disbursement pseudonym (stable,
  naming nobody), the replay guard, the unwitnessed and the witnessed destruction, the accepted
  transfer pair, the shortfall finding, a named refusal, `disbursement_differs` and
  `tracking_disagrees`. The relay's classification of every ADR-0522 refusal, the scheduler's
  reader, the composite-key, partial-index and data-disposition registers.
- The whole workspace on a fresh database: every test passes except the two SMTP
  connect-timeout tests this sandbox cannot satisfy. `pnpm typecheck` is clean.
- `scripts/verify-live-erp.sh` against CrossEngin `29f4d76`, the ERP as `crossengin_app`: a new
  section S drives the shipped dist against the real ERP — items tracked by lot and by serial, a
  `field_custody` location for the rep's employee, three issue pairs; the snapshot sweep carrying
  tracking and custodian; the location resolved with no hand-set map; the first poll across two
  pages pairing all three issues by link; lot and expiry from the movement; issued serials; the
  next poll incremental and the ERP's filter honoured; a wrong-serial confirmation refused and the
  issued units received; a return mirrored as a linked, lot-tracked transfer pair with expiry; a
  disbursement as `sample_disbursement` with the pseudonym and the rep's employee, readable by the
  agent; a witnessed destruction naming both employees; a return the location cannot cover
  dead-lettered with the ERP's structured shortfall; and the reconciliation reporting that
  shortfall and an ERP-side hand-over as `disbursement_differs`. `packages/acl/schema/baseline.json`
  was recaptured from that ERP.
- `scripts/verify-client-live.sh` (334 checks).
- The changed screens at 390px, in English and Arabic, against the real API: the issue with issued
  serials and its report form, a `wrong_serials` dispute, a legacy reason-lot issue, the rep's
  failed writes with a shortfall, and the manager's reconciliation, disputed issue and team
  failures.

## Open

- **Expiry write-offs and adjustments are not mirrored.** The ERP has no type that says "expired
  in a rep's custody", and an adjustment at the rep's location would be a rep adjusting ERP stock.
  The reconciliation's balance will show them until the ERP has a type, or a manager posts them.
  *Assessed in ADR-0016 §13: the ERP's `destruction` needs a witness an expiry write-off does not
  have, so it is still not mirrored; the reconciliation now names it (`unwitnessed_write_off`).*
- **A declared receipt is still mirrored at the depot**, so ADR-0005's known limitation stands.
- **The legacy reason parser** — removable on the condition above.
- ~~**Serial formats.** The ERP accepts any text up to 64 characters; the CRM does not normalise
  case or whitespace beyond trimming, so a warehouse and a rep writing `a-1001` and `A-1001` will
  disagree. Nothing in either system says which is canonical.~~ Closed by ADR-0016 §12: a GS1
  serial is case-sensitive, so case is kept; whitespace is normalised and a case-only difference
  within a lot is refused by name.
- **Retention of `crm.hcp_reference` and `crm.sample_movement_unmirrored`** is undecided, with
  questions in the register, as for ADR-0005's custody tables.
- **The tie-break needs the product snapshot.** An item the sync has not seen yet has no tracking,
  and its issue waits for a manager as before.
- **ERP side:** an expiry write-off type for custody, and a read of a single custody location by
  employee that does not need the warehouse sync (the CRM reads the snapshot, which is minutes
  behind). Neither blocks anything here.
