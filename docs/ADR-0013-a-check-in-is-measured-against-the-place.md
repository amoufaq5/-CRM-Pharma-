# ADR-0013: Where a place is, a check-in measured against it, and the pharmacies around a doctor

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-21) |
| **Date** | 2026-12-21 |
| **Related** | ADR-0001 (territory scoping, item 11 — the CRM owns engagement), 0012 (the visit's check-in point), 0013 (a finished visit is a record), 0019 (supervision), 0061/0062 (attributed configuration, four-eyes) |
| **Migrations** | `0135_where_a_place_is.sql`, `0136_a_check_in_is_measured.sql`, `0137_a_doctor_dispenses_through_a_pharmacy.sql` |
| **Verified** | contract tests on PostgreSQL 16 (`places.contract.test.ts`, the composite-FK and migration suites); the real API binary driven as a rep, a manager and an administrator (34 checks); the field app in headless Chrome at 390px, English and Arabic (12 checks) |

A visit has stored the point a rep checked in from since 0012, and nothing compared it with
anything: the CRM did not know where a practice was, so "was the rep at the doctor's" had no
answer. Pharmacies were not in the CRM at all, so neither was the question a brand manager asks
first — which pharmacies does this doctor's prescription end up in. This records the four things
that answer both, and the one thing deliberately not built.

**Not built: tracking.** Nothing here records where a rep is between visits. The only rep position
the schema holds is the check-in 0012 already stored, kept exactly as long as the visit is. A
verdict stores the distance and the accuracy, not the coordinates a second time. The position a
rep's device gives for "pharmacies near me" or "pin it here" is sent with that one request and
never written as the rep's position — a pin written from it is the PLACE's location.

## 1. One location per place, and moving it is four-eyed

`crm.place_location` holds one pin per place: a doctor's practice (an ERP account, optionally one
contact at it who practises elsewhere) or a pharmacy. Latitude and longitude as `numeric(9,6)`
(about 11 cm), the device's accuracy, an address, who captured it, and whether it came from the
field or an import.

**The first pin is taken by whoever is there.** A place with no pin cannot verify anything, and
asking a manager to approve every new doctor would mean most doctors never get one. So
`PUT …/location` on an unpinned place answers `201` and the pin is set.

**Moving a pin is a proposal somebody else decides.** A rep whose check-ins read
`far_from_place` could otherwise make them read `near` by dragging the doctor to wherever they
were. So the same `PUT` on a pinned place answers `202` with a `crm.place_location_change` row:
the coordinates, the distance moved, a reason of at least ten characters. The proposer's
supervisor (0019's `rep_can_supervise`) or an administrator approves or rejects it — never the
proposer, refused by the database as well as the route (`place-change-decider`). One pending
proposal per place. The pin row itself refuses any change of coordinates or address that does not
name an approved, unspent proposal for exactly those values, and spends it; so the psql prompt
meets the rule too, not only the API.

An approved move re-measures the **unfinished** visits of that place. A finished visit keeps the
verdict a review already read (section 2).

Importing practice locations (`POST /v1/admin/places/import`, CSV: `erp_account_id`, `latitude`,
`longitude`, optional `erp_contact_id`, `address`) pins the unpinned and never moves a pin: a
spreadsheet is not a decision, so a row that disagrees with an existing pin is reported
`pinned_differently` for an administrator to propose deliberately.

## 2. A check-in is measured, flagged, never refused

`crm.visit_place_check` holds one verdict per visit, computed by a trigger on the visit (so the
API, the sync batch and psql produce the same verdict) from the visit's check-in, the place's pin
and the tenant's thresholds (`crm.place_policy`, default **300 m** and **150 m** accuracy, set by an
administrator with a reason):

| Verdict | When |
|---|---|
| `no_checkin` | the visit carries no position |
| `no_place` | the practice has no pin yet |
| `far_from_place` | `distance − accuracy > threshold`: far even on the most generous reading of the fix |
| `low_accuracy` | the fix is vaguer than the maximum, or the distance is past the threshold only within its error |
| `near` | otherwise |

**It never blocks.** A rep checking in from the car park of a hospital whose entrance is across
the site is the ordinary case, not an exception; the visit is recorded either way, the screen says
so under every verdict, and the flag is for a manager to look at.

**Final-visit immutability is respected by standing beside the visit, not inside it.** The visit
row of a finished visit cannot change (0013), so the verdict is its own row keyed by the visit. A
verdict measured against a pin for a finished visit is **frozen**: not re-measured when the pin
later moves or the thresholds change, not editable and not deletable while its visit stands. A
`no_place` verdict is never frozen — it is the case that must be re-measured when the pin arrives,
and pinning a practice re-measures every unfrozen verdict of it. The frozen verdict carries the
thresholds it was measured against. It follows its visit: when the visit row itself is removed (a
tenant's erasure, which is the only way a finished visit goes), the verdict goes with it.

Managers read verdicts through `GET /v1/team/place-checks` (by default everything but `near`) and
`GET /v1/reports/place-checks` (per-rep counts by verdict, `scope=own|team`), both bounded by
`rep_can_supervise`, which includes the caller.

**Retention.** `visit_place_check` is registered `undecided` in `crm.data_disposition` with the
question stated: it is derived from the rep's check-in and follows whatever is decided for
`crm.visit`. The five location tables of 0135 are `erase` with the tenant: a practice's address and
a pharmacy's are business records, and a place change carries the coordinates of a place, not of a
rep.

## 3. A company-wide pharmacy register

`crm.pharmacy`: name, licence number (unique in the tenant), chain, phone, address, city, an
optional ERP account (when the pharmacy is a customer), a status (`pending`, `active`, `rejected`,
`closed`) and its location in `place_location`.

- **Company-wide.** Every rep can search the whole register; active and closed pharmacies are
  visible to everyone. A `pending` or `rejected` one is visible to the rep who added it, to whoever
  supervises them, and to administrators.
- **Added in the field, confirmed by someone else.** A rep's addition is `pending` (and can be
  linked to a doctor straight away); the rep's supervisor or an administrator confirms or rejects
  it, never the rep (`pharmacy-decider`). An administrator's addition is `active` at once.
- **Duplicates.** The same licence number is refused outright, naming the existing pharmacy. A
  namesake — the same name once case, spaces and punctuation are removed — within **75 m** is
  refused unless the request says `confirmDistinct`, which the screen offers after that refusal.
  Imports (`POST /v1/admin/pharmacies/import`) apply the same two rules in the same order and
  answer per row: `added`, `matched`, `matched_pinned` (matched and pinned for the first time),
  `duplicate_suspected`, `invalid`, `refused`.
- **Territory, consistent with accounts.** A pharmacy that is an ERP customer belongs to the
  territory its account is assigned to (0011); it has no assignment of its own, and the database
  refuses one (`pharmacy-is-an-account`). A pharmacy that is not a customer is assigned
  to a territory with a dated, attributed `crm.pharmacy_assignment` (no overlaps), by an
  administrator or by the import's `territory` column. "Mine" in the register is a pharmacy in a
  territory the caller covers, through either path.

## 4. Nearby, without PostGIS

`GET /v1/pharmacies/nearby` answers the pharmacies within a radius (default 2 km, at most 50),
nearest first, from a doctor's pin (`accountId`) or a point the device sends (`lat`, `lng`, not
stored). A bounding box a few percent wider than the circle selects candidates on an index over
the plain coordinate columns; the haversine distance (`crm.distance_m`, mean Earth radius, 0.1 m)
decides. `cube` and `earthdistance` are available in the test cluster and would do, but every
environment would then need an extension installed as a DBA step (0002), and distances of a few
kilometres are answered exactly enough by the great-circle formula. It does not wrap the
antimeridian, which no market this CRM serves straddles.

## 5. Which pharmacies dispense for a doctor

`crm.prescriber_pharmacy_link`: a doctor (an ERP account, optionally a contact) and a pharmacy,
dated (`valid_from`, `valid_to`, no overlapping links for one pair), with an optional share of the
doctor's prescriptions and a note. Any rep who covers the account may link and end a link; ending
sets `valid_to` and keeps the row. The report (`GET /v1/reports/pharmacy-links`) gives pharmacies
per doctor, doctors per pharmacy and the number of covered doctors with no link, over the accounts
the caller covers on the date — which is the team's accounts for a manager through the territory
hierarchy, so no second rule.

## 6. The screens

A new area, `apps/field/src/screens/places/`, registered with one line in `registry.ts`:

- **Pharmacies and places** (`#/places`, under More): the register with search and "only my
  territories", and the form to add a pharmacy found in the field, optionally pinned where the rep
  stands.
- **A doctor's place** (`#/places/accounts/:id`): the pin with an "Open in Maps" link, the form to
  pin it (or propose moving it, with a reason), the dispensing pharmacies with "End", and the
  pharmacies nearby with "Link", a share and a note, and "Search from where I am". The nearby list
  is the one thing cached for offline, per doctor in the browser's storage, and said to be stale.
  The accounts list has a "Place and pharmacies" link on every account (one call into the area).
- **A pharmacy** (`#/places/pharmacies/:id`): its facts, its pin, the doctors who dispense there,
  and a link to one of the rep's own accounts; confirm or reject when the caller may decide it.
- **Waiting for a decision** (`#/places/approvals`): proposed moves, with a map link to the old and
  the new point, and pharmacies added in the field.
- **Check-in verification** (`#/places/checks`, under More for managers): the per-rep summary and
  the flagged visits, each linking to the visit. The verdict is also shown on the visit's own
  screen (two lines in `visit-detail.ts`).
- **Places administration** (`#/places/admin`, administrators): the two CSV imports and the
  thresholds.

Map links open OpenStreetMap's own page (`openstreetmap.org/?mlat=…&mlon=…`), which a phone offers
to open in the installed maps app; the app draws no tiles, so there is no attribution line to
carry. English and Arabic catalogs for every string; coordinates are isolated left to right inside
Arabic text.

Writes in this area need a connection and say so; they are not queued in the outbox, because a
pin, a pharmacy and a link are decided against the register as it is now (is the place already
pinned, did somebody add this pharmacy this morning), which a queued write would decide against a
stale copy.

## 7. Verified

- **Contract tests** (PostgreSQL 16): first pin and proposal, the four-eyes rule in the route and in
  the database, an approved move spent once and re-measuring only unfinished visits; every verdict
  (`near`, `far_from_place`, `low_accuracy`, `no_checkin`, `no_place`) and `no_place` becoming
  `near` when the pin arrives; a frozen verdict refused UPDATE and DELETE while its visit stands
  and removed with it; the team list and summary scoped to supervision; the import's dedupe by
  licence and by a namesake nearby; a pending pharmacy's visibility and confirmation; the nearby
  search; links, an overlap refused, ending a link, the report scoped to coverage; the thresholds
  attributed and the next verdict measured against them; tenant isolation. The composite-FK suite
  covers the fifteen new references. The whole workspace suite passes.
- **Live, the API** (the real binary on a throwaway database, as rep, manager and administrator):
  pin `201`, a move without a reason `422`, with one `202`; the rep refused approving their own
  move, the manager rejecting it and the pin staying; four visits recorded whatever their verdict
  (`near` at 80 m, `far_from_place` at 2.5 km and frozen, `no_checkin`, `no_place`), the manager's
  flags and per-rep counts; an import of four rows (three added, one matched); nearby, nearest
  first; a link, marked on the nearby list; a namesake 20 m away refused `409`; a field addition
  `pending`, refused to its author, confirmed by the manager; the link report; new thresholds and a
  frozen verdict keeping the old one.
- **Live, the app** (headless Chrome, 390px): the link from the accounts list; the doctor page
  with its pin, author and the move offered only as a proposal; nearby with the linked pharmacy
  marked; linking a second; "Use my position" filling the form from the browser's emulated location
  and the move becoming a waiting proposal; the verdict on the visit screen with its figures; the
  register; the doctor page in Arabic, right to left; the manager approving the move from the
  approvals screen and reading the team view; the pin then at the position the device reported.

## Open

- ~~**Offline capture.** Pins, pharmacies and links are not queued in the outbox; a rep in a
  basement clinic with no signal pins the practice on the next visit. Adding them as outbox kinds
  would need the server to decide the same rules against a batch.~~ Closed by ADR-0020: three
  outbox kinds and `POST /v1/sync/places`, each item decided against the register as it is when it
  arrives; a pin somebody set meanwhile wins, and the queued one is refused with that reason.
- ~~**The native shell** (`apps/mobile`) declares no location permission of its own beyond what the
  visit check-in already uses; "Use my position" on Android relies on the same grant.~~ Closed by
  ADR-0020: it declared none at all, for the check-in either; the Android manifest and the iOS
  `Info.plist` (with English and Arabic prompts) now declare it, and `check-native` checks it.
- ~~**A pharmacy's territory** is set by an administrator through the API or the import; the
  screens do not offer it, nor correcting a pharmacy's facts (`PATCH /v1/admin/pharmacies/:id`).~~
  Closed by ADR-0020: `#/places/pharmacies/:id/admin` corrects the facts, closes the pharmacy and
  sets its territory with a reason, listing every assignment with its reason and who made it.
- ~~**A contact-specific practice pin** is served by the API (`?contact=`, `contactId`) and not by
  the screens, which pin the account.~~ Closed by ADR-0017: a doctor's page opens their own pin
  (`#/places/accounts/:id?contact=`), with its links and nearby pharmacies.
- ~~**The reason on a practice-location import** is required and checked but not stored; each pin it
  writes records the importing administrator and `source = import`.~~ Closed by ADR-0020:
  `crm.place_location.import_reason` (0200), required on an imported pin and fixed once written,
  shown in the pin's history.
- **Retention of a verdict** follows the open decision for `crm.visit` (registered `undecided`).
- **The antimeridian** is not wrapped by the nearby search.
