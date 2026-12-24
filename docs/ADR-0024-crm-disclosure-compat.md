# ADR-0024: Disclosure and ERP-compatibility follow-ups

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-24) |
| **Date** | 2026-12-24 |
| **Closes** | ADR-0021's open items *recapture the ERP schema baseline*, *the ACL refuses numeric range and sort on decimals*, *the fallback pluraliser produces the old spellings*, *no native `.xlsx`* and *no deadline* |
| **Related** | ADR-0021 (the disclosure and the service-token gate), ADR-0018 (the licence warnings the reminder rides with); CrossEngin's ADR-0333 (numeric list values), ADR-0546 (canonical plural slugs, deprecated aliases), ADR-0560 (irregular plurals) |
| **Migrations** | `0240_the_disclosure_deadline_is_reminded.sql` |
| **Verified** | unit and contract tests on PostgreSQL 16 as `crm_app`; both live ERP gates against a real CrossEngin build; the real API binary and the scheduler's engine against a fresh CRM database; the workbook opened in openpyxl and LibreOffice (below) |

ADR-0021 left five things open. Two were about the ERP having moved on (its schema and its slugs),
one about the CRM being stricter than the ERP now needs (numeric filters), and two about the
disclosure itself (a real spreadsheet, and the deadline). This ADR closes all five.

## 1. The ERP schema baseline, recaptured

`packages/acl/schema/baseline.json` was captured from CrossEngin `1dcc386` (54 entities). The live
gates had passed only with `LIVE_ALLOW_BASELINE_DRIFT=1` since. It is now recaptured with the repo's
own route (`LIVE_RECAPTURE_BASELINE=1 ./scripts/verify-live-erp.sh`), as the CRM's ERP agent, from
CrossEngin `02448069`. The ERP checkout was not modified and its `dist` was not rebuilt; both gates
fingerprint it and confirm that.

The first recapture failed in codegen, which is the point of the gate: the ERP now serves a field
input the ACL did not know, **`file`** (`Expense.receipt`, `Candidate.cv_file`,
`JobApplication.cv_file`). The ACL's schema accepts it and codegen types it `unknown`. The CRM's
expense posting builds `Expense` without `receipt`, so nothing it sends changes.

What changed, in the order it matters to the CRM:

- **Five slugs were respelled** (the ERP's ADR-0546): `Currency` `currencys` → `currencies`,
  `JournalEntry` `journal-entrys` → `journal-entries`, `Opportunity` `opportunitys` →
  `opportunities`, `BillOfMaterials` `bill-of-materialss` → `bills-of-materials`, and the new
  `Activity` is `activities`. Each carries its old spelling as `legacySlug`, which the ERP still
  serves with a `Deprecation` header. See §2.
- **Five entities were added**: `Activity` (the ERP's CRM activities) and the recruiting entities
  `Candidate`, `Interview`, `JobApplication`, `JobOpening`. 59 in all. The CRM reads none of them.
- **The CRM's agent can now read accounts and contacts as a sales role**: `Account` and `Contact`
  grant list, read, create and update to `sales_manager` and `sales_rep` as well. The agent's own
  roles (`erp_viewer`, `warehouse_clerk`, `erp_accountant`, `controller`) did not change, and the
  `viewer` block is the same.
- **Fields added**: `Account` gains address and registration fields (`building_number`, `street`,
  `district`, `city`, `emirate`, `governorate`, `postal_code`, `registration_id`,
  `registration_scheme`, `vat_number`), for e-invoicing in the Gulf and Egypt; `Invoice` gains
  `debit_note_of` and `preceding_invoice_id` (filterable); `InvoiceLine` gains item classification
  fields; `TaxCode` gains VAT category and Egyptian tax type fields; `Lead` gains the account, contact
  and opportunity it was converted into (filterable); `ExchangeRate` gains `basis` (searchable). None
  is required on anything the CRM writes.
- **A role was added**: `recruiter` (16 roles).
- **New top-level keys**: `currencyMinorUnits`, `labelLocales` and `locale`; new entity keys `boards`,
  `legacySlug` and `moduleLabel`; a new field key `enumLabels`. The ACL ignores what it does not use.

Nothing left `filterableFields`, which is the dangerous direction (the ERP ignores a filter it does not
serve). The measured facts in `packages/acl/schema/README.md` were recounted: still 0 entities declare
`updated_at`; 35 of 59 have no sortable field (the README said 36 of 54; the old capture measured 35).

**Rule**: the baseline is a capture, so it is refreshed by capturing, and every change it brings is read
and explained here or in the README before it is committed.

## 2. Canonical slugs, read rather than derived

The ACL's `resourceSlug` derived a slug by adding `s` to the kebab-cased entity name. That is the
spelling the ERP deprecated, so five entities were requested at their aliases. A second pluraliser that
followed the ERP's rules (ADR-0546's regular plurals, ADR-0560's irregular ones) would be a copy of
the ERP's rules that can drift from them. So there is no pluraliser: `resourceSlug` reads the `slug` of
the entity in the captured schema (`ERP_ENTITY_META`, generated from `baseline.json`), and refuses an
entity the capture does not contain, telling the caller to read the slug from the tenant's served
schema (`TenantSchema.slugFor`, which the client already prefers).

The generated metadata carries `legacySlug` beside `slug`, marked "never requested", so a reader can see
both. A test scans the CRM's own source (the relay, expense, sample, scheduler and credential packages,
the ACL, and the live-gate drivers) and fails if any of them names a `/v1/<legacy slug>` path. A client
test drives every operation on the five respelled entities through a harness that records requests,
and asserts no legacy slug is requested. Live, the agent gate records every request the shipped CRM
code makes (83 in the run) and asserts that none names a deprecated slug.

**Rule**: a path the ERP serves is read from the ERP's schema, never constructed.

## 3. Numbers compared as numbers

The ACL refused range filters (`gt`, `gte`, `lt`, `lte`) and sorts on numeric fields, because the ERP
once compared them as text, so `9` sorted after `1000`. Its ADR-0333 made integer and decimal list
values numeric, with a guarded cast. The ACL now allows them. What it still refuses, and why, was
taken from the ERP's own behaviour rather than assumed: a literal that is not a plain decimal (`n/a`,
`1e3`, ` 7`, `0x10`, `Infinity`) is not compared at all. The ERP replaces the predicate with a constant,
so `[gt]=n/a` matches nothing and **`[ne]=n/a` matches every row**, which is exactly the
filter-that-quietly-widens failure the ACL exists to stop. So a numeric filter's value must be a plain
decimal (`^-?\d+(\.\d+)?$`, or a finite JavaScript number), checked for every member of an `in` list,
and refused before any request is sent. `contains` on a number is left to the ERP, as before.

Verified live through the shipped ACL against four items priced 1500, 9, 100 and 1000: `gte 100` with
an ascending sort returns 100, 1000, 1500; a descending sort returns 1500, 1000, 100, 9; `lt 100.5`
returns 9 and 100. The raw `list_price[ne]=n/a` returns all four, and the ACL refuses that request.

**Rule**: the ACL allows what the ERP answers correctly and refuses what the ERP would answer wrongly,
each established against the ERP.

## 4. A native `.xlsx` beside the Excel-compatible CSV

`GET /v1/disclosure/exports/:id/file?format=xlsx` serves a workbook. It is written by a minimal Office
Open XML writer in `packages/api/src/handlers/xlsx.ts`, using `node:zlib` and nothing else: one
worksheet of inline strings and numbers, three number formats, a bold header and column widths, in a
ZIP whose entries carry a fixed timestamp, so the same rows always give the same bytes.

**It is built from the stored, approved CSV, not from the content.** The CSV is what the digest was
taken of and what the second person approved, so the workbook cannot say anything the CSV does not:
each CSV field becomes one cell. The amount columns are numbers where the CSV has a plain decimal and
the row's measure is an amount (two decimals), a number of recipients (no decimals) or a percentage
(two decimals). `N/A`, the currency, names and the note stay text. Every text cell goes through
`formulaSafe`, the same function the CSV uses (a leading `=`, `+`, `-`, `@`, tab or carriage return
gets a `'`), and is written as an inline string, which a spreadsheet never evaluates. A draft's
workbook carries the same "not approved; do not publish" line as row 1, above the header.

The response carries `x-content-sha256` (the approved CSV's digest, as every format does) and
`x-file-sha256` (the workbook's own). The route refuses to serve any file built from the stored CSV
(`csv`, `excel`, `xlsx`) when that CSV no longer hashes to its recorded digest (`409`), and a refused
download is not recorded. The note is built from the content and is still served. The download is
recorded with the detail `xlsx`. The disclosure screen offers it as "Excel workbook (.xlsx)" /
"مصنّف Excel بصيغة xlsx".

The router previously serialised every body as JSON or text; it now sends a `Buffer` body as is when
the handler declares a non-JSON content type.

**Rule**: every format of a disclosure is a rendering of the one approved artefact, and is refused
rather than served when that artefact no longer matches its digest.

## 5. The disclosure deadline reminder

The EFPIA Disclosure Code, Section 2.02: disclosure is made within six months after the end of the
reporting period, which is the calendar year (Section 2.01). So year Y's disclosure is due by 30 June of
Y + 1. `remindDisclosureDeadline` (`packages/api/src/handlers/disclosure-deadline.ts`) runs in the
scheduler's nightly `expiry_sweep`, beside the licence warnings (ADR-0018), in its own transaction per
tenant, for the year whose deadline falls in the current year:

- more than 60 days before the deadline: nothing, and no query;
- within 60 days, if the year is not finished: a **warning** (`disclosure_deadline_approaching`) to every
  compliance officer and administrator;
- after the deadline, if it is still not finished: an **urgent** notice (`disclosure_deadline_passed`) to
  the same people.

"Finished" is measured: every country the year's disclosable transfers belong to, by the disclosure's
own classification and placement (`disclosureCountries`, which shares `placeRecipient` with the export
itself), has a current final export (final, and superseded by no later final export), and no transfer is
left that cannot yet be placed in a country or a category. A year with no disclosable transfers raises
nothing.

Each notice is raised once per person per year and stage: the dedup key is
`disclosure_deadline:<year>:<stage>`, never a date, so the nightly pass may run as often as it likes. A
person appointed to compliance later is told on the next pass, because recipients are the role holders
on the day of the pass. The notice says what is still to do (the countries without a final export, the
number of transfers not yet placed) and which countries are already final. The scheduler's log line
for the sweep gains `disclosure<year>=<stage> due=<date> …`.

Migration 0240 widens `crm.notification_kinds()` with the two kinds, the shape 0181 used. The push
titles are in English and Arabic. The scheduler package now depends on `@crm/api`, which holds the
disclosure rules: computing "finished" any other way would be a second, drifting copy of how a transfer
is placed.

**Rule**: a statutory deadline is watched by the job that watches the other dates, raised as a change of
state rather than nightly, and "done" is measured from the records, not asked.

## Upgrade order

0240 only widens a vocabulary; it must run before the new scheduler starts, as migrations always do in
the deploy, because the scheduler raises the two new kinds. The first nightly pass after the upgrade
reminds compliance about whichever year's deadline is current: on a deployment upgraded after 30 June
with last year's disclosure not final, that is an urgent notice on the first night.

## Verified

- **Unit tests**: the writer read back through an independent ZIP and SpreadsheetML reader
  (`xlsx-testing.ts`, which checks every CRC); the disclosure workbook cell for cell against the parsed
  CSV, its number types and styles, the formula escape, the draft row and determinism;
  `disclosureCountries`; the deadline arithmetic, including that nothing is queried before the window.
  ACL: canonical slugs for every entity, the legacy-slug fence, the numeric filter and sort, and every
  refused literal.
- **Contract tests on PostgreSQL 16 as `crm_app` with RLS on**: through the real API, the workbook
  served with both digests, byte-identical on a second download, a draft's warning above the header,
  another tenant refused; a stored CSV changed behind the immutability trigger refused for `csv`,
  `excel` and `xlsx` with no download recorded. The reminder: nothing in January; a warning to exactly
  the compliance officers and administrators 29 days before, once; an urgent notice after the deadline,
  once; nothing once every country is final; nothing for a tenant with nothing to disclose. The
  scheduler's sweep line carries the fragment.
- **The two live ERP gates**, against a real CrossEngin build, the ERP as its confined role
  (`docs/LIVE_ERP_VERIFICATION.md`, 2026-12-24): the agent gate **71 driver checks, 0 failures**, with the
  baseline byte-identical to what the ERP serves; the service-token gate **145 checks, 0 failures,
  without `LIVE_ALLOW_BASELINE_DRIFT`**. Both include the new checks in §2 and §3.
- **Live against the CRM's own database** (a fresh PostgreSQL 16 database, all 121 migrations, the API
  binary as `crm_app`, tokens from a stand-in identity provider): an export for 2026, AE, AED, approved by
  a second compliance officer, with an Arabic name and a clinic whose legal name is
  `=HYPERLINK("http://evil.test","Clinic")`. The rep was refused the workbook (`403`). The workbook was
  served with `x-content-sha256` equal to the CSV's SHA-256, and a second download was byte-identical.
  openpyxl opened it and its 20 rows matched the CSV cell for cell (0 mismatches), with amounts as
  numbers formatted `0.00` and counts `0`, the header bold, and no formula. LibreOffice opened it
  headless and its "as shown" CSV export was **identical to the approved CSV in every cell**, including
  the formula text shown literally. The history read
  `prepared, approved, downloaded:csv, downloaded:xlsx, downloaded:xlsx`.
- **The reminder, live**, through the scheduler's engine (the `Scheduler` class the binary runs, with
  stub ERP collaborators, since the sweep reads no ERP data) against the same database as `crm_app`:
  2025's deadline was `not_yet` on 10 April 2026, `approaching` with 0 notices on 1 June 2026 (nobody
  held a compliance role then: the roles were granted in December), and `passed` with **3 urgent
  notices** on 24 December 2026 (two compliance officers and the administrator), 0 the next night. For
  2026, `finished` on 1 June 2027 (AE final); after a Saudi transfer was added, `approaching` with **3
  warnings** ("no final export yet for SA. Final exports exist for AE"), 0 the next night, and `passed`
  with **3 urgent notices** after the deadline, 0 the next night.
- `pnpm test`: **4163 passed**; the two SMTP "connect that never completes" tests fail in this sandbox,
  as before this change. `pnpm typecheck`, including the field app and the test typecheck, clean.

## Open

- ~~**The scheduler binary itself did not run the reminder live**: it needs an ERP to start, and the
  reminder was driven through its engine instead (above). The gate's scheduler section booted the binary
  against the ERP without asserting on the sweep.~~ Closed by ADR-0027 §5, against a stand-in ERP.
- ~~**The notice text is English.** Push titles are in both languages, but the notification body, like
  every other notification body the server raises, is written in English.~~ Closed by ADR-0027 §1.
- ~~**National deadlines.** Several national codes that transpose the EFPIA code set their own dates; the
  reminder states the code's date and nothing it has not read. A per-country deadline would need a
  setting.~~ Closed by ADR-0027 §2.
- ~~**Only the previous year is watched.** A year still unfinished more than a year after its deadline
  stops being reminded (its stage is decided once, in the year its deadline fell).~~ Closed by ADR-0027 §3.
- ~~**The template column is not consulted.** "Finished" counts a final export of any template per
  country; there is one template today.~~ Closed by ADR-0027 §4.
- **The capture is the boot pack.** A tenant on its own activated manifest is served its own slugs; the
  client reads those from the tenant's schema, and `resourceSlug` refuses an entity the capture lacks
  rather than guessing.
- **The ERP checkout moved between the two gates** (`02448069`, then `0b2c03db`, a merge by another
  session). The served schema was the same in both; the ERP's `dist` was built before either and not
  rebuilt here.
