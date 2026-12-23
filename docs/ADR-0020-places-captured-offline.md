# ADR-0020: Places captured offline, and pharmacies managed on screen

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-23) |
| **Date** | 2026-12-23 |
| **Closes** | ADR-0013 open items "Offline capture", "The native shell", "A pharmacy's territory" (and correcting a pharmacy's facts) and "The reason on a practice-location import" |
| **Related** | ADR-0013 (places, the register, links), ADR-0016 (the outbox's attribution and refusal cascade), 0061 (attributed configuration) |
| **Migrations** | `0200_places_captured_offline.sql` |
| **Verified** | unit tests (client outbox and engine, field screens in English and Arabic, the native-shell checks); contract tests on PostgreSQL 16 as `crm_app` (`places-sync.contract.test.ts`, 7 tests, plus the existing places and composite-FK suites); a live run on PostgreSQL 16 of the migration runner, the shipped snapshot refresher against a stand-in ERP over HTTP, the real API binary, and the field app in headless Chrome (below); `tsc --build`, the field typecheck and the test typecheck clean |

ADR-0013 built the places area to write straight to the server: a pin, a pharmacy and a link were
decided against the register as it is now, and a queued write would have been decided against a
stale copy. So a rep in a basement clinic with no signal could not pin the practice, and the pin
waited for the next visit. This ADR lets the device record all three without a signal, and keeps
ADR-0013's reason intact by deciding each queued item against the register **as it is when it
arrives**, not as it was when it was recorded.

## 1. Three outbox kinds, sent in the order a reconnection needs

`@crm/client` gains `place_pharmacy`, `place_pin` and `place_link`, appended to `OUTBOX_KINDS` and
sent after every existing kind, pharmacy before pin before link. Each body is a strict schema
(`packages/client/src/places.ts`) carrying a device-minted id and the time the rep captured it
(`capturedAt`, with an offset).

- A pin or a link for a pharmacy still in the queue waits for it (`dependsOn`), so a pharmacy
  refused by the server takes its pin and its link with it, visibly, through ADR-0016's cascade.
- There is one pending capture per place: pinning the same practice twice offline replaces the
  earlier queued pin rather than sending two, the second of which would be refused for the first.
- A queued pin carries `seen`: the pin the device showed when the rep captured, or `null` when it
  showed none. That is how the server tells a first pin from a proposed move made against a pin
  that may since have changed.

The client sends one request per kind, in that order; the server accepts mixed batches.

## 2. The server decides each item now, and the rule for a conflict is stated

`POST /v1/sync/places` takes up to 200 items and answers one verdict per item in the shape every
sync route uses. Each item runs **in its own transaction, in batch order**, through the same
rules a live write meets:

| Item | When it arrives | Verdict |
|---|---|---|
| pin, `seen: null` | the place is still unpinned | `set`, dated with the device's capture time (never later than now) |
| pin, `seen: null` | pinned meanwhile, at the same point | `already_there` |
| pin, `seen: null` | pinned meanwhile elsewhere | **refused**: names who pinned it, when and how far apart, and says to propose a move |
| pin, `seen` set, with a reason | the pin is still where the rep saw it | `proposed`, a move a supervisor decides (ADR-0013) |
| pin, `seen` set | the pin has moved since | **refused**: the reason was about a point that is no longer there |
| pharmacy | — | the same licence and namesake rules as `POST /v1/pharmacies`: `added`, or refused |
| link | — | the same coverage rules; an overlapping link somebody recorded meanwhile is `already_linked` |

**The rule: whatever is on the server when the item arrives stands.** A later server-side
change wins and the queued item is refused with the reason; nothing queued overwrites a pin. A
refused item stays on the device, in its outbox with the server's words, on the place's page
under "Recorded on this device", and in the app's refused banner; it is never silently dropped.
A pharmacy refused only for a namesake nearby can be resent from that list with
"this is a different pharmacy", which revives the pin and link that were refused with it.

**Idempotency per item.** The device's id becomes the row's id (the pin, the proposal, the
pharmacy, the link), so a batch replayed by a device that never heard the answer writes nothing
twice: `replayed` for the pharmacy and the link, `set` or `proposed` for a pin already written by
that item, and the same refusal for an item that was refused.

## 3. An import's reason is kept with each pin

`crm.place_location.import_reason` (0200) holds the reason the administrator gave for a
practice-location or pharmacy import, on every pin that import writes. A check constraint keeps it
to imported pins, the guard requires it on one and makes it part of a pin's fixed identity, and the
pin's history on screen shows it ("Reason: …"). Pins imported before 0200 have none, and say so.
The same migration refuses a pin captured more than five minutes in the future, a second fence
behind the API's clamp of a fast device clock.

## 4. The places screens, offline

- A doctor's page opens offline from what the device last saw (the pin it showed, kept in
  `localStorage` — coordinates, accuracy and address only, never the colleague's name), and
  "Pin it here", "Move it here" and "Link" queue instead of failing. A network failure on an
  online send queues the same way.
- The pharmacy register's add form works offline and can say which doctor the new pharmacy
  dispenses for, which queues the link with it.
- The pin's history lists when it was captured, when the server received it (when that was later
  than a minute), the import reason, and each decided or withdrawn proposal.

## 5. An administrator manages a pharmacy on screen

`#/places/pharmacies/:id/admin` (administrators only, linked from the pharmacy's page) corrects the
pharmacy's facts through `PATCH /v1/admin/pharmacies/:id` (sending only what changed, an emptied
optional field as a clear), closes it behind a confirmation, and sets its territory from a date
with a reason through `PUT /v1/admin/pharmacies/:id/territory`. The new
`GET /v1/admin/pharmacies/:id/territory` answers the territories to choose from and every
assignment with the reason 0061 recorded for it and who made it. A pharmacy linked to an ERP
customer takes its territory from that account, and the screen says so instead of offering the form.

## 6. The native shell asks for location

The shell declared no location permission at all, so "Use my position" and the visit check-in
both depended on whatever the web view was granted. `AndroidManifest.xml` now declares
`ACCESS_COARSE_LOCATION`, `ACCESS_FINE_LOCATION` and a non-required GPS feature; the iOS
`Info.plist` declares `NSLocationWhenInUseUsageDescription`, with the prompt in English and
Arabic. `scripts/check-native.mjs` fails a build missing either.

## Live verification

On PostgreSQL 16 (port 55724, a throwaway cluster, deleted afterwards): the migration runner
applied 117 application migrations including 0200 to an empty database. The shipped
`SnapshotRefresher` mirrored five accounts from a stand-in ERP on port 45744 (it served
`/v1/meta/schema` and `/v1/accounts` and logged both requests). The real API binary ran as
`crm_app` behind a stand-in identity provider. Then:

- **The client engine and the API (22 checks).** While the rep was offline the manager pinned
  Clinic B. The rep's device queued a pharmacy, a pin for Clinic A, a link from Clinic A to the
  new pharmacy (waiting for it), and a pin for Clinic B. The shipped `syncOnce` sent them
  pharmacy, pins, link; three were accepted and Clinic B's pin was refused and kept on the device
  as `rejected` with the reason *"while this waited on your device, Mona the Manager pinned it on
  2026-12-23, 1175 m from the point you captured — their pin stands; open the place and propose a
  move, with a reason, if it is wrong"*. Replaying the same batch answered `replayed`, `set`,
  `replayed`, and the same refusal, with one row each in the database. Clinic A's pin kept the
  device's capture time three hours before it was received, and its id was the device's. An
  administrator's import stored its reason on the pin, the API showed it, and rewriting it was
  refused by the database. The territory view refused a rep; an administrator corrected the
  pharmacy's name and phone and set its territory with a reason, shown back with who set it.
- **The field app in headless Chrome.** Signed in as the rep, offline: pinned Clinic D and
  Clinic E ("Saved on this device"), added "Night Pharmacy, Zamalek" dispensing for Clinic D; four
  rows pending in IndexedDB. The manager pinned Clinic E. Back online the app drained: "3 sent,
  1 refused"; Clinic E's page showed the refusal and its reason under "Recorded on this device"
  and in the refused banner; Clinic D's page showed the rep's pin, its history and the linked
  pharmacy; Clinic C showed "Imported by …" and "Reason: the clinics list the regional office sent
  on Monday". Signed in as an administrator, the pharmacy's admin page saved a new phone and set
  the territory with a reason, which the server then reported.

## Open

- **A move proposed offline does not carry its capture time.** A proposal is dated when it
  arrives; `place_location_change` has no `captured_at`, and the history shows the arrival.
- **A pharmacy's own page is not cached for offline.** A rep can add a pharmacy offline and pin a
  doctor, but cannot open a pharmacy page they have not loaded online in this session.
- **A pharmacy refused as a duplicate is not redirected to the existing one.** Its queued link is
  refused with it; the rep links the existing pharmacy by hand once online.
- **A fast device clock is clamped, not refused.** A capture time ahead of the server is stored as
  the server's now; the database refuses one more than five minutes ahead only for a direct write.
- **Correcting a pharmacy's facts is not attributed with a reason.** The territory is (0061); a
  `PATCH` of the name, phone or ERP customer records only when (`updated_at`), not who or why.
- **A queued move meeting a proposal already waiting.** One pending capture per place keeps the
  device from sending two, but a proposal filed online and a queued one can still meet; the second
  is refused because one proposal is already waiting, and the rep withdraws or waits for it.
