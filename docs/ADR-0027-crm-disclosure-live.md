# ADR-0027: Notices in the reader's language, a deadline per country, and the scheduler run live

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-24) |
| **Date** | 2026-12-24 |
| **Closes** | ADR-0024's open items *the scheduler binary itself did not run the reminder live*, *the notice text is English*, *national deadlines*, *only the previous year is watched* and *the template column is not consulted*; the *notice bodies are English* item ADR-0025 and ADR-0026 record |
| **Related** | ADR-0006 (English and Arabic in the app), ADR-0018 (count approval), ADR-0021 and ADR-0024 (the disclosure and its reminder), ADR-0009 (the count reconciliation) |
| **Migrations** | `0270_notices_in_the_readers_language.sql` |
| **Verified** | unit and contract tests on PostgreSQL 16 as `crm_app`; the real API binary and the real scheduler binary against a fresh CRM database and a stand-in ERP (below) |

ADR-0024 left the disclosure reminder working but narrow: English for everybody, one date for every
country, one year watched, the template ignored, and the scheduler binary never run against it. The
"English for everybody" part was true of every notice the server writes, which ADR-0025 and ADR-0026
recorded too. This ADR closes those, and runs the scheduler binary for both the reminder and the count
reconciliation.

## 1. Every notice is written in its reader's language

**What was missing.** The app has been in English and Arabic since ADR-0006, but the server never knew
which one a person reads. Only a phone's push registration carried a locale, for the push title, so
every notification subject and body was written in English.

**The decision.** The server learns each person's language and writes each notice in it.

- `crm.rep_language` holds the language a person chose. The app sends it when they switch language
  (`PUT /v1/me/language`, `{ "locale": "en" | "ar" | null }`, for one's own profile only); `null`
  clears it. A person who never chose has no row.
- `crm.company_language` holds the company's default for people who never chose. It is an
  administrator setting with a reason, attributed like other company settings
  (`GET`/`PUT /v1/admin/company-language`). With no row the default is English.
- `crm.notice_locale(tenant, rep)` is the one answer: the person's choice, else the company's, else
  English. The tenant is passed and matched in every branch, beside the row security.
- `packages/notify/src/notice-text.ts` holds every notice's subject and body in both languages, as a
  map that is total over the 27 notification kinds and both languages: a kind added without its text,
  or a language missing a sentence, does not compile. Each kind's parameters are typed, so a caller
  hands over facts and the module chooses the words. The English sentences are the ones the server
  wrote before, word for word, so webhook consumers and tests that knew them see no change.
- `raiseNotification` takes the rendered text (`text: NoticeText`), asks `crm.notice_locale` once per
  recipient, and stores the copy in that language with `crm.notification.locale` naming it. Text
  rendered for one kind and raised as another is refused, because it would be a notice whose words
  describe something else. Every call site in the workspace now passes its text this way.
- What somebody else wrote is quoted, not translated: a reason a manager typed, the ERP's refusal
  text, a doctor's or a lot's name. A translated refusal would be the CRM putting words in the ERP's
  mouth.

The inbox (`crm.notification_inbox`) returns each notice's language. The app marks the subject and
body with that language and its direction, so an Arabic notice reads right to left inside an English
screen and the other way round. An email copy says `Content-Language`, and its footer is in the
notice's language. The webhook payload carries `locale`.

**The fence.** `notice-text.test.ts` renders every kind in both languages and checks that both say the
same facts (each number, date and quoted name appears in both, and the Arabic copy is in Arabic). The
notify contract test raises one notice under each branch of `crm.notice_locale`: company default
Arabic, a person who chose English, and a notice raised before a person changed language keeping the
language it was written in.

**In the app.** Settings sends the language when it changes, and says so if the server could not be
told (the app's own language still changes). An administrator has a new page, *Notice language*, for
the company default, which shows each language in itself and asks for a reason.

## 2. A disclosure deadline per country

**What was missing.** The reminder knew only the EFPIA code's date, 30 June of the year after the
reporting year (Section 2.02). Several national codes that transpose the code set their own date.

**The decision.** `crm.tov_country_deadline` holds a company's date for a country, as a month and a day
of the year after the reporting year. A country with no row uses the code's date. A date that does not
exist every year is refused, by the API and by a CHECK: 29 February, 31 April. Setting and clearing a
date are compliance-officer or administrator acts with a reason, attributed and recorded
(`PUT`/`DELETE /v1/disclosure/deadlines/:country`). `GET /v1/disclosure/deadlines?year=Y` shows the
settings and where year Y stands against each date.

The reminder reads them. A year's unfinished countries are grouped by the date they are due on, and
each group is told on its own date: a warning from 60 days before, an urgent notice after. Transfers
not yet placed in a country are due on the earliest date any of that year's countries is due, or the
code's date if that is earlier, because they could belong to any of them. The notice names the date
and says whether it is the code's or the company's for which countries.

The dedup key for the code's own date is ADR-0024's (`disclosure_deadline:<year>:<stage>`), so a
deployment upgraded mid-year is not told again what it was told. A national date adds itself to the
key (`disclosure_deadline:<year>:<date>:<stage>`).

The disclosure home screen in the app shows the year's standing against each date and lets a
compliance officer set or clear a country's date. Both languages.

## 3. Unfinished years older than one year are watched

**What was missing.** Only the previous year was read, so a year still unfinished more than a year
after its deadline stopped being reminded.

**The decision.** The reminder reads every year the company has disclosable transfers in, plus the
previous and current year so the log line always says where the year at hand stands. A year whose
every possible deadline is more than 60 days away is not read at all. Each year's passed notice is
raised once per person, so an old unfinished year is told once, not every night.

## 4. "Finished" reads the template

**What was missing.** A country counted as finished with a current final export in any template.

**The decision.** It needs a current final export in the template the country publishes in: the
template on its country setting, or the code's (`efpia`). The CHECK on `crm.tov_disclosure.template`
admits only `efpia` today, so the contract test relabels a final export to another template as the
table owner, inside a transaction it rolls back, and shows the year no longer counts as finished.

## 5. The scheduler binary, run live

**Against what.** A stand-in ERP, not CrossEngin. The CrossEngin checkout in this environment had staged
uncommitted changes by another session and its `dist` was part-rebuilt at different times
(`operate-server` 06:49, `kernel-pg` 07:13), and the repo's live gate refuses a dirty checkout. Running
the ERP from it would have tested a tree nobody committed. The stand-in serves what the scheduler reads
and writes: `/v1/meta/schema` from the CRM's recaptured baseline (`packages/acl/schema/baseline.json`),
`GET /v1/agent/self` for the CRM's agent key, the agent proposal probe (`400 invalid_request`, which the
CRM reads as open), and lists, reads and creates in the ERP's own list grammar. It refuses a stock
`adjustment` at one named location with the real ERP's answer for an adjustment that names no lot
(`422 stock_lot_required`). It is a stand-in, so it shows the CRM's side of the contract, not the ERP's.

**Set up.** A fresh PostgreSQL 16 database with all 131 migrations; the API binary and the scheduler
binary (`NODE_ENV=production`, the agent key from a file, `TICK_INTERVAL_MS=5000`) as `crm_app`; a
stand-in identity provider for API tokens. The snapshot jobs were turned off in `crm.scheduled_job`,
since the stand-in serves no snapshot data. People: two compliance officers (Mona, who chose Arabic, and
Samir), an administrator (Amal), and two reps (Ada and Basil) with stock locations. Disclosure records:
2023 AE, 2025 AE and SA, 2026 AE, none final. A national date for SA of 31 December.

**The reminder.** Booted on 24 December 2026, the scheduler's `expiry_sweep` logged
`disclosure2023=passed due=2024-06-30 outstanding=AE … disclosureNotices=3` and
`disclosure2025=passed due=2026-06-30 outstanding=AE+SA … disclosureNotices=6`. In the database:
2023 passed (the code's date), 2025 passed (AE, the code's date) and 2025 approaching (SA, 31 December,
the company's date), each to the three people, each once. Mona's three were in Arabic
("تجاوز إفصاح التحويلات ذات القيمة لسنة 2023 موعده النهائي"), Samir's and Amal's in English. The
API's deadline routes refused a rep (403), 29 February (422 with the field named) and a missing reason
(422), and set SA's date (200). Language: setting Arabic and clearing it for oneself, a refused `fr`,
a company change without a reason refused (422), a compliance officer refused the company setting (403).

**The count reconciliation.** The scheduler's `sample_issue_poll` read both reps' locations from the
stand-in and ingested one issue of 12 each. Each rep confirmed and counted 9, and the counts waited for
approval (ADR-0018). The rep was refused approving his own (403, four eyes); the administrator approved
both. The scheduler's `relay_drain` sent two `-3` adjustments: Ada's was accepted, Basil's refused
(`delivered=1 dead=1`), and Basil was told "Not recorded in the ERP: create StockMovement". The next
`sample_reconcile` (`DIFFERENCES=1 reps=2`) found Ada clean and recorded Basil's
`count_adjustment_not_delivered` naming `stock_lot_required` and the 3 units the ERP's balance differs
by. No scheduler job errored.

**One defect found.** That reconcile line also said `notified=1`, and no notice was raised: Basil has no
supervisor on file, so nobody was told. `reconcileRep` counted a run as notified when it tried to tell
somebody, not when somebody was told. It now counts it only when a notice was created, with a contract
test for a rep with nobody to tell.

## Upgrade

`0270` adds three tables, a column on `crm.notification` (default `en`, so every existing notice reads
as English, which it is) and replaces `crm.notification_inbox` with a version that returns the language.
Nothing needs running by hand. Existing notices stay in English; new ones follow the reader. The app
sends a person's language the next time they change it, so until then a person falls back to the
company default, or English.

## Verified

- **Unit tests**: every notice kind in both languages, with the same facts in each; the deadline
  arithmetic, the real-date rule, which years are read, the dedup key's compatibility with ADR-0024;
  the email footer and `Content-Language`; the app's language send, the inbox's `lang` and direction,
  the disclosure deadlines section and form, and the company language page, in English and Arabic.
- **Contract tests on PostgreSQL 16 as `crm_app`**: a notice in each branch of the language rule;
  the deadline routes' refusals and records; a national date grouping the year's countries; an older
  unfinished year told once; the template rule; another tenant's rep refused by `crm.rep_language`'s
  composite key (`composite-fk.contract.test.ts`); a rep with nobody to tell not counted as notified.
- **Live**, as above.
- `pnpm test`: **4298 passed**; the two SMTP "connect that never completes" tests fail in this
  sandbox, as before. `pnpm typecheck`, including the field app and the test typecheck, clean.

## Open

- ~~**Push titles still follow the phone.** They were bilingual already and take the device's locale, not
  the person's stored language; the two usually agree.~~ Closed by ADR-0029 §2.
- ~~**Existing notices stay English.** They were written in English, and the column says so.~~ Closed by ADR-0029 §3 for new notices and for the seven older kinds whose facts can be recovered; the rest stay as written.
- ~~**The stand-in is not the ERP.** The reminder and the reconciliation ran against a faithful stand-in,
  not CrossEngin, for the reason in §5.~~ Closed by ADR-0029 §6.
- **One template.** The template rule is tested by relabelling a row as the owner, because the CHECK
  admits only `efpia`.
- ~~**Every data year is loaded nightly** to decide whether it is finished. A company with many years of
  transfers pays for it on every sweep; nothing has measured how much.~~ Closed by ADR-0029 §4.
- ~~**A changed national date re-notifies.** Its key includes the date, so moving a country's date tells
  people again about the new date, by design, including for an older year.~~ Closed by ADR-0029 §4, for a late year; an approaching one is still told the new date.
