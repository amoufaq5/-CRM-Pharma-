# ADR-0029: An import that changed nothing, notices in today's language, a settled year left alone, and the real ERP

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-25) |
| **Date** | 2026-12-25 |
| **Closes** | ADR-0026's open items *an import is recorded even when it changes nothing* and *the caches are kept per owner, not per session* (decided, §5); ADR-0027's open items *push titles still follow the phone*, *existing notices stay English*, *every data year is loaded nightly*, *a changed national date re-notifies* and *the stand-in is not the ERP* |
| **Related** | ADR-0021 and ADR-0024 (the disclosure and its reminder), ADR-0026 (specialties from a file, places caches), ADR-0027 (notices in the reader's language, national deadlines), ADR-0008 (the live ERP gate) |
| **Migrations** | `0290_imports_notices_and_disclosure_follow_ups.sql` |
| **Verified** | unit and contract tests on PostgreSQL 16 as `crm_app`; the real API and scheduler binaries against a fresh database; the repo's live ERP gate against CrossEngin itself, run read-only from its checkout (below) |

ADR-0026 and ADR-0027 left six things open. Five were about what the CRM keeps and tells people; one
was that the scheduler had only ever been run against a stand-in ERP. This closes all six, and the
run against the real ERP found the CRM's copy of the ERP's schema and of its retention codes out of
date, which is fixed here too.

## 1. An import that changed nothing says so

**What was missing.** A specialty import (ADR-0026) is recorded whatever it did, so running the same
file twice left two history rows that read alike: the second looked like an import that filed
doctors, when it moved none.

**Decision.** The import is still recorded, because who ran a file and what it refused is worth
keeping even when nothing was filed. What changes is that it says what it did:

- `crm.contact_specialty_import.changed_nothing` is a stored generated column, `filed + changed = 0`.
  It is derived from the counts the row already carries, so it cannot disagree with them, and it
  cannot be written (Postgres refuses: "is a generated column").
- The import's answer carries `changedNothing`. It writes no `crm.config_change` row, because no
  doctor's filing changed; the import row itself is the record.
- `GET /v1/admin/specialties/imports?changedOnly=true` leaves out the imports that changed nothing;
  any other value than `true` or `false` is refused 422.
- In the app, the answer says "Imported, and nothing changed" (a dry run: "this file would change
  nothing"), the history marks such an import "changed nothing", and a toggle hides them, saying how
  many are hidden. English and Arabic.

Not deduplicated by the file's digest: a rerun is a fact about who ran what, and the digest is already
on the row for anyone who wants to group by it.

## 2. A push title follows the reader's chosen language

**What was missing.** Push titles took the phone's locale, not the language the person chose.

**Rule.** `claimDuePushes` now reads `COALESCE(rep_language.locale, push_device.locale)`: the person's
own choice when they made one, else the device's. Not the company default: a person who chose nothing
and set their phone to Arabic is better served by their phone than by a company setting they never
saw. A person who chose English on an Arabic phone gets English titles; clearing the choice goes back
to the phone.

## 3. Notices keep the facts they were written from

**What was missing.** Since ADR-0027 a notice is written in its reader's language when it is raised,
and stays in that language. A person who later switched language kept reading old notices in the old
one, and every notice written before ADR-0027 stayed English.

**Decision.** A notice keeps what it says, not only how it was worded:

- `crm.notification.text_params` (jsonb, an object or NULL) holds the facts the subject and body were
  rendered from. `raiseNotification`, the one insert path, writes them from `noticeText`, which now
  returns its params beside the copy.
- The inbox (`crm.notification_inbox`, and `GET /v1/notifications`) shows a notice in the language its
  reader reads **today**: `showNotice` renders the stored facts in the reader's locale. **The stored
  subject and body stay the record.** A notice is rendered only when rendering its facts in the
  language it was written in reproduces the stored subject and body exactly; otherwise it is shown as
  written. So a notice whose facts are incomplete, whose kind the code no longer knows, or whose
  wording the code has since changed is never re-worded into something it did not say.
- Each item says `written_locale` and `text: "stored" | "rendered"`. The app shows "Shown in your
  language. It was written in English." under a rendered notice (Arabic: "معروض بلغتك. كُتب
  بالإنجليزية.").

**Existing notices.** `crm.recover_notice_text_params()` (run once by the migration, per tenant under
its own context) recovers the facts for the seven kinds whose stored payload holds them:
`call_plan_submitted`, `sample_issue_awaiting_receipt`, `sample_transfer_awaiting_acceptance`,
`sample_transfer_recalled` (the sender's name read from `rep_profile`), `hcp_licence_expiring` (from the
licence row; days left counted from the notice's own date), and `disclosure_deadline_approaching` and
`_passed` (days left counted from the notice's own date). It fills only rows with no facts, and the
same exact-reproduction rule then decides each one: a recovered set that does not reproduce the stored
words is never used. **The other kinds stay as written**: they name things their payload does not
keep, such as a reason a manager typed, the ERP's refusal text or a list of reconciliation findings.

A rendered notice keeps the facts **as of writing**. "Due in 12 days" stays 12 days in either language;
it is a record of what was said, not a fresh reading.

## 4. The disclosure reminder

### A settled year is not read every night

**What was missing.** The nightly reminder (ADR-0027) loaded every year the company has transfers in,
with a rate asked per line, to decide whether the year was finished.

**Decision.** `crm.tov_year_settled` remembers a year found `finished` or `nothing_to_disclose`, with:

- a **fingerprint**, `crm.tov_year_fingerprint(year, claim states)`: one md5 aggregate computed in the
  database, with no rate asked and no row shipped, over everything that decision reads. That is the
  year's completed marketing requests and reportable expense claims with what places and classifies
  them, their recipients' and accounts' countries, the year's current final exports, and each
  country's template;
- the **placement rules version** (`DISCLOSURE_PLACEMENT_RULES_VERSION`, now 1), to be raised whenever
  the code that places a transfer changes;
- **when it was checked**.

The nightly pass computes the fingerprint and reads the year in full only when the fingerprint
differs, the rules version differs, or the marker is more than seven days old
(`SETTLED_RECHECK_DAYS`). The weekly re-read bounds how long a change the fingerprint did not foresee
can go unnoticed. A year read and found unsettled loses its marker. The fingerprint is taken **before**
the read, so a change landing during the read leaves a marker older than the data, and the next pass
reads the year again. Years inside the warning window and years with no transfers are handled as
before. The scheduler's summary line says `disclosureRemembered=N` when it answered N years from their
marker. The marker is the company's own data: tenant-isolated, and erased with the company
(`crm.data_disposition`).

### A late year is told once, whatever date it is late against

**What was missing.** A notice's key includes the deadline date. Moving a country's national date
therefore told everybody again, including that an already-late year was late.

**Rule.** For a **passed** year, a person already told that every one of the group's countries was late
for that year (and, when the group has unplaced transfers, told about those too) is not told again.
The pass counts them as `alreadyToldLate`. An **approaching** notice is still told again for a moved
date, because the new date is the one people now work to. A new country falling late is told, since
it is not among what the person was told.

## 5. The places caches stay per owner

ADR-0026 kept the places caches per owner, not per session, and recorded that as an open item. **No
change, by decision.** The caches hold the rep's own pins, pharmacy lists and nearby results. Clearing
them per session would throw away a rep's own offline data every time a session expires, which on a
field device happens out of signal, exactly when the caches matter. What a cache must not do is reach
another person, and that is what ADR-0026 already enforces: the owner is recorded at sign-in, sign-out
clears the caches, and a sign-in by a different person clears them first, including when the previous
session expired without signing out. A shared device is covered by the owner check, not by session
scope.

## 6. Against the real ERP

**What was missing.** ADR-0027's scheduler run was against a stand-in, because the CrossEngin checkout
was dirty at the time.

**Done.** The repo's own gate, `scripts/verify-live-erp.sh`, was run against CrossEngin at
`f956666a92c2`, read-only from `/home/user/CrossEngin` using its existing build. Its `dist` was built
from the commit before HEAD, and the two commits after it are formatting and documentation only. It
used its own databases on this slice's PostgreSQL 16 cluster, and the ERP listened on port 47029. The
gate migrates a fresh ERP database, creates the app role from the ERP's own `app-role.sql`, boots
`operate-server` as that confined role with the shipped compose flags, creates a tenant, an
administrator, an approver and the CRM's agent through the ERP's own routes, and then drives the
shipped CRM code and the scheduler binary as the agent.

It found two drifts on its first runs, both fixed here:

- **The committed schema baseline was out of date.** `packages/acl/schema/baseline.json` held 59
  entities; the ERP serves 68 to the agent. The difference is additive only: nine new entities (bank
  statement balances, inventory opening balances, and payroll's seven) and two new `Shipment` fields.
  Nothing the CRM reads was removed or changed. The baseline was recaptured from the live ERP and
  `src/generated/erp.ts` regenerated from it (`pnpm erp:codegen:check`: up to date, 68 entities).
- **The ERP added a retention code.** CrossEngin's `RETENTION_OBLIGATIONS` now carries
  `pharmacovigilance_records` (its ADR-0615). The CRM takes the ERP's codes verbatim, so the code is
  added to `ERP_RETENTION_OBLIGATIONS` and to `crm.retention_obligations()` in the ERP's order and
  spelling. The function is widened and never narrowed, so every row it admits it still admits. It is
  the first ERP code with no period in its name, for the same reason `drug_sample_custody` has none,
  and the test that every ERP code names its years now says so.

With both fixed, **the gate passed end to end** (exit 0): all 71 driver checks and every shell check.
That covers the agent's identity and roles, redaction, canonical slugs and numeric filters, the
isolation rule on the wire, proposals a person approves, an expense claim from draft to reimbursed,
stock that says what moved, a suspended agent, the scheduler binary booting with only the agent key
file, agent rotation with no failing window, the tenant's standing, and the retention vocabulary. It
ended with a check that not one file in the ERP checkout changed.

## Upgrade

- Run migration 0290. It adds two columns, one table and three functions, recovers the facts of
  existing notices of the seven kinds, and widens the retention vocabulary. No data is rewritten
  except `text_params` on existing notices.
- A notice raised before the upgrade of any other kind keeps reading as written, in its language.

## Verified

- **Unit tests**: every notice kind's params round-trip and render identically; `showNotice`'s rules
  (stored, rendered, edited text, unknown kind, unknown locale); the app's no-op wording, history mark
  and toggle; the inbox's "shown in your language" note in English and Arabic; the reminder summary's
  `disclosureRemembered`.
- **Contract tests on PostgreSQL 16 as `crm_app`**:
  - **Imports**: a rerun returns `changedNothing: true`, is 201, writes no `config_change`; the column
    is derived and unwritable; `changedOnly` filters it and refuses `maybe`.
  - **Notices**: they store their facts; legacy rows get their facts recovered (2, then 0 on a
    rerun); a renamed sender is shown as written; a kind with no recoverable facts stays as written.
  - **Push**: an Arabic phone with English chosen gets an English title, and Arabic once the choice is
    cleared.
  - **Settled years**: a settled year is answered from its marker. Moving a transfer to another
    country makes it read again and drops the marker. A marker 8 days old is read again, a different
    rules version is read again, and another tenant sees none of it.
  - **Late years**: a late year told under one national date is not told again under another, and a
    person whose notice was deleted is told again.
- **Live, real binaries, fresh database (129 migrations), API as `crm_app` with a stand-in IdP**,
  22 of 22 checks:
  - **Imports**: the first import filed two doctors (positive control); the same file again was 201
    `changedNothing: true` with no `config_change` written; the history read `[true,false]` and
    `?changedOnly=true` `[false]`; `?changedOnly=maybe` was 422; writing `changed_nothing` was refused.
  - **Late years**: the scheduler told three people each that 2024 and 2025 were late (6 notices, every
    one with its facts). A second scheduler run told nobody. After AE's national date was moved to
    30 September through the API, the log read `disclosure2025=passed due=2026-09-30` and still nobody
    was told again.
  - **Settled years**: Mona prepared 2024 AE and Samir approved it. The next scheduler run read 2024
    once, wrote the marker `2024:finished:1:AE`, and later sweeps logged `disclosureRemembered=1`. A
    marker aged 8 days was read again and re-dated.
  - **Inbox**: Mona read "The 2024 transfers-of-value disclosure is past its deadline" (`en en
    stored`); after choosing Arabic the same notice read "تجاوز إفصاح التحويلات ذات القيمة لسنة 2024
    موعده النهائي" (`ar en rendered`); Samir, who chose nothing, saw it as written; a notice whose
    subject was edited in the database was shown as written, in English.
- **The live ERP gate**, as §6: exit 0 against CrossEngin `f956666a92c2`.
- `pnpm test`: **4312 passed**; the two SMTP "connect that never completes" tests fail in this sandbox,
  as before. An earlier run under a load average near 30 also timed out two scheduler tests (the
  5-second "creates the job rows on first sight", which ADR-0026 already records) and failed one that
  reads a status the concurrent run changed; all pass alone and in a rerun of the whole suite.
  `pnpm typecheck`, including the field app and the test typecheck, clean.

## Open

- **The push title rule is verified by the contract test, not on a phone.** No push provider was
  reachable here.
- **Notices of kinds without recoverable facts stay as written**, in the language they were written in:
  seven kinds' facts are recoverable and the rest are not. Each new notice from now on carries its facts.
- ~~**"Already told it is late" is read from notices**, and the notification prune removes old read
  notices. A late year whose notices were pruned can be told once more.~~ Closed by ADR-0030 §5.
- **The fingerprint is only as complete as the code it mirrors.** It covers what `disclosureYearStatus`
  reads today; a placement change must raise `DISCLOSURE_PLACEMENT_RULES_VERSION`, and the weekly
  re-read is the backstop if somebody forgets.
- ~~**The browser gate (`pnpm client:verify`) did not pass, for reasons outside this change.** Its run
  failed at the count reconciliation, where the driver expects a count to commit and since ADR-0018 it
  waits for approval, and at the disposal policy screen's wording. Neither screen is touched here, and
  `scripts/client/drive-app.mjs` predates both. This change's screens are covered by unit tests, not by
  that gate.~~ Closed by ADR-0030 §1: the driver follows the count approval and the gate passes; the disposal wording already matched.
- **The ERP gate ran against a build one commit behind CrossEngin's HEAD.** The commits after it are
  formatting and documentation, but the build is what was run.
