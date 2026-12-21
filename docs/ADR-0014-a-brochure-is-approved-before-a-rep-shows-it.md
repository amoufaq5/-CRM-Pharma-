# ADR-0014: A brochure is approved before a rep shows it, and what was shown is recorded against the visit

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-21) |
| **Date** | 2026-12-21 |
| **Closes** | The detailing-materials gap: a rep had no approved material on the tablet, and a visit recorded what was *discussed* but never what was *shown* |
| **Related** | ADR-0006 (the phone app and its outbox), ADR-0008 (the therapeutic taxonomy, 0094), migration 0023 (roles), 0033 (attachments) |
| **Migrations** | `0140_a_brochure_is_approved_before_a_rep_shows_it.sql`, `0141_the_bytes_a_rep_shows.sql`, `0142_what_was_shown_at_a_visit.sql`, `0143_a_library_is_erasable_and_registered.sql` |
| **Verified** | `packages/api/src/content.contract.test.ts` (13 cases, a real Postgres 16); `scripts/verify-content-live.sh` — 22 checks in headless Chromium against the real API binary, three people in three browser profiles, the rep's presentation recorded OFFLINE and synced to the visit |

Marketing writes a brochure; compliance approves it; reps show it to doctors on a tablet,
including in a basement with no signal; and afterwards a manager, marketing and compliance can
all say what was shown, to whom, for how long, and whether it was approved for use at the time.
Seven decisions carry it.

---

## 1. Material is an item with versions, and only the database decides what a rep may show

### Decision

`crm.content_item` is the identity a person refers to — a reference code (`CARD-LEAF-014`), a
kind (`pdf`, `slides`, `image`, `video`) and a language (`en`/`ar`). `crm.content_version` is
everything a reviewer approves: title, description, validity dates, audience specialties, the
products (`content_version_product`, ERP item ids) and therapeutic areas
(`content_version_area`, 0094) it is about, and its files.

A version moves `draft → in_review → approved → superseded | withdrawn`, and back from
`in_review` to `draft` when compliance returns it with a reason. **Every transition is enforced
by a trigger**, not by the route, and each one writes a row to `crm.content_review_event`, an
append-only log the trigger alone writes. `expired` and `scheduled` are **derived** from the
dates, never stored: a stored "expired" would need a job to set it, and a job that has not run
yet would leave a leaflet past its date in every rep's library.

Substance is frozen outside `draft`: a version under review cannot be edited under the
reviewer, and an approved one cannot be edited at all. A change is a **new version**, which
copies the old one's metadata and products and starts as a draft; approving it supersedes the
old one **in the same transaction** (`crm.approve_content_version`), so there is never a moment
with two approved versions of one item, and a partial unique index says the same thing to the
next migration.

A version is approvable only when its files make sense for its kind
(`crm.content_version_unready` — a PDF carries exactly one PDF, slides at least one page image,
a video one file *or* one https link) and every file has finished uploading. The function
answers in a sentence, which the authoring screen shows verbatim.

### Four eyes

`content_version_four_eyes` is a CHECK: the decider is neither the author nor the submitter.
It is a constraint on the row rather than an `if` in the route because the route is not the
only writer a database ever has. The live check proves it the hard way: the author also holds
`compliance`, so the role check would have let her through, and the API still answers 403 with
the constraint's own sentence.

### A new role

`marketing` joins `administrator` and `compliance` (0140 widens `crm.rep_role`'s CHECK,
`@crm/role` gains the name). Marketing writes and withdraws; compliance reviews, approves and
may also withdraw. Neither is held implicitly, and both are dated grants under 0023's rules.

---

## 2. The bytes are chunked, hashed, and frozen with their version

`crm.attachment` (0033) was the obvious home and the wrong one: it caps a file at 512 KiB and
keeps one current attachment per subject, which is right for a signature and a receipt and
wrong for a 20 MB leaflet with forty page images.

So `crm.content_file` declares a file — role (`document`, `page`, `video`, `poster`), position,
content type, size and **SHA-256** — and `crm.content_chunk` holds it in 512 KiB `bytea`
pieces. Caps by type: a PDF 25 MiB, a video 50 MiB, an image 5 MiB, a version 100 MiB and 200
pages. Every chunk but the last must be exactly 512 KiB; completing a file is refused unless
every chunk is there **and** the concatenation hashes to what was declared, computed by
Postgres (`sha256(string_agg(bytes ORDER BY n))`). A completed file is immutable, and files can
be added or removed only while the version is a draft.

The API carries a chunk as base64 in JSON, like 0033's bytes, so the framework-free router's
1 MiB body cap holds and nothing streams binary through a router that never did. A resent
chunk with the same bytes is accepted as the same chunk; different bytes are a 409.

---

## 3. The library is enforced on the device, not merely shown

`GET /v1/content/library` is every approved version whose dates cover today, each marked
`relevant` when it is about a product on one of the rep's live call plans (or an area one of
those products is filed under). Reading a chunk is refused (404) unless the version is approved
and in date, or the caller reviews material.

**Relevance comes from call plans because nothing else says what a rep details.** The sales
structure slice (lines, 0130–0134) is building that answer; when it lands, `library` should read
the rep's line instead, and the response's `relevanceBasis` exists so the screen can say which
it is using. A rep with no call-plan products sees everything as relevant rather than an empty
library.

On the tablet the library and the bytes live in **their own IndexedDB database**,
`crm-content`, not in the service worker's cache and not in `crm-field`:

- the service worker caches the shell and never an API answer, and that rule stays — these
  bytes are fetched with a token and verified against the declared SHA-256 before they are
  kept, which a cache-on-fetch could not do;
- a **withdrawn** item must leave the device, and every library refresh deletes any stored file
  whose version is no longer in the answer — withdrawn, superseded or expired. Deleting by file
  id from IndexedDB is reliable; deleting from an HTTP cache is not;
- `crm-field` holds the outbox, whose schema version every slice touching the client shares. A
  full disk refusing a brochure must not be the transaction that refuses a visit.

Relevant items come down automatically, one at a time; anything else on request. Before each,
`navigator.storage.estimate()` is asked for room (with a 20% margin), the origin asks to be kept
(`navigator.storage.persist()`), and a `QuotaExceededError` stops the pass and says so on the
screen rather than leaving a half-written store. The screen shows what is on the tablet, its
size, and the room left.

The same store works inside the Capacitor shell (ADR-0006), which is a WebView with IndexedDB;
nothing here depends on a service worker being registered.

---

## 4. The presenter, and why there is no PDF engine in the bundle

The presenter is an overlay appended to `<body>`, outside `#app`, because the shell rebuilds
`#app` on every render and a sync finishing in the background would otherwise tear the
brochure off the screen mid-sentence. It shows:

- **page images** wherever a version has them — slides always, and a PDF when marketing
  uploaded its pages as images too. This is what makes per-page tracking possible;
- otherwise a **PDF in the browser's own viewer**, as a `blob:` URL in a frame, timed as one
  piece; where `navigator.pdfViewerEnabled` is false (some Android WebViews) it is handed to the
  system viewer;
- a **video** from its stored file, or its external https link when there is a network.

Swipe, arrow keys (reversed in Arabic) and buttons move between pages; the stopwatch
(`PresentationClock`) charges time only to what is on screen and **pauses while the page is
hidden** — a tablet put face-down is not detailing — and drops anything shown for under half a
second as a flick.

**pdf.js was rejected.** Its library and worker are on the order of a megabyte minified, in an
app whose state module records the rule that it ships no runtime library to a phone on 3G; its worker needs either a separate file the shell would have to cache and version or a
`blob:` worker, which a future `worker-src` CSP would have to allow; and it would give page
tracking only for PDFs that marketing did not bother to render as images. Rendering pages to
images is a step marketing already does to make slides, the result is smaller on a phone than a
PDF engine, and it works identically in Chromium, Safari and an Android WebView. The cost is
stated: a PDF uploaded without page images is tracked as one piece.

---

## 5. What was shown is evidence, recorded even when it should not have been shown

Ending a presentation queues a `presentation` row in the outbox (`@crm/client` gains the kind,
`POST /v1/content/presentations`), keyed by a device-minted id. It depends on its visit only when
the visit is itself still queued on the device. The server replays the same body (200) and
refuses a different body under the same id (409), by a digest of the body.

`crm.content_presentation` belongs to a visit, and only to the rep's **own** visit — another
rep's visit answers 404, a cancelled or missed one 409. Each `content_presentation_slide` names
a version, a page (or none) and the time shown, and the trigger computes the version's
**standing** at the moment the presentation started: `approved`, `superseded`, `withdrawn`,
`out_of_date` or `not_approved`.

A presentation of withdrawn material is **recorded, not refused**. A tablet that had not synced
when the leaflet was withdrawn has already shown it; refusing the record would not un-show it,
it would only lose the evidence compliance needs. It is flagged, and the visit screen and the
usage report say so.

The visit's own screen gains a "Materials shown" section through `shell/visit-sections.ts`, a
registry the visits area renders without knowing which areas hang things off it — one import
and one line in `visit-detail.ts`.

---

## 6. Reports

`GET /v1/reports/content-usage?from&to&scope=own|team|all` answers by item (presentations,
visits, reps, time, average per presentation, flagged), by page, by product and by territory
(the rep's primary assignment at the time). `team` is the caller and everyone they supervise;
`all` needs `marketing` or `compliance`. `GET /v1/visits/:id/presentations` is the per-visit view,
for its rep and whoever supervises them.

---

## 7. Erasure

Nine tables, all tenant-scoped under RLS with composite foreign keys. Their delete guards stand
aside only for a tenant whose status is `erp_deleted` (0143), so the erasure can run while
nothing else can delete a version, a file or a presentation. Every table's disposition is
recorded as **undecided**, with the question a person has to answer — chiefly whether the
record of what was shown to a doctor is promotional-compliance evidence the company must keep
after the tenant leaves. The erasure plan's undecided count moves from 32 to 41 with that
sentence.

---

## Screens

`apps/field/src/screens/content/`, registered in one line of `registry.ts`:

| Route | Who | What |
|---|---|---|
| `#/library` | every rep | the library: theirs by default, search, what is on the tablet, keep/remove, preview |
| `#/content/manage`, `#/content/items/:id` | marketing (compliance reads) | items, versions, the draft form, upload with progress, submit, new version, withdraw |
| `#/content/review` | compliance | the queue; no decision offered on one's own version; preview, approve, return with a reason |
| `#/content/usage` | everyone, to their scope | the usage report |
| visit screen | the rep | "Present materials" and "Materials shown" |

English and Arabic throughout, right to left in Arabic. The admin role screen offers `marketing`.

---

## Verified

- `pnpm vitest run` for `packages/db`, `packages/erasure`, `packages/role`, `packages/api`,
  `packages/client` and `apps/field` — green; the whole suite is green apart from two SMTP
  "connect that never completes" cases that fail in this sandbox because it refuses the
  black-hole address rather than dropping it, unrelated to this change.
- `pnpm typecheck` (packages, tests, the field app and its service worker) — clean.
- `scripts/verify-content-live.sh`, on Postgres 16 with the API connected as `crm_app`:
  marketing creates two items through the app, the browser hashes and uploads two page images
  and a 536 KB PDF (two chunks), and Postgres's own hash of the stored chunks matches;
  the author, who also holds `compliance`, is offered no approval and the API refuses hers 403;
  a second reviewer approves both; the rep's tablet downloads three files into IndexedDB, goes
  offline, opens the presenter from the visit, shows two pages and the PDF, ends the
  presentation, and the row sits in the outbox with nothing on the server; back online it lands
  against the visit with each page's time and `approved` standing, attributed to the rep in the
  token, and reads back on the visit's screen; marketing withdraws the PDF and the next library
  refresh deletes its bytes from the tablet; the usage report counts it.

## Open

- **Lines decide relevance, not call plans,** once the sales structure (0130–0134) lands;
  `library()` is the one place to change, and `relevanceBasis` the one field to extend.
- **Role name.** The marketing slice (0145–0149) may also need a marketing role; this one adds
  `marketing` to `crm.rep_role` and `@crm/role`. If that slice defines a different name, merge on
  one.
- **No notice on withdrawal.** A withdrawal reaches a tablet at its next library refresh; nothing
  pushes it. A notification to reps holding the item is the obvious addition (the notify
  package's outbox is the mechanism).
- **No resume of a half-finished download or upload.** A file comes down whole or not at all; an
  upload interrupted mid-file leaves an incomplete file the author removes and re-sends.
- **Android WebView PDFs** fall back to the system viewer, where time is counted while the
  presenter waits rather than per page. Page images are the answer, and the authoring help says so.
- **Specialty audience** is free text checked for shape (`crm.content_audience_ok`); there is no
  specialty registry to check it against, and the library does not filter by the doctor's
  specialty yet.
- **Erasure dispositions** are all undecided; the questions are on the rows.
- **Usage from the past** reports territory by the rep's primary assignment at the presentation's
  start; a rep without one is in no territory row.
