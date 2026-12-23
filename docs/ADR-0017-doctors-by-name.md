# ADR-0017: A contact mirror: doctors by name

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-23) |
| **Date** | 2026-12-23 |
| **Closes** | ADR-0015 open items "No contact mirror" and "The visit link does not carry the doctor"; ADR-0013 open item "A contact-specific practice pin"; answers ADR-0016's "a mirror only validates once it has synced" |
| **Related** | ADR-0016 §3 (the contact mirror, without names), CrossEngin ADR-0565 (the ERP's `Contact` read grants include every role, so the CRM's agent may read a name) |
| **Migrations** | `0170_doctors_by_name.sql` |
| **Verified** | unit and contract tests on PostgreSQL 16 (`crm_app`, RLS on); a live run of the real sync and the real API binary against PostgreSQL 16 and a stand-in ERP over HTTP (below); `pnpm typecheck` clean |

A rep thinks of a doctor by name. Until now the CRM knew a doctor only as an ERP contact id: the
marketing screens asked for one, a visit did not keep one, a plan target and a practice pin showed
one, and ADR-0016's mirror held a contact's account and title but not who they are. This ADR gives
the CRM the doctor's name, a list to find them by, and makes every screen that showed an id show
the person.

## 1. The mirror holds the name, and a withheld name as withheld

`crm.contact_snapshot` gains `given_name`, `family_name`, `name_withheld` and a generated
`search_name` (0170). The sync's `CONTACT_PROJECTION` fills them the way it fills every other
column: incrementally by `updated_at` with the usual inclusive overlap, a degraded full sweep where
the ERP publishes no `updated_at` filter, freshness in `crm.snapshot_freshness`, and a record it
cannot read rejected and named rather than dropped.

The CRM copies only what it needs. The ERP classifies `given_name`, `family_name`, `email` and
`phone` as `pii`; the name is what a rep needs and is copied, the email and phone are not. Since the
ERP's ADR-0565 the `Contact` read grants include `erp_viewer`, which is the role the CRM's agent
holds, so the ERP sends the name to the CRM by its own rules.

**What the ERP withholds stays withheld.** When a field is redacted the ERP's gateway drops the key
from the record rather than sending `null`, so an absent key and an explicit `null` mean different
things. `contactNameWithheld` reads the absence of either name key as "withheld"; the row then holds
no name and `name_withheld = true`, and the screens say "Name withheld by the ERP" beside the id. A
CHECK refuses a row that is both withheld and named, so the CRM cannot widen what its ERP role may
read by keeping a name from before a grant changed. A name over 200 characters is refused and the
error names its length, never the value.

## 2. Search folds case, accents and Arabic spelling

`crm.fold_name(text)` is one IMMUTABLE SQL function: lower case, Latin accents removed (á → a,
ç → c, ñ → n), the Arabic letters people write interchangeably unified (أ إ آ ٱ → ا, ى → ي, ة → ه),
tashkeel and tatweel deleted, whitespace collapsed. `search_name` is
`fold_name(given_name || ' ' || family_name)`, stored. A search is split into at most five words and
every word must appear in the folded name, the folded title, or (exactly, case-insensitive) the id;
`%` and `_` in a search are matched literally. So "HÁNA" finds Hana Saleh, "احمد" finds أحمد الشامي,
and "ليلى" finds ليلى منصور whichever final letter the rep types.

## 3. The doctor list

- `GET /v1/doctors?q=&territory=&account=&limit=&offset=` lists the doctors at the accounts the
  caller can see today (`crm.visible_account_ids`, the same scope as every account screen), ordered
  by family name then given name, with `nextOffset` for paging, the territories the caller can
  filter by, and the mirror's freshness. A territory the caller cannot see is 404.
- `GET /v1/doctors?ids=a,b,…` names up to 200 contact ids for other screens, and lists in `missing`
  the ones the caller cannot see (not in the mirror, or at an account outside their scope — the
  answer does not say which).
- `GET /v1/doctors/:contactId` is one doctor: account, title, primary flag, territories, and the
  caller's own last ten visits to them.

The field app (and the mobile app, which is a shell of it) gains **Doctors** under More: search,
a territory filter when the rep covers more than one, an account filter, "Show more", and a line
saying how old the list is — "Contacts as of 5m ago", a warning when stale, an error when blocked,
and when the mirror has never synced, a sentence saying no doctor can be listed until it does. The
doctor's page links to **Record a visit** and **Plan a visit**, the doctor's marketing page, the
doctor's own practice pin and the account's pin. The old marketing finder, which asked for an
account and a contact id, is gone; the marketing page is reached from the doctor.

## 4. Names wherever an id was shown

A session cache in the field app (`screens/doctors/directory.ts`) names contact ids for every
screen: a visit row ("with Hana Saleh"), a visit's detail (linked to the doctor's page), a plan's
targets, the marketing page and request form, and a practice pin. It is filled by the list and the
doctor's page, and by batched `?ids=` lookups when a screen holds ids it cannot name. It is held in
memory only, never in the device's storage: a name is personal data the device does not need to
keep, and offline a screen shows the id it always showed. An id the server answered "not among the
doctors you can see" is marked as such — with the mirror's age — once the mirror has synced, and
shown as a plain id before.

## 5. A visit carries its doctor

A visit now keeps the doctor it was with. The doctor page's **Record a visit** opens
`#/visits/new?account=…&contact=…&name=…`; the form names the doctor and keeps the id in a hidden
field, so it does not ask again, and the body it sends carries `erpContactId` (the API already
accepted one). Opened without a doctor, the form offers the doctors the mirror holds at the chosen
account, or "No particular doctor". A plan target naming a doctor carries the doctor into the form
the same way, and a visit's detail carries its doctor into the marketing request form, which then
names the doctor instead of asking for an id.

## 6. A doctor's own practice pin

The API already served a pin per contact (`?contact=`, `contactId`); now the screens use it. The
practice screen opened from a doctor (`#/places/accounts/:id?contact=…`) reads and sets that doctor's
own pin, lists the pharmacy links recorded for that doctor, finds nearby pharmacies from their pin
(falling back to the account's, as the API does), and keeps its offline nearby copy apart from the
account's. It says that until a pin of their own is set, the account's is used.

## 7. Decisions are checked against the mirror; records are not

Where a shape-only check accepted any well-formed contact id, a trigger now asks the mirror
(`crm.vet_named_contact`, 0170) on the tables where naming a doctor **decides** something:
`call_plan_target`, `marketing_request`, `hcp_adoption_event`, `place_location` and
`prescriber_pharmacy_link`. A contact the mirror does not hold, or one at another account, is
refused with a sentence naming the sync time ("contacts last synced 2026-12-23 19:20 UTC — pick the
doctor from the list, or wait for the next contact refresh"), which the API returns as 422
`validation_failed` on the `erpContactId` field. `crm.contact_verdict` is the one function both the
trigger and future callers read: `unchecked`, `known`, `not_in_mirror` or `other_account`.

Two rules keep the check honest:

- **It only refuses once the mirror has synced.** Before the first successful contact sync, the CRM
  cannot tell a typo from a doctor it has not read, so it refuses nothing (`unchecked`), as 0151's
  expense trigger does. Every doctor screen says the mirror has never synced, so this is visible.
- **It does not check a record.** A visit or a sample disbursement records what happened, often
  offline and synced hours later; refusing it because the ERP removed the contact in the meantime
  would lose the record. These name the doctor and are not checked. A superseding call plan's
  copied targets are exempt too: a doctor who left after the plan was approved is carried as history,
  and refused only on a new target.

The expense claim keeps 0151's own trigger, which maps to its own error.

## Verified

- Contract tests on PostgreSQL 16 as `crm_app`, RLS on: `doctors.contract.test.ts` (15 tests: order,
  freshness, English and Arabic search with case, accents, hamza and diacritics, literal wildcards,
  account and territory filters, paging, lookups, scope for a manager and an outsider, the detail with
  visits, visits accepted with an unknown contact, call-plan targets refused naming the sync time,
  pins, the supersede exemption, the verdict function, tenant isolation); the sync's projection and
  refresh tests (a name mirrored, a withheld name recorded as withheld, a record with no account
  named, no email stored); the whole suite passes except the two SMTP "connect that never completes"
  tests that fail in this sandbox before and after.
- Field app tests (`doctors.test.ts`, 22 tests): the pure helpers, the name cache and its labels in
  both languages, the list and detail screens, the visit form's carried doctor and picker, the body
  the API's own schema accepts, the marketing link, and the doctor's own practice pin.
- Live: the real `SnapshotRefresher` and `ErpClient` over HTTP against a stand-in ERP serving the
  list API's shapes (`/v1/meta/schema`, `/v1/contacts`, `/v1/accounts`), into PostgreSQL 16 as
  `crm_app`. The first sync read from `updated_at[gte]=1970-01-01`, the second from the stored
  watermark `2026-12-22T08:00:00.000Z` (inclusive) and picked up an Arabic-named doctor added since;
  a contact with no account was rejected and named; a withheld name was stored as withheld; no email
  reached the mirror. The real API binary, signed in through the stand-in's JWKS: `q=hana` and
  `q=HÁNA` found Hana Saleh, `q=احمد` found أحمد الشامي, `q=ليلى` found ليلى منصور, the Maadi territory
  filter listed that territory's three doctors with the withheld one shown as withheld, and `?ids=`
  named two and listed one missing. The field app's own functions turned the doctor into the
  doctor page's link and the form's body; `POST /v1/visits` stored `erp_contact_id = ct_hana`, and the
  doctor's page listed the visit. A call-plan target naming an unknown contact and one at another
  account were refused 422 with the sync time; the right doctor was 201; a doctor's own pin was 201
  and read back with `?contact=`.

The stand-in ERP declared `updated_at` filterable and sortable on `Contact` and `Account`; the pinned
baseline schema in `packages/acl/schema/baseline.json` does not, and against it the same sync is a
full sweep (ADR-0008), which the refresh tests cover.

## Open

- **No specialty.** The ERP's `Contact` has no specialty field; the list shows `title`, which in
  practice often holds it. A real specialty needs an ERP field or a CRM-side attribute.
- **Names are not available offline.** The name cache is memory only, on purpose; an offline rep sees
  ids on screens they have not opened online in this session. Keeping names on the device would
  need a decision about personal data held on phones.
- **Visits and disbursements are not checked against the mirror** (§7), by design. A report of
  records naming a contact the mirror no longer holds would show them without refusing them.
- **The expense form still takes a contact id as text**; it is checked by 0151's trigger but offers
  no picker, and the expense detail shows the name the claimant typed beside the id.
- **Folding is a fixed list**, not a locale-aware collation: Latin letters outside the list (ø, ł, ß)
  and Persian or Urdu letter variants are not folded. A search is a sequential scan of one tenant's
  contacts at its scope; there is no trigram index, which is fine at a field force's size and would
  need one past tens of thousands of doctors.
- **The ERP's own changes to a name arrive at the next sync.** A doctor renamed or withheld in the ERP
  shows the old answer until then; the freshness line says how old it is.
