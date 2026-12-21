# ADR-0008: Rotating the agent without a window, noticing a retired ERP tenant, signing the mail, and owning a product taxonomy

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-16) |
| **Date** | 2026-12-16 |
| **Closes** | ADR-0002 "Open": the no-overlap key rotation, the tenant-deletion watch an agent cannot read, and "the live gate runs the ERP as the cluster superuser"; risk R5 (no therapeutic taxonomy) |
| **Related** | ADR-0001, ADR-0002, ADR-0003; CrossEngin ADR-0334 (tenant lifecycle), ADR-0424 (the confined `crossengin_app` role), ADR-0501/0502 (agents) |
| **Migrations** | `0092_a_second_agent_key_before_the_first_is_retired.sql`, `0093_what_an_agent_can_see_of_its_tenant.sql`, `0094_a_product_belongs_to_a_therapeutic_area.sql` |
| **Verified** | `scripts/verify-live-erp.sh` against CrossEngin `3d442d8` with the ERP API connected as `crossengin_app`, both with and without `LIVE_SEGREGATION_OF_DUTIES=1`; `scripts/crosscheck-dkim.sh` against dkimpy 1.1.8 |

Five things, decided together because four of them are the open ends of the same connection.

---

## 1. Rotating the CRM's ERP agent with no window in which writes fail

### What was broken

The ERP's `POST /v1/admin/agents/{id}/rotate-token` revokes the old token **at the moment it
answers**. The CRM held one key per tenant, loaded at boot. So a rotation was: rotate in the ERP,
put the new key in the file, restart the scheduler — and between the first step and the last
every ERP call for that tenant was a 401. Two systems, two people, no overlap.

### Decision

The CRM does not rotate a key in place. It **moves to a second agent** while the first still
works, and only then is the first retired.

- `ERP_AGENT_KEYS` may hold **two keys per tenant**, for two **different** agents: the current
  one and the next. Two keys for one agent are refused (the ERP has already revoked the older of
  them), and a third key is refused (there is no third state).
- `crm.erp_service_principal` gains the next agent's columns (0092): `next_agent_id`,
  `next_staged_at`, `next_verified_at`, `next_verified_roles`, `next_refusal`, and after a switch
  `previous_agent_id`, `switched_at`, `current_confirmed_at`.
- **Verification.** The scheduler sends the next agent's key on exactly one request, its own
  read-only `GET /v1/agent/self`, and records the answer through
  `crm.record_next_erp_agent_check`. It is refused if the key is not loaded, names another tenant
  or agent, is answered 401, or the agent holds `erp_admin`/`platform_admin` (the same identity
  rule the current agent is held to). An unreachable ERP records nothing: a network failure is
  not an answer about the key.
- **Switch.** `crm.switch_to_next_erp_agent` makes the next agent current only if a clean
  verification **of that agent** was recorded within the last hour. It is refused otherwise,
  with a named error (`erp-agent-rotation-unverified`, `-stale`, `-refused`, …).
- **Confirmation.** After a switch the scheduler probes the write path on its next pass rather
  than at the schedule's next turn, and records `current_confirmed_at` once a request
  authenticated as the new agent has passed the ERP's identity check. That is the signal the
  ERP administrator waits for before retiring the old agent.
- Every step — staged, verified, refused, switched, cancelled, confirmed — is an append-only row
  in `crm.erp_agent_rotation_event`, naming who (`rep:<id>`, `scheduler`, or the database user).

### The operator procedure

In the ERP (a person holding `erp_admin` and the agent's roles):

1. Create a second agent with the same roles and `automaticWrites` as the current one
   (Settings → Agents, or `POST /v1/admin/agents`). Copy its token and id.

In the CRM:

2. Stage it: `POST /v1/admin/erp-connection/rotation` with `{"agentId": "<next id>", "reason": "…"}`
   (an administrator), or `SELECT crm.stage_next_erp_agent('<tenant>', '<next id>', '<you>', '<reason>')`.
3. Put the new key **beside** the current one in the key file and restart the scheduler. Its
   next pass logs `erp rotation=verified:<next id>`; `GET /v1/admin/erp-connection` shows the
   verification and the roles the ERP reported. If it logs `ROTATION_REFUSED:<id>`, the detail
   says why and nothing has changed.
4. Switch: `POST /v1/admin/erp-connection/rotation/switch`. The scheduler's next pass logs
   `confirmed`, and the administrator view shows `currentConfirmedAt`.

Back in the ERP:

5. Revoke the old agent (`POST /v1/admin/agents/{old id}/status` `{"status":"revoked"}`).
6. Remove the old key from the CRM's key file at the next restart. Leaving it costs nothing: the
   CRM never presents a key for an agent the row does not name.

`DELETE /v1/admin/erp-connection/rotation` (with a reason) abandons a staged rotation before
the switch.

At no step is the tenant's current key unusable: until step 5 both agents are active in the ERP,
and the switch happens only after the new key has been proved.

---

## 2. What an agent can see when its ERP tenant is retired or deleted

### What was broken

The CRM's `tenant_deletion_watch` reads `GET /v1/platform/tenants/{id}/tombstones`. An agent may
not read a platform route (`agent_person_only`), and the shipped compose does not mount the route
anyway. So with the agent credential, a tenant the ERP suspended, archived, queued for deletion
or deleted was invisible to the CRM: the relay kept trying, writes failed one by one, and nobody
was told why.

### What an agent can observe — measured against CrossEngin `3d442d8`

| ERP state | `GET /v1/agent/self` | a write | what it tells the CRM |
|---|---|---|---|
| `active` | 200 | passes the gate | nothing wrong |
| `suspended`, `archived`, `pending_deletion` | 200 (a read) | **403**, type `https://crossengin.dev/problems/tenant-lifecycle-state`, `tenantStatus`, `reason: tenant_writes_blocked` | the tenant's state, by name |
| `deleted` | **403** `tenant_reads_blocked` | **403** | deleted, by name |
| tenant row absent | 403, `reason: tenant_not_provisioned`, `tenantStatus: null` | 403 | never provisioned |
| status directory unavailable | 503 `tenant-status-unavailable` | 503 | ask again |
| agent revoked, suspended or rotated, **or its tenant's data erased** | **401** | 401 | only that the key is not accepted |

That table is the ERP's `--tenant-status-gate`, which the shipped compose passes. Without that
flag none of the lifecycle rows exist, and the CRM sees only the last row.

### Decision

- The scheduler **probes the write path** before each relay pass for every tenant whose probe is
  due: `GET /v1/agent/self`, then `POST /v1/agent/proposals` with an empty body. The empty body is
  refused 400 `invalid_request` *past* the gate, so it reaches the gate and writes nothing.
- The answer is classified (`packages/acl/src/standing.ts`) into `open`, `writes_blocked`,
  `reads_blocked`, `key_refused`, `presumed_erased` or `unknown`, with the ERP's own
  `tenantStatus` kept, and recorded in `crm.erp_tenant_standing` (0093). Each change is an
  append-only row in `crm.erp_tenant_standing_change`.
- While the standing **holds writes** the relay claims nothing for that tenant and leaves
  `attempts` untouched — so a suspension does not burn a write's retry budget or dead-letter it.
  A write refused by the gate mid-batch holds that row and the rest of the batch, and records the
  standing at once rather than at the next probe.
- Every CRM administrator is notified once per change (`erp_tenant_standing_changed`): a warning
  for a suspension or archive, urgent for a deletion queued or a key refused after one, info when
  the hold is released.
- **A 401 alone is never read as deletion.** It is `key_refused` — the agent was revoked,
  suspended or rotated, which an operator fixes — and it holds. Only a 401 that follows an
  observed `pending_deletion` is recorded as `presumed_erased`, and it is said as a presumption.
  A plain 401 on an ordinary write stays a transient retry, because the same answer means a
  revoked key.
- `unknown` (a timeout, a 5xx, a 503 from the directory) keeps the last recorded state.

### What would need an ERP change for this to be reliable

1. **An agent-readable lifecycle.** `tenantStatus` on `GET /v1/agent/self` (or the agent being
   allowed to read its own tenant's tombstone) would make the standing a read rather than an
   inference from a refused write, and would not depend on the `--tenant-status-gate` flag.
2. **A distinct refusal for an erased tenant's key.** After an Article 17 erasure the ERP deletes
   `meta.agents`, so the key is answered exactly as a revoked one. The CRM therefore cannot tell
   "erased" from "revoked" unless it saw `pending_deletion` first; if the deletion is verified and
   executed between two probes it records `key_refused`, not `presumed_erased`. A refusal such as
   `tenant_erased` (or a tombstone readable with the agent's key) closes that.
3. The gate's problem types are on `crossengin.dev/problems`, outside the registry the rest of the
   ERP uses (its own ADR-0471 open question). The CRM keys on the type URI and the `reason` field;
   if the ERP moves the type, the classifier must follow.

---

## 3. The live gate, with the ERP as it ships

`scripts/verify-live-erp.sh` now runs the ERP the way the compose does: `migrate` and
`document-indexes` as the database owner, then the ERP's own
`deploy/postgres/roles/app-role.sql` (the compose's `app-role` step, with the name and password
in the environment), and the API booted as `crossengin_app` — LOGIN, NOSUPERUSER, NOBYPASSRLS,
owning nothing. The gate reads those attributes back from `pg_roles`, checks the role owns no
relation, and checks the ERP's own boot line says `role crossengin_app is confined on all 120
policied table(s)`. Every request the CRM makes therefore runs under the ERP's row-level-security
policies.

It also exercises sections 1 and 2 end to end (§9b, §9c). The results are in
`docs/LIVE_ERP_VERIFICATION.md`.

The ERP was built from a clone of `/home/user/CrossEngin` at its HEAD (`3d442d8`) rather than in
place, so that no other process reading that checkout could see a half-built `dist`. The gate
fingerprints the clone before and after, and records the commit.

---

## 4. DKIM on outgoing mail

### Why the CRM signs

A production relay signs with **its own** domain when the sender does not. That passes DKIM and
fails DMARC **alignment** for the tenant's From domain, and under `p=quarantine` an urgent
escalation goes to a junk folder. Signing in the CRM, with a key for the From domain, makes
alignment a property of the CRM's configuration rather than of whichever relay is used.

### Decision

`packages/notify/src/dkim.ts`: relaxed/relaxed canonicalisation, `rsa-sha256` (at least 1024
bits; use 2048) or `ed25519-sha256` (RFC 8463), signing From first and the headers a reader
relies on. The SMTP sender signs the composed message before the size check.

| Variable | |
|---|---|
| `DKIM_PRIVATE_KEY_PEM` or `DKIM_PRIVATE_KEY_FILE` | the key (PKCS#8, or PKCS#1 RSA). Never both. A `.env` value may carry literal `\n`. |
| `DKIM_SELECTOR` | e.g. `crm2026` |
| `DKIM_DOMAIN` | the signing domain; defaults to the domain of `SMTP_FROM` |

Refused at boot, by name, never quoting key material: a key with no selector or the reverse,
both key sources, an unreadable key, a weak or non-signing key, and a From address not in (or
below) the signing domain — a signature for another organisation's domain fails alignment, which
is the failure this exists to remove. With nothing set the CRM sends unsigned, as before. At boot
the scheduler logs `{"type":"dkim","domain","selector","algorithm","dns","dnsRecord"}`;
`dnsRecord` is the TXT value to publish, derived from the key (public material only).

### A production relay: Amazon SES, documented

No account was created. The configuration an operator would use:

**SMTP** (`deploy/.env`):

```
SMTP_HOST=email-smtp.eu-west-1.amazonaws.com    # the SES SMTP endpoint of your region
SMTP_PORT=587
SMTP_TRANSPORT=starttls                          # or implicit_tls on 465
SMTP_FROM=crm@notify.pharma.example
SMTP_USERNAME=<SES SMTP user name>              # from SES → SMTP settings; not your AWS key id
# the password: in the environment variable the endpoint row's secret_env names
# (CRM_SMTP_PASSWORD in the shipped compose), never in the database
```

The domain `notify.pharma.example` must be a verified SES identity, and the account out of the
SES sandbox to send to arbitrary recipients.

**Keys** (a fresh pair per selector; keep the private half out of version control):

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out dkim-crm2026.pem
chmod 600 dkim-crm2026.pem
# DKIM_PRIVATE_KEY_FILE=/run/secrets/dkim-crm2026.pem, DKIM_SELECTOR=crm2026
```

Prefer RSA-2048 as the one key: Ed25519 is not yet verified by every large receiver.

**DNS** for `notify.pharma.example`:

| Name | Type | Value |
|---|---|---|
| `crm2026._domainkey.notify.pharma.example` | TXT | the `dnsRecord` the scheduler logs (`v=DKIM1; k=rsa; p=…`; split into 255-character strings if the DNS host requires it) |
| `notify.pharma.example` (or the SES custom MAIL FROM subdomain) | TXT | `v=spf1 include:amazonses.com -all` |
| `_dmarc.notify.pharma.example` | TXT | `v=DMARC1; p=none; rua=mailto:dmarc@pharma.example` at first; `p=quarantine` once reports show aligned passes |

SES's own Easy DKIM may also sign; two signatures are fine, and the CRM's is the one aligned with
the From domain whatever SES does. For Microsoft 365 or another relay the shape is the same — host,
587 with STARTTLS, an SMTP credential the provider issues — but check the provider's current
support for SMTP authentication before relying on it.

### What was verified

`scripts/crosscheck-dkim.sh` sends through the real SMTP sender to an aiosmtpd server and verifies
with dkimpy against the record the signer itself publishes: RSA and Ed25519, an Arabic header, a
dot-stuffed line, a base64 body, and a negative control (one header changed must fail) — 24
checks, 0 failures. It did **not** send through SES or any other production relay.

---

## 5. A therapeutic taxonomy the CRM owns (risk R5)

### What was missing

The ERP's items carry no therapeutic classification, and the CRM had nothing to group products
by, so a call plan's product emphasis and any detailing report were per item only.

### Decision

0094 adds `crm.therapeutic_area`, `crm.therapeutic_class` (each in an area) and
`crm.product_classification` (an ERP item id from the product mirror → a class, or explicitly
unfiled). Names are kept in English and Arabic. Rows are **retired, never deleted**
(`active = false`), so a historical report keeps its labels, and a class may not be (re)activated
under a retired area.

**One signature, attributed.** 0062 puts four eyes only on changes that are irreversible in
effect; renaming an area or filing a product is reversible and changes no stock, ledger or
record outside the CRM. Every change is attributed through 0061 with a reason (10–1000
characters) and recorded in `crm.config_change`.

| Route | Who |
|---|---|
| `GET /v1/taxonomy` | any signed-in rep: areas with their classes |
| `GET /v1/taxonomy/products` (`areaId`, `classId`, `unclassified`, `limit`) | any rep; marks items no longer in the mirror |
| `GET /v1/call-plans/:id/emphasis` | whoever may see the plan: products by position with their area, and each area's share |
| `GET /v1/reports/detailing-by-area?from&to&scope=own\|team` | own completed visits, or a manager's team |
| `POST/PATCH /v1/admin/taxonomy/areas[/:id]`, `POST/PATCH /v1/admin/taxonomy/classes[/:id]`, `PUT /v1/admin/taxonomy/products/:erpItemId` | an administrator, with a reason |

The field app's **More → Product taxonomy** (`screens/taxonomy`) lists areas and classes,
files unclassified products, adds and retires areas and classes; a rep sees it read-only.
English and Modern Standard Arabic.

---

## Open

- **Erased-tenant detection is a presumption** unless the ERP gives agents a lifecycle read or a
  distinct refusal (section 2, items 1–2). Without `--tenant-status-gate` on the ERP the CRM sees
  only 401s.
- The deletion states (`pending_deletion`, `deleted`) were not reached live: the shipped compose
  mounts no deletion-request route. They are covered by `packages/relay/src/standing.contract.test.ts`
  against the ERP's documented answers, and by the classifier tests.
- ~~The key file is read at boot, so loading the next key is a scheduler restart. A rotation with
  no restart needs the key source to be re-read (or a secret store), which is not built.~~ Closed
  by ADR-0016 §8: the file is re-read on change or `SIGHUP`, refusing a file that drops a pinned or
  staged agent's key.
- `tenant_deletion_watch` still asks the tombstone route and answers `unknown` to an agent; it
  remains useful only for the older service-token path.
- DKIM was verified against dkimpy, not through a production relay; key rotation is a new
  selector published before the switch, done by hand.
- Taxonomy is tenant-wide; there is no per-country or per-franchise variant, and no import from a
  reference classification (e.g. ATC). Product emphasis is reported, not enforced on a plan.
