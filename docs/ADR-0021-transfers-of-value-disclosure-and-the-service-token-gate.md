# ADR-0021: The transfers-of-value disclosure, and the service-token gate re-run

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-23) |
| **Date** | 2026-12-23 |
| **Closes** | ADR-0015's open item *disclosure export is not built*; ADR-0016's open item *the service-token gate has not been re-run* (§16), and with it ADR-0002's |
| **Related** | ADR-0015 (marketing requests, their disclosure category and cost per doctor), ADR-0017 (doctors by name), ADR-0019 (costs as they were, rates for the date), ADR-0016 §16 (the gate's role); CrossEngin's ADR-0369 (scope is a list of roles), ADR-0332/0333 (decimals), ADR-0359 (`filter_not_served`), ADR-0431 (stock floor), ADR-0448 (tenant claim), ADR-0449 (keyed replay), ADR-0474 (`id_conflict`), ADR-0538/0545 (retention codes), ADR-0546 (plural slugs) |
| **Migrations** | `0210_transfers_of_value_disclosure.sql`, `0211_a_service_token_carries_several_roles.sql`, `0212_the_gulf_and_egypt_retention_codes.sql` |
| **Verified** | contract tests on PostgreSQL 16 as `crm_app` with RLS on; the real API binary against a fresh cluster for the disclosure; the service-token gate end to end against a real CrossEngin build (below) |

ADR-0015 recorded each marketing request's disclosure category, whom it was paid to and the doctor's
country, and stopped short of the export those fields exist for. This ADR builds it: a disclosure of
transfers of value to healthcare professionals (HCPs) and healthcare organisations (HCOs), per
reporting year and per country, in the structure of the EFPIA Disclosure Code's template, with the
doctor's consent recorded and respected, an approval by a second person, and final exports that never
change. It also re-runs the service-token gate, which had not run since 0077 made the CRM refuse to
mint as `erp_admin`, and fixes what it found.

## 1. What is disclosed, and where each figure comes from

The template's categories are those of Section 3.01 of the EFPIA HCP/HCO Disclosure Code (2014) and
Article 23 with Annex A of the EFPIA Code (2019):

| Column | Recipient | CRM source |
|---|---|---|
| Donations and grants | HCO | a marketing request in `donation_grant` |
| Event sponsorship agreements | HCO | a marketing request in `event_sponsorship` |
| Event registration fees | HCP (or HCO) | a marketing request in `event_registration`; an expense category mapped to it |
| Event travel and accommodation | HCP (or HCO) | a marketing request in `event_travel_accommodation`; an expense category mapped to it |
| Fees for service | HCP or HCO, by whom it was paid to | a marketing request in `fee_for_service` |
| Related expenses of a fee for service | as the fee | a marketing request in `fee_for_service_expenses`; an expense category mapped to it |
| Research and development | aggregate only | a figure finance states, with its source (Section 3.04) |

A transfer is disclosed in the year it was **spent**: for a marketing request, the date its actual
cost was recorded; for an expense claim, the date it was incurred (Section 2.01). An approved request
not yet spent is not a transfer. A completed request is disclosed **at its actual cost as recorded**,
in its actual currency, which is ADR-0019's point that a cost is a fact about when it was recorded. An
expense claim is disclosed only when the company approved, posted or reimbursed it, and only when it
is not the payment evidence of a marketing request, so the same money is counted once, as the request.

Registration and travel paid to a hospital, a congress organiser or another third party for a named
doctor are disclosed **once, against the doctor** (Section 3.03, non-duplication). A fee and its
related expenses go against the HCO when they were paid to it, otherwise against the doctor. A grant
or a sponsorship is always the organisation's; a request in one of those categories paid to a doctor
is an issue (`hco_category_paid_to_hcp`) for compliance to resolve, not a guess.

The country is the one recorded with the transfer, else the recipient's, else the institution's in the
ERP: disclosure follows the national code of the country where the recipient has its physical address
(Section 2.05), so one export is one year and one country. Amounts are converted into the reporting
currency at the rate for **each transfer's own date** (the ERP's rate, else the company's own rate for
that pair, the latest on or before the date, ADR-0019's `fx_quote`), rounded to the cent, then summed.

### What is left out, and why

Section 1.02 of the Disclosure Code excludes **medical samples**, **meals and drinks** (within the
code's hospitality limits) and **items of medical utility and informational or educational
materials**; EFPIA's disclosure Q&A says the same of meals and samples. So:

- sample hand-overs are counted in the note and never disclosed;
- an expense category mapped to `excluded_meal` is counted in the note and never disclosed;
- promotional and educational materials are not recorded as transfers at all, and the note says so;
- compliance may classify any one line as outside the obligation, and those are counted too.

Nothing is guessed. An expense category with no mapping (`expense_category_unmapped`), a request filed
as `other` (`category_other`), a transfer with no country (`no_country`) or no rate (`no_rate`), a named
recipient with no city or address (`recipient_details_missing`) and an unstated R&D figure
(`rd_not_stated`) are **issues**, each naming its source line. A draft can be prepared with issues;
it cannot become final with any (a CHECK holds `blocking_issues = 0` and an R&D figure on a final row).

## 2. Consent

A doctor is named only when their consent to **individual** disclosure for that reporting year is
recorded as `granted`, with its evidence (a form reference). Otherwise every one of that doctor's
transfers for the year goes to the aggregate row, which states per category the amount, the number of
recipients and their share of all recipients of that kind (Section 3.02). HCOs are named.

`crm.tov_consent` is append-only: a decision (`granted`, `refused`, `withdrawn`) is a new row with who
recorded it and why, and the latest for the doctor and year counts. A grant without evidence is
refused by a CHECK, not by the route alone. Consent is per year because the code's obligation is, and
a doctor who consented in 2025 has said nothing about 2026.

## 3. The export, its approval, and why a final one never changes

`POST /v1/disclosure/exports` prepares a **draft**: the computed content, its CSV, the SHA-256 of
those bytes, and the issues. A second compliance officer or administrator **approves** it; the
preparer cannot (`403`, and a CHECK `approved_by <> prepared_by` behind it). Approval re-computes the
disclosure from the records and refuses (`409`) if it no longer says what the draft says, so what is
approved is what the records hold at approval, not what they held an hour earlier. A draft can be
discarded with a reason.

A **final** export is immutable. `crm.tov_disclosure_guard` refuses any change to a final row's content,
status or approval and any deletion of an export at all; `crm.tov_disclosure_event` (prepared,
approved, discarded, downloaded) is append-only. A correction is a new export that **supersedes** the
final one, which needs a stated reason; the list marks which final export is current. The CSV is
served byte for byte as approved, with its digest in `x-content-sha256`, and every download is
recorded.

Who: compliance and administrators only, for every disclosure route. Every configuration decision
(an expense category's treatment, a line's classification, a recipient's details) is written under
`withAttribution` and lands in `crm.config_change`.

## 4. The files

- **CSV**: RFC 4180, UTF-8, CRLF. One row per named HCP and HCO (name, city and country of principal
  practice, principal practice address, unique country identifier where held, each category, total,
  currency, ERP id), then the aggregate rows (amount, number of recipients, percentage of recipients)
  for HCPs and HCOs, the R&D aggregate, and the methodological note one paragraph per row.
- **Excel-compatible CSV**: the same bytes after a UTF-8 byte-order mark, which is what makes Excel
  read Arabic names correctly. A native `.xlsx` was not built: it needs a writer the repo does not
  carry, and the bytes that were approved are the CSV's.
- **Methodological note** (Section 3.05): the reporting period and when a transfer counts, the
  sources, the recipient and country rules, consent, the exclusions with their counts and amounts,
  currency and tax, R&D, and how many lines compliance classified.

A draft or a discarded export's file says so on its first line ("not approved; do not publish").

## 5. The screens

`/admin/disclosure` (preview for a year, country and currency, its issues with a form to classify a
line, expense-category treatments, the exports), `/admin/disclosure/exports/:id` (status, the named
and aggregate rows, R&D, issues, the note, history, downloads, approve or discard) and
`/admin/disclosure/recipients` (details and consent per recipient, with the consent history). Both
menu entries show only to compliance and administrators. English and Arabic through the field app's
catalogs and existing fences (same keys, same placeholders, Arabic script).

## 6. The Gulf

**Not covered**, and the export does not claim to be. A brief search found:

- **Saudi Arabia**: the SFDA runs a *Financial Payments Disclosure* e-service for companies to report
  payments to doctors and institutions, but its fields, thresholds and deadlines were not found in
  SFDA's own published text, only in trade press. A template cannot be built from press coverage.
- **United Arab Emirates**: no federal public disclosure regime was found. MOHAP's 2017 code on
  promoting medical products and Abu Dhabi DOH's 2022 policy regulate interactions, not public
  disclosure; PhRMAG's Gulf code is voluntary.

A company operating in the Gulf can produce the EFPIA-structured export for `SA` or `AE` (the countries
are accepted, and the figures are correct), but it is not a filing in either country's format.

## 7. Where it sits in the data

Six tables in 0210 (`tov_consent`, `tov_recipient`, `tov_expense_treatment`, `tov_line_classification`,
`tov_disclosure`, `tov_disclosure_event`), each under tenant RLS, with composite tenant foreign keys,
registered in `crm.data_disposition` (erased with the tenant) and, where they name an ERP contact or
account, in `crm.erp_reference_register`.

## 8. Sources

- EFPIA HCP/HCO Disclosure Code (2014), Sections 1.02, 2.01–2.07, 3.01–3.05 and Schedule 2:
  <https://www.gilead.com/-/media/files/pdfs/other/efpia-disclosure-code-2014.pdf>
- EFPIA Code (2019), Article 23 and Annex A: <https://www.efpia.eu/relationships-code/the-efpia-code/>
- EFPIA disclosure Q&A (June 2025), meals and samples: <https://www.efpia.eu/media/i0yiz30d/disclosure-qa-june-2025.pdf>
- SFDA Financial Payments Disclosure e-service: <https://www.sfda.gov.sa/en/eservices/80602>; press:
  <https://medtech.citeline.com/MT122200/Saudi-FDA-Wants-Device--Drug-Firms-To-Report-Payments-To-Doctors-Health-Institutions>,
  <https://www.medispend.com/?p=7850>
- UAE: <https://www.tamimi.com/law-update-articles/uae-issues-new-code-governing-promotion-distribution-medical-products>,
  <https://www.doh.gov.ae/-/media/E381087F8BD64D84AACFF4E0A4182B0F.ashx>,
  <https://cms.law/en/int/expert-guides/cms-expert-guide-to-advertising-of-medicines-and-medical-devices/united-arab-emirates>

## 9. The service-token gate, re-run

The gate is `scripts/verify-live-erp-service-token.sh`: a real CrossEngin build with `--jwks-url`, the
CRM's JWKS, the CRM minting its own Ed25519 service token and driving the ERP as a library and through
the API and scheduler binaries. It had not run since 0077. Re-run against CrossEngin `6831ab7370af`, it
found nine things, each fixed:

1. **No single role was enough.** Since 0077 the CRM refuses `erp_admin`, and no other role in the
   ERP's manifest grants both what the CRM reads (warehouses, items, stock) and what it writes (leave
   requests). The ERP reads every `scope` entry as a role, the first primary (its ADR-0369), so a
   service token now carries a primary role and up to eight **secondary roles**:
   `crm.erp_service_principal.erp_secondary_roles` (0211), only on a service-token row, each role
   shaped `[a-z][a-z0-9_]*`. The mint refuses an empty role or one with whitespace (the ERP would read
   `"hr manager"` as two roles, neither of them this one), refuses `erp_admin` and the other refused
   roles among the secondaries as among the primary, and writes `scope` as the roles once each,
   primary first. The gate's default is `hr_manager` with `warehouse_clerk erp_viewer`.
2. **The seed violated 0077's row shape**: a new principal row defaults to an agent row, so the seed
   now names `credential = 'service_token'`.
3. **A reused ERP database answers a duplicate with `409 id_conflict`** (its ADR-0474); the seed takes
   that as "already present".
4. **The captured ERP schema has drifted** (the ERP grew to 59 entities and new top-level keys), and
   the comparison could never have passed anyway, because it included the per-viewer `viewer` block;
   `diff | head` also exited 141 on SIGPIPE. The comparison now drops the viewer block, prints a
   summary, and fails on drift unless `LIVE_ALLOW_BASELINE_DRIFT=1`. The baseline was **not**
   recaptured (open below).
5. **The driver ignored `PGHOST`.**
6. **The ERP's behaviour has changed in six places**, and the checks now assert what it does: a token
   with no tenant claim is refused `401` (its ADR-0448, closing a gap ADR-0002 recorded); a filter on a
   field the entity does not serve is `400 filter_not_served` (ADR-0359); decimals compare and sort
   numerically and come back as canonical strings (ADR-0332/0333); a keyed replay returns the original
   body (ADR-0449); a duplicate id is `409 id_conflict` with no detail text (ADR-0474), classified as
   already delivered; and the naive plural slugs reach deprecated aliases with a `Deprecation` header
   (ADR-0546).
7. **The mirrored stock issue was refused `stock_insufficient`** (ADR-0431): the seed now receives
   opening stock first.
8. **Three expectations in the binaries' driver were stale**: the credential kind reads `per_tenant`,
   a quantity is the canonical `"12.000"`, and `>= 1000` returns one row on each side.
9. **Two vocabularies drifted**: the tenant registry control's wording changed at 0075, and the ERP
   added the retention codes `ksa_vat_einvoices_6y`, `uae_tax_records_5y` and `egy_tax_records_5y`
   (its ADR-0538/0545), which the CRM's `crm.retention_obligations()` and its constant now accept
   (0212).

Result: **142 checks (91 over the library, 51 over the two binaries), 0 failures**, with
`LIVE_ALLOW_BASELINE_DRIFT=1`; CrossEngin was not modified (the gate's own §17 check). One caveat: the
ERP's `operate-server` and `crossengin-pg` builds were made before that checkout's latest merges, so
the binaries may predate the commit the gate prints. One run failed its §17 check because another
session merged into the CrossEngin checkout during it; the re-run passed.

## Upgrade order

0211 adds a column with a default and a CHECK every existing row satisfies, and 0212 only widens a
vocabulary. They must run before the new scheduler and API start, as migrations always do in the
deploy: the new credential source reads `erp_secondary_roles`, which a database without 0211 does not
have. A service-token row keeps
its single role until somebody sets `erp_secondary_roles`; a deployment that had to use one wide role
should set the secondaries and narrow the primary.

## Verified

- Contract tests on PostgreSQL 16 as `crm_app` with RLS on: the disclosure through the API (consent
  required for a named row, refused without evidence, append-only; the preview's issues; a draft with
  named and aggregate rows and worked figures; the preparer refused; a stale draft refused; approval by
  a second person; immutability at the database; the file served as approved with its digest and every
  download recorded; supersession; another tenant sees nothing); the composite foreign keys and unique
  indexes of the six tables; the credential's secondary roles (0211's shape, the mint, the refused
  roles) and the eight retention codes. The full suite: **4089 passed**; the two SMTP "connect that
  never completes" tests fail in this sandbox before and after.
- `pnpm typecheck` (including the field app and `scripts/typecheck-tests.sh`) clean; the field app's
  543 tests, among them the disclosure screens and the i18n fences.
- Live, the real API binary as `crm_app` on a fresh PostgreSQL 16 cluster (all 119 migrations),
  tokens from a stand-in identity provider, two compliance officers and a sales rep:
  - the rep was refused the preview (`403`); the preview listed the five issues and named no doctor;
  - a consent grant with no evidence was refused (`422`); Hana's consent was granted with evidence and
    Omar's refused; the meal and congress-travel categories were mapped, the `other` request classified;
  - the draft for 2026, AE, AED named **Hana Saleh, Dubai, DHA-123: registration 1000.00, travel 400.00,
    fee 2000.00, total 3400.00** and **City Hospital LLC: grant 5000.00**; the aggregate HCP row held
    **2136.25** for **2** recipients (Omar's 500 USD at 3.6725 = 1836.25, Laila's 300.00), 66.67% of
    doctors; R&D 12500.00 with its source; the meal **excluded, 120.00**, and last year's request absent;
  - the preparer's approval was refused (`403`), the rep's too, and the second officer's approved it:
    `final`, current; approving again and discarding were refused (`409`); a new export for the year
    without a reason to supersede was refused (`422`);
  - the CSV matched its recorded digest, the Excel file was the same bytes after a byte-order mark, the
    note cited Section 1.02, and the history read `prepared, approved, downloaded:csv, downloaded:excel,
    downloaded:note`;
  - straight at the database as `crm_app`: changing the final CSV or status, deleting the export or its
    history, and editing a consent were all refused by their triggers. No API error lines.
- The service-token gate, as §9.
- Not verified: the screens in a browser (their strings and logic are tested); a filing with any
  authority; anything Gulf-specific.

## Open

- ~~**Recapture the ERP schema baseline** (`packages/acl/schema/baseline.json`) with the agent gate. The
  gate passes only with `LIVE_ALLOW_BASELINE_DRIFT=1` until it is.~~ Closed by ADR-0024 §1.
- ~~**The ACL refuses numeric range and sort on decimals more strictly than the ERP now needs**
  (ADR-0333 made both numeric); relaxing it is a separate change.~~ Closed by ADR-0024 §3.
- ~~**The CRM's fallback pluraliser still produces the old spellings**, which the ERP serves as
  deprecated aliases (ADR-0546); they work until the ERP retires them.~~ Closed by ADR-0024 §2.
- ~~**No native `.xlsx`**: the Excel-compatible CSV is the format offered.~~ Closed by ADR-0024 §4.
- ~~**No deadline**: the code wants disclosure within six months of the year's end (Section 2.02);
  nothing reminds compliance.~~ Closed by ADR-0024 §5.
- **A consent withdrawn after a final export** does not change that export (it never changes); the
  company must take the published entry down (Section 2.02), and nothing prompts it.
- **Final exports are erased with the tenant.** Section 2.07 asks a company to keep disclosure records
  five years; a company leaving the CRM keeps its downloaded files, and the CRM keeps nothing after an
  erasure.
- **R&D is a figure typed in**, with its source; the CRM records no R&D transfers.
- **Multi-year agreements** are disclosed payment by payment as spent; there is no agreement record.
- **The Gulf** (§6): no Saudi or UAE filing format.
- **One template per export**: the national variations of the EFPIA template (columns, languages,
  thresholds) are not modelled.
