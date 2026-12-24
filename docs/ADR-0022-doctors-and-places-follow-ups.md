# ADR-0022: Doctors and places follow-ups

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-24) |
| **Date** | 2026-12-24 |
| **Closes** | ADR-0017's open items *a doctor has no specialty in the CRM* and *the expense form takes a contact id as text*; ADR-0020's open items *a move proposed offline does not carry its capture time*, *a pharmacy's own page is not cached for offline*, *a pharmacy refused as a duplicate is not redirected to the existing one* and *correcting a pharmacy's facts is not attributed with a reason* |
| **Related** | ADR-0008 (a company's own lists), ADR-0013 (places and the pharmacy register), ADR-0017 (doctors by name, the contact mirror), ADR-0018 (who keeps the doctor register), ADR-0020 (places captured offline), 0061 (attributed configuration) |
| **Migrations** | `0226_doctors_and_places_follow_ups.sql` |
| **Verified** | unit tests (client outbox and engine, field screens in English and Arabic); contract tests on PostgreSQL 16 as `crm_app` with row security on (`specialties.contract.test.ts`, 4 tests; `places-sync.contract.test.ts`, 9 tests; the composite-key suite); a live run on PostgreSQL 16 of the migration runner, the real API binary and the field app in headless Chrome (below); `tsc --build`, the field typecheck and the test typecheck clean |

Six small gaps two ADRs left open: the CRM knew a doctor's title but not their specialty; an
expense claim named its healthcare professional by a contact id typed from memory; a pin move
queued offline was dated when it arrived; a pharmacy's page could not be opened with no signal; a
pharmacy refused as a duplicate took its queued link down with it; and a correction of a pharmacy's
name, phone or ERP customer recorded when, not who or why. This ADR closes all six. Doctor names
stay unavailable offline, deliberately (§7).

## 1. A doctor's specialty, from the company's own list

The ERP's contact has a free-text `title` ("Consultant", "استشاري") and no specialty. Medical
affairs files doctors by specialty, so the CRM keeps one, attributed, beside the mirror rather than
in it: the mirror is the ERP's and is rewritten on every refresh.

- **`crm.doctor_specialty`** is the company's list: a code (capital letters, digits, `_` and `-`,
  fixed once given, because it is what an export carries), an English and an Arabic name, and an
  active flag. It follows ADR-0008's pattern for a company's own list: tenant-scoped, under 0061's
  attribution, so every addition, rename and retirement is in `crm.config_change` with who and why.
  An administrator keeps it (`POST /v1/admin/specialties`, `PATCH …/:id`); `POST
  /v1/admin/specialties/starter` loads an 18-entry starter list (general practice through
  rheumatology, both languages) and adds only the codes the company does not have, so loading it
  again changes nothing the company renamed. An entry is retired, not deleted; a retired entry stays
  on the doctors already filed under it and takes no new one.
- **`crm.contact_specialty`** files one ERP contact under one entry (or none: clearing keeps the row
  with no entry, so the clearing itself is a recorded change). It is attributed too, so the doctor's
  page shows who recorded the specialty, when, and the reason given. The database refuses a contact
  the mirror does not hold once the mirror has synced (0170's `named-contact` rule), an entry not on
  the company's list, and a retired entry.
- **Who files.** Compliance and administrators, the people ADR-0018 made keepers of the doctor
  register; `PUT /v1/doctors/:contactId/specialty` with `{specialtyId | null, reason}`. A rep reads.
- **Where it shows.** `GET /v1/doctors` carries each doctor's specialty; the list shows it, in the
  screen's language, where it showed the title, and falls back to the title when none is filed (and
  for a server older than 0226, which sends none). `?specialty=<id>` filters by an entry and
  `?specialty=none` lists the doctors with none; the search matches the specialty's names in both
  languages, folded as names are. The doctor's page shows the specialty with who and why, and to a
  keeper a form to change it. More → Doctor specialties is the list, editable by an administrator.

## 2. The expense form picks the healthcare professional

ADR-0017 named doctors everywhere except the expense form, which still took a contact id as text.
The form now offers a picker over the mirrored contacts, using the doctor list's own search
(`GET /v1/doctors?q=`, the same accounts, the same folding). Offered: the doctors already known at
the chosen account, what the last search found, and the doctor a correction carries. Picking one
fills the name box if it is empty and the account if it is not chosen. The id can still be typed,
behind a fold, because the search needs a connection (§7) and a claim is written on a phone; the
picker wins when both are given.

The claim's page now shows the contact's **current** name from the mirror beside the name the
claimant typed, and says whether they match, so an approver sees at once when a claim names
"Dr Hanaa" for a contact the ERP calls Hana Saleh. With no signal it says the name is not available
here rather than leaving the line blank.

## 3. A move proposed offline carries its capture time

`crm.place_location_change.captured_at` is new: when the rep captured the point, beside
`proposed_at`, when the server received it. A move replayed from the device's queue takes the queued
item's `capturedAt`; one proposed online is captured when it arrives. It follows 0200's two rules for
a pin's capture time: the API clamps a capture time ahead of the server to the server's now (a fast
device clock dates the move to its arrival, never to tomorrow), and the database refuses a direct
write more than five minutes ahead (`place-change-captured-future`). The column is part of the
proposal's fixed identity: a proposal is withdrawn and proposed again, not edited. Existing rows
were backfilled with their `proposed_at`, which is all they recorded.

The pin's history, the pending proposal and the manager's review show the capture time, and — when
the proposal reached the server more than a minute later — that it was captured offline and when it
arrived.

## 4. A pharmacy's page opens with no signal

Once a pharmacy's page has been opened online, the device keeps a copy (`localStorage`, beside 0200's
pin and nearby caches) and opens it with no signal, saying when it was saved and that the register
may have changed since. What it keeps is the pharmacy's own facts — a business, not a person — and the
institutions its linked doctors practise at, which the device already holds as its accounts. It drops
the name of the colleague who added the pharmacy, the pin cache's rule, and whether the caller may
confirm it. Doctors' names are not on this page and so are never kept. Offline the page offers what
can be queued (a pin, a link) and not what needs the server (confirming, the administrator's page).
A copy stands in only for no signal: a refusal from the server is shown as it is.

## 5. A duplicate pharmacy redirects its queued link

A pharmacy queued offline can be refused as already in the register (same licence, or the same name
within 75 m). A doctor → pharmacy link queued with it used to be refused too, and the rep linked the
existing pharmacy by hand. Now the server names the existing pharmacy in the per-item result
(`duplicateOf`) when exactly one matches and the rep may link it — it is active, or pending and the
rep's own — and the device moves the queued link to it and sends it in the same reconnection. The
redirect is on the device because the device sends one request per kind (pharmacies, then pins, then
links), so the links leave after the pharmacy's answer is known.

Only links move. A pin of the refused pharmacy is a fact about the pharmacy the rep thought was new
and is refused with it. When more than one pharmacy matches, or the only match is somebody else's
pending one, nothing is moved and the refusal says why ("2 pharmacies of that name are within 75 m,
so nothing queued with this one was moved to either"; "…it is pending and not yours…"). A link moved
while it still waits on the device says which pharmacy it was recorded with and why it went to the
other.

## 6. A correction of a pharmacy says why

`PATCH /v1/admin/pharmacies/:id` now requires a reason (10 to 1000 characters, like a territory
change), and 0061's recorder is attached to `crm.pharmacy` for a correction of its facts (name,
licence number, chain, phone, address, city, ERP customer) or its closure. It is attached with a
`WHEN` clause rather than through `crm.require_config_attribution`, because that helper attaches to
every insert and update and the register has two other writers that are already records with an
author: a rep adding a pharmacy, and somebody confirming or rejecting it. `GET
/v1/admin/pharmacies/:id/corrections` lists the corrections newest first with who, why and each
field's before and after, and the administrator's page shows them; that page asks for the reason
with the details and with a closure.

## 7. Doctor names stay off the device, by design

A doctor's name is personal data, and ADR-0017 kept it in session memory only. This ADR keeps that
rule: the contact search in §2 needs a connection, the current name on a claim is fetched for the
screen and not stored, and the pharmacy page cached in §4 carries no doctor's name. A rep with no
signal sees ids and the names they typed, as before.

## Live verification

On PostgreSQL 16 (port 56911, a throwaway cluster, deleted afterwards): the migration runner applied
121 application migrations including 0226 to an empty database. The real API binary ran as `crm_app`
behind a stand-in identity provider, against a tenant with a rep, an administrator, a compliance
officer and a manager, two accounts and two mirrored contacts. Then 28 checks over HTTP, all passed:

- **Specialty.** A rep read the empty list and was refused loading it (403); loading it without a
  reason was refused (422); the administrator loaded the 18 entries with a reason, in both languages.
  A rep was refused filing Dr Hana; compliance filed her under Cardiology and the answer named
  "Nour Compliance" and the reason; a contact the mirror does not hold was refused (404). The list
  carried Cardiology for Dr Hana and the title for Dr Omar; filtering by Cardiology and by `none`
  returned one each; searching "أمراض القلب" found Dr Hana; her page showed the reason and told the
  rep they may not change it. `crm.config_change` held the list's additions and the filing with
  their reasons.
- **A move's capture time.** A move queued an hour earlier became a proposal whose `capturedAt` was
  an hour back and whose `proposedAt` was now; one from a device a day fast was accepted and stored
  with a capture time no later than the server's now.
- **A duplicate pharmacy.** The rep added Night Pharmacy. The shipped `syncOnce`, against this API,
  sent a queue holding a second "Night Pharmacy" 10 m away and a link waiting on it: the pharmacy was
  refused with `duplicateOf` naming the first, the link went in the same reconnection, landed on the
  existing pharmacy with its 70% share, and only the refused pharmacy stayed on the device. With a
  second, distinct Night Pharmacy added on purpose, a third add named neither and said why.
- **Corrections.** A correction without a reason was refused (422); with one, the name and phone
  changed; a rep could not read the history (403); the administrator's read showed who, why and each
  field's before and after.

The field app in headless Chrome, against the same API (12 checks, all passed): signed in as
compliance, the doctor list showed Cardiology for Dr Hana and the title for Dr Omar, with the
specialty filter; Dr Omar's page said none was recorded, the form offered the list, and filing him
under Neurology with a reason showed "Recorded by Nour Compliance" and the reason. Signed in as the
rep, the claim form had no bare id box; searching "hana" offered "Hana Saleh · Heliopolis Clinic", and
picking her filled her name and account. The pharmacy page opened online, then — with the browser's
network cut — opened from the device with "Saved on this device…", the corrected name, the phone and
the linked practice, and the stored copy named no colleague.

The repository's own `client:verify` ran here too and passed its first 85 checks, then timed out at
its second browser's sign-in (the pasted token did not take); it does not exercise the screens this
ADR changes. The browser run above met the same first-attempt sign-in failure and pasted the token
again.

## Open

- **A keeper files from the doctor's page, which lists the accounts they can see.** The API accepts a
  filing for any contact the mirror holds in the company, but a compliance officer reaches a doctor's
  page only for the accounts the doctor list shows them; there is no bulk import of specialties.
- **The redirect is silent once it succeeds.** A link moved to the existing pharmacy says so while it
  waits on the device; once accepted, the rep sees it on the doctor's page under the existing
  pharmacy, with nothing saying it was moved.
- **The device caches are not per sign-in.** The pharmacy page, like 0200's pin and nearby caches, is
  kept under the pharmacy's id and not cleared on sign-out. None of them holds personal data.
- **Corrections before 0226 were not recorded.** The history starts with this migration; earlier
  corrections left only `updated_at`.
- **A claim's current name needs the server.** With no signal the claim shows the name typed and says
  the current one is not available here.
