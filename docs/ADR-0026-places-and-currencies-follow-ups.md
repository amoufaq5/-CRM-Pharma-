# ADR-0026: Specialties from a file, a moved pharmacy link that says so, per-person place caches, the basis of a converted total, and a second hop

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-24) |
| **Date** | 2026-12-24 |
| **Closes** | ADR-0022's open items *a keeper files from the doctor's page* (no bulk import), *the redirect is silent once it succeeds* and *the device caches are not per sign-in*; ADR-0023's open items *aggregates show no basis*, *the disclosure export stores no basis* and *one hop* |
| **Related** | ADR-0015 (marketing, the annual cap), ADR-0019 (rates for the planned date), ADR-0020 and ADR-0022 (places captured offline, specialties), ADR-0021 (the disclosure), ADR-0023 (rates through a third currency); 0061 (attributed configuration changes) |
| **Migrations** | `0260_places_and_currencies_follow_ups.sql` |
| **Verified** | unit and contract tests on PostgreSQL 16 as `crm_app` with RLS on; the real API binary and the field app in Chromium against a fresh database, authenticated by an identity-provider stand-in (below) |

ADR-0022 left three gaps in the doctor and place screens, and ADR-0023 three in the currency work. This
ADR closes all six.

## 1. Doctor specialties from a file

**What was missing.** A compliance officer or administrator filed a doctor's specialty one doctor at a
time, from the doctor's page, and reached a doctor's page only for the accounts the doctor list showed
them. A company moving onto the CRM with hundreds of doctors had no way in.

**What it does now.** `POST /v1/admin/specialties/import` takes a CSV with the header
`erp_contact_id,specialty_code`, a reason (10 to 1000 characters) and `dryRun`. It is for the
`compliance` and `administrator` roles, as filing one doctor is.

- A **dry run** (`200`) answers every line and writes nothing: `filed` (the doctor had no specialty),
  `changed` (with the previous code), `unchanged` or `refused`, with counts.
- An **apply** (`201`) files every line it can and refuses the rest, and answers the same lines. A line
  that fails at write time is refused on its own: each line is written under a savepoint, so one bad
  line does not undo the others.
- **Refusals**, each naming the line: an empty or invalid contact id, an empty or invalid code, the
  same doctor on two lines (both refused, each naming the other line), a code not on the company's
  list, a retired code, and a doctor the CRM's copy of the ERP's contacts does not hold. Codes are
  compared in capitals, so `cardio` is `CARDIO`. A file whose header is wrong is refused as a whole
  (`422`), as is one over 5,000 lines.
- **Recorded.** Every filing is the same attributed write a single filing is, so each lands in
  `crm.config_change` with who made it and the import's reason. The import itself is recorded in
  `crm.contact_specialty_import`: who, when, why, the file's SHA-256 and the counts. The row is
  fixed once written (`contact-specialty-import-fixed`) and erased with the tenant.
  `GET /v1/admin/specialties/imports` lists the last imports for the same roles.

The field app's specialty list (`#/specialties`) gains an import section: choose a file, give a
reason, check it (the dry run), then import. The import button stays off until the chosen file has
been checked, and the answer lists every refused line with its reason. Earlier imports are listed
below it. English and Arabic.

The import is not limited to the accounts the keeper can see. The single filing never was either:
the API accepts a filing for any contact the company's mirror holds.

## 2. A link moved to the pharmacy already in the register says so

**What was missing.** When a rep added a pharmacy offline and linked a doctor to it, and the server
refused the pharmacy as a duplicate of one already in the register, the device re-pointed the queued
link at the existing pharmacy (ADR-0022). Once the link was accepted, nothing said it had been moved.

**What it does now.** The device sends, with the re-pointed link, what it was queued with:
`redirectedFrom: {pharmacyId, pharmacyName, reason}`, where the reason is the server's sentence for
refusing that pharmacy. The link keeps all three (`redirected_from_id`, `redirected_from_name`,
`redirected_reason`), fixed with the rest of the link. The guard refuses:

- a redirect naming the pharmacy the link went to (`422`),
- a redirect naming a pharmacy that is in the register (`pharmacy-link-redirect-real`): such a link was
  not moved away from it,
- a half-recorded redirect (all three or none, by CHECK), and any later edit of them
  (`pharmacy-link-fixed`).

The doctor's page shows, under the pharmacy, that the link was recorded with this pharmacy because
the one the rep added (named) was refused, and why. The rep is told once with a notice
(`place_link_redirected`, keyed on the link, so a replayed sync does not tell them twice). Push titles
are in English and Arabic.

## 3. The places caches belong to one person

**What was missing.** The pharmacy page, the practice and pharmacy pins and the pharmacies near a
doctor were kept on the device under the place's id and never cleared. None holds personal data, but
each is what one rep's territory looked like, and a phone handed to the next rep opened the previous
rep's places with no signal.

**What it does now.** The caches (`crm.places.pin.*`, `crm.places.pharmacy.*`, `crm.places.nearby.*`)
are cleared at sign-out, from both ways out (the security screen and the installed app's shell).
They are also cleared when somebody other than their owner signs in. The owner is the rep profile
`/v1/me` answered, recorded under `crm.places.owner`. Signing in records the owner, and clears the
caches first when they were kept for anybody else or for nobody recorded. That covers what sign-out
does not: a session that expired before the next person signed in, and a device upgraded with caches
from before this rule. Nothing else in local storage is touched.

## 4. A total that includes a conversion through other currencies shows how

**What was missing.** Each line and each request's threshold stamp named its rate's basis. A total
did not, so the doctor's annual cap check, the pending estimate on the cost card and the report totals
read as if every figure had been quoted directly.

**What it does now.** Wherever such a total is shown, it says how much of it was converted through
other currencies, and offers a breakdown on demand. The breakdown is grouped by currency, rate date
and route, and gives the amount, what it came to, the rate, and every leg with its date and source.

- **The annual cap.** `GET /v1/marketing/requests/:id/cap` answers where a request leaves its doctor
  against the cap: the year, the total, the cap, whether it is over, any currency with no rate, how
  many lines were counted and whether this request is one of them, and the triangulated part with its
  basis. It is readable by whoever may see the request, and is `404` otherwise. The request page
  offers it behind a button and shows it, with its breakdown. The cap check decides on the same
  figure: each line is converted at its own rate and the total is rounded once, as before. A refusal
  over the cap names the triangulated part and each route in its sentence.
- **The cost card.** Both the spent total and the pending estimate of approved, unspent requests carry
  their triangulated part (`triangulated`, `committed.triangulated`), shown on the doctor's card.
- **The acquisition report.** The report's spend carries its triangulated part, shown in its notes.

## 5. A second hop, and the basis kept with a disclosure

**What was missing.** `crm.fx_quote` converted a pair with no direct rate through one third currency
(0231). A pair that needed two stayed unconverted: KWD to SAR where the company has KWD↔EUR, EUR↔USD
and USD↔SAR and nothing else. And the disclosure export converted through other currencies without
keeping how.

**The rule.** When no single intermediate converts, `crm.fx_quote` tries two, drawn from the same
three candidates (the functional currency, USD, EUR, less the pair's own ends), under 0231's rules:

- all three legs on one date, the latest on or before the day asked on which every leg has a rate;
- each leg by 0191's precedence (the ERP's rate, else the company's own, either direction, an inverse
  marked);
- exact numeric arithmetic, rounded once to ten places.

One intermediate is still preferred wherever it reaches, and among two-hop routes the candidates are
tried in that order. `via` names the intermediates in order, comma-separated (`QAR,EUR`), and `legs`
holds all three. `crm.marketing_fx` follows, and a request's threshold stamp may now carry three legs
(its CHECK widened from exactly two to two or three).

**The disclosure.** A preview and a stored export carry `conversions`: one entry for every disclosed
or excluded transfer converted through other currencies, with its source, date, amount, what it came
to, the rate and every leg. The stored export keeps them in its content, so an approved disclosure says
afterwards how each such figure was built. The methodology adds a sentence naming how many transfers
were converted this way and through which currencies, only when there were any. The CSV changes only
then: an export with no such transfer is byte for byte what it was. The field app's export page shows
the conversions with their rates.

## Upgrade order

0260 adds one table and three nullable columns, widens a CHECK and the notification vocabulary, and
replaces `crm.fx_quote` and `crm.marketing_fx`. It runs before the new API, as migrations always do
in the deploy: the API writes the new columns and raises the new notice kind. Existing rates convert
as before; a pair that was unconvertible may now convert through two currencies. Existing links have no
redirect recorded. The field app goes out with the API, as it is served from the same deployment;
an app newer than its API would have a moved link refused, since the older API's sync schema does
not know `redirectedFrom`. A link moved before the upgrade and still queued is sent without one. A
device keeps its places caches until its next sign-in, which records the owner
and, since no owner was recorded before, clears them once.

## Verified

- **Unit tests.** Field app (46 files, 591 tests): the import screen for keepers and not for reps, its
  answer in both languages; the redirect line on the doctor's page in both languages, escaped; the
  outbox carrying `redirectedFrom`; the caches cleared at sign-out and on a different owner and not on
  the same one, leaving other keys; the breakdown of a total in both languages, including a two-hop
  route's three legs, on the cap, the cost card and the report; no cap section where the company has
  no cap; the disclosure export's conversions shown and absent. Client: 229 tests. API: the
  disclosure's conversions, note and CSV.
- **Contract tests on PostgreSQL 16 as `crm_app` with RLS on.** Specialties: the dry run counts
  (10 lines: 2 filed, 1 changed, 7 refused) writing nothing, the apply filing and recording, a rep
  refused, the history for keepers only and nothing for another tenant, a rerun unchanged. Places: the
  redirect kept and shown, one notice and none on replay, a redirect to itself or to a real pharmacy
  refused, the columns fixed. Marketing: OMR to USD through QAR and EUR at 2.5650000000 with three
  legs on one date, one hop still preferred, the reverse route, a three-leg threshold stamp, the cap
  route with two triangulated lines (KWD via EUR, OMR via QAR,EUR), the cost card's pending and spent
  parts, the report. Disclosure: AED to EUR through USD in a preview and a stored export, the CSV
  naming it. The composite-foreign-key suite covers the new table's reference to the importer.
- **Live**, against a fresh PostgreSQL 16 database with every migration, the API binary as `crm_app`,
  tokens from a stand-in identity provider, and the field app's bundle in Chromium through one origin:
  - Through the API: a rep without either role refused the import (`403`); a dry run answered 4 lines
    (2 filed, 2 refused, naming the unknown doctor and the unknown code) and wrote nothing.
  - A pharmacy added through `/v1/sync/places`, then a link re-pointed to it from an offline copy:
    `linked`, a replay `replayed`. The links list carried the redirect, and exactly one notice
    reached the rep. A redirect naming the pharmacy it went to was refused.
  - Rates: OMR, QAR, EUR and USD, with ERP rates only OMR→QAR, QAR→EUR and EUR→USD, and the policy's
    functional currency QAR. `crm.fx_quote('OMR','USD')` answered 2.5650000000, `triangulated`,
    via `QAR,EUR`, three legs. A request for 100.00 OMR was stamped at 256.50 with three legs.
  - The cap route answered 256.50 against 2,500.00 with the OMR line's three legs; a rep outside the
    request was answered `404`. After the manager approved, the cost card's pending estimate carried
    the triangulated part. After the actual cost, the card's spent total did, and so did the
    acquisition report.
  - A stored disclosure (2026, AE, USD) kept one conversion, `OMR via QAR,EUR` with its legs, in its
    content, and its CSV names it.
  - In the browser: the import screen refused to import before a check, showed the dry run's refusals,
    imported, and listed the import with its reason. In the database, two filings, the import row
    (4 lines, 2 filed, 2 refused) and two `config_change` rows with the reason. The doctor's page said
    the link was recorded with this pharmacy because the offline copy was refused, and why. The request
    page showed the cap standing and its breakdown with all three legs, in English and in Arabic. The
    cost card offered the pending estimate's basis and later the spent total's. The report offered
    its spend's basis. The export page showed the conversion with its rates.
  - Caches: the owner was recorded at sign-in; sign-out from the security screen left no places key;
    with a cache kept for one rep and that session dropped without sign-out, another rep's sign-in
    recorded the new owner, cleared the cache and left an unrelated key.
  - The live run found one defect: choosing a file in the import form threw in the browser, because
    the form-draft keeper restored the file input's value on re-render, which a browser forbids. The
    keeper now skips file inputs. The same defect was latent on the organisation import, the place
    imports, content upload and the receipt photo, all of which use file inputs inside forms. The run
    then reported no page errors.
- **`pnpm typecheck`** (both halves, including the field app and the test typecheck): clean.
- **`pnpm test`**: 4225 passed of 4231 before two fixes; the 6 were the composite-foreign-key suite's
  two checks on the new table (fixed: its reference is now listed and probed, and an unreferenced
  unique key was dropped), the two SMTP connect-timeout tests that always fail in this sandbox, and
  two timing failures (below).

## Open

- **Two tests time out in this sandbox, unrelated to this change.** The API suite's "never exceeds the
  column's cap" (220 HTTP requests in 5 seconds) and the scheduler's "creates the job rows on first
  sight" (a tick over every fixture tenant the shared test database has accumulated, about 14 seconds
  here). Both pass with a longer timeout. Swapping the previous `crm.fx_quote` back in left the
  scheduler test just as slow, so the new function is not the cause.
- **Three candidate intermediates, two hops at most.** A pair needing a currency other than the
  functional currency, USD or EUR in between, or three intermediates, stays unconverted and is named
  as such, as before.
- ~~**Notice bodies are English.** The `place_link_redirected` push title is in both languages; the
  notification body, like every other body the server writes, is English.~~ Closed by ADR-0027 §1.
- ~~**An import is recorded even when it changes nothing.** A rerun of the same file is a recorded
  import with every line unchanged. That records who ran it; it is not deduplicated by the file's
  digest.~~ It is still recorded, and now says it changed nothing: closed by ADR-0029 §1.
- ~~**The caches are kept per owner, not per session.** The same rep signing in again after a session
  expired keeps their own caches; that is intended, since they are that rep's.~~ Kept per owner by
  decision: ADR-0029 §5.
- **The breakdown is on demand, not printed.** The report and the cost card show the triangulated part
  in the screen and the API; nothing exports them to a file other than the disclosure.
