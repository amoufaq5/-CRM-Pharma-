# Live ERP verification

> **2026-12-16: the gate at `./scripts/verify-live-erp.sh` is now a different gate** — it boots
> the ERP the way it ships (`--credential-login`, agents) and drives the CRM as an ERP agent
> (docs/ADR-0002); see the last section of this file. Every section until then describes the
> older JWKS/service-token gate, now `./scripts/verify-live-erp-service-token.sh`, which a shipped
> ERP cannot be configured for and which was not re-run. "Reproduce with" lines below name the old
> path as it was.

ADR-0001's open table carried one question that invalidated the standing of
everything else in the CRM→ERP path:

> Has a CRM-minted token been accepted by a **running** operate-server? The
> acceptance test transcribes the ERP's verifier (alg, kid, both base64
> conversions, which claims it checks) and passes, but no live handshake has
> happened — no ERP instance was available.

**It has now. The answer is yes**, and so is the answer to every other assumption
on that path except one, which was wrong in a way nothing offline could have
caught.

Reproduce with `./scripts/verify-live-erp.sh`. It boots a real `operate-server`
against a throwaway database and then does two things with it: it drives the
**shipped `dist`** of `@crm/acl`, `@crm/credential`, `@crm/db` and `@crm/relay`
at it as a library (90 assertions, §1–§6), and it starts the CRM's own **`api`
and `scheduler` binaries as processes** and lets them do the work (34 assertions,
§7 below). **124 assertions in total**, every one of them over code that deploys.
The script's header says what it does not prove; read that before quoting a pass
from it.

## The invocation that worked

```
node apps/operate-server/dist/bin/operate-server.js \
  --pack erp-core \
  --store pg \
  --per-tenant-manifests \
  --port 8788 \
  --jwks-url http://127.0.0.1:8799/.well-known/jwks.json \
  --jwks-refresh-ms 30000 \
  --jwt-issuer https://crm.test \
  --jwt-audience https://erp.test
```

with `PGHOST`/`PGUSER`/`PGDATABASE` pointing at a database the ERP's own
`crossengin-pg apply` had migrated (840 statements, 0 failures, 140 tables in
schema `meta` — the 139 of `META_TABLES` plus the applier's own
`_meta_migrations`).

Two things about this command are load-bearing and were chosen, not defaulted:

- **`--store pg`.** The deployed store (ADR-0001 R17), where every filter is a
  text comparison on `document ->> 'field'`. The whole of README rule 4 depends
  on it and §4 below measures it.
- **No `--api-key`.** The CRM's JWKS is the *only* way into this server, so a
  passing handshake cannot be an opaque dev token getting in by another door. An
  unauthenticated `GET /v1/items` is asserted to 401 before anything else runs,
  so "the token was accepted" is not a sentence about a server that
  authenticates nobody.

Two environment notes. `pg_uuidv7` is not available on this cluster, so the
database gets `deploy/supabase/00-uuidv7.sql` first — the managed-Postgres
fallback the ERP documents and its applier's precondition explicitly accepts, not
a workaround of ours. And **the ERP runs in its own database here**, so
ADR-0001 option (b)'s single-database arrangement is *not* what was tested: the
CRM's `SELECT` grant on `meta.operate_entity_records` is still the stand-in from
`scripts/erp-fixture.sh`, and only the HTTP path to the ERP is live.

`/home/user/CrossEngin` was read, built, run and pointed at a throwaway database.
Nothing in it was written: the script fingerprints 2,492 ERP source files before
the run and diffs the manifest afterwards, and `git status --porcelain` in that
checkout is empty.

## 1. The credential handshake — the headline

| | |
|---|---|
| A CRM-minted Ed25519 service token is accepted by a running `operate-server` | **confirmed** |
| The ERP fetches the key over HTTP from the CRM's JWKS endpoint | **confirmed** (2 fetches recorded by the endpoint itself) |
| The document `jwksResponse()` renders is one the ERP's parser accepts | **confirmed** |
| With nothing to publish, the endpoint answers 503 and not an empty 200 | **confirmed** against the running endpoint |
| A token signed by an unpublished key is refused | **confirmed** — 401 `credential_not_found` |
| A wrong `iss` is refused | **confirmed** — 401 `issuer_mismatch` |
| A wrong `aud` is refused | **confirmed** — 401 `audience_mismatch` |
| An `x-tenant-id` disagreeing with the `tenant_id` claim is refused | **confirmed** — 401 `tenant_mismatch` |
| The token's single scope binds an ERP role | **confirmed** — `erp_viewer` lists (200) and cannot create (403) |

The whole chain ran through the production path: `LocalEd25519Signer` over a
generated PKCS#8 PEM, the tenant's role resolved from `crm.erp_service_principal`
by `PostgresServiceRoleSource` through `withTenantContext` as `crm_app`,
`ServiceCredential` minting and caching, `ErpClient` sending. The `kid` is the
RFC 7638 thumbprint the shipped `jwkThumbprint` derives.

**The negative controls are the point.** The first run of this script reported
four of these as passing when they were not: `mintServiceToken` returns a
`MintedServiceToken`, not a string, and three checks were sending
`Bearer [object Object]`. Every one was refused — for `credential_malformed`,
which is "that was not a JWT", not "that issuer is wrong". The checks now assert
the *reason* as well as the status, so that exact vacuous pass cannot return.

### The one thing that turned out false here

ADR-0001 item 10 says "the tenant rides in `x-tenant-id` and the gateway
cross-checks it against the claim", and `client.ts` calls the header
load-bearing. Live, the precedence is the other way round and the cross-check is
**conditional**:

- With **no** `x-tenant-id` at all, the request succeeds and the tenant comes
  from the token's `tenant_id` claim. The header is optional, not load-bearing.
- With a token carrying **no `tenant_id` claim**, the ERP accepts it and
  `x-tenant-id` **alone** selects the tenant:

  ```
  # a validly signed CRM token with iss/aud/exp/nbf/scope and no tenant_id
  $ curl -H "authorization: Bearer $NO_TENANT_CLAIM" \
         -H "x-tenant-id: 11111111-1111-4111-8111-111111111111" .../v1/cost-centers
  200 {"data":[{"id":"cc-0001", … }]}
  ```

This is the same shape as the three claim checks the CRM already documents — the
ERP only verifies the claims that are *present* — extended to the tenant. The
consequence is that one holder of a signing key plus a header could read any
tenant.

**The CRM is not exposed to it, and the reason is a single check.**
`mintServiceToken` refuses a `tenantId` that is not a UUID, so the CRM cannot
produce a token of that shape. That check was previously tidiness; it is now a
load-bearing security control, and the gate asserts it next to the gap it covers.
**The defect is the ERP's** (`apps/operate-server/src/principals.ts` sets
`tenantId: null` for a non-UUID claim and the gateway then has nothing to compare
the header against) and per the brief it was **not** fixed here. ADR item 10's
sentence should be corrected to say the claim is authoritative *when present*.

## 2. Slug resolution

| | |
|---|---|
| All 51 schema-declared slugs resolve to a live route | **confirmed** (no 404s) |
| The ACL's fallback pluraliser reproduces the server's slug for all 51 entities, mistakes included | **confirmed** |
| `Opportunity` → `/v1/opportunitys`, and `/v1/opportunities` is a 404 | **confirmed** |
| `Currency` → `/v1/currencys`, and `/v1/currencies` is a 404 | **confirmed** |

README rule 3 is real, exactly as written. A hand-written English plural is a
404 from the gateway, which `classify` dead-letters on a create as a stale slug —
so getting this wrong costs a silently dropped write, not an obvious failure.

The check asserts **"not 404"** rather than "200", and that distinction found
something: **`WhtCertificate` is routed but its `access` lists are empty on all
five operations**, so no role can list, read, create, update or delete it. It
answers 403 to every principal there is. The gate pins that a 403 slug is always
one the schema shows nobody may list, so a genuinely wrong path can never hide
behind it. An ERP-side observation, reported and not acted on.

## 3. The dropped filter and the dropped sort

Everything the ACL is built around holds, and each claim has a control beside it.

| | |
|---|---|
| `?code[eq]=CC-003` on `CostCenter` returns **every** row, with a 200 | **confirmed** — 3 of 3 |
| …and `data[0]` is `CC-001`, the wrong centre, so it reads as a hit | **confirmed** |
| An entirely invented parameter (`?nosuchfield=…`) is ignored, not rejected | **confirmed** |
| CONTROL: `?manager_id[eq]=nobody-at-all`, which *is* declared, returns 0 rows | **confirmed** — the drop is selective |
| `?sort=code&order=desc` on `CostCenter` falls back to the default order, 200 | **confirmed** — identical to unsorted |
| CONTROL: `?sort=sku&order=desc` on `Item`, which *is* declared, reverses the list | **confirmed** — the fallback is selective |

The two controls are not decoration. Without them, "every filter returns every
row" and "no sort ever reorders" would satisfy this section while meaning
something entirely different and much worse.

### The three measured facts in `packages/acl/schema/README.md`

All three are true of a live server.

| | |
|---|---|
| **0 of 51** entities declare `updated_at`; **0** expose it as filterable | **confirmed** |
| **34 of 51** entities expose no sortable field at all | **confirmed** |
| `CostCenter`'s only filterable fields are `parent_id` and `manager_id` | **confirmed** |

And `packages/acl/schema/baseline.json` is **byte-identical** to what this server
serves once `generatedAt` is removed. The committed capture is a capture. Given
that the first version of that file was hand-written and declared `updated_at`
filterable on every entity — which is how six `PollingChangeSource` tests passed
for the project's whole life against code that would have thrown — this is worth
having as a gate rather than as a belief.

One nuance the schema does not show, and the dangerous one: **every record
carries `updated_at` in its payload** even though no schema declares it. The
trait really does write the column; `buildUiSchema` reads the manifest's `fields`
rather than `resolvedFields`, so it is never declared. So
`?updated_at[gte]=2099-01-01T00:00:00Z` returns **everything** with a 200, and a
poller reading the data would see a plausible timestamp on every row it was handed
and conclude its watermark had bounded the read.

### The ACL refuses the right things, and only those

| | |
|---|---|
| `assertFilterable("CostCenter","code","eq")` throws `UnsupportedFilterError` | **confirmed** |
| `assertSortable("CostCenter","code")` throws | **confirmed** |
| `assertFilterable("Item","list_price","gte")` throws — declared-filterable, but a number | **confirmed** |
| `assertSortable("Item","list_price")` throws — declared-sortable, but a number | **confirmed** |
| CONTROL: `LeaveRequest.start_date` with `gte`, and `Item.sku` as a sort, are **accepted** | **confirmed** |

### `PollingChangeSource`

Driven at the live schema: `supportsIncremental("Item")` is `false` and a
`changesSince(…, "2099-01-01T00:00:00.000Z")` returns `mode: "full_sweep"` with
records in it. It asks the schema and falls back loudly, as designed; the
watermark bounded nothing and the batch says so. ADR-0001's "no incremental
polling is possible against `pack-erp-core` at all" is confirmed live.

## 4. Numbers are text; ISO-8601 dates are the exemption

README rule 4, measured. Fixture prices are 9, 20, 100 and 1000 — a set whose
text order (`100 < 1000 < 20 < 9`) differs from its numeric order in both
directions, so neither a filter nor a sort can look right by accident.

| | |
|---|---|
| `?list_price[gte]=1000` returns `[1000, 20, 9]` | **confirmed** — two wrong rows |
| `?sort=list_price&order=asc` returns `[100, 1000, 20, 9]` | **confirmed** — lexicographic |
| `?start_date[gte]=2026-02-01` and `[lt]` partition the set correctly, both non-empty | **confirmed** |
| Keyset pagination over a sortable view: `listAll` in pages of 2 walks every row, none repeated or skipped | **confirmed** |

`packages/sync` is justified. So is the CRM's refusal to read a number from the
ERP.

## 5. Error shapes

Both shapes are real, on the same API, and `toErpError` normalises every live
body correctly.

| Live case | Status | Content type | → kind / code |
|---|---|---|---|
| Bad token | 401 | `application/problem+json` | `unauthenticated` / `authentication_required` |
| Unknown route | 404 | `application/problem+json` | `not_found` / `not_found` |
| RBAC refusal | 403 | `application/json` | `forbidden` / `forbidden` |
| Missing record | 404 | `application/json` | `not_found` / `not_found` |
| Transition on a missing record | 404 | `application/json` | `not_found` / `not_found` |

Not one live body fell through to `unrecognised_error_shape`.

Two shapes the live server emits that the offline fixtures did not anticipate:

- **`{"error":"tenant_required","detail":"request principal has no tenant"}` at
  401, in the *handler* shape** rather than problem+json. It maps to
  `kind: "tenant_required"`, which `classify` does not name, so it reaches the
  catch-all and retries. That is the right outcome by a different route than
  `err.kind === "unauthenticated"`, and it only arises with no token at all,
  which the relay never sends. **No defect; recorded so the path is known.**
- **A non-string `detail`.** `json(400, { error: "invalid_settings", detail:
  parsed.error.issues })` in `admin-handlers.ts` puts an *array* in `detail`, and
  `HandlerErrorSchema` requires a string — so that body fails both parses and
  becomes `unrecognised_error_shape` / `kind: "unknown"`, which `classify`
  retries to the attempt cap for a request that will never be accepted. **Not
  reachable from the outbox today** (tenant settings and job-invoke are the only
  emitters, and the relay touches neither), so it is left alone rather than
  widened on an unverified path. It belongs in the ADR's open table.

## 6. The outbox round trip

Real `crm.outbox` rows, drained by `OutboxRelay` as `crm_app` through
`withTenantContext`, against the live ERP.

| | |
|---|---|
| A `create` lands at the ERP under the CRM's own `target_record_id` | **confirmed** — row `delivered`, `GET` returns it |
| The ERP's response is persisted on the outbox row | **confirmed** |
| A `transition:submit` moves the live record `draft → submitted` | **confirmed** |
| An out-of-order `transition:approve` is **not** marked delivered | **confirmed** — stays `pending`, `dead_reason` null |
| …and classifies as `retry_ordering`, not `already_delivered` | **confirmed** |
| …and keeps the ERP's own sentence on the row | **confirmed** — `'approve' cannot fire from 'draft'` |
| A redelivery whose target id is already at the ERP settles `already_delivered` | **confirmed** |
| …and the ERP holds exactly **one** record, not two | **confirmed** |
| A payload the ERP validates away dead-letters rather than retrying to the cap | **confirmed** |

**The 409 fix from the previous increment is correct.** It was made by reading
the ERP's source; this is the first time it has been seen. The live body is
exactly what it was written against:

```
HTTP/1.1 409
{"error":"invalid_transition","detail":"'approve' cannot fire from 'draft'","allowedFrom":["submitted"]}
```

`classify` reads `err.code === "invalid_transition"` **before** its
`kind === "conflict"` branch, so it yields `retry_ordering`. Had the old
classification still been in place, the row would have been marked delivered and
the transition silently lost.

### What the replay classification actually rests on — and it is not the 409

ADR-0001 item 6 says "treat a unique violation on replay as success", and
`classify` has a `kind === "conflict"` branch written for exactly that. **The
live server does not answer 409 for a duplicate record id.** It answers:

```
HTTP/1.1 500
{"error":"write_failed","detail":"duplicate key value violates unique constraint
 \"operate_entity_records_tenant_entity_record_key\""}
```

`toErpError` reads that as `kind: "unavailable"`, `code: "write_failed"` — not a
conflict. The only thing that rescues the classification is the `ALREADY_EXISTS`
regex over `detail`. Verified in both directions and pinned by the gate: with the
driver message present it classifies `already_delivered`; with the identical
status and code and the message removed it classifies `retry_transient`.

So the CRM's idempotency guarantee currently depends on the ERP **leaking
node-postgres's error text verbatim to the client**. The behaviour is right today
and the mechanism is not the one the ADR describes. If the ERP ever stops
leaking that string — which is ordinary hardening, and the kind of change nobody
would think to tell us about — a write that *did* land would be retried to the
attempt cap and then dead-lettered, raising `erp_write_failed` at a rep for a
write the ERP already holds. **Left open deliberately**: closing it means either
asking the platform for a stable code (the right fix, and not mine to make) or
having the relay re-`GET` the target id on an ambiguous 500 to decide, which is a
design change rather than a defect fix. Both belong in ADR-0001's open table.

### The same-process retry takes a different path again

A retry of the same outbox row sends the same `Idempotency-Key` — today
`crm-<row id>-r<revive count>`, and at the time of this run `crm-<row id>` — and
within one ERP process lifetime that hits the gateway's in-memory idempotency
store, which answers **201 with an empty body**. `ErpClient.request` returns
`null` for it without throwing, so the relay marks the row delivered — correct,
but via a third mechanism, and `erp_response` is `null` rather than the record.
Pinned by the gate so it is known rather than discovered.

So a replay resolves three different ways depending on timing, and only the
middle one is the one the ADR names:

| Situation | ERP answers | Relay outcome |
|---|---|---|
| Same row, same ERP process | 201, empty body (in-memory idempotency) | `delivered` |
| Same target id, ERP restarted or a fresh key | 500 `write_failed` + driver text | `already_delivered` |
| 409 `conflict_idempotency_mismatch` | the branch `classify` was written for | `already_delivered` |

The third was not reproduced live.

## 7. The two binaries, driven as processes

Everything in §1–§6 drives the CRM's `dist` as a **library**: the harness builds
its own `OutboxRelay`, hands it a `ServiceCredential` it assembled itself, and
calls `drainTenant`. ADR-0001's open table named what that leaves untested, in
these words:

> The CRM's own `api` and `scheduler` binaries were not driven at the live ERP.
> The relay was driven directly. The scheduler's per-tenant loop, its credential
> boot and its refusal to start on `ERP_TOKEN` under `NODE_ENV=production` are
> all still verified only against the fixture.

Both binaries now run as processes against the same live `operate-server`, and the
chain they complete is the real one end to end:

```
POST /v1/samples/receipts  →  crm.outbox (StockMovement/create, pending)
      (api.js, human JWT)          │
                                   │  scheduler.js, its own relay_drain tick,
                                   │  its own Ed25519 token, the tenant's own role
                                   ▼
                        POST /v1/stock-movements at the live ERP  →  delivered
```

Nothing in §7 calls `drainTenant`, mints a service token for the scheduler, or
resolves a role on its behalf. The shell starts and stops the processes — the same
pattern, and the same `trap`, the ERP and the JWKS endpoint already used — and
`scripts/live-erp/drive-binaries.mjs` only makes requests, reads state and parses
the log files the shell captured.

### The invocation, and what in it is load-bearing

```
# the API, with a stand-in IdP in front of it
PGUSER=crm_app PGDATABASE=crm_live1 PORT=0 \
OIDC_ISSUER=https://idp.test OIDC_AUDIENCE=https://crm.test/api \
OIDC_JWKS_URL=http://127.0.0.1:<ephemeral>/.well-known/jwks.json \
  node packages/api/dist/bin/api.js

# the scheduler, variable for variable as deploy/docker-compose.yml runs it
PGUSER=crm_app PGDATABASE=crm_live1 \
NODE_ENV=production ERP_BASE_URL=http://127.0.0.1:8788 \
CRM_SIGNING_KEY_FILE=<work>/key.pem \
CRM_TOKEN_ISSUER=https://crm.test ERP_TOKEN_AUDIENCE=https://erp.test \
TICK_INTERVAL_MS=1000 \
  node packages/scheduler/dist/bin/scheduler.js
```

- **`NODE_ENV=production` and no `ERP_TOKEN`.** The compose file defaults
  `SCHEDULER_NODE_ENV` to `production`, so this is the deployed arrangement and
  not a relaxed one. §7e asserts the refusal that arrangement implies.
- **`CRM_SIGNING_KEY_FILE`, not `CRM_SIGNING_KEY_PEM`.** The path form is what
  compose mounts at `/run/secrets`, and it is the one the boot reads from disk.
- **`TICK_INTERVAL_MS=1000`.** The knob the binary already reads, used rather than
  sleeping blindly: the gate waits, bounded, on the process's **own**
  `relay_drain` line. A hang fails; it does not hang.
- **`PORT=0` for the API.** The binary logs the port it actually bound, so the
  gate needs no fourth reserved socket and a stale listener cannot be mistaken for
  this one.
- **A second key set for the IdP.** ADR-0001 item 10's two tiers "never mix", so
  the human tier is given a different Ed25519 key, published in a different key
  set, from the service key the ERP trusts. §7b's negative control is the live
  form of that sentence.
- **`crm.service_key` is populated through the shipped registry.**
  `buildServiceCredential` refuses to start a process whose kid is not in that
  table, so the key the JWKS endpoint has been serving since §1 is published and
  activated through `PostgresServiceKeyRegistry` (with
  `--propagation-seconds 0`, the override the shipped CLI offers, because the ERP
  has already fetched this key set).

### a. The API binary, authenticated, writing the only thing it writes

| | |
|---|---|
| `GET /healthz` answers `200 ok`, so the process is connected as a role that does **not** bypass RLS | **confirmed** |
| An unauthenticated `GET /v1/me` is refused 401 | **confirmed** |
| An IdP-signed token is verified against the JWKS the binary **fetched over HTTP** and resolves to a rep | **confirmed** — `displayName: "Ada Lovelace"` |
| …carrying `erpEmployeeId`, the `crm.rep_profile` mapping ADR-0001 Q3 exists for | **confirmed** — `emp-1` |
| CONTROL: the same IdP signing a subject with no `rep_profile` row gets **403**, not a session | **confirmed** |
| A token with no `tenant` claim resolves the same rep from `x-tenant-id` | **confirmed** |
| `POST /v1/samples/receipts` records the movement and enqueues its ERP mirror in one transaction | **confirmed** — `201`, `erpMirrorEnqueued: true` |
| …as `StockMovement`/`create` under the CRM's own `crm-sm-<movement id>` | **confirmed**, `state: pending` |
| …with the inversion right: the CRM's `receipt` is the ERP's `issue` | **confirmed** |

`/healthz` is not a formality here. `withTenantContext` refuses a connection whose
role is `SUPERUSER` or `BYPASSRLS`, so a 200 is the binary's own statement that
every tenant-scoped route below *can* be served. Pointed at `PGUSER=postgres` it
answers exactly what README rule 1 says it answers:

```
503 {"status":"degraded","detail":"connected as postgres, which bypasses
     row-level security — connect as crm_app"}
```

### b. The two credential tiers do not mix, live

A token signed with the **ERP-facing service key** is refused by the CRM's own API:

```
401 {"detail":"unknown_key: no key 0EewNz9IuZsQgA6jthwt8ca4pWZMNTsepP0GfzyeVW8 …"}
```

Nothing in production can produce that token — the scheduler holds that key and
never calls the API — which is precisely why it is worth proving the door is shut
rather than assuming it. Pointed at the service key set instead of the IdP's, the
API accepts it and the check goes red, so the check is measuring the key set and
not the shape of the token.

The complementary half: **the API publishes the key set the ERP verifies against**,
out of `crm.service_key`, over its own socket.

| | |
|---|---|
| `GET /.well-known/jwks.json` from the API publishes the active kid as `kty=OKP, crv=Ed25519` | **confirmed** |
| and no private half (`d`) is in the document | **confirmed** — members are `kty,crv,kid,x,use,alg` |

Everything earlier in this gate was served by `jwks-server.mjs`, a harness script
calling `jwksResponse` directly. This is the deployed arrangement: the API
publishes from the database and holds no private key at all, so a compromised API
could not mint a token.

### c. No API route crosses the boundary synchronously — pinned as a check

The brief asked for an API route that genuinely reaches the ERP. **There is none,
and that is the design.** `packages/api/src/` imports nothing from `@crm/acl`,
constructs no `ErpClient`, and makes exactly one outbound HTTP call in the whole
package — `fetch(url)` for the IdP's JWKS in `bin/api.ts`. Every read it serves
comes from a `crm.*` snapshot; the only write that leaves the CRM is an
`crm.outbox` row.

So the boundary is crossed **asynchronously, by the scheduler**, and the gate pins
that rather than papering over it:

```
ok: the ERP has not heard of it yet — no API route crosses the boundary
    synchronously — GET /v1/stock-movements/crm-sm-acd4f040-… = 404
```

If that ever answers 200, some route has grown a synchronous ERP call and the
chain in §7d stops proving what it says it proves.

### d. The scheduler binary: the credential boot, the loop, the drain

| | |
|---|---|
| It built a **signing** credential at boot from the file `CRM_SIGNING_KEY_FILE` names | **confirmed** — `kind=signing`, kid matches the published key |
| It minted a per-tenant token under the ERP role resolved from `crm.erp_service_principal` | **confirmed** — `role=erp_admin`, `tenant=1111…1111` |
| …with the jti and expiry an operator correlates a 401 with | **confirmed** |
| …and the token itself is in **no** log line | **confirmed** — 0 lines of 22 carry a JWT shape |
| The row the API queued reached `delivered` on the scheduler's own timer | **confirmed** — `attempts=1` |
| …with the ERP's own response persisted on it | **confirmed** |
| The mirrored `StockMovement` is at the live ERP | **confirmed** — `issue`, `12.000`, `wh-1` |
| …carrying the lot in `reason`, the only place the ERP's `StockMovement` can hold it | **confirmed** — `"CRM sample receipt: lot LOT-LIVE-1 exp 2027-10-06 (drug_sample)"` |
| It stops cleanly on `SIGTERM`, logging `shutdown`, draining the tick in flight | **confirmed** — exit 0 |

**The credential boot is the half nobody had seen work.** It is not a token handed
to the process: it reads a PKCS#8 PEM off disk, derives the RFC 7638 thumbprint,
asks `crm.service_key` whether that kid is published, builds a
`PostgresServiceRoleSource` over the pool, and resolves the tenant's ERP role
through `withTenantContext` as `crm_app`. Pointed at the unpublished rogue key the
gate generates for §1's negative control, the real refusal fires against the real
database and the process never starts:

```
scheduler failed to start: the signing key tcxVJg9v072hIncwEkGOh2ZfDDRvFBwzvdP-agIkcgU
is not in crm.service_key, so it is not published in the JWKS. Every token it signs
would be rejected with credential_not_found. Publish it (crm-service-key publish)
before starting.
```

**The log line is the operator's only view of a drain.** There is no metrics sink
in this system, so a line that quietly changes shape is a line nobody notices
changing. The gate reads the process's actual stdout:

| | |
|---|---|
| Every line on stdout is one JSON object a log shipper can parse | **confirmed** — 22 of 22 |
| …each carrying a `ts` and a `type` | **confirmed** |
| The `relay_drain` summary names every counter a human reads | **confirmed** — `claimed delivered retried dead alarmed unattributed pending oldest` |
| …and the numbers agree with the database | **confirmed** — `delivered=1` |
| …attributed to the tenant it drained, with its duration — the per-tenant loop, not a global one | **confirmed** |

```
{"ts":"…","type":"job_ok","tenantId":"1111…1111","job":"relay_drain",
 "durationMs":208,"detail":"claimed=1 delivered=1 retried=0 dead=0 alarmed=0
 unattributed=0 pending=0 oldest=-s"}
```

The same tick also **read** the ERP, through the scheduler's own
`SnapshotRefresher`, which closes a loop neither binary could close alone:

| | |
|---|---|
| `crm.product_snapshot` was filled from the live ERP by this process | **confirmed** — 4 rows, `9.00 20.00 100.00 1000.00` |
| …and the line says out loud that `since` bounded nothing | **confirmed** — `UNBOUNDED: product,rep,account published no filterable+sortable updated_at` |
| **`?list_price[gte]=1000` at the ERP returns 3 rows; `?minPrice=1000` at the CRM's API returns 1** | **confirmed** — `ERP=[1000,20,9] API=[1000.00]` |

That last line is why `packages/sync` exists, measured across both binaries and
the live server in one assertion: the ERP compares the number as text (§4), the
CRM's API answers the same question off the typed snapshot the scheduler just
wrote, and only one of them is right.

### e. The two negative controls

**The ERP role comes from the tenant's row, not the process's environment.** The
second scheduler run's environment is byte-identical to the first. The only change
is one column of one row:

| | |
|---|---|
| With `crm.erp_service_principal.erp_role` flipped to `erp_viewer`, the token carries `erp_viewer` | **confirmed** |
| …the live ERP refuses the create, so the row **dies** rather than retrying forever | **confirmed** — `dead_reason = "forbidden: principal's effective roles do not grant 'create' on 'StockMovement'"` |
| …and the record is not at the ERP, so the refusal was the ERP's | **confirmed** — 404 |
| …and the binary logs the dead **row** on stderr, naming the write that will never land | **confirmed** |

That last one only exists in a deployed process because the binary wires `onEvent`
into `OutboxRelay`. No aggregate can reconstruct which write will never land:

```
{"ts":"…","type":"relay_dead","outboxId":"842af9ce-…","tenantId":"1111…1111",
 "entity":"StockMovement","operation":"create","targetRecordId":"crm-sm-4b0e…",
 "reason":"forbidden: principal's effective roles do not grant 'create' on 'StockMovement'"}
```

**It refuses to start on a static `ERP_TOKEN` under `NODE_ENV=production`.** A
process-start decision, so it is asserted on the exit status and the sentence, not
on a return value — and with no `CRM_SIGNING_KEY_FILE` in the environment, because
a signing key takes precedence over `ERP_TOKEN` by design and leaving one set
would make the check pass for the wrong reason.

| | |
|---|---|
| It exits **non-zero** | **confirmed** — 1 |
| …naming the cause (`ERP_TOKEN is a development-only static credential`) and the remedy (`CRM_SIGNING_KEY_PEM`) | **confirmed** |
| …and it is a refusal, not a hang | **confirmed** — the gate fails a 124 from `timeout` by name |
| COMPLEMENT: the same binary and the same `ERP_TOKEN` **do** start outside production | **confirmed** — `{"type":"credential","kind":"static","kid":null}` |
| …with the development-only warning on stderr, not silently | **confirmed** |

The complement is the half that makes the section mean anything: without it, this
passes just as well against a binary that cannot start at all. The `-ne 124` guard
earns its place too — removing `NODE_ENV=production` makes the process run until
`timeout` kills it, which satisfies "exited non-zero" while proving the opposite.

### f. Every process is shut down, on both paths

A leaked listener is the failure that disguises itself: the next run fails on
"something is already listening on 127.0.0.1:8788", four steps from the cause. The
`trap` covers the failing path and names each process it kills; §14 covers the
**passing** path, which the trap never exercises, and it examines only this run's
own pids — another agent's scheduler on the same host is not this gate's business.

### What this run falsified

**Nothing about the two binaries.** They did exactly what `README.md` and ADR-0001
say they do, on the first run that reached them. Four beliefs died in earlier
rounds of this gate — a 409 that is really a 500, a tenant cross-check that is
conditional, a 422 with no `detail`, an idempotency replay that told the operator
less than before they pressed retry — and it is worth saying plainly that this
round killed none of that kind. The credential boot, the per-tenant loop, the role
resolution, the production refusal and the log line were all right as written, and
"it worked first try" is information: the one part of the integration that had
never been executed as a process turned out to need no changes at all.

Two things did die, and both were in the **gate**, which is the next most useful
place for a belief to die:

- **A case's instrumented ERP client was seeing another case's traffic.** §6(v)
  asserts that an ambiguous 500 on a *transition* reads nothing back, and it
  failed:

  ```
  FAIL: an ambiguous 500 on a TRANSITION reads nothing back — existence is not
        the question there
        — got writes=1 recordReads=["/v1/leave-requests/crm-lr-muvyaod0-i"]
  ```

  The read it saw is `…-i`, which is §6(iv)'s row, not its own. §6(iv) leaves that
  row `pending` deliberately, the first retry's full-jitter backoff is
  `random(0, 1000)ms`, and `drainTenant` claims every **due** row of the tenant —
  so the earlier row was retried through the later case's client and its probe was
  attributed to the transition. The rule was never broken; the harness reported it
  broken, which is the same disagreement between harness and reality as the four
  deaths above, pointing the other way. A gate that fails while the code is
  correct is worse than no gate, because the first assumption is that the code
  changed. Fixed twice over: the §6(iv) row is parked an hour out before anything
  else drains, and the assertion is scoped to reads of **its own** target, so no
  future row can resurrect it. Four consecutive runs green.

- **A throw inside a phase shrank the check count silently.** Found while proving
  the new checks can fail: pointing the API at `PGUSER=postgres` made
  `drive-binaries.mjs`'s own `withTenantContext` refuse, the phase died on an
  unhandled rejection, and the remaining checks were neither `ok` nor `FAIL`. The
  shell still failed the run, so nothing passed that should not have — but the
  total was under-reported, and a count that can shrink is a count nobody can read
  as coverage. Each phase now runs inside a `try`, a throw is a named failure like
  any other, and the count is written in a `finally`.

### How each new check was shown to fail

Every assertion in §7 was watched going red, by breaking the thing it measures and
restoring it. The breakages, and what each one reddened:

| Breakage | Checks it turned red |
|---|---|
| The scheduler is never started; the drain phase runs anyway | 14 of §7d's 16 — credential, mint ×2, delivered, `erp_response`, the ERP record ×2, stdout-objects, the summary ×3, the snapshot ×2, the numeric comparison |
| A plain-text line, a JWT-shaped line and a `pending=` counter removed from the captured stdout | the remaining 4 — stdout-objects, `ts`/`type`, the summary's counters, the token-leak check |
| `erp_role` left at `erp_admin` instead of being flipped | 4 of §7e's 5 — the minted role, the dead row, the ERP's 404, the `relay_dead` line |
| A non-JSON line appended to the scheduler's captured stderr | the 5th — stderr-is-JSON |
| The API connected as `PGUSER=postgres` | 6 of §7a — `/healthz`, `/v1/me` ×2, the 403 control, the header fallback, the receipt |
| `OIDC_JWKS_URL` pointed at the **service** key set | 8 of §7a/§7b — the cross-tier refusal, the IdP handshake ×2, the 403 control, the fallback, the receipt, the queued row ×2 |
| `crm.service_key` emptied before the API starts; the anonymous probe aimed at a `public: true` route; the mirror POSTed to the ERP before §7c looks | 4 — the JWKS ×2, the 401 control, the no-synchronous-crossing check |
| `CRM_SIGNING_KEY_FILE` pointed at the unpublished rogue key | the boot wait — `the scheduler's own relay_drain tick: the process exited first` |
| `SIGKILL` instead of `SIGTERM` | the clean-stop check — exit 137 |
| `NODE_ENV` dropped from the refusal run / added to the complement | both §7e production checks |
| The API deliberately not killed before §14 | `a process this gate started is still running: 6450` |
| A `kid` edited to disagree with its own key material | `publish-key.mjs` exits 1: `publish derived kid 9bBh8…, but the JWKS publishes not-the-thumbprint` |

## The defect found and fixed

**A 422 dead-lettered with no reason a human could act on.**

The ERP answers a rejected write with `{error: "validation_failed", fields:
[{field, code, message}]}` and **no `detail`** (`operate-runtime/src/
handlers.ts:326`). `HandlerErrorSchema` is `{error, detail?}`, so `fields` was
dropped, `ErpError.detail` was `undefined`, and `classify` produced:

```
dead_reason = "validation_failed: write guard refused"
```

The relay dead-letters a 422 — correctly, no retry can fix a malformed payload —
so `dead_reason` is the whole of what a human gets, and it is what README rule 31
and ADR item 31's "way back" depend on. It said nothing.

**Invisible offline, and for a specific reason:** every fixture in
`problems.test.ts` supplied `detail: "x"`. The live server never does. This is
the defect class the brief asked about — a check that passes while the behaviour
is broken — and it survived because the fixture and the server disagreed.

The failure, first:

```
FAIL: and the dead reason names the FIELD the ERP rejected, so it can be fixed
      — got "validation_failed: write guard refused"
```

The fix, in `packages/acl/src/problems.ts`: a lenient `describeFieldErrors`
reads the `fields` array and `toErpError` uses it when the handler sent no
`detail`. Parsed **separately** from `HandlerErrorSchema` and leniently, which is
the part that matters — as a required member, an ERP that changed the `fields`
shape would make the whole body unrecognisable, turning a precisely classified
422 into `unrecognised_error_shape`, which `classify` retries. A body this cannot
read keeps whatever `detail` it had. Seven tests cover it, including that
unreadable-`fields` case.

Shown failing against the unfixed mapper:

```
× carries the rejected field into detail when the handler sent no detail
  → expected undefined to be 'request_number is required'
× joins several field errors, so a dead letter names every one
  → expected undefined to be 'sku is required; status must be one o…'
```

and live, after:

```
ok: and the dead reason names the FIELD the ERP rejected, so it can be fixed
    — "validation_failed: request_number is required"
```

## The second defect found and fixed: a retry that told the operator less

Added in §6i, which reads the death HISTORY the trigger writes rather than the
queue row — and found that the gateway's in-memory idempotency store, already
known to answer a replay **with the status and without the body**, was corrupting
the one record that exists to answer "is pressing retry worth anything".

The run that found it, verbatim:

```
FAIL: the second death is reported as a REPEAT of the first — the ERP said the
      same thing twice
      — got entries=2 repeat=false
        first="validation_failed: request_number is required"
        second="rejected: unrecognised_error_shape"
```

Same outbox row, same payload, same server, two deaths — and the second one does
not say what the first said. `idempotencyKeyFor` was `crm-<row id>`, fixed for the
life of the row, so a **revived** write re-asked under the key the gateway had
already answered. The replay came back 422 with no body, failed both error parses,
and the history recorded the CRM's failure to read an answer in place of the ERP's
sentence. Two consequences, and the second is worse than the first:

- the operator who pressed retry was told **less** than before they pressed it;
- `is_repeat_of_previous` called an identical cause a new one, which is the exact
  question `crm.outbox_dead_letter` was built to answer, answered backwards. A
  history that says "different cause each time" is a history that says "keep
  retrying".

The fix is one line of key derivation and a paragraph saying why:
`crm-<row id>-r<revive count>`. Stable **within** an episode, so a worker that
died after sending and before settling is still deduped by the gateway; distinct
**across** episodes, because a revive is a request for the ERP's answer *now*, on
the premise that the cause was fixed, and replaying the old answer makes that
unanswerable. Nothing is risked: if the earlier attempt actually landed, the
collision is on the record id the CRM minted itself and settles as
`already_delivered` — which §6h proves against this same server with the driver
message stripped out. The key only ever saved a round trip.

**Why no offline test could have caught it.** The fake ERP answers every request
it is given; it has no idempotency store, so it cannot replay. The behaviour only
exists where a real gateway remembers a key across two requests, which is the same
property §6's three-way replay table is about. This is the fourth time in this
repo that "the fixture was kinder than reality" has been the defect class, and the
first time it was the ERP's *memory* rather than its schema or its words.

After the fix, on the same server:

```
ok: the second death carries the ERP's OWN sentence again, not the CRM's failure
    to read a replayed answer
    — first="validation_failed: request_number is required"
      second="validation_failed: request_number is required"
ok: so the summary reads as the button being pressed instead of the cause being
    fixed — always=true never=false distinct=1
```

## What is left open

- **The replay classification depends on a leaked driver string** (§6). The
  highest-value item here. Needs either a stable ERP code for a duplicate record
  id, or a relay that re-reads the target on an ambiguous 500.
- **A non-string `detail` becomes `unrecognised_error_shape`** (§5). Unreachable
  from the outbox today; widening it on an unverified path would be the same
  mistake as the hand-written baseline.
- **The ERP's tenant cross-check is conditional on the claim being present**
  (§1). An ERP-side gap. The CRM's defence is `mintServiceToken`'s UUID check,
  now asserted. ADR item 10's wording needs correcting.
- **`WhtCertificate` is routed with empty access lists** (§2). Nobody can reach
  it. ERP-side.
- **The custom-manifest path is not exercised.** `--per-tenant-manifests` was on,
  but the tenant has no activated manifest, so it fell back to the boot pack. A
  tenant on a custom manifest has a different entity set (ADR-0001 Q11) and
  nothing here tests `UnknownEntityError`, a divergent slug set, or a
  per-tenant schema cache serving two different shapes at once.
- **Option (b)'s single database is not exercised.** The ERP has its own database
  here, so cross-schema reads, the `crm_app` `SELECT` grant on the real
  `meta.operate_entity_records`, and the shared-fate properties are untested.
- ~~**The CRM's own `api` and `scheduler` binaries were not driven at the live
  ERP.**~~ **Closed by §7.** Both run as processes now, the credential boot is the
  real one, and the drain happens on the scheduler's own tick. What is still open
  *within* that:
  - **One tenant, one instance, one tick.** The per-tenant loop is exercised with
    exactly one tenant in `crm.tenant`, so nothing here shows two tenants isolated
    from each other inside one tick, and nothing shows two scheduler instances
    sharing the work — `claimDueJobs` advances `next_run_at` inside the claim and
    `FOR UPDATE SKIP LOCKED` is meant to make that safe, which is a concurrency
    claim no single-instance run can test.
  - **The jobs other than `relay_drain` and the snapshots are only observed, not
    asserted.** `expiry_sweep`, `notify_prune`, `notify_dispatch` and
    `expense_post` all run in the first tick against the live database and are
    seen to succeed; the gate asserts nothing about what they did, because the
    rows they act on are not seeded. `expense_post` in particular is the one job
    that writes the GL, and the Finance questions below still gate it.
  - **`relay_drain`'s own cadence is nudged, not waited out.** The second
    scheduler run has its `next_run_at` pulled back to `now()` rather than the
    gate spending the job's 30s window; the tick itself still happens on the
    process's loop, through `claimDueJobs`, but the *schedule* is not what is
    under test there.
  - **The API's write path is exercised at one route.** `POST
    /v1/samples/receipts` is the only API route that writes `crm.outbox`, so it is
    the whole of the boundary — but `/v1/samples/returns`, the mirror in the other
    direction (`return_to_warehouse` → the ERP's `receipt`), is not driven, and
    neither is `POST /v1/erp-writes/:id/retry`.
  - **The IdP is a stand-in signing EdDSA.** `verifyJwt` supports RS256
    specifically because Entra, Auth0, Cognito and Keycloak default to it, and no
    live run has ever handed it an RS256 token. Covered offline by `jwt.test.ts`
    and nowhere else.
- **Nothing about TLS, a proxy, concurrency, or key rotation under live traffic.**
  The JWKS is plain HTTP on loopback and one key is published for the run.
- **No GL path.** `Expense`, `JournalEntry` and the period-lock retry were not
  driven; ADR-0001's Finance questions still gate them.

## A collision worth recording

The working tree is shared with four other agents. `packages/relay/src/
attempt-history.contract.test.ts` and `db/migrations/0036_ordering_and_
attempt_history.sql` landed during this work and 35 of that file's tests fail
against a contract-test database that has not had 0036 applied. Not touched, and
not this work's doing: excluding that one file, `packages/acl` and
`packages/relay` are 154/154 green, `npx tsc --build --force` is clean, and
`./scripts/typecheck-tests.sh` reports `ok: acl`, `ok: credential` and
`ok: relay`. The only test-typecheck failure in the workspace is in
`packages/storage`, another agent's new package.

# The deployment stack, built and run

*2026-10-07. Reproduce with `pnpm deploy:smoke` (needs a Docker daemon) or
`pnpm deploy:image` (does not).*

The question that prompted this was "is it ready to be deployed, and where do I
host it", and answering it honestly meant reading `deploy/` again. Every document
in it carried the same sentence — the stack has **never been built or run**, no
Docker daemon has been available in any session that touched this repo — and the
first half followed from the second, which nobody had checked.

**`dockerd` starts fine in this container.** It took one command. What the first
real `docker build` then showed is that the image could not be built at all, and
had not been buildable since the day `deploy/` landed.

## The four defects

Each is independently fatal, and each was invisible to reading the file.

**1. The manifest layer named 8 of the 16 workspace packages.** `deploy/Dockerfile`
copies the `package.json` files, installs, then copies sources — the ordering that
makes a source-only change reuse the dependency layer. The list was never
complete: `callplan`, `credential`, `erasure`, `expense`, `notify`, `role`,
`sample` and `storage` were absent. A package not present when pnpm runs is not an
importer, so it gets no `node_modules` of its own, and the build step died:

```
packages/notify/src/dispatch.ts(2,35): error TS2307: Cannot find module '@crm/db'
packages/credential/src/credential.ts(1,39): error TS2307: Cannot find module '@crm/acl'
tsc exit=2   # 102 .js emitted; no packages/api/dist/bin/api.js at all
```

The compose file was impeccable, and it named an entrypoint that could not exist.

**2. `@crm/erasure` was built by nothing.** It is absent from the root
`tsconfig.json`'s references, and the root `build` script is `tsc --build`, which
builds references and nothing else. So the GDPR Article 17 executor and the
tombstone signer — the previous two increments — compiled only when someone ran
`pnpm --filter @crm/erasure build` by hand. The package typechecks, its tests pass
(vitest transpiles from source), it declares a `crm-erasure` bin, and no gate
anywhere asked whether that bin exists.

**3. `pnpm prune --prod` cannot run in a docker build.** Excluding dev
dependencies rewrites `node_modules`, pnpm 10 asks before doing that, and with no
TTY it refuses outright:

```
ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY  Aborted removal of modules directory due to no TTY
```

A docker build has no TTY. The step could never have succeeded.

**4. And had it succeeded, the image could not have served a request.** In a
workspace, prune empties every importer's `node_modules` and relinks only the
root. Measured: `packages/api/node_modules/@crm` holds 12 links before, and is
**empty** after. The api would have died on its first import:

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@crm/callplan'
  imported from /app/packages/api/dist/handlers/routes.js
```

`pnpm -r prune` is not a thing — exit 1, dev dependencies left in place. The fix
is a second `pnpm install --frozen-lockfile --prod --ignore-scripts`, which keeps
the promise the prune was there for (nothing is re-resolved; the lockfile is read
again and obeyed) and leaves all 12 links in place with typescript and vitest
gone.

## Why six weeks of CI never said a word

There was no `.dockerignore`. `COPY packages/ packages/` therefore landed the
host's `packages/*/dist`, `packages/*/tsconfig.tsbuildinfo` and
`packages/*/node_modules` on top of what pnpm had just installed. `tsc --build`
read a buildinfo written on the host, concluded every project was up to date, and
emitted nothing — and the image still worked, because `dist/` had arrived in the
same `COPY`. An image built on a developer's machine shipped artifacts compiled on
that machine, from whatever their tree happened to contain, and its own build step
was decorative. Only a clean context shows the truth, and the only clean context
was CI, which was not building.

That is the shape worth remembering: **the three defects in the build were hidden
by a fourth property that made local builds succeed for the wrong reason.** Every
check that existed was a check on the text of the files.

## What now runs

| | what | needs a daemon |
|---|---|---|
| `pnpm deploy:verify` | ten static properties, `docker compose config` among them | no |
| `pnpm deploy:image` | replays both Dockerfile stages, then runs the entrypoints out of the runtime stage's file set | no |
| `pnpm deploy:smoke` | builds the image and brings the stack up against a real Postgres | yes |

`verify-image-build.sh` *interprets* `deploy/Dockerfile` — it parses the COPY and
RUN steps and replays them, and a step it cannot interpret is a failure rather
than a skip. A paraphrase would have been written from the same wrong list and
agreed with it. It assembles the context from `git ls-files`, so working-tree
edits are included and nothing `.gitignore` covers can appear, which is the same
guarantee `.dockerignore` now gives the real build. Each stage gets its own
directory, so the runtime stage has exactly what its COPY lines give it — which is
the only way defect 4 becomes visible.

## The run

```
--- 1. build the image from a clean context ---
ok: image built
--- 3. the database, and a migration that must refuse ---
ok: database healthy
ok: migrate refuses without the ERP, naming the cause
--- 4. the ERP stand-in, then the real migration ---
ok: 53 migrations applied
ok: a second run applies nothing
--- 5. the api, as crm_app ---
ok: api healthy (and therefore connected as a role RLS applies to)
ok: healthz 200, jwks 503 with nothing published, 401 problem documents on a real route
--- 6. the scheduler: refuses without a credential, runs with one ---
ok: refuses to start with no credential, saying which variables to set
ok: scheduler running, signing with zheYxcWUS-b7wCfHkHt2aDB-nM82n_RXaC1JlJyVuGE
ok: the api publishes exactly the key the scheduler holds
```

Things in that transcript that had never happened before:

- **migration `0001`'s ERP precondition refused a real deploy.** Until now it was
  tested in SQL. In a container it produces the message an operator will actually
  read, naming `meta.operate_entity_records` and what to run first, instead of a
  deploy dying on `schema "meta" does not exist` thirty lines later.
- **The api came up healthy**, and healthy is a stronger claim than it looks:
  `/healthz` asks the database what role the connection runs as and answers 503
  for the table owner. The compose file's two identities — admin for `migrate`,
  `crm_app` for everything else — are the isolation guarantee, and this is where
  they stop being an assertion.
- **The JWKS answered 503 with nothing published, not an empty key set.** The
  first version of the smoke script asserted 200 there and failed. The script was
  what was wrong: the rule is in `routes.ts`, and the reason is the ERP's refresh
  logic, which keeps its last good key set on any non-200 and replaces it on a
  200. An empty document would silently disarm every verifier that fetched it. The
  script now asserts the refusal.
- **The credential worked across two containers and a database.** The scheduler
  holds the private key and refuses to boot without one; the api publishes the
  public half out of `crm.service_key` and holds no private key at all. The smoke
  test asserts the kid the scheduler logs is the kid the api serves — so a
  compromised api still cannot mint an ERP token.
- **The scheduler's refusal is quiet enough to leave running.** With
  `restart: unless-stopped` and no credential it crash-loops, but Docker's restart
  backoff grows: 9 restarts in the first 22 seconds, 10 by 52. It fails closed,
  says which variables to set, and does not flood.

## What is still not proven

- **ACME, though the edge itself now is.** Docker Hub answered `429 Too Many
  Requests` to every anonymous pull of `caddy:2` in this sandbox, so step 7 was
  skipped here with `CRM_SMOKE_SKIP_CADDY=1`, which prints that it was skipped,
  because an unexplained skip is a lie. CI has no such limit, and the run on the
  commit that landed this answered `ok: caddy serves the api over TLS` on a build
  of `deploy/Dockerfile` with no deviations at all — so the proxy and the
  certificate path are exercised. What is not is **issuance**: `DOMAIN=localhost`
  means Caddy's internal CA, so the first real deploy is the first time ACME, a
  real domain and a real certificate happen together.
- **The build in this sandbox needed two deviations**, both printed by the script
  and neither committed: the proxy's CA inside the build (a sandbox that
  re-terminates TLS, else pnpm cannot reach the registry) and a digest for the
  base image (the same 429). CI passes neither, so CI builds `deploy/Dockerfile`
  byte for byte.
- **A real OIDC issuer.** `OIDC_*` points at `your-idp.example.com`; every
  request in the smoke run is a 401 by design. The authenticated path is covered
  by §7 of this document against a stand-in IdP, and by the contract tests.
- **The ERP.** `ERP_BASE_URL` points at a host that does not exist in the smoke
  run, so the outbox has nothing to drain into. §1–§7 above cover that path
  against a real `operate-server`.
- **Nothing about load, concurrency across replicas, or a restart under traffic.**

## And then CI, which had been red the whole time

The section above says six weeks of CI went over an unbuildable image. Checking
that claim — by reading the actual runs, which the work had not done, because it
read the files instead — found it was wrong in the more interesting direction.

`deploy-stack` was green. **`build-and-test` was failing, on every run.**

```
FATAL:  password authentication failed for user "crm_app"
DETAIL:  User "crm_app" has no password assigned.
        Connection matched pg_hba.conf line 128: "host all all all scram-sha-256"
```

Reproduced exactly, now that a daemon is available, by running the suite against
the same `postgres:16` image over TCP rather than the local unix socket:

| | over a socket (local) | over TCP (CI) |
|---|---|---|
| test files | 82 passed | **32 failed**, 50 passed |
| tests | 2,117 passed | 17 failed, 1,027 passed, **1,073 skipped** |

`appPool()` connects as `crm_app` deliberately — the API suite once ran as the
admin, so RLS was off for all of it, and `crm.revoke_rep_role` ended one tenant's
grant from another tenant with every test green. But `0001` creates the role with
`CREATE ROLE crm_app LOGIN` and no password: invisible under peer auth on a
socket, fatal under `scram-sha-256` over TCP.

**The number that matters is 1,073, not 17.** After a `beforeAll` fails, vitest
reports the rest of the file as skipped, and a skipped contract test looks exactly
like a passing one in a summary line. The suite never said "1,073 tests did not
run". It said "17 failed", and 17 failures in a red job that nobody opened is
indistinguishable from flake.

Fixed in two places, because a password is forgettable: CI sets `PGAPPPASSWORD`,
and `scripts/setup-test-db.sh` applies it and then **opens the suite's own
connection** with exactly what `appPool()` would use, refusing to finish if it
cannot — naming the socket-versus-TCP distinction in the error, since that is the
whole of it. Verified: the same container over TCP now runs **82 files / 2,117
tests green**, and with `PGAPPPASSWORD` unset the setup stops with the reason
instead of building a database the suite would skip against.

Nothing about the two defects is related. What is related is the habit: item 23
came of never running `docker build`, and this came of never reading a CI run.

### The second cause, which the annotations named in one line

Fixing the password left the job red, and the failure reproduced nowhere: not
over a socket, not over TCP against the same `postgres:16` image, not with
`CI=true` and `PGHOST=localhost`. 82 files / 2,117 tests green in all three.

Reading the log was not an option either, and that is worth recording as its own
finding: **every job with a service container ends by dumping that container's
entire log**, and `postgres:16` under this suite writes ~90 KB of expected
negative-test errors — `ERROR: new row violates row-level security policy`, which
is a test *passing*. Checking the residual failure meant 92,834 characters of
that and not one line of vitest. So the Test step now re-emits its failures as
workflow **annotations**, which have their own endpoint and cannot be buried by a
sidecar. The next run named the cause in one line:

```
FAIL packages/notify/src/subject-coverage.contract.test.ts
  → spawnSync rg ENOENT
```

**Two coverage suites shelled out to ripgrep.** A GitHub runner has none. They
scanned the repository for every `subjectTable` argument in non-test source and
for every `CREATE TABLE crm.attachment` in `db/migrations`, and they worked only
on a machine with `rg` installed — a test whose verdict depends on a binary
nobody declared.

Installing ripgrep in the workflow would have fixed the symptom. Instead the
dependency is gone: `grepRepo` in `packages/db/src/testing.ts` is the same scan
in Node, emitting ripgrep's `path:line:text` so both call sites parse it
unchanged. **It throws when it matches nothing**, and that is the whole design
rather than an edge case: `rg` exits 1 on no match, which made `execFileSync`
throw and the test fail, while a Node version returning `[]` would hand a
coverage suite an empty producer set and let it pass vacuously — green, claiming
coverage it never checked. Scanning zero files throws for the same reason.
`packages/db/src/testing.test.ts` pins both refusals, the `node_modules`/`dist`
skip, and that a `/g` pattern does not skip lines through a stale `lastIndex`.

Two things caught themselves on the way:

- the new helper's own doc comment contained the literal token `subjectTable:`,
  and the notify suite — which greps non-test source for exactly that — failed on
  it. The test was right; the comment now names it without the colon and says
  why;
- `grepRepo({ dir: "." })` prefixed every path with `./`, so a caller matching
  `rel === "package.json"` saw nothing. Normalised in the helper, pinned by a
  test, and found by writing the test rather than by using it.

**83 files / 2,123 tests green on both transports.** The suite grew by one file
and six tests, all of them about the harness.

# The client, in a real browser, taken offline

*2026-10-08. Reproduce with `pnpm client:verify` (needs a Postgres and a Chrome).*

ADR-0001's open table carried one row longer than any other, in capitals: **THERE IS NO
CLIENT**. Everything the CRM had built for a device was a guess about a consumer that did
not exist — ids minted before the network (0012), `POST /v1/sync/visits` answering per
row, the upsert that makes a replay idempotent, `tenant_deleted` given its own problem
type specifically so "an offline client holding a queue of unsent visits" would stop
rather than spin. Nothing had ever held such a queue.

`scripts/verify-client-live.sh` stands up a throwaway database with the ERP stand-in and
all 54 migrations, a stand-in IdP publishing a JWKS, the CRM's **own `api` binary**
verifying tokens against it, and a static server that serves the app and proxies `/v1`
from one origin — `deploy/Caddyfile`'s arrangement, reproduced rather than assumed. Then
it drives a real Chromium over the DevTools Protocol, with no test framework: Node 22
ships a WebSocket client, and `Network.emulateNetworkConditions {offline: true}` is the
one capability that matters here.

**41 checks, 0 failures.** The sequence, in one session:

```
ok: an unauthenticated device is offered a sign-in, not a blank screen
ok: the API's /v1/accounts reaches the screen, in the rep's own territory and the server's order
ok: the app says it is offline
ok: a visit is recorded with no network, and the screen says it is on the device — not filed
ok: the visit is in IndexedDB, which is what survives the tab being killed
ok: the id was minted on the device as a v7 UUID (01a11cde-b6ef-7470-81bc-417d853301df)
ok: and NOTHING is in crm.visit yet — the queue is the only copy
ok: syncing while offline reports it could not reach the server, and keeps the row
ok: exactly one row in crm.visit
ok: and its primary key is the id the DEVICE minted, which is what makes a replay idempotent
ok: re-sending an already-accepted visit is accepted again
ok: and there is STILL one row — the upsert by device id holds
ok: three visits queue up across a round with no signal
ok: and all three land in one batch when the signal returns
ok: the server's own words are on screen (rep … did not cover account acc-not-mine on …)
ok: the refused row is KEPT as rejected, not dropped — a visit that happened is not deleted by a 403
ok: the app opens with NO network, served by its own service worker
ok: with how old it is stated, rather than implied to be live
ok: the page threw no uncaught errors throughout
```

```
ok: the ERP's tombstone is recorded against the tenant, which is the only way to reach that status
ok: the app says syncing has STOPPED, rather than showing a spinner forever
ok: and says why, in the server's words (… has been deleted at the ERP …)
ok: and that nothing on the device has been thrown away
ok: the queue is blocked on the device, not drained and not dropped
ok: Sync now is disabled, so a rep cannot be told to keep trying something that cannot work
```

That last block is the whole deletion chain, end to end, for the first time: the ERP signs
a tombstone, 0050's watcher marks the registry row, the API refuses every request for that
tenant with `tenant_deleted`, and the client — the part that had never existed — stops
rather than spinning. `problems.ts` asked for precisely that behaviour when it gave the
kind its own problem type: *"an offline client holding a queue of unsent visits needs to
stop retrying and say so rather than spin on a refusal it reads as transient
permissions."* Something now holds such a queue, and it stops.

Worth noting what refused the first attempt at that fixture:
`tenant_erp_tombstone_id_shape`, because it wrote `tomb-live-1` where the constraint
requires `^tomb_[A-Za-z0-9_-]{12,40}$`. The receipt requirement is not decorative even in
a harness.

And from outside the app, as the admin so RLS cannot flatter the result: **4 visits, 4
distinct device-minted v7 ids, no duplicates**, every one attributed to the caller the
token named rather than anything the body claimed.

## Three defects it found, none of which a unit test would have

**1. "Sync now" did nothing, for up to half an hour.** One failed attempt backs a row off
15 seconds, doubling to thirty minutes. The rep regains signal, sees "online", presses
the button — and nothing happens, because `dueEntries` correctly answers that nothing is
due. A button that does nothing is worse than no button. The fix is `reviveDue`: both a
connectivity transition and an explicit request are new information that the backoff's
premise has gone, so the wait is void for *pending* rows and untouched for refused ones,
which are not waiting on a network. The run went from timing out here to `1 sent`.

**2. A queue entry whose key was not its own visit id was immortal.** The server echoes
the id it was sent (the body's); `applySyncResults` folds on the entry's key; if they
differ the two never meet, so the row is re-sent on every drain, never accepted, never
rejected, and reported nowhere. `enqueueVisit` cannot produce it — the entry id *is* the
record id — but an older build or a hand-edited store can, and a test fixture did while
testing something else. Now refused before anything is sent, visibly, by
`rejectUnreconcilable`.

**3. The image built the app's manifest but not its sources.** `COPY packages/` with no
`COPY apps/`: pnpm linked the workspace correctly from the manifest, `tsc --build` passed,
and the bundle step had nothing to bundle. Caught by `verify-image-build.sh` before Docker
ever ran it — the replay script added yesterday, catching its first defect in a Dockerfile
edit made today.

## Three existing gates caught the new packages on their first day

Worth recording, because this is what they were built for:

- **`verify-deploy-stack.sh` property 8** — "in the workspace, not copied into the image:
  apps/field, packages/client". The manifest-layer check, written the day the image turned
  out not to build, catching the same class of omission on a brand-new package.
- **`verify-deploy-stack.sh` property 10** — `@crm/client` was missing from the root
  `tsconfig.json`, so `tsc --build` never built it and the app bundled a **stale** `dist`.
  That is exactly how `@crm/erasure` had been uncompiled for a week.
- **`problems.test.ts`'s package audit** — "@crm/client is in the workspace but neither in
  AUDITED nor in EXCLUDED". It is excluded, with the reason: it is the *other end* of that
  file, consuming the problem kinds `toProblem` produces, and it declares no error class
  because a client that threw on a refusal could not queue it.

A fourth, `scripts/typecheck-tests.sh`, caught a `: void` arrow returning a value in a
test written an hour earlier. Which in turn exposed that the **app's** typecheck was in no
CI job at all: `pnpm typecheck` was `tsc --build`, which builds the root tsconfig's
references, and an app is not one. It now runs the app's own typecheck too — both
projects, including the service worker's, which needs `lib.webworker` alone because
declaring `self` under `lib.dom` degrades every ServiceWorker event to a bare `Event` and
typechecks green while `event.respondWith` does not exist.

## What this does not prove

- **A real identity provider.** The token is minted by the same harness stand-in §10 uses.
  The PKCE implementation is tested against RFC 7636's own vector, and no live issuer has
  ever answered it.
- **Most of the product.** Roughly 71 of the 106 routes have no screen.
- **Any browser but Chromium**, and iOS Safari is the one that matters most for a field
  app. No Capacitor wrapper, no device under memory pressure, no push.
- **A real ERP behind the outbox.** `ERP_BASE_URL` points nowhere in this run; §1–§7 cover
  that path.

## Samples, and a signature drawn on glass

*2026-10-08, same script. `pnpm client:verify` is 63 checks at this point, and 117 once
transfers landed (below).*

The disbursement is the act at the centre of a pharma field visit and the one with legal
weight, and it is the first thing in this repo that needed the outbox to be more than a
list. `DisbursementBody.signatureSha256` is required, so the **ledger commits to the
digest** of bytes the device captured; the image goes up separately, to a route that
answers 404 until that ledger row exists. One disbursement at a clinic desk with no signal
is therefore two queued rows in a fixed order.

What the browser run now drives:

```
ok: the rep's own stock reaches the screen from /v1/samples/holdings
ok: with the balance the ledger's trigger computed (10.000 on hand · expires 2027-10-08)
ok: a disbursement with no signature is refused at the keyboard, not queued
ok: a stroke drawn with pointer events leaves ink on the canvas (1473 dark pixels)
ok: the signature survives a re-render triggered by regaining signal (1473 dark pixels)
ok: with a signature it is saved on the device, and the screen says both halves are queued
ok: two rows are queued for one disbursement, not one
ok: the disbursement carries the digest of a signature that has not been uploaded yet
ok: with the PNG itself on the device (15420 base64 chars)
ok: and the database has neither
ok: the lot's balance falls on the device while offline (8.000 on hand)
ok: one disbursement in crm.sample_transaction
ok: with real bytes behind it (11564 bytes)
ok: and its stored bytes hash to exactly what the ledger committed to
```

And from outside the app:

```
ok: the stored signature hashes to exactly what the ledger committed to before it was uploaded
ok: and the holding fell from 10 to 8, by the ledger's own trigger
```

That second-to-last line is one SQL join —
`a.content_sha256 = t.signature_sha256` — and it is the whole commitment: the ledger row
was written before the image existed anywhere but a canvas, and the blob trigger recomputed
the digest from the stored bytes. If they ever differ the API answers `signature_mismatch`,
which is permanent, so equality is not a nicety.

**The rep's stock was granted through the real receipt route**, not inserted. Holdings are
maintained by 0018's triggers, so a fixture writing `sample_holding` directly would be
verifying its own arithmetic; `POST /v1/samples/receipts` is how a rep gets material, and
the harness checks the trigger agreed (`10.000`).

### The check that was added last, and failed

`the signature survives a re-render triggered by regaining signal` dispatches the
browser's own `online` event with a stroke on the canvas, waits for the drain the handler
starts, and counts dark pixels again. It was written because `render()` replaces the DOM
from thirty-one call sites and three of them fire with nobody touching the screen — and
the canvas is the one part of this app whose content is not in state. It reported `0 dark
pixels` on the implementation written to satisfy it: that one snapshotted a data URL and
redrew it through an `Image`, which decodes asynchronously, so the restored pad was *not
empty* while still blank and the second render of the reconnection (the handler renders,
then drains, and the drain renders again) snapshotted the blank over the strokes. Carrying
`ImageData` and restoring with `putImageData` is synchronous and pixel-exact, which is why
the count after the re-render is the same 1,473 rather than merely non-zero.

### Three harness mistakes, each of which named a real property

- **The first stroke drew nothing.** `Input.dispatchMouseEvent` takes VIEWPORT
  coordinates, and the signature pad sits below a header, an outbox summary and a form — so
  the events landed on whatever happened to be at those coordinates. It read as "CDP mouse
  events do not reach a pointer handler", which a four-line probe disproved in one run
  (1449 dark pixels on a bare canvas). The driver scrolls the element into view first, and
  refuses to draw if it is still not fully in the viewport. A rep scrolls to it too.
- **The samples step was written after the tenant-deletion step.** `erp_deleted` is
  terminal — 0050 made it a status and 0053 made it unreachable in reverse — so nothing
  after it can sync anything. The order of the script is now part of its meaning: every
  check that needs a working tenant runs before the one that deletes it.
- **The screen printed `8` where the server prints `8.000`.** The optimistic local
  decrement used `String(10 - 2)`, putting two spellings of one `numeric(16,3)` on the same
  screen. `toFixed(3)` matches the column's own form, which is also the form the server
  sends.

## Transfers, and the two things a shared phone breaks

*2026-10-08, same script, now driving TWO browsers. `pnpm client:verify` is 117 checks.*

A transfer is the first act in this product that needs two people, and one device signed in
as one rep cannot prove it: the sending half and the receiving half are different routes
scoped to different reps, and in between the material is in neither rep's hands — it is in
`quantity_in_transit`, which is what the whole chapter is really about. So the run launches
a second Chromium with its own profile: its own IndexedDB and its own `localStorage`, which
is a second DEVICE. A second tab would have shared both and proved nothing.

What the run drives, in order, with the ledger checked at every step:

```
ok: the picker offers one colleague (["Grace Hopper · E-2"])
ok: and never the departed rep
ok: and never the sender
ok: a transfer of more than the rep is carrying is refused at the keyboard, and queues nothing
ok: and the form survives the refusal, so the rep can correct the quantity rather than start again
ok: the quantity leaves the balance as soon as it is queued (6.000 on hand · 2.000 in transit)
ok: cancelling an unsent transfer puts it straight back on the balance
ok: nothing reached the ledger, because nothing ever left
ok: one transfer_out in crm.sample_transaction
ok: the sender's balance moved from on-hand into IN TRANSIT, by the ledger's trigger
ok: and the receiver holds nothing yet, because nobody has accepted it
ok: the receiver is shown what it is and who sent it, not a pair of ids
ok: and NOT waiting for it, because it is already on the server
ok: one transfer_in in crm.sample_transaction
ok: and the sender's in-transit is clear — the total across both reps never changed
ok: a new sign-in with no network does not inherit the previous rep's identity from the cache
ok: and once it can ask, it says plainly that it is holding somebody else's record
ok: and pressing Sync as the other rep sends nothing of hers
ok: one transfer_recall in crm.sample_transaction
ok: and the material is back on the sender's balance, out of transit
```

And the arithmetic from outside the app, which is the assertion that matters most:

```
ok: the sender's balance is 10 received, 2 disbursed, 3 transferred away — 5 on hand, none in transit
ok: and the receiver holds exactly what she accepted, on her own balance
ok: and the two balances still sum to the 8 that were left after the disbursement
ok: every transfer the run made has its one terminal event — an acceptance or a recall
```

### The two defects a shared device exposed

Neither was visible to any unit test, and the second was found by the first one's test
timing out.

- **The queue belongs to a device; the record belongs to a person.** Every write route
  attributes a record to the caller in the token, so a second rep signing in on a shared
  phone would have drained the first rep's unsent rows under their own name — a false
  custody record for a drug-sample hand-over, naming a real person, undetectable
  downstream. Rows carry `createdBy` now, only the signed-in rep's rows are sent, and the
  rest are held: not sent, not deleted, and said out loud on screen.
- **The cache belongs to a person too.** After a sign-in with no network `/v1/me` never
  answers, and the app carried on with the PREVIOUS rep's identity — their name in the
  header, their stock on screen, and the id that would have been stamped on anything the
  new rep recorded. A session now records which rep it turned out to be, the cache is
  adopted only when the two agree, and a session that has never reached the server adopts
  nothing and says so.

### Three things the gate taught us about itself

- A fixture that injects a raw IndexedDB row had to start carrying `createdBy`, or the row
  it was testing was simply never sent — the new rule held it, exactly as designed.
- "The queue is empty" is never true: §8's refused out-of-territory visit is deliberately
  kept for a person to look at.
- A transfer can be queued AND on the server at the same time, because a reply lost after
  the row was written leaves it pending for a retry. An assertion about what the screen
  offers has to wait for the steady state instead of catching it mid-drain — one run caught
  the first version doing exactly that.

## Counting the bag, where the bag is

*2026-10-09, same script. `pnpm client:verify` is 148 checks.*

A count is the one custody document whose whole purpose is to happen away from a desk, and
it is the first thing in this app that is a DOCUMENT rather than a movement: four routes,
three of them addressed to an id the device had to mint before there was anywhere to send
it. 0056 is what made that possible — a device-minted count id, an idempotent commit, and a
`count_id` on the adjustments so a repeated commit can answer with the same number.

The run arranges the case the second expected-quantity column exists for: **something moves
while the count is in the bag.**

```
ok: every count field starts EMPTY, so nothing is confirmed by tapping through
ok: with the balance shown beside it instead (device shows 5.000 · expires 2027-10-09)
ok: a count with an impossible quantity is refused at the keyboard, and queues nothing
ok: and a count with nothing filled in writes off nothing — a blank field is not a zero
ok: one count queues THREE rows: the document, a line, and the commit
ok: the line is keyed by (count, lot), the way the server keys its row
ok: and carries what the DEVICE showed, not only what was counted
ok: and the COMMIT waits for the document AND every line
ok: the screen shows what was counted, because that is what the ledger will say
ok: and a second count cannot be started while this one is unsent
ok: a receipt lands from somewhere else while the count sits unsent on the device
ok: one row in crm.sample_count
ok: under the id the DEVICE minted, which is what let the line be addressed at all
ok: committed, because the commit went last and after every line
ok: holding what the rep counted                        (4.000)
ok: the balance the SERVER held when the line arrived    (7.000)
ok: and the balance the DEVICE had shown them           (5.000)
ok: so the reviewer sees the variance against what was held   (-3.000)
ok: AND the variance the counter could actually see           (-1.000)
ok: one adjustment in the ledger, not an edit to a balance
ok: linked to the count that found it, structurally rather than in prose
ok: and the balance is exactly what the rep counted
```

The `2` between the two variances is the receipt. One column could not have said that, and
letting the device overwrite the server's figure would have hidden it — send expected equal
to counted and the ledger still writes the real adjustment while the reviewer sees a clean
count.

From outside the app, two assertions that matter more than the rest:

```
ok: the count committed with all three figures kept: counted 4, server held 7, device had shown 5
ok: and every balance still equals the sum of its movements — the count adjusted, it did not edit
```

### What the guards caught, within the hour

- **`count_id` was written single-column** and the composite-key contract refused it: a
  reference into a tenant-scoped table is stopped from naming another tenant's row by RLS
  alone, and referential checks bypass RLS. The registry then demanded a live probe proving
  the key refuses an adjustment citing another tenant's count, which it now has.
- **Two fixtures deleted `sample_count` before `sample_transaction`** and the new key
  stopped them — the ordering hazard made visible. The production erasure was never at
  risk: it derives its order from the live FK graph and refuses a retained child of an
  erased parent, naming the edge.
- **The strict test typecheck caught `entry.body.id`** on a union where a count line's body
  has no id at all, which is the same fact that made `rejectUnreconcilable` need to learn
  the difference between a body that carries an id and one that cannot.

## Expired stock, and the date a disposal was recorded on

*2026-10-09, same script. `pnpm client:verify` is 178 checks.*

Expired stock in a rep's bag is the most common sample-audit finding there is, and the
write-off is the only thing that ends it. Two things make this chapter worth reading.

**There is no honest way to hold expired stock through the API**, so the gate does what
reality does. 0020 refuses a receipt of expired material outright — a warehouse that ships
it takes it back — so the run receives the lot TWENTY DAYS AGO, fifteen days before it
expired, through the same route with the same refusals in force, and then proves the rule it
is relying on:

```
ok: stock received while it was still in date goes stale in the bag
ok: while receiving it TODAY is refused — that is what makes the back-dated one honest
ok: the sweep raises one disposal obligation ({"expiredHoldings":1,"opened":1,...)
```

The obligation is raised by the **real** `sweepExpiredStock`, the function the scheduler
calls nightly. One the gate wrote itself would prove nothing about the one a rep sees.

**Then the sweep runs three days late**, which is the case migration 0057 exists for:

```
ok: the rep is shown what they must dispose of (LOT-STALE-1 · itm-live-2)
ok: with how much of it they are carrying
ok: and the deadline, in days rather than a date to work out
ok: the form opened from a disposal obligation defaults to EXPIRED, not destroyed
ok: and the quantity starts empty: this is the screen that records material no longer existing
ok: a write-off with no reason is refused at the keyboard, and queues nothing
ok: a refusal does not wipe what the rep already typed
ok: the obligation says it has been dealt with rather than showing a deadline
ok: one write-off in crm.sample_transaction
ok: and the stock is out of custody
ok: the obligation is still open until the sweep confirms it from the ledger
ok: the late sweep closes the obligation ({"resolved":1,...)
ok: attributed from the LEDGER — written off, not guessed
ok: and dated the day the material actually left, not the day the sweep noticed
ok: which is inside the deadline it was given
```

### The two defects this chapter found

- **A disposal was recorded on the day the sweep noticed.** `resolved_on` was the cron job's
  clock while the resolving movement — right there, already read for attribution — carried
  the date it happened. Seven-day grace, destroyed on day three, swept on day nine: recorded
  as two days overdue when it was four days early, with the ledger saying one thing and the
  obligation another. 0057 takes the movement's own date, bounded by the sweep's so a fast
  device clock cannot date a disposal next week.
- **A refusal wiped what the rep had typed.** Every refusal renders, and a render replaces
  the DOM: "you are carrying 6, so 99 cannot be written off" arrived with the reason field
  blank, and the reason is the only record of why regulated material no longer exists. On a
  count form it is a number per lot plus the note, all of it gone to one mistyped digit.
  Both earlier gates had hidden it by re-filling every field after every refusal. The form's
  values now survive a render, and the run asserts it in both places.

## Back to the warehouse, and the first write the ERP must hear about

*2026-10-09, same script. `pnpm client:verify` is 201 checks.*

Every other movement this client records is CRM-only: the material had already left the
warehouse, so the ERP's balance was already right. A return puts it back, which is why the
route mirrors it as a `StockMovement` — and why "accepted" stops meaning "finished".

```
ok: the return offers a depot to pick
ok: the open depots the ERP told us about, and no third option
ok: and the depot this lot came from is pre-selected, so the common case is unchanged
ok: a return of more than the rep holds is refused at the keyboard
ok: the queued return carries the quantity
ok: and the depot, which the form had pre-selected from the lot's own origin
ok: one return_to_warehouse in crm.sample_transaction
ok: addressed to the depot it came from
ok: and the stock has left the rep's balance
ok: one ERP write was enqueued for it — a StockMovement the warehouse needs
ok: waiting for the relay, which this harness does not run
ok: and the quantity as a NUMBER, not the text Postgres hands over
```

Then the gate plays the relay's verdict — marking that row dead, labelled as the fixture it
is, since this harness runs no relay — and the screen has to account for it:

```
ok: the rep is told WHAT the ERP never heard about            (StockMovement create)
ok: in the ERP's own words rather than as an error code       (…warehouse wh-live-1 is closed for receipts)
ok: with something they can do about it
ok: pressing it puts the write back in the queue, with the same payload
ok: and counts that somebody has already asked once           (revive_count 1)
```

And from outside the app:

```
ok: both returns left a StockMovement for the ERP — the first queued again after its death and counted as retried once
ok: the rep who got her stock by transfer still has no depot in her own history, and sent it back to one she picked from the list
```

### Two findings, one of them in the app's own error message

- **"The server's reply did not match the contract this app was built against"** was what a
  rep saw when the network dropped between two of the three reference reads. That sentence
  sends somebody hunting a version mismatch which does not exist. A request that failed is
  not a contract mismatch, and the two are now separate messages. Found because the wrong
  one kept overwriting a gate assertion at random.
- **The ERP's vocabulary is the inverse of the CRM's.** A return mirrors as
  `movement_type: receipt` — stock arriving at a warehouse — while a CRM *receipt* mirrors
  as `issue`. An assertion written against every `StockMovement` found four rows and the
  wrong quantity, which is the sort of thing a scoped assertion catches and a loose one
  silently averages over.

### Two gate races, both passing by luck until now

A loop that waited for IndexedDB to be empty and then read the DOM was racing the repaint
that reflects it; and a `waitFor` on a button that already existed for another lot was true
before the refresh it was meant to wait for. Neither was a product defect, and both made one
look intermittent — which is worse than a hard failure.

## A warehouse is a place

*2026-10-09, same script, plus `./scripts/verify-live-erp.sh`. `pnpm client:verify` is 221
checks; the live-ERP gate is 129.*

The chapter above left two things open and they were the same thing. Material a colleague
handed over has no receipt of its own, so `last_received_from` is null and the device had no
destination it could name — the only exit was a write-off of stock a depot could have put
back on a shelf. And `POST /v1/samples/receipts` accepted any `erp_warehouse_id` of the right
SHAPE, because the CRM modelled no warehouses, so an invented id was written here and refused
by the ERP days later from inside the relay queue. `crm.warehouse_snapshot` (0058) answers
both.

**This one is proven against a real `operate-server`, not a fixture.** The ERP is seeded with
three warehouses through its own HTTP API, and the CRM pulls them in with the shipped
`SnapshotRefresher` — the same class the scheduler's `snapshot_full` job calls:

```
ok: synced 3 warehouse(s) from the live ERP: DEPOT-1=active DEPOT-2=active DEPOT-X=closed
```

Then, at the live server, through the API binary:

```
ok: a receipt from a depot the ERP does not have is refused at the point of entry, not by a
    dead letter                        (422 no ERP warehouse wh-invented in this tenant's list)
ok: and one the ERP says is closed is a conflict — a well-formed request the depot's own
    state refuses                      (409 warehouse DEPOT-X is closed, not active)
ok: and neither refusal left a movement or a mirror behind — the check runs before the insert
```

And through the scheduler binary, which is what keeps the list current in production:

```
ok: and crm.warehouse_snapshot too — the scheduler is what keeps a return's destinations
    current                            (DEPOT-1=active DEPOT-2=active DEPOT-X=closed)
```

**The case that was impossible, in a third browser profile.** A rep who received every unit
she holds by transfer, with no receipt of her own, returns it:

```
ok: the receiving rep has no receipt of her own — every unit she holds arrived by transfer
ok: the same two open depots are offered to her
ok: with NOTHING pre-selected, because no depot has a claim to be the default
ok: and the screen says why she has to pick
ok: a return with no depot chosen is refused at the keyboard
ok: and the quantity she typed is still in the box
ok: the queued return carries the depot SHE picked, not the one the lot's history names
ok: two returns in the ledger for this run
ok: and the second is addressed to a depot that never sent this material anywhere —
    which was impossible before the list existed
ok: and she still has no receipt of her own — the depot list is what made the return
    possible, not a backdated history
ok: and every depot named by a movement in this run is one the ERP's own list has
```

### What the existing guards caught

- **`refreshAll` was enumerating the snapshot names a second time** — `["product", "rep",
  "account"]`, hard-coded beside the projection registry. A fourth snapshot could be
  declared, projected, migrated and tested and still never be refreshed, because the only
  job that drives all of them had its own list. Now derived from `PROJECTIONS`, with a test
  pinning the order. The one real defect in existing code this increment found, and writing
  the fourth snapshot is what found it.
- **0051's retention register went red within the minute.** Five of its assertions fail when
  a tenant-scoped table has no disposition, because silence is not `none` — so the new table
  arrived with its decision (`erase`, for the reason the other three snapshots carry: a copy
  of ERP master data we were only ever a cache for).
- **Not a foreign key, and the sweep is why.** A composite FK from the ledger into the
  snapshot was the first thing to reach for; it would break `deleteStale` the moment a depot
  closed and vanished upstream — `RESTRICT` pins the row and the refresh fails, `CASCADE`
  deletes custody history, `SET NULL` violates `sample_tx_warehouse_fields`. The rule is a
  check at the moment of the write, so a movement keeps its destination for ever.

### What is still not built

The depot list is only as fresh as the snapshot — one opened five minutes ago is not yet
addressable, one closed five minutes ago is still offered, and `crm.snapshot_freshness`
carries the age with no screen showing it. A receipt still has no screen at all, so nobody
picks a depot for one. A count covers only the lots the device has cached. The depot picker
and the peer picker are both a plain select of the first 500 rows; both routes take a `?q=`
filter and no screen uses it yet. Roughly 71 of the 106 routes have no screen.

## A policy change is a record

*2026-10-09, same script. `pnpm client:verify` is 248 checks.*

0023's header named the debt it was clearing in two clauses: `crm.disposal_policy` was
"settable only by someone with a psql prompt — which in practice means settable by anyone
with the application password, **with no record of who changed what**". It built the role
model and answered the first. The write was still `UPDATE crm.disposal_policy SET grace_days
= 7`, which moves a timestamp and records nothing — so a deadline loosened last Tuesday by
somebody who has since lost the role read exactly like one that had stood for a year.

0059 makes the policy row a projection of an append-only log, which is 0018's own arrangement
between a holding and the custody ledger. The three properties that matter are all the
database refusing something, and all three were measured against a real Postgres before any
screen existed:

```
ok: refuses a direct UPDATE of the policy, which is what makes the log the record
ok: refuses an upsert that smuggles the change into its DO UPDATE clause
ok: is append-only: a change cannot be edited or deleted afterwards
ok: stamps the previous value itself, so the log cannot be made to lie
ok: creates the policy at the defaults and refuses a policy created at a value nobody set
ok: still allows the policy row to be deleted, because a tenant erasure must
```

**In the browser**, the first administrative screen this app has had — and the first consumer
of `GET /v1/me/roles`, which has carried "so a client can decide which admin screens to show"
in its own comment since 0023 with nobody reading it:

```
ok: the rep is shown the deadline they are held to        (30 day(s) to dispose of expired stock)
ok: and told nobody has changed it — printed as itself, not as a blank where a name would go
ok: and the compliance officer is offered the change — the roles route decides, not a guess
ok: the form opens on what is in force rather than on empty boxes
ok: a change with no reason is refused at the keyboard
ok: and the typed grace period is still in the box
ok: with nothing recorded, so a refused change leaves no trace to explain away
ok: carrying what the grace period WAS — stamped by the database, not claimed by the client
ok: attributed to the officer in the token, never to a name in the body
ok: the UPDATE this write used to be is refused by the database
ok: with the history reading as a change rather than as a value   (30 → 7 day(s))
```

And the rep who may not:

```
ok: a rep with no grant sees the same rule
ok: and who set it, because it is the rule she is measured against
ok: but is offered no way to change it
ok: and the server refuses her even when the screen is bypassed — the grant is the rule,
    not the button                                                (403, naming `compliance`)
```

### What the guards and the gate caught

- **A `FOR EACH ROW` trigger cannot refuse an UPDATE that matches nothing.** The first draft
  of the direct-UPDATE test ran against a tenant whose policy row had been deleted by the
  fixture, so the statement matched zero rows, no row trigger fired, and the test passed
  while proving the opposite of its own name.
- **A defect I introduced while fixing a smaller one.** The form is opened on the LIVE
  values, because an officer deciding from a screen that says thirty days while a colleague
  moved it to seven an hour ago is reasoning about a rule that is not in force. The first
  version opened the form and refreshed behind it — and a refresh re-renders, so anybody who
  started typing in the beat before it landed had their input discarded: the exact defect
  `formDraft` was built to prevent, reintroduced by the thing meant to make the form
  accurate. The read now happens strictly before the form exists.
- **A fourth wait on something already true**, and the gate has now caught this shape three
  times. The policy section renders either way — "this device has not been told the tenant's
  disposal policy yet" until the read answers — so waiting on the heading was true before
  the fetch that fills it. It passed on the officer's screen by luck and failed on the other
  rep's, which is the honest outcome.
- **0051's register demanded a decision for the new table** before anything else would pass,
  and the honest answer is `undecided` with the question written out: the record that a named
  employee changed a regulated deadline follows whatever is decided for `disposal_obligation`
  and has to be decided *with* it, because retaining either alone leaves a record nobody can
  read. Twenty undecided dispositions now, not nineteen.
- **The composite-key guard refused the new reference** until it was `(tenant_id, changed_by)`
  and had a live cross-tenant probe, as it has for every reference since 0035.

### What is still not built

The promo auto-write-off switch is the one setting here that lets a job take material off a
balance, and nothing guards it beyond the role and the log — four eyes is the obvious
candidate and is not built. The device shows the last five changes with no way to page
further. Roughly 70 of the 106 routes have no screen.

## Who opened this route out of the tenant

*2026-10-10, `./scripts/verify-live-erp.sh`. The live-ERP gate is 133 checks.*

0023's header named two tables, and the chapter above closed the first. This is the second,
and the more consequential: a disposal policy is a number reps are measured against, while an
endpoint is where a notification GOES — and 0021 is explicit that one "carries a rep's name,
an account id and sometimes a lot number". Adding a row to `crm.notification_endpoint` opens
a route out of the tenant for exactly that, and the row recorded when it was created and
nothing about by whom.

Driven through the API BINARY at a running `operate-server`, because the claim being measured
is that the author comes from the TOKEN and not from the body — which is only true of the
route:

```
ok: an endpoint created with no reason is refused — a route out of the tenant that nobody
    signed for                                                                       (422)
ok: and one that does names the rep in the token, never a name in the body
    (201 created_by=1b9661f7 reason=ops asked for overdue disposals in their…)
ok: turning the signals off is a record with both halves, not an UPDATE that moves a
    timestamp                                            (200 true->false by Ada Lovelace)
ok: and an endpoint typed at a psql prompt with no author is refused by the database itself
```

That last line is the one 0023's header is actually about. This harness's psql runs as the
SUPERUSER — it bypasses row-level security and owns everything — and the refusal still lands,
because a trigger is not a permission.

### The shape, and why it is not one mechanism

Two kinds of fact, so two mechanisms. What an endpoint IS — channel, url, secret_env — has
been frozen for the life of the row since 0049, because a delivery record names the
destination it went to; a frozen fact is row data rather than an event, so the creation's
author and reason join it as columns and 0049's existing freeze covers them. How an endpoint
is TUNED changes over time, so `min_severity`, `kinds`, `enabled` and `description` are a
projection of an append-only log, the same arrangement 0018 uses for a holding over the
custody ledger.

```
ok: records who opened the route and why, and hands both back
ok: refuses an endpoint that names nobody, from raw SQL
ok: refuses to let the creation record be rewritten, in its own words
ok: records an amendment with both halves of every knob
ok: tells a cleared allow-list apart from one nobody mentioned
ok: refuses a direct amendment, which is what makes the log the record
ok: refuses an amendment that changes nothing rather than recording it
ok: is append-only: an amendment cannot be edited or deleted afterwards
```

### What this cost, and what it caught

- **Extending a frozen list exposed a flaw in reusing its message.** 0049's refusal explains
  a destination — "has delivery records naming url = …, so it cannot become …" — and
  measured against a `created_by` rewrite it sends an operator hunting through delivery
  records for a problem that is not there. One list, one trigger, two sentences now.
- **Eight suites inserted endpoint rows directly and seven wiped them.** All of them now
  attribute the row and retire the log first, through two shared helpers rather than eight
  copies — because seven copies of a trigger-disable is how one ends up missing the
  re-enable. Two tests got stronger on the way: the kinds-vocabulary check now arrives by
  the amendment path, which is the only way an allow-list changes at all.
- **A latent defect the churn exposed, unrelated to any of this.** The expense-store suite
  and the notification-retention suite seeded their reps with the same three uuids in
  DIFFERENT tenants. `crm.rep_profile.id` is a global primary key, so whichever ran first
  created them in its tenant and the other got `ON CONFLICT DO NOTHING`, no row, and a
  foreign-key failure on a rep it believed it had seeded. Which suite won depended on file
  order: flaky by construction, and passing on luck for as long as both files existed.

### What is still not built

There is no screen, and the line is principled: the disposal policy is on the device because
every rep is measured against it, while an endpoint list is the third parties a tenant talks
to and belongs in an admin console that does not exist. `crm.notification_policy`,
`crm.notification_prune_guard` and `crm.expense_account_map` are the same shape of
configuration with the same gap — and three bespoke logs is the point at which this should
become one mechanism rather than a fourth copy.

## A configuration change is a record

*2026-10-10, `pnpm client:verify` (272 checks) and `npx vitest run` (97 files / 2,473
tests). The live-ERP gate is unchanged at 133 — nothing here touches the ERP.*

The chapter above ended by naming the condition for building this: "three bespoke logs is the
point at which this should become one mechanism rather than a fourth copy." The third instance
turned out to be two tables — `crm.notification_policy` and `crm.expense_account_map` — so
0061 is the mechanism. One append-only `crm.config_change`, attached with one statement, and
the thing worth verifying live is not the table but the **trigger**: the refusal is a `RAISE`
from a function reading a transaction-local setting, the exemption is a lookup in `pg_attrdef`
with the default cast to the column's own type, and `changed_columns` is computed by comparing
two `jsonb` images of a row. Not one of those can be observed against a fake connection.

It also works the opposite way round from the two logs before it. 0059 and 0060 use
**projection** — the log is the only write path, a direct `UPDATE` is refused outright. This
uses **observation** — the row is written normally and an `AFTER` trigger records what moved,
refusing the write when nobody has said who is making it. Same guarantee, one trigger per
table instead of one apparatus per table, and no store function's signature changes.

### In the browser, through the API, because there is no form

The notification horizons are among the ~70 routes with no screen, so the gate drives the
mechanism rather than a form. The sequence matters and is the whole of what is asserted:

```
ok: reading the probe limits provisions the tenant's policy row              (200)
ok: the row is there                                                           (1)
ok: and nothing was recorded, because a row holding only what a migration declared
    is not a decision anybody made                                             (0)
ok: an UPDATE nobody has signed is refused by the database
    (ERROR: config-change-unattributed: a change to crm.notification_policy must…)
ok: with nothing recorded, so a refused change leaves no trace to explain away (0)
ok: the administrator's signed change is accepted                            (200)
ok: two records for one request — the honest unit is the action, not the statement
ok: both under the one sentence the request carried
ok: attributed to the administrator in the TOKEN — the body never named her
ok: carrying what the cooldown WAS, read from the row rather than claimed
    ({"probe_cooldown_seconds": 120, …})
ok: a request that changes nothing is accepted                               (200)
ok: and recorded nowhere, so the log a reader relies on to be short stays short (2)
ok: both records are on screen                                                 (2)
ok: rendered as the change it was, column name and all
    (probe_cooldown_seconds: 120 → 600 · probe_budget_max_probes: 120 → 40 …)
ok: a rep with no administrator grant gets no configuration-history section at all
ok: and the server refuses her even when the screen is bypassed               (403)
```

Three of those are the ones that cannot be faked. The unsigned `UPDATE` goes through psql as
the **superuser** — bypassing row-level security, owning everything — and the refusal still
lands, because a trigger is not a permission. The `120` in the `before` is the column default
the row was provisioned at and no part of the request mentioned it, so the log's previous
value is the database's rather than the writer's claim. And **one request lands two records**,
because `PUT /v1/admin/notifications/probe-limits` calls two store functions over one row —
which is why attribution is scoped to a block rather than consumed by the first write.

### One assertion sequenced rather than assumed, the same defect two migrations apart

The unsigned-`UPDATE` check passed on its first run having updated nothing. A `FOR EACH ROW`
trigger cannot refuse an `UPDATE` that matches zero rows, and `crm.notification_policy` is
provisioned lazily, so the tenant had no policy row yet. The gate now reads the probe limits
first — which both provisions the row and asserts the exemption background code depends on —
and only then tries the write.

This is exactly the defect the disposal-policy chapter recorded about its own suite. It was
written down, and it happened again anyway, in a different harness. The honest lesson is that
a refusal test needs a row to refuse, and the only way to know there is one is to put it there
in the same breath and count it.

### What the database taught, against a test written expecting the other answer

A `now()` default **is** exempt from attribution; a `gen_random_uuid()` one is not. The rule
compares the stored value against the declared default evaluated now, and `now()` is the
transaction clock — so inside the inserting transaction it re-derives to exactly the value the
column holds, which is precisely what the exemption asks. The scratch-table test was written
expecting a refusal and the database was right. `gen_random_uuid()` never re-derives, so it
reads as chosen and demands an author; a `clock_timestamp()` default would behave the same
way. The failure mode is always a refusal asking who, never a silent exemption.

```
ok: finds nothing chosen in a row holding every declared default
ok: finds the column that differs from its declared default
ok: counts a column with no default as chosen only while it holds a value
ok: whose default cannot be re-derived is never exempt — the rule fails closed
ok: with a transaction-clock default is exempt, because the default re-derives
ok: refuses to attach to a table with no primary key
ok: is idempotent, so a table re-attached is still recorded once per write
```

Those run against **scratch tables**, and that is a deliberate choice rather than convenience:
the two production tables cannot pose any of those questions. Neither has a column with a
volatile default, neither lacks a primary key, and `crm.notification_policy` keys on
`tenant_id` alone — so a suite using only them would be asserting each generic rule against
the one case it happens to meet today. The scratch tables carry `crm.data_disposition` rows
and force row-level security while they exist, because two suites derive their claim from the
live catalog and relying on `fileParallelism: false` is the "it happens to be set" reasoning
this repository has been bitten by before.

### One CI failure that was not this change, and the control that said so

The first run of this commit failed the browser job, and the failure was the FIRST browser
of the run never printing a DevTools URL inside the launcher's thirty-second window —
before any of this increment's code ran. The log carried three
`Failed to connect to the bus: Could not parse server address` lines five seconds apart,
which read exactly like the cause, and the obvious fix was the set of Chrome flags that
stop it reaching for a session bus.

Those flags are not in the fix, because a control run says they are not the cause: Chrome
prints the same three lines on a perfectly healthy start, launching in **140 ms**, with the
same malformed `DBUS_SESSION_BUS_ADDRESS` set deliberately. The whole fix is the timeout —
thirty seconds is simply too tight for a cold Chrome on a runner sharing a disk with a
Postgres container, and a launch window a healthy start can lose to is a gate that fails
for a reason nobody can act on.

This is the same mistake as a flake declared without a root cause, one step earlier: noise
that appears next to a failure is not evidence about the failure. It cost one control run to
tell them apart, and the comment in `scripts/client/cdp.mjs` says so, so the flags are not
added by the next person who reads that log.

### What this cost, and what it caught

- **The guard found two writers no reading of the routes had turned up.**
  `setProbeCooldownSeconds` and `setProbeBudget` also write `crm.notification_policy`. They
  surfaced as a refusal the moment the trigger was attached — the mechanism paying for itself
  before it shipped, because a bespoke fourth log would have covered the writers somebody
  remembered.
- **The no-op refusal was wrong, and a fixture said so.** The first design refused a write
  that moved nothing, copying 0059 and 0060. The expense sweeper's fixture re-upserts
  identical mappings and broke immediately — and it was right to: `PUT
  /v1/admin/expense-accounts/:category` is an upsert, and refusing "make sure this maps to
  6200" because it already does makes an idempotent route non-idempotent. A no-op is now not
  recorded and not refused; the universal half is kept, the opinionated half belongs to the
  route.
- **Eleven suites write configuration, and each now signs.** Where the subject is something
  else, the suite's own tenant helper is wrapped once rather than thirty call sites being
  edited — the signature there is a precondition for writing configuration, not the thing
  under test. Where the subject IS the table, the suite signs with its own named rep and
  asserts on the log. `wipeConfigChanges` joins `wipeEndpoints` as a shared teardown helper,
  because the log names its author `ON DELETE RESTRICT` and five suites delete their reps.
- **The composite-key registry demanded a live cross-tenant probe**, as it has for every key
  since 0035, and the probe is the one case no production path can reach: the log is written
  by a trigger that reads its author from a setting, so nothing ever inserts into it directly.
  The constraint still has to be composite — a referential check runs with row security off,
  so a single-column key would let one tenant's record name a rep in another.
- **0051's register refused the table until it carried a decision**, taking the undecided
  count to 22 of 45 tenant-scoped tables.

### What is still not built

- **Two arrangements now live in the schema.** 0059 and 0060 keep their typed logs on purpose
  — a history a screen renders wants columns, and both of their shapes are already served over
  HTTP — but the rule for choosing between them lives in 0061's header rather than anywhere a
  reader looks first.
- **`crm.config_change`'s own retention disposition is `undecided`**, and the question is real
  rather than paperwork: the log records which ledger account a category posted to, and
  `crm.expense_claim` is retained for seven years under `financial_transactions_7y` with its
  account snapshot. A retained claim whose mapping history was erased is a posting nobody can
  explain.
- **The screen shows five and cannot page**, and takes neither the `table` nor a column
  filter although the route takes the first. For a tenant that changes its settings twice a
  year that is the right size; for one that tunes a prune guard weekly it is not.
- **Nothing is four-eyed.** Item 32's open note still stands for the promo auto-write-off
  switch, and it stands here too: an administrator can re-point an expense category to any
  ledger account alone, and the only thing stopping a quiet redirection of a tenant's spend is
  that the log will say who did it.

## Two people for the dangerous ones

*2026-10-10, `pnpm client:verify` (310 checks) and `npx vitest run` (98 files / 2,514
tests). The live-ERP gate is unchanged at 133 — nothing here touches the ERP.*

The two chapters above end with the same open note in different words. The disposal policy's:
"the promo auto-write-off switch is the one setting here that lets a job remove material from a
balance, and it is guarded by nothing beyond the role and the log — four eyes is the obvious
candidate and is not built." The configuration log's: "an administrator can re-point an expense
category to any ledger account alone, and the only thing stopping a quiet redirection of a
tenant's spend is that the log will say who did it."

**What a log cannot do.** Both of those changes are irreversible in effect while being perfectly
reversible on paper. Turning the switch off does not bring the material back; pointing the
category back does not move the postings. The record says who did it, and the stock is still
gone. So 0062 makes each of them need two different holders of the governing grant — and
nothing else, because 0059's reason for refusing blanket four eyes still holds: a tenant with
one compliance officer must be able to set its own grace period.

### In the browser, on two devices, because the rule is about two people

A single browser profile cannot show a four-eyes rule. Ada asks on hers; Grace approves on her
own, with her own IndexedDB and her own session.

```
ok: the automatic promotional write-off is off, as it ships
ok: one proposal in crm.config_proposal
ok: naming the column that needed a second person              (auto_writeoff_promo)
ok: attributed to the officer in the token, never to a name in the body
ok: with the switch STILL OFF — a 202 that had quietly applied the change would be
    the worst of the three outcomes
ok: the officer who asked is offered no approve button on her own request
ok: only withdraw, which is hers alone — rejecting is somebody else saying no
ok: and she is told why it cannot move: there is no second compliance officer yet
ok: and the server refuses her even when the screen is bypassed            (409)
ok: naming the rule rather than a generic conflict       (four-eyes-same-person)
ok: and nobody was notified, because at that moment nobody could approve it  (0)
ok: the request is withdrawn, by the officer who made it
ok: and the withdrawn one is still in the record, because a second thought is a fact too
ok: the second officer is offered the approval
ok: and not a withdrawal, which belongs to whoever asked
ok: with what it would change, spelled as the database spells it
    (disposal_policy — auto_writeoff_promo: true ← Ada Lovelace …)
ok: the second officer has a notification about it
    (config_change_awaiting_approval|Ada Lovelace needs a second signature on …)
ok: an approval with no reason is refused on the device
ok: the proposal is approved, by the second officer, from her token
ok: and APPLIED — stamped by the write itself, so an approval and the change it
    authorised cannot come apart
ok: the switch is on, which it could not be on one signature
ok: the policy's own log names whoever made the change true          (Grace Hopper)
ok: linked to the proposal structurally, not mentioned in prose
ok: turning it off takes one signature and is applied, not proposed        (200)
ok: the spent approval cannot re-arm it                                   (409)
```

Three of those cannot be faked anywhere else. **The self-approval is refused by the server**,
not only hidden by the screen — a button that produced a 409 would teach the reader to distrust
the screen, and a screen that was the only guard would be no guard. **The approval applies the
change**, in one transaction, so `applied_at` and the switch move together; there is never a
window where an approved proposal exists and the setting has not. And **the spent approval
cannot re-arm it**: one person turns the switch off, which needs nobody, and the same approval
will not put it back.

### The limitation the gate measured rather than assumed

Ada's first request notified **nobody** — correctly, because at that moment nobody else held the
grant. The signal goes to whoever can approve *when a proposal is made*, so a tenant that
appoints its second officer afterwards gets no notification and finds the request in the queue.
The gate asserts the zero case rather than skipping past it, and the chapter's open list carries
it. The first version of this chapter granted the second officer too early and so would have
asserted the happy path and nothing else.

### Three defects found by running it

- **`any_change` fired on a CREATION.** The first live run refused the INSERT that maps a
  tenant's first expense category — the exact write the migration's header promised would stay
  on a single signature, in a header that also claimed the direction vocabulary deliberately
  could not express creation. The missing distinction was not a direction; it was whether
  anything had a previous value.
- **`crm.notification_subject_open` lost a branch.** 0062 rewrote it from 0024's text, which has
  four branches, where the version the database is *running* is 0031's and has five. Every
  notification about a claim the sweeper could not hand over would have pruned at the normal
  horizon while a rep was still owed money. `subject-coverage.contract.test.ts` caught it on the
  first run, because it reads branches out of `pg_proc` rather than out of a file. The lesson is
  about `CREATE OR REPLACE` on a function several migrations have touched: the newest definition
  is not in the file that created it, and there is no way to extend one except to write it
  whole.
- **A `<button>` in a form with no `type` defaults to `submit`.** Approve, reject and withdraw
  sit inside one form, so the first version navigated the page on every click and the decision
  never left the device. The gate caught it as a timeout waiting for a message that could not
  arrive.

### And two corrections to earlier increments

Both were things an earlier comment asserted and nothing measured.

- **`withAttribution` cleared its settings; its own interface comment said it restored them.**
  0061 argued for clearing because "the only thing a restore would buy is nesting, which no
  caller does". 0062 gave it a caller — `withFourEyes` in the test helpers opens a block inside
  suites that already have one — and clearing left every write after it unattributed, arriving
  as a refusal in a test about the expiry sweep. It restores now, and with no enclosing block a
  restore is indistinguishable from a clear, which is why the test that pinned the old behaviour
  is unchanged.
- **Error translation lived in `withAttribution`.** Right for every refusal 0061 knew about, and
  wrong for these: rejecting and withdrawing touch a table that is not under attribution, so
  their routes open no block — and the first version answered **500** to "you cannot reject your
  own proposal", which is a sentence the caller needed and a status that told them to report a
  bug. Translation belongs with the statement that can raise.

### What this cost

- **Ten fixture call sites needed a four-eyed value**, and `withFourEyes` gives them one line
  each. It goes the whole way round — two reps, a proposal through the store function the route
  uses, an approval through the database function — rather than disabling the guard, so every
  suite that needs the switch on exercises the real path to it.
- **A latent coupling surfaced.** Two tests in the expense lifecycle suite mapped `congress` to
  different accounts with the map surviving between them, so whichever ran second was silently
  re-pointing the first one's mapping. It predated the rule and was invisible.
- **Four new live cross-tenant probes** for the composite-key registry, one of which can only be
  driven by raw SQL: the configuration log is written by a trigger that reads its author from a
  setting, so nothing in production inserts into it directly — and the key still has to be
  composite, because a referential check runs with row security off.
- **0051's register refused the table until it carried a decision**, taking the undecided count
  to 23 of 46 tenant-scoped tables.

### What is still not built

- **A proposal made before a second officer exists notifies nobody**, and appointing one later
  sends no signal. The remedy is a sweep that re-raises for newly-eligible deciders, or a signal
  on the grant itself.
- **Nothing expires.** A proposal nobody decides sits pending forever, and a TTL needs a
  decision about what expiry *means* — rejected by the system is not a refusal anybody made.
- **The applier is one branch per table, by hand** — deliberately, because a generic applier
  built from `changes` would be a route that writes arbitrary columns from a request body. But a
  rule added to the register without a branch is an internal error at approval time rather than
  a refusal at migration time.
- **The queue is not paged or filtered**, and `crm.four_eyes_rule` has no screen. For two
  columns across the whole schema both are the right size; neither is a general approval inbox.

## A proposal nobody was told about

*2026-10-10, `./scripts/verify-live-erp.sh` (133 driver checks) and `npx vitest run`
(99 files / 2,526 tests). `pnpm client:verify` is unchanged at 310.*

The chapter above ends with a limitation its own gate **measured**:

```
ok: and nobody was notified, because at that moment nobody could approve it  (0)
```

A notification about a change that takes two people goes to whoever holds the governing grant
*at the moment the proposal is made*. That is right, and the audience **moves** afterwards —
which is the one thing a signal raised once cannot follow. A tenant whose only compliance
officer asks for something reaches nobody, and nothing tells the second officer when one is
appointed next week. An officer appointed into a tenant that already had one is eligible for
everything pending and was told about none of it.

`notify_approvals` (every 15 minutes) answers *who should know about this now* from the live
roster. The route that creates a proposal calls the **same function**, scoped to the one it just
made, so the immediate notice and the catch-up are one sentence rather than two.

### In the deployed scheduler binary, with something real to do

This is now the one job besides the relay and the snapshots whose **work** this gate asserts
rather than merely observing — the limitation this file's header records for the others
("nothing is asserted about what they did, because the rows they act on are not seeded"). §10's
fixture seeds it: two compliance officers, and a proposal pending that only one of them knows
about.

```
ok: and a pending four-eyes proposal is waiting, with two compliance officers to decide it
ok: the scheduler booted and reported a relay_drain tick of its own
ok: notify_approvals told the officer who could decide it —
    {"type":"job_ok","job":"notify_approvals","durationMs":8,
     "detail":"pending=1 notified=1 alreadyKnown=0"}
ok: and the notice is a row in Grace's inbox, naming the proposal it is about
```

The last line is the half a log line cannot prove. `notified=1` is the job's own account of
itself; the row in the right inbox, read from outside the process, is the fact.

### The counters, which are the whole value of the line

```
notify_approvals  pending=1 notified=1 alreadyKnown=0
notify_approvals  BLOCKED=1 pending=1 notified=1 alreadyKnown=0
notify_approvals  BLOCKED=1 UNREPORTABLE=1 pending=1 notified=0 alreadyKnown=0
```

`notified` is zero on a healthy tenant and non-zero **exactly** when the audience moved since
the last tick, which is the state the job exists for. `BLOCKED` is the one condition the product
cannot fix for itself — a proposal nobody in the tenant may decide, waiting on an administrator
to appoint a second holder of the grant — and the sweep tells those administrators what it
*needs* rather than telling them to approve something they may not. `UNREPORTABLE` is the end of
the chain: a tenant whose only administrator proposed an administrator-governed change is both
the person waiting and the only person who could appoint a colleague, so there is nobody to tell
and never will be. Prefixed rather than folded in, like the relay's `LOST=`, so a non-zero value
is legible in a line that is otherwise all zeroes.

### Twelve assertions, every one of them moving the roster

The audience is the subject, so a test that did not change who holds a grant would be asserting
nothing this increment is about.

```
ok: reports zeroes for a tenant with no proposals
ok: says nothing about a decided proposal, however it was decided
ok: tells an officer appointed after the proposal was made
ok: tells each of several newly-eligible officers, exactly once
ok: says nothing new on a second pass, and nothing at all on a hundredth
ok: stops telling an officer whose grant has been revoked
ok: tells the administrators, with the sentence that names what it needs
ok: counts a proposal nobody can approve AND nobody can be told about
ok: stops calling it blocked the moment a second officer exists
ok: treats an administrator's own re-pointing the same way
ok: is never told about this one's proposals            (another tenant)
ok: tells only about the proposal it names              (scoped, as the route calls it)
```

Two of those are worth naming. **"Exactly once" for several officers** depends on
`crm.notification`'s uniqueness being `(tenant_id, recipient, dedup_key)` rather than
`(tenant_id, dedup_key)` — one dedup key, two notices — and the test asserts the key count is
one while both inboxes hold a notice, so a future narrowing of that constraint fails here rather
than silently telling only the first officer. And **"nothing at all on a hundredth"** is the
property that makes a fifteen-minute job safe: the second pass is all `alreadyKnown`, which also
means there is no escalation, recorded as open rather than hidden.

### Two defects of my own, both found by running it

- **The suite's `beforeEach` reset a hand-picked list of grants** and left one behind, so a test
  that appointed one officer saw two and the number it asserted depended on which test had run
  before it. That is the same shape of coupling the previous chapter found in the
  expense-lifecycle suite — written fresh, two increments later, in a suite whose entire subject
  is the roster. It resets every role on every rep now.
- **The gate's new assertion read the wrong log line.** `grep -o '"job":"notify_approvals"…'`
  matched `job_start` first, which ends before `detail` — so it reported a sweep that had
  notified nobody while the `job_ok` line directly beneath it said `notified=1`. And a comment I
  added inside that gate's **unquoted** heredoc used backticks, which are command substitution:
  the run failed with `notify_approvals: command not found`.

### What is still not built

- **No escalation.** One notice per person per proposal, forever. A weekly reminder needs a dedup
  key carrying a period, which is nagging by construction; the honest alternative is an age in
  the queue read on a screen rather than pushed.
- **A blocked proposal still needs somebody to read the log line.** `BLOCKED` and `UNREPORTABLE`
  are in the scheduler's output and in no screen and no route. An operator watching a tenant
  sees them; an administrator inside it sees `eligible_deciders: 0` per proposal, which is the
  same fact one proposal at a time.
- **Nothing expires**, which the previous chapter already carried and this does not change.
- **The sweep is per tenant per tick**, like every other job here, so a deployment with thousands
  of tenants runs thousands of queries that almost always return nothing. That is the
  scheduler's shape rather than this job's — and this is the first job cheap enough that one
  cross-tenant query would have been a plausible alternative.

## A deadline is not a reminder

*2026-10-10, `./scripts/verify-live-erp.sh` (133 driver checks), `pnpm client:verify`
(315 checks) and `npx vitest run` (99 files / 2,537 tests).*

The chapter above closed by arguing against the obvious fix, and the argument was right:

> **No escalation.** One notice per person per proposal, forever. A weekly reminder would need a
> dedup key carrying a period, which is nagging by construction, and the honest alternative is
> an age in the queue read on a screen rather than pushed.

A proposal made in March is still pending in December; its notice was read and forgotten in
March. Sending the same sentence again on a cadence does not fix that — it trains a reader to
ignore the kind.

**Escalation is a state change, not a cadence**, and this schema already had the shape. 0020's
disposal obligation has a `due_by` stamped at discovery and a *second* kind for crossing it, at
`urgent`, raised once. One-for-one: `decide_by` stamped when a proposal is made,
`config_change_approval_overdue` when it passes. Two states, two notices, per person, ever — and
the escalation says so in its own words, *"This is the only reminder: nobody will be told
again."*

### In the deployed scheduler, with a deadline already past

§10's fixture now leaves the proposal two days overdue, so the binary has both facts to raise.

```
ok: and its deadline is two days past, so the sweep has an escalation to raise as well
ok: notify_approvals told the officer who could decide it —
    {"type":"job_ok","job":"notify_approvals",
     "detail":"ESCALATED=1 pending=1 overdue=1 notified=2 alreadyKnown=0"}
ok: and escalated it, once, because its deadline had passed
ok: and both notices are rows in Grace's inbox — the request, and that it is overdue
ok: and the escalation is urgent, where the first notice was a warning
```

`notified=2` for one proposal, because it is two facts. The last two lines are the half a log
line cannot prove: both *kinds* in the right inbox, and the severity of each — a second kind
rather than a louder first one is what lets an operator route the escalation somewhere the
request does not go.

**Simulating a week passing meant turning two guarantees off, explicitly.** 0064 stamps the
deadline on INSERT and freezes it on UPDATE, so the gate disables the table's user triggers,
back-dates `decide_by`, and re-enables them — which is what a fixture undoing a guarantee should
look like. The contract suite does it the honest way round instead, by **injecting a clock** into
the sweep, as every other sweep here is tested; the claim in *this* file is about a deployed
binary reading the wall clock, which cannot be told otherwise.

### Seven more assertions, every one of them crossing the deadline

```
ok: says nothing while the deadline is in the future            (six days is inside it)
ok: escalates once it has passed, to everybody who could have acted
ok: carries the age and says it will not be sent again
ok: escalates exactly once, however many ticks follow           (day 8, 9, and 400)
ok: escalates a blocked proposal to the administrators too, in one notice
ok: never escalates a decided proposal, however long it took
ok: escalates to an officer appointed after the deadline had already passed
```

The fourth is the property the whole design turns on: day 9 and day 400 raise nothing. The last
is the case the two increments compose into — an officer appointed after the deadline has passed
gets *both* facts in one pass, and has missed neither.

Two more in the four-eyes suite pin the deadline itself: a proposal **is given** a seven-day
deadline it did not choose and cannot have moved (`config-proposal-frozen: … and when it is
due`), and a raw INSERT naming `decide_by` a century out is **overwritten**. That one is 0059's
rule for a policy change's `from` columns applied to a date — not a four-eyes bypass, but a
deadline set to the next century silently disables the escalation, which is the same idea in a
quieter coat. It also pins the two copies of "seven days" (the column default and the trigger's
literal) against each other.

### One defect, in the thing I had just finished arguing for

The escalation branch spread the shared notice fields and overrode the severity, the sentence and
the dedup key — **and not the kind**. So an `urgent` escalation went out as
`config_change_awaiting_approval`: precisely the kind an operator routes somewhere quiet. Every
counter said the right thing while the notice said the wrong one, and it was caught only because
the suite classifies notices **by kind** rather than counting them. A test that had asserted
`escalated: 1` and stopped would have passed.

### On the screen, which is the other half of the same note

"An age in the queue read on a screen rather than pushed" — so the queue carries the date and the
server's own `overdue` verdict:

```
ok: and when it should be decided by      (… Due by 2026-10-17. …)
ok: and it is not overdue, because it is not
ok: the heading counts what is late, because a reader scanning three rows does not notice
    an order                              (Waiting for a second signature (1, 1 overdue))
ok: and the row says since when, because OVERDUE without a date is a scolding
ok: and says there will be no second reminder, which is the whole design rather than a
    limitation
```

`overdue` is computed in SQL against the server's clock rather than by the reader, so a phone
with a wrong clock cannot put a red flag on one screen and not another.

### What is still not built

- **Nothing expires**, which 0062 recorded and this does not change: "a TTL needs a decision
  about what expiry *means* — rejected by the system is not a refusal anybody made". The deadline
  takes most of an expiry's value without inventing one, and that is now the only thing an expiry
  would still buy.
- **No per-rule window.** One number for both rules. A proposal may span columns, so two
  deadlines would need a `min()` and a decision about the mixed case; when something wants two it
  is a column on `crm.four_eyes_rule` rather than a redesign.
- **No extension.** Reject-and-re-propose is the exit — correct, and three actions where an
  operator wanted one.
- **The escalation is in-app and webhook only.** ~~There is still no email or SMS sender here~~
  — **wrong when written; see the next chapter.** `SmtpSender` had been a real SMTP client,
  exercised against a real server, since the email-channel increment, and the scheduler binary
  had constructed it since the relay options landed. What was actually missing was narrower: an
  email went to a tenant's ENDPOINT, and an endpoint is one frozen mailbox for everybody.

## A notification is addressed to a person. An email was not.

*2026-10-11, `./scripts/verify-live-erp.sh` (141 driver checks, including a real SMTP server),
`pnpm client:verify` (329 checks) and `npx vitest run` (100 files / 2,581 tests). The
migration runner is green on a fresh database with 65 migrations.*

**The correction first.** The closing note above said this repository had no email sender. It
had one. The sentence was written from memory rather than from the code, which is the one
failure this file exists to record — and it survived a whole increment and shipped in two
documents before anyone read the code it described. The habit that catches this is the one that
found the real gap: open the file before writing down what it lacks.

**The real gap**, which nothing above SQL could close:

- `crm.notification` is addressed to a PERSON — `recipient_rep_profile_id`, NOT NULL.
- `crm.notification_delivery` pairs that notification with an ENDPOINT, and endpoints are per
  TENANT: the raise fans out to every enabled row.
- For `channel = 'email'` the destination is the endpoint's own `url`, one `mailto:` frozen for
  the life of the row.

So every rep's signals went to the same mailbox. For the case email exists to serve — the
`urgent` escalation above, whose whole premise is reaching somebody who has not opened the app in
a week — a shared ops mailbox is the wrong destination: nobody is personally addressed, so nobody
is personally responsible.

And **`crm.rep_profile.work_email_hint` had sat in the schema since 0003 with no consumer in any
TypeScript**, while 0003 forbids it being load-bearing in as many words: "it changes on marriage,
rebrand and domain migration, and must never be the join key". So the hint became a SUGGESTION an
administrator confirms, and the thing a notification is sent to is a separate, attributed fact.

### In the deployed binary, against a real SMTP server

The gate starts a real SMTP server in a **process of its own** — so the mail crosses a socket
between two processes rather than being an object the gate and the sender share — demanding
`AUTH PLAIN` rather than merely offering it, and boots the shipped scheduler with the `SMTP_*`
variables exactly as `deploy/docker-compose.yml` spells them:

```
ok: a real SMTP server is listening on 127.0.0.1:42371, demanding AUTH PLAIN
ok: the scheduler registered both mail channels
    {"type":"senders","channels":["webhook","email","email_recipient"]}
ok: notify_dispatch delivered it
    {"job":"notify_dispatch","detail":"claimed=1 delivered=1 retried=0 dead=0 pending=0"}
ok: and the delivery row records the marker url AND the mailbox it was actually addressed to
```

Then the bytes that arrived, which is the one thing a sender cannot be wrong about and still
pass:

```
ok: the relay received exactly one message — the urgent escalation, and nothing the first
    notice should not have sent                                            (messages=1)
ok: and RCPT TO names Grace's own mailbox, which the endpoint row does not contain
                                               (rcptTo=["grace@live.example.test"])
ok: the To: header agrees with the envelope, so a human reading the mail sees who it was for
ok: the subject is the overdue approval, not the first notice — the escalation is a second
    KIND and only it is urgent
ok: and the body names the recipient, which is the footer the composed message carries
ok: carrying the delivery id, so the mail and the row in the database are the same push
ok: the binary authenticated to the relay with the password CRM_SMTP_PASSWORD holds, which
    the endpoint named by variable and never by value
ok: and closed the conversation rather than dropping the socket                 (last="QUIT")
```

The endpoint's `url` on this channel is the literal marker `mailto:*`, so **the address cannot
have come from the endpoint row.** That is the whole claim, and it is the one a recorded-SQL fake
could not have made: before this, every officer in the tenant would have been mailed at whichever
single `mailto:` the endpoint was frozen to.

The fixture also proves the guard is demanded rather than merely satisfied — the same INSERT with
no attribution block open has to be refused, or the attributed one says nothing:

```
ok: and an email_recipient endpoint exists, with grace@live.example.test as Grace's own mailbox
ok: and the same write with nobody named is refused by the database
```

### In a real browser, because the hint has to reach a box a human presses

Two of the three things that matter here can only be seen in a browser. The hint reaching a
**form field** rather than a code path is the point of keeping 0003's rule; and the button sits
inside a form, where a `<button>` with no `type` defaults to `submit` — the trap the four-eyes
chapter learned by watching the page navigate and the write never leave the device.

```
ok: the administrator is shown how many reps can be emailed, and it is none
                                                   (Notification addresses (0/2))
ok: and told that no endpoint uses one yet, so the list is work and not an alarm
ok: with the ERP's guess named as a guess, for her to confirm or replace
ok: and the guess fills the box, which is where 0003's hint is allowed to go
                                                   (value="ada@erp.example.test")
ok: the typed address survives the refusal, so nobody retypes twelve of them
ok: and nothing was written
ok: the destination is a row, and it is what she typed rather than what the ERP guessed
ok: recorded as a configuration change (0061)
ok: attributed to the rep in the token, never a name in a body
ok: with her own sentence, which the database refused to take the write without
ok: the rep is told where their own signals go
ok: and the "nowhere" wording is gone now that there is somewhere
ok: the count moved                                (Notification addresses (1/2))
ok: and she is off the to-do list, because she is no longer a gap
```

The address she sets is deliberately **not** the ERP's guess. Correcting what the Employee record
says is the ordinary case, and a chapter that only ever confirmed the hint would not have shown
that the box is a box.

### Two decisions worth recording, because both had a tempting opposite

**A withdrawal is an amendment, not a deletion.** The obvious shape is `NOT NULL` and a DELETE.
It is wrong here for a reason that constrains every table joining 0061: `crm.record_config_change`
fires `AFTER INSERT OR UPDATE` and reads `NEW`, so a DELETE is neither attributed nor recorded.
Removing somebody's mailbox that way would be the one change to this table that nobody signed and
nothing logged — the hole 0060 and 0061 exist to close, reopened at the end that matters, since
"stop telling this person" is as consequential as "start".

**A recipient with no address produces no delivery, and is counted.** A `dead` row saying "this
rep has no notification address" is better evidence and worse behaviour: it would be re-created
and re-killed on every raise, forever, filling the one table 0046 exists to keep honest with rows
describing a configuration gap rather than a push. So the raise counts it, and
`GET /v1/admin/notify-addresses` is the to-do list — the same shape as the unmapped-category list,
which is Finance's.

### One thing I got wrong and the candidate table caught

The store's address check first called `isMailbox` and described it as "deliberately stricter"
than 0065's CHECK. It is not stricter; it is *different*. `isMailbox` admits a dotless domain
(`rep@localhost`) and the column does not, so that address would have been stored happily by the
store and refused by the CHECK — a 500 for something an administrator typed. The column's regex
admits angle brackets and a display name, which `isMailbox` refuses, so an address passing only
the column would have dead-lettered every delivery forever. Both rules are now applied, and the
suite compares the TypeScript copy with the CHECK **by behaviour** rather than by text — twelve
candidates through both, the database's verdict as ground truth, because the column's POSIX
character classes are not JavaScript's and no string comparison of the two means anything.

### What is still not built

- **No per-rep opt-out, and no per-user quiet hours.** Consistent with the rest of the
  notification stack, which has neither, rather than a new gap: an administrator withdraws a
  destination, a rep cannot.
- **One mailbox per rep.** A second would be a second verdict per signal with nowhere to record
  which bounced, which is 0029's reason for one mailbox per endpoint.
- **Nothing re-resolves an address.** A delivery already enqueued keeps the mailbox it was
  written with — deliberate, because the record must stay true — so correcting a typo does not
  rescue the notice already queued to the wrong address. It dead-letters, and the to-do list will
  not flag the rep, because they have an address now.
- **Still no SMS, push or voice sender**, and still no provider webhook feeding bounces into the
  suppression table that exists for exactly that. The seam is two instances of one class over one
  relay config, so a third channel is a class and not a redesign.
- **A `dead` delivery does not say the address was wrong** in any way a query can group by:
  `last_error` carries the relay's sentence as text. A bounce taxonomy is the suppression work
  above, not this.

## The orphan check Q1 promised

*2026-10-12, `./scripts/verify-live-erp.sh` (141 driver checks plus the shell's own),
`pnpm client:verify` (329 checks) and `npx vitest run` (101 files / 2,610 tests). The migration
runner is green on a fresh database with 66 migrations.*

ADR-0001 Q1 chose "3-degraded" over migrating the ERP to typed columns, and the answer was not
"no foreign keys":

> **3-degraded.** No FKs; ACL-enforced integrity **plus a nightly orphan check**.

`crm.referential_check_run` has existed since migration 0005 to hold the results — with a partial
index on `orphan_count > 0` and a header naming the only two things an orphan can be — and
nothing wrote a row for sixty-one migrations.

### The objection that kept it unbuilt, and why it only killed the obvious design

The open row was honest about why:

> what it should CHECK is a real question: a snapshot row naming an ERP record that no longer
> exists is the obvious case and is also the expected steady state of a full sweep against a
> system that keeps no per-record tombstone, so an orphan count that is always non-zero teaches
> nobody anything.

That is correct, and it is an argument against checking the **snapshots** against the ERP. The
snapshots are a mirror of somebody else's master data; drift is the design, and `deleteStale` is
what reconciles it. The check that earns its place runs the other way round — the CRM's **own
rows** against the CRM's **own mirror**, which the ACL validated against when the row was
written. `crm.visit.erp_account_id` is NOT NULL and was checked against `crm.account_snapshot`;
`crm.sample_lot.erp_item_id` against `crm.product_snapshot`. So a row its own snapshot cannot
resolve is not a steady state. It is 0005's two cases exactly, and both want a human.

### In the deployed binary, against a mirror the live ERP filled

```
ok: referential_check ran and found nothing wrong
    {"job":"referential_check","durationMs":23,"detail":"references=10 clean=10"}
ok: and crm.referential_check_run holds its findings at last            (10 rows, 1 verdict: clean)
ok: sample_lot.erp_item_id resolves against the mirror the live ERP filled
                                                           (clean checked=1 age=0)
ok: and the sweep examined 3 row(s) in total, so its verdicts are about something
ok: and every crm.erp_record_id column in the schema is declared in crm.erp_reference_register
```

The scheduler's tenth job, booted as `deploy/docker-compose.yml` boots it, writing the first rows
that table has ever held — and the mirror it resolved against was filled by the same process from
the live ERP on an earlier tick, which is the part the contract suite cannot reach.

### The correction that cost the most, because it is the oldest mistake in this file

The first version of this section asserted `clean` on `visit.erp_account_id`, on the strength of a
comment of mine saying the gate had seeded a visit against an account the ERP serves. **It had
not** — this gate records a sample *receipt*. The assertion passed, with `checked=0`: a clean
verdict over zero rows, which is not a claim about anything. It is the same shape as the
`updated_at` fixture that made six tests green against code that always threw, and as the
`work_email_hint` provenance 0065 corrected: a fact attributed to something that could not have
supplied it.

It now asserts the reference that really has rows, demands a non-zero `checked_count` by name, and
adds a second assertion that the whole sweep examined something — because ten vacuous `clean`
verdicts would have satisfied every other line above.

### The fail-closed rule, which is what separates this from a liar

Every row would read as an orphan against a mirror that has never synced, and most would against
one a week behind. So a reference whose mirror is `never_synced`, or stale past the tenant's own
`block_after_seconds`, is recorded `unverifiable` and counts **nothing** — a CHECK constraint
enforces the pairing, so a run cannot claim a count it did not take.

A merely **stale** mirror is still counted, with its age recorded. A check that refused past the
*warn* threshold would be unverifiable on most real deployments most of the time, which is a check
nobody reads; the age is what lets an operator tell "the ERP deleted it" from "our mirror is
behind", and that is the first question anybody asks about an orphan.

### The register, because a check is only as good as its completeness

A runner driven by a list in TypeScript is a list that goes stale the first time somebody adds a
column — which is how this table came to be empty in the first place. 0051 solved this shape
already, so 0066 is that solution for a different population: every column of the
`crm.erp_record_id` domain needs a row in `crm.erp_reference_register`, and
`crm.unregistered_erp_references()` derives the gap from `pg_catalog`.

| | count | |
| --- | --- | --- |
| checkable references | 10 | a mirror can answer for them |
| references with no mirror | 7 | declared **with the question** each waits on |
| mirror keys | 4 | what the others are checked against |
| the CRM's own ids | 2 | nothing is there until the write lands |

The seven are the interesting number. A reference with no mirror is declared with its question
rather than omitted, so "we cannot check this one" is in the register instead of being the silence
that looks like completeness — and three of them are contacts, where the third matters most: a
sample disbursed to a contact the ERP cannot identify is a custody record with a gap in it.

### One defect, of the kind only running it finds

`array_agg` over the `crm.erp_record_id` **domain** comes back from node-postgres as the literal
string `{acct-1,acct-2}` — the driver has no parser registered for a domain's array type. The row
shape is declared rather than inferred, so TypeScript was perfectly happy and `.slice()` threw at
runtime. A `::text` cast fixes it. This is the third time in this file that a type-inference
difference between what the SQL says and what the driver does has been invisible to every offline
assertion.

### What is still not built

- **Seven questions that are not an engineer's to answer**, listed above and in the register with
  their own text.
- **The check reports and never heals**, which is 0005's rule and stays deliberate — but nothing
  yet helps an operator act on a finding beyond the sample of ids.
- **A reference with no rows reads `clean`**, which is true of an empty table and is not a claim
  about the schema. `checked_count` tells them apart; nothing makes them *look* different.
- **The cadence is forced rather than chosen.** Daily, because the only thing that observes an ERP
  deletion is `snapshot_full`, which is daily because the ERP keeps no tombstones. Q9's webhook
  producer would make both a fallback rather than the signal.

## A receipt nobody re-checks

*2026-10-12, `./scripts/verify-live-erp.sh`, `pnpm client:verify` (329 checks) and
`npx vitest run` (102 files / 2,637 tests). The migration runner is green on a fresh database
with 67 migrations.*

0052 writes a cryptographic receipt when a tenant is erased. 0054 versioned the manifest format
so one stays checkable for as long as it is kept. Both tables are append-only. `verifyTombstone`
recomputes both hashes and is pure. **Nothing ever called it** except an operator typing
`crm-erasure receipts <tenant>`.

### The decision that was missing, and why it is answerable

ADR-0001 recorded the blocker instead of guessing:

> a receipt that no longer recomputes is either a bug in our own canonicalisation or evidence
> that somebody with database access rewrote a deletion record, and those want very different
> responses… a job that cried wolf about its own hashing bug would be worse than no job.

A **known-answer self-test** settles it. Before a single stored receipt is read, the sweep hashes
a committed vector — one expected digest per entry in `MANIFEST_VERSIONS` — and compares. A
hashing bug cannot hide from a known-answer test, and no amount of tampering with stored rows can
make one fail.

| | verdict | |
| --- | --- | --- |
| self-test fails | `self_test_failed` | this build cannot hash. **Nothing is read** |
| all of a version fail | `unreproducible` | a format change shipped under an existing version |
| some fail, siblings pass | `tampered` | a row was rewritten after it was written |
| nothing fails | `verified` | |

The cohort carries the third arm: *one of forty failed* is not a shape a bug can produce, because
a bug does not pick rows. The one arguable boundary — a version holding a single receipt, where
there is no sibling to compare against — is decided towards `unreproducible`, because accusing
somebody of rewriting a record on that evidence is the wolf-crying the row refused.

### The structural problem, which is why this increment is two things

A receipt belongs to a tenant that has been **erased**, and `activeTenants` is
`status = 'active'` — deliberately, because 0050's whole point is that a deleted tenant's
background work stops. **So no per-tenant job can ever reach a receipt.** The alternative was
putting a deleted tenant back into the loop 0050 took it out of.

So 0067 adds the concept that was missing: `crm.platform_job`, which is `crm.scheduled_job` with
the tenant taken out — work about the deployment rather than about anybody's data. Where the
per-tenant claim races on a row per tenant, this one races on one row for the whole deployment,
which is why the claim-time advance under `FOR UPDATE SKIP LOCKED` is doing more work here.

### In the deployed binary

```
ok: receipt_verify ran as platform work and its self-test passed
    {"type":"platform_job_ok","job":"receipt_verify","durationMs":5,
     "detail":"verdict=verified tenants=1 receipts=0"}
ok: and the stored run records the self-test this build actually passed
                                                      (verified selftest=ok,ok)
ok: and crm.platform_job carries the answer on the row
                                   (ok failures=0 detail=verdict=verified ten…)
```

**`receipts=0` is vacuous and is said so.** The gate's tenant has never been erased, so there is
nothing to verify — the lesson from the previous chapter, applied before it could be repeated.
What is **not** vacuous is the rest of the line: a deployed binary really reproduced the committed
digests before looking at anything, which is the entire mechanism that lets a rewritten row be
told from our own bug. And `last_detail` on the job row is a column the per-tenant table
deliberately does not have: one row for the whole deployment, whose most recent answer about the
erasure evidence should be readable without finding the log.

The tampering itself is proven in the contract suite, where it can be *done*: a receipt is written
with correct hashes, a second one beside it, and then the first is rewritten with its append-only
triggers explicitly disabled — which is the honest shape rather than a workaround, since the
threat this job exists for is precisely somebody who is not the application role. The verdict
comes back `tampered` and names the sibling that passed.

### Nobody is notified, and that is not an oversight

`crm.notification` is addressed to a rep and endpoints are per tenant. A deleted tenant has no
reps, and telling every live tenant's administrators about another tenant's erasure receipt would
be the cross-tenant disclosure the erasure exists to prevent. So the channel for a platform
finding is the process's own log line — `TAMPERED=` in capitals, first on the line, for a shipper
to alert on — plus the row and `GET /v1/admin/integrity/receipts`, which carries a receipt id and
a tenant id and **nothing from inside a receipt**. The exclusion this package used to have was
right about the thing that still matters: "the tenant's own API is precisely the surface that must
not answer questions about its data."

### The audit caught its own case, twice

`@crm/erasure` and `@crm/sync` were both excluded from the error-mapping audit on the **grounded**
claim "not a dependency of @crm/api". The routes in these two chapters made them both
dependencies, so the test failed the same day rather than leaving two packages' errors unmapped
behind sentences that had gone stale. Five error classes now carry explicit decisions, and
`ErasureRefusedError` needed a `PROBE_ARGS` entry because its constructor reads
`plan.refusals.length` — which the audit refuses to let anybody paper over with a
`DELIBERATELY_INTERNAL` line, in those words.

### And the CI failure that followed, which was not a flake

0066's commit went red on `build-and-test` with one failure, in a test it had not touched:

```
× channel coverage, per tick > reports a recovery too, because that is also news
  → the given combination of arguments (undefined and string) is invalid for this assertion
```

That sentence is true about the assertion and says **nothing** about the scheduler, which is
this file's oldest lesson — the deploy gate "printed its verdict and no evidence" and stayed red
for 33 runs. `expect(undefined).toContain(string)` means the array the test indexed was short:
a tick whose `notify_dispatch` job ERRORED pushed no line, and the helper collected only
successes.

It did not reproduce — three full runs on a freshly provisioned database, eight runs of the file
alone, all green — so the honest move was to find the mechanism rather than re-run until it
passed. The mechanism is real and it is in the code 0066 added to: **`tickTenant` already holds a
pool connection for the whole tenant, and every job case opened a second one on top of it.** Six
of them did. The held client sits between `withTenantContext` blocks and is not inside a
transaction, so the second connection bought nothing — and what it cost is reachable: a hundred
test files in parallel against one server hit `too many clients`, the job dies that way, and it
vanishes from the line an assertion is counting. The CI log for that run contains two
connection-level `FATAL`s of its own.

So `execute` now takes the client the tick already holds and the six extra connections are gone,
halving this process's connection peak per tenant tick. And the helper captures `job_error` and
`tick_error` as well as `job_ok`, and asserts one line per tick with the array in the message —
so the next recurrence names itself instead of reporting an assertion's type confusion.

### And then it went red again, for a reason only a clean checkout can see

`Cannot find module '@crm/erasure' or its corresponding type declarations.` — all four CI jobs,
on code that typechecked clean locally three times over. Nothing was wrong with the code. Two
lists had drifted:

- `pnpm -r build` and `npx tsc -p packages/api` build in the order the **PNPM** graph gives, so a
  dependency's `dist/` is already there by the time anything needs it. That is why this is
  invisible locally.
- `pnpm typecheck` is `tsc --build --force`, which orders by **`references`** in `tsconfig.json`
  and knows nothing about `package.json`. An unreferenced dependency has no `dist/`, and a package
  whose `types` points into `dist/` then resolves to nothing.

Three tsconfigs were missing a reference. But the instance is the smaller half: this is the
**third** pair of lists in this repository that has to agree — `JOB_NAMES`/`crm.scheduled_jobs()`
and `NOTIFICATION_KINDS`/`crm.notification_kinds()` are the others — and both of those have a test
that fails the day they part. This one had nothing. It does now
(`project-references.contract.test.ts`), derived from the files rather than restating either side,
and it found a real undeclared exclusion the moment it was written: `apps/field` depends on
`@crm/client` with no reference and is in no root build, because `composite: false` means it
*cannot be* a project reference and `moduleResolution: Bundler` means it does not need one. That
was true and nowhere written down, so it is now a `NOT_IN_THE_BUILD` entry with its reason — and
the exclusion list itself is checked for naming something real, which is the rule
`crm.data_disposition`'s trigger applies to its own register.

### What is still not built

- **No platform notification channel at all.** A `tampered` finding reaches a log line, a row and
  a route. Giving the CRM one means deciding who the deployment's *operator* is in a multi-tenant
  product, which is a real question and not this increment's.
- **The window is a day**, and what that costs is a day in which evidence of a rewritten deletion
  record sits unreported. The real answer is an append-only guarantee the application role cannot
  defeat.
- **The self-test covers the manifest and not the proof.** The proof commits to who did it, for
  whom, under what authority, and there is nothing to pin that against without a stored receipt —
  a vector would have to invent a tenant, suggesting a coverage it does not have.

## `abandoned` is not `dead`

*2026-10-13, `./scripts/verify-live-erp.sh`, `pnpm client:verify` (329 checks) and
`npx vitest run` (104 files / 2,653 tests). The migration runner is green on a fresh database
with 68 migrations.*

0050's mark removes a tenant from `activeTenants`, which is the intent: pushing a deleted tenant's
rep names and account ids to a third party after the controller ended the relationship is the
disclosure the deletion exists to stop. But its `pending` rows in `crm.outbox` and
`crm.notification_delivery` then sat **forever** — never sent, never dead-lettered, never pruned,
because the delivery prune keys on `delivered` and a row that never ran will never reach it.

### Why a fifth state, and not a `dead_reason`

`dead_reason = 'tenant-deleted: …'` is the cheapest possible change and it is wrong two files
away. `dead` means **a destination refused us**:

- it is the state `crm.outbox_dead_letter` keeps a history for;
- it is the state the dead-letter listing offers an operator to **retry**;
- it is the state the alarm counts — and that alarm raises `erp_write_failed` **at a rep**.

So marking these `dead` would put writes nobody will ever make in front of somebody to retry, and
notify the reps of a tenant that no longer exists. That is the disclosure 0050 stopped, arriving
one tick later by a different door.

### In the deployed binary: the second platform job, and a refusal

```
ok: abandon_stopped_work ran and had nothing to settle
    {"type":"platform_job_ok","job":"abandon_stopped_work","durationMs":1,
     "detail":"stopped=0 tenants=0 outbox=0 deliveries=0"}
ok: and refuses to abandon a tenant that is still active, by name
```

The first line is what a healthy deployment shows, and it is the only thing that says the backstop
runs at all. The second is the guard that matters: this function's job is to make queued work
unsendable, so the gate asked the database to abandon the queue of the **live** tenant it had spent
the whole run writing to — a real queue with a real mirrored StockMovement in it — and was refused
by name (`abandon-live-tenant`). It is checked against `crm.tenant` rather than against an
argument, because a caller that could assert "this tenant is deleted" would be a caller that could
be wrong about it.

The settle itself is the *mechanism* and not the backstop: `watchTenantDeletion` abandons the queue
**in the same transaction that stops the tenant**, so there is never an instant in which a deleted
tenant has live pending work. The platform job — 0067's concept, second instance, as its header
predicted — is for rows of a tenant stopped before 0068 shipped or stopped by hand in SQL.

### Terminal in the database, rather than terminal by reachability

`abandoned` is unreachable from every live code path today, and that is an **argument**, not a
guarantee: the relay's `markDead` guards on `state <> 'delivered'` and its `releaseForRetry` on
`state <> 'dead'`, so either would overwrite an abandoned row if ever handed its id. The only thing
stopping them is that the tenant is not in `activeTenants` — a fact two files away about a
different table. A trigger makes it a property of the row, which is 0052's append-only shape
applied to a state.

### Two mistakes of mine, both caught by writing it down

**`SECURITY DEFINER` would not have worked, and the guard said so first.** I wrote
`crm.stopped_tenants_with_unsent_work()` as `SECURITY DEFINER` so a platform sweep could count
pending rows with no tenant context. `schema.contract.test.ts` refuses one in `crm` in so many
words — "adding one has to be a conscious act that fails this test and makes someone argue for
it" — and the argument does not survive the schema: such a function runs as its **owner**, the
owner is `crm_app`, and every table it would count is RLS-**FORCED**. With no context the policy
yields nothing, so the counts would all be zero and the function would report every deployment
clean. It is now a plain tenant list the caller enters each context from, which is
`checkChannelCoverage`'s shape and 0067's.

**One constraint where it needed two.** The evidence pairing started as
`(state = 'abandoned') = (abandoned_at IS NOT NULL AND abandoned_reason IS NOT NULL)`, which
**accepts a reason alone** on a pending row: both sides are false, so it balances. The row would
then carry an explanation for a settlement that never happened. Split into two, each half refuses
by name and the conjunction is airtight — abandoned ⟺ a timestamp ⟺ a reason — and the suite now
asserts all three corners.

### The thing it deliberately does not do

`crm.notification_prune_candidates.delivery_unsettled` is an allow-list — `pending`, `in_flight`,
`dead` — so `abandoned` is absent and an abandoned delivery does **not** hold its notification back
from the prune. That is the opposite of what the same view does for `dead`, deliberately: a dead
delivery is an unresolved disclosure attempt somebody may act on, where an abandoned one is
resolved, definitively, by the tenant ceasing to exist. Holding its notification back would make a
deleted tenant's inbox unprunable forever — this migration's own unboundedness, moved one table
over. Asserted by a test, because an omission that is correct looks exactly like one that is a bug.

### What is still not built

- **Whether these rows are destroyed or retained is still undecided**, which is the half the open
  row said was not cheap. It stays in `crm.data_disposition` with its question. An `abandoned` row
  is now prunable in principle — it is settled — and nothing prunes it.
- **A re-registered tenant id would find abandoned rows waiting.** 0050 makes `erp_deleted`
  terminal so this cannot happen through the application, and nothing stops a DBA.
- **The dry run is not reachable over HTTP.** `sweepAbandonStoppedWork(pool, { settle: false })` is
  a function call; an operator wanting to see what tonight will settle needs a route or the CLI.

## Three reports that said less than they knew

*2026-10-13, `./scripts/verify-live-erp.sh`, `pnpm client:verify` (329 checks) and
`npx vitest run` (104 files / 2,654 tests). The migration runner is green on a fresh database with
68 migrations and the corrected 0001, and the REVOKE is verified on the upgrade path as well as the
fresh one. The Docker stack could not be built in this container — see the note at the end — so the
one step of `verify-deploy-smoke.sh` this increment changed was run directly instead, which is how
its new assertion turned out to be broken.*

No migration and no new table. Three open rows, each one a sentence or a privilege that was not
quite true, closed together because they are one kind of defect: a report that knew more than it
said, or said more than it knew.

### (a) A privilege nobody used, deleted rather than left standing

Migration 0001 required `meta.operate_entity_records` to exist, gave the reason as "the CRM reads
ERP master data over SQL and grants itself SELECT on that table", and then granted exactly that.
The CRM does not read ERP master data over SQL and never did — every read goes over HTTP through
`ErpClient`, which is Q5's answer ("entity names, not tables"). The only occurrences of that
table's name anywhere in `packages/` are two tests quoting an ERP unique-constraint message.

An unused grant is not neutral. It is an invitation to the thing item 5 forbids, and the ERP's own
ADR-0314 made the path actively wrong in the meantime: a tenant serving an activated manifest is
served from **its own schema**, so a SQL read of the shared table returns zero rows for that
tenant — silently, under a fail-closed rule that reads an empty set as "this tenant has no
products".

**Revoked, not merely deleted from the file,** and that distinction is the whole of the change:

```sql
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = 'meta' AND table_name = 'operate_entity_records') THEN
    EXECUTE 'REVOKE ALL ON meta.operate_entity_records FROM crm_app';
  END IF;
END
$$;
REVOKE ALL ON SCHEMA meta FROM crm_app;
```

0001 declares `-- @requires: dba` and those files are **not** hash-ledgered: `bin/migrate.ts` runs
every one of them on every deploy, ahead of the ledgered app migrations. Deleting the two GRANT
lines would therefore have removed the privilege from databases created *afterwards* and left it
standing on every database that already exists, with nothing to take it away. A REVOKE in the file
that runs every time is the only form of this change that reaches a deployed database. The
existence guard is there because the first statement names a table that the ERP creates and a
CRM-only database legitimately does not have — and `REVOKE` on a missing object is an error, not a
no-op.

What is asserted now, in `schema.contract.test.ts`, is a property of the privileges rather than a
convention:

```
✓ crm_app holds NOTHING on the ERP, not even SELECT
```

It checks both halves — `has_schema_privilege` for `USAGE` and `CREATE` on `meta`, and
`has_table_privilege` for all seven on `meta.operate_entity_records` where it exists — because a
table privilege with no schema `USAGE` is unusable but still *granted*, and the row in
`information_schema` is what a future reader would copy.

The precondition stays, with its subject narrowed from the one table to the schema and the reason
that survives: ADR-0001 deploys the two side by side, and a CRM migrated beside the wrong database
would come up, serve reps, and queue writes over HTTP to an ERP whose data is somewhere else, with
nothing downstream saying so. **The upgrade path is the whole point, so it was run.** A database carrying the old grants —
`GRANT USAGE ON SCHEMA meta` and `GRANT SELECT` on the table, applied by hand to reproduce a
pre-item-42 deployment — then had 0001 re-run over it exactly as a deploy would:

```
before: schema usage=true  table select=true
after:  schema usage=false create=false table select=false / crm schema usage=true
```

The last field is the control: `crm_app` keeps everything it needs in its own schema, so this is a
revoke of the ERP reach and not a role that can no longer work.

**And the deploy-smoke gate's new assertion was broken, which only running it showed.** The gate
greps the migrate container's log for the refusal, and the sentence was updated to the new one:

```sh
grep -q 'schema "meta" was not found' "$WORK/refuse.log"
```

That cannot match. The refusal reaches that log inside the runner's own **JSON** line, where the
quoted identifier is written `schema \"meta\" was not found` — so the gate would have failed with
"migrate refused, but not for the documented reason", about a refusal that was perfectly correct.
The old pattern (`operate_entity_records was not found`) had no quote characters in it and that is
the only reason it ever worked. Both patterns are now quote-free — `there is no CrossEngin ERP in
this database` and `every CRM read of the ERP goes over HTTP` — and both were checked against the
real log of a real refusal:

```json
{"type":"failed","error":"DBA migration 0001_roles_and_grants.sql failed. … Cause: error: schema
 \"meta\" was not found, so there is no CrossEngin ERP in this database. ADR-0001 deploys the two
 side by side, and a CRM migrated beside the wrong database would come up, serve reps and queue
 writes to an ERP whose own data is somewhere else — with nothing downstream saying so, because
 every CRM read of the ERP goes over HTTP. …"}
```

The second pattern is the one that stops this from being re-explained wrongly in a year: a grep for
a refusal is only as good as what it insists the refusal *says*.

### (b) The gate now records which ERP it was evidence about

This file is the strongest evidence in the repository, and for most of its life it recorded
nowhere which ERP each run verified against. On 2026-10-06 the CrossEngin checkout was **eleven
commits behind its own `origin/main`**, so every "verified live" claim in the chapters above that
date was made against an ERP two days stale. The claims survived — the six ERP-side facts ADR-0001
depends on were re-read afterwards and were unchanged — but that is luck confirmed after the fact,
not a property of the gate.

The open row said the real question was whether a stale checkout should **fail**. Three states,
three different answers, and the difference between them is the point:

- **Dirty** — uncommitted changes under the ERP checkout — is **refused**. The output would name a
  commit that is not what ran, so the evidence is unreproducible by anybody, us included. This is
  also the one state a previous bad run of this gate could itself have caused, and §17 only
  notices that afterwards.
- **Behind** its own local `origin/main` is **warned**. Freshness needs a fetch, a network and
  somebody's credentials, and a gate that required them would fail on a CI runner or an offline
  laptop for a reason unrelated to anything it tests. The warning names the distance so the
  evidence can be dated.
- **No git at all** is reported as *unknown*, not skipped silently — a provenance line that is
  absent reads exactly like one that was never added.

The first run under this rule said both halves out loud:

```
ok: verifying against CrossEngin 92cfc09e288a — Compare index and policy definitions by letting Postgres dep, clean checkout
    WARNING: this checkout is 11 commit(s) behind its own origin/main, so every
    claim below is about an ERP that is 11 commit(s) old. Not a failure — freshness
    needs a fetch this gate must not require — but date the evidence accordingly.
```

So the row's own observation is now made by the gate instead of by somebody reading it two days
later. §17's closing line carries the same commit, which is what ties "not one file under the ERP
changed" to a particular ERP:

```
ok: not one file under /home/user/CrossEngin changed (CrossEngin 92cfc09e288a, dirty=no)
```

### (c) A probe that no longer says a message was refused

`SmtpSender` and `SmtpProber` drive the same `SmtpConversation`, which is deliberate — a probe
that negotiated differently from the sender would be testing something else. But the shared
refusals ended "Refusing to send", and in a **probe row** nothing was ever going to be sent. A
probe row *is* the sentence an operator reads to decide whether a relay is usable; one that
implies a notification was lost sends them looking for a notification that does not exist.

The conversation now states the fact about the relay and stops, and each caller appends its own
consequence through one helper:

```
sender: relay does not advertise STARTTLS and require_starttls is set. Refusing to send.
probe:  relay does not advertise STARTTLS and require_starttls is set. Nothing was sent —
        this was a test.
```

One test asserts both sides, because the property is that they **differ** — a reworded sentence
duplicated into two call sites would pass a test that only read one — and it checks the sink
received nothing, so the probe's claim is true rather than merely better phrased.

### A number that did not exist

Every comment in this increment first cited itself as "0069", which is not a migration: there
isn't one, and 0069 is a file a reader would go looking for and not find. They now cite ADR-0001
item 42. Worth recording because the habit that produced it is a good one — the repository's
comments cite the decision that made them, and almost every decision here has been a migration —
and because an invented cross-reference is the one kind of comment that is worse than no comment.

### The Docker stack could not be built in this container

`dockerd` starts — the lesson from the four image defects holds — but `pnpm install` inside the
build fails:

```
#32 0.282   code: 'SELF_SIGNED_CERT_IN_CHAIN'
ERROR: process "/bin/sh -c pnpm install --frozen-lockfile" did not complete successfully
```

This container's outbound HTTPS goes through a TLS-intercepting proxy, and the build context
carries neither its CA bundle nor a reason to. Nothing about `deploy/` is wrong and the fix would
be an environment-specific `ARG`/`NODE_EXTRA_CA_CERTS` in the Dockerfile that no deployment wants
— so the gate is **not claimed to have run**, which is the whole of the rule this chapter is
about. The one step it changed was run directly against a real empty database instead, and that is
what found the grep defect above; the rest of the gate is unchanged from the run that last proved
it.

### What is still not built

- **The ERP checkout is eleven commits behind**, which the gate now says out loud every run.
  Making it current is a decision about this environment, not a code change.
- **`origin/main` is only askable when it is already local.** A deployment with no ERP remote
  configured gets "cannot say how fresh it is" — honest, and not freshness.
- **The precondition is weaker than it was, deliberately.** It asserts an ERP is in this database,
  not that it is a *compatible* one. Compatibility is what the captured-baseline drift check
  (`erp:codegen:check`) answers, and that runs in CI rather than at migration time.
- **`verify-deploy-smoke.sh` has no home that can run it.** It is the only gate in the repository
  that needs a Docker daemon and an unintercepted registry, and this environment has neither
  together. CI does not run it either. A gate that nothing runs is a gate that rots — this
  increment found one broken assertion in it by hand, and the next one will not be found that way.

## A push nobody refused is not dead

*2026-10-13, `./scripts/verify-live-erp.sh` (now 201 ok lines, five of them new),
`pnpm client:verify` (329 checks) and `npx vitest run` (104 files / 2,661 tests). The migration
runner is green on a fresh database with 69 migrations.*

Migration 0069, and the state it uses was built two increments ago for a different cause.
`crm.notification_delivery`'s prune keyed on `unsettled = (state <> 'delivered')`, so a delivery
settled `dead` was never pruned at any horizon and held its notification back with it. For a push
a **destination refused** that is right — it is the evidence of a disclosure that did not happen,
and nothing here changes it. But `settleOrphanedDeliveries` wrote `dead` for a push **nobody ever
answered**: the notification has been deleted so the payload cannot be rebuilt, or the endpoint
has so the `secret_env` it names cannot be read. No byte was sent. The one state retention could
not reach was the one the dispatcher mints on its own schedule.

`abandoned` is 0068's state for "settled, definitively, by the thing it was for ceasing to exist",
and 0068 built it on this very table. Using it released the inbox hold with **no edit at all** —
`crm.notification_prune_candidates.delivery_unsettled` is already an allow-list that omits
`abandoned` — which is what a state earning its keep looks like.

### In the live gate, after §14 has proved nothing is running

The gate's new §15 is deliberately placed after "both processes are gone". The dispatcher calls
this settle on every tick, so a seeded orphan left in front of a running scheduler would be
settled by the binary somewhere between two assertions — the right behaviour and an unreadable
test.

```
--- 15. a push nobody refused is abandoned, not dead ---
ok: two pushes seeded whose endpoint has been deleted — one pending, one refused 410
ok: crm.abandon_orphaned_deliveries settled exactly one of the two
ok: the unsendable one is abandoned with its reason and is PRUNABLE; the refused one is untouched and still held
ok: and its notification is no longer held back, where the refused one's still is
ok: and it cannot be moved out of abandoned, in a refusal that quotes its own reason
```

**The second push is the control and it is the half that matters.** It is settled `dead` with
`last_status = 410` and `last_error = '410 Gone'`, and its endpoint is deleted in the same
transaction as the first one's — so the two rows differ only in whether anybody ever replied.
Without it, every assertion above is satisfied by a function that abandons everything. The gate
asserts both rows as one two-line comparison:

```
abandoned|orphaned-endpoint: the e|-|-|f      ← reason recorded, no destination claimed, prunable
dead|-|410 Gone|410|t                          ← untouched, and still held back forever
```

**Two endpoints, seeded disabled.** They exist only to be deleted. An enabled one would have been
a live destination for every signal this tenant raised while the gate was still running — a
fan-out nobody asked for, to a url nothing is listening on.

### The mistake that would have made §15 pass by reading nothing

The first version of those assertions returned silence, and the reason is worth keeping because it
looks redundant on the page: the gate's psql session is a **superuser**, which bypasses RLS on a
table — but `crm.notification_delivery_prune_candidates` and `crm.notification_prune_candidates`
are plain views owned by `crm_app`, so they are evaluated **as `crm_app`**, which is subject to
`FORCE ROW LEVEL SECURITY` like anybody else. With no `app.current_tenant_id` the policy yields
nothing and every comparison would have been against an empty result. One `SET` fixes it; the
comment beside it records why a superuser needs a tenant context to read a view.

That is the same class of error as 0066's vacuous `clean` and 0032's zero-row clamp, found for the
third time in a different disguise.

### Not a trigger, and the reason is a row worth keeping

The instinct in this repository is to make a rule a property of the row: refuse `dead` when the
delivery is an orphan. It would be wrong here. A row can become an orphan **after** a genuine
refusal — claimed, answered 410, endpoint deleted by hand in the meantime — and the trigger would
then refuse `markDead`, losing the destination's own answer and leaving the row to be abandoned on
the next tick as though nobody had ever replied. The guard would protect a rule by destroying the
evidence the rule exists for.

So the invariant is carried by there being exactly **one statement** that settles an orphan, in
the database, beside the two CHECKs that bind the state to its evidence — and by a contract test
that seeds a real 410 and proves it is left alone.

### Two things 0068 left, which only this increment could find

**Its terminality trigger asserted a cause.** "was abandoned because the ERP deleted its tenant …
there is no retry for a write to a schema that no longer exists" was true of every abandoned row
in existence when it was written. It now quotes the row's own `abandoned_reason` instead — the
column 0068 added for exactly this and made NOT NULL for an abandoned row — and the gate asserts
the refusal still names `orphaned-endpoint`.

**Two TypeScript unions still enumerated four states.** `OutboxState` and the delivery-history row
type were written before the fifth existed, and were harmless while nothing could write it. The
moment a code path could, they were types that lie. Both are widened; the relay's carries a note
saying why its copy is unreachable and still has to be complete.

### What is still not built

- **An abandoned row is bounded by `retain_delivery_days`, which defaults to 730 days.** That is
  the policy applying rather than a number anybody chose for this case. A tenant that wants its
  orphans gone sooner has to shorten the horizon for every delivery record it holds.
- **The backfill names a timestamp it cannot know.** Rows the old code already settled are
  relabelled with `abandoned_at = now()` and a reason that says so, because nothing on the row
  records when it was settled. Expected to be zero rows on any real database — the orphan path
  needs a hand-written DELETE of a live parent to reach.
- **Nothing reads `dead` deliveries over HTTP.** `idx_notification_delivery_dead` has been a
  partial index since 0021 with no consumer; it is now exactly the right index for the listing
  that still does not exist, because `dead` finally means one thing.
- **The rest of its open row stands.** `crm.notification_endpoint` still has no horizon and no
  cap, and the probe cascade still refunds an hourly budget if a DELETE route is ever added. What
  changed is that 0048's argument against that route has partly expired: a delivery record now
  survives its endpoint with the destination copied onto it, so the only thing a cascade still
  destroys is the probe history — the one leg 0046 and 0048 have each already shown how to detach.

## A probe is about a destination

*2026-10-13, `./scripts/verify-live-erp.sh` (204 ok lines, three more than before),
`pnpm client:verify` (329 checks) and `npx vitest run` (104 files / 2,666 tests). The migration
runner is green on a fresh database with 70 migrations.*

Migration 0070, and the second clause of the same open row. `notification_endpoint_probe_endpoint_id_fkey`
was `ON DELETE CASCADE`, and 0045's hourly probe budget counts rows in that table — so deleting
an endpoint did not only erase the record that a destination had been tested, it **handed the
tenant back its spend**. ADR-0001's row named that bypass in advance; what it did not say is that
the comment in `routes.ts` explaining why there is no DELETE route had already expired, because
the cascade it cites is the one 0048 dropped.

This is 0046 and 0048 a third time, on the third child of one subsystem: copy the channel and the
url onto the probe at request time, let the guard that makes the copies be the tenant check the
key used to provide, drop the key. 43 composite references remain of the original 46.

### The rule that moved, and the exemption nobody had noticed

0034's cooldown keyed on `endpoint_id`, so it bounded how often a **row** could be probed. What it
protects is a third party's server — and since 0049 froze a live endpoint's url, "disable the old
one and create a new one" is the only way to move a destination, and it already produced a fresh
row with no cooldown at all. An administrator who wanted to hammer one url twice in a minute never
needed a DELETE route; they needed a second endpoint.

So the cooldown keys on `(tenant, channel, url)`, which only the copy makes possible. The live gate
proves it on the running deployment's own tenant, through the live guard rather than through a
fixture:

```
ok: one probe requested through the live guard, which copied the destination onto it
ok: and a second endpoint pointing at the same url is refused by that destination's cooldown
ok: both endpoints deleted, the probe survived them, and the budget still counts it (1 spent, unchanged)
```

The third line is the one the open row asked for, and it is a number before and after in one
statement: `used = 1`, both endpoints deleted, one probe row left, `used = 1`.

### What the schema refused, and was right to

The obvious answer to "a probe can now outlive its endpoint" was 0069's, one increment old: a
settle function moving an unanswerable probe to `complete` with `unknown`. 0034's
`notification_endpoint_probe_settle_once` refused it **by name**:

```
probe-transition: probe 799729e4-… cannot move from requested to complete
```

It admits `requested → in_flight` and `in_flight → complete` and nothing else, because an answer
comes from a claim or it is an answer nobody obtained. The trigger caught a design that would have
put a verdict on a row no process ever ran.

So the claim takes the orphan with a **LEFT JOIN**, hands the runner a probe with no `secret_env`
and `endpoint_present = false`, and the runner answers it `unknown` beside the two cases already
there — "no prober registered for this channel" and "claimed too many times and never answered".
No new SQL function, a rule kept, and the migration's third section is now a comment explaining
where the answer went, because the next reader will look for a function.

The one place that narrowing could go wrong is the prober call, where `secret_env` is `string |
null` and the branch above guarantees it is not null. That is a **throw**, not a `?? ""`: an empty
variable name would make the prober sign with nothing and report a refusal about the *destination*
when the fault is entirely ours, which is the one outcome a probe must never produce.

### Two fixtures were the only things that noticed

Worth recording, because it is what a dropped cascade actually costs:

- **`wipeEndpoints` relied on it** to hand a borrowed tenant back empty. Without the cascade the
  probe rows stayed, and because the budget counts them the next test in the file read `used = 78`
  against a ceiling of three. Nine failures in one suite, all of them about a number nobody had
  changed.
- **The fixture that backdates probes** stands the guard down on purpose — 0034 overwrites
  `requested_at` precisely so no caller can defeat the cooldown — so it now has to supply the
  destination the guard would have copied, and reads it off the endpoint rather than writing one in.

And the suite had to be **inverted**: `takes its probes with the endpoint when the endpoint is
deleted` was a test asserting the defect. It is now two tests, one for the rows surviving with
their destination intact and one for the budget not being refunded, because "the rows survive" and
"the spend is still counted" are two claims.

### The history is readable after the deletion, which it was not

`GET /v1/admin/notification-endpoints/:id/tests` 404'd on a missing parent, so the probe rows
became unreachable over HTTP the moment they became the only copy — built and unreachable, the
trap this repository has fallen into five times. It now answers an empty list for an id with no
probes, which is also the honest answer for an id that never existed: the delivery-history route's
existence-oracle rule, arriving here for the same reason it was written there.

### A pattern that failed against a refusal that was right

The gate's twin-endpoint check failed on its first run, and the refusal it failed on was perfect:

```
FAIL: a twin endpoint was probed inside the destination's cooldown: ERROR:  probe-cooldown:
https://sink.invalid/probed was probed at … — the cooldown is per DESTINATION, so another
endpoint pointing at the same url shares it
```

The shell pattern looked for `per DESTINATION` before the url; the message puts the url first,
because it is the refusal's first argument. I had rehearsed the SQL against a scratch tenant and
read the message with my own eyes — and not run the `case` over it. Rehearsing a statement is not
rehearsing the assertion above it.

### What is still not built

- **The last clause of that row stands: nothing bounds `crm.notification_endpoint`.** No DELETE
  route and no cap. What changed is that the obstacle is nameable: nothing cascades away any more,
  and the only reference left is `crm.notification_endpoint_change` — 0060's amendment log, at
  `ON DELETE RESTRICT`, the audit-child convention. A retire path has to answer that log.
- **A retired endpoint's last twenty probes are kept forever.** 0034's ring trims on insert, per
  endpoint, so an endpoint nothing probes again is never trimmed. Bounded and deliberate: they are
  the record of that destination's last tests.
- **`uq_notification_endpoint_probe_outstanding` is still per endpoint.** It is about a row's own
  claim rather than about traffic, and the destination cooldown subsumes it — a just-requested
  probe on a sibling endpoint is now that destination's `previous`.

## A bound, not a horizon

*2026-10-13, `./scripts/verify-live-erp.sh` (207 ok lines), `pnpm client:verify` (329 checks) and
`npx vitest run` (105 files / 2,681 tests). The migration runner is green on a fresh database with
71 migrations.*

Migration 0071, and the last clause of the endpoint row: "no horizon and no cap while every
replacement adds a row". The horizon is **refused**, and the refusal is the decision.

Every earlier decision in this subsystem says the same thing. 0048 dropped a cascade so a delivery
record outlives its endpoint; 0049 froze a live endpoint's destination so its history cannot be
re-attributed; 0060 made the amendment log the source of truth and refused a direct UPDATE; 0070
did 0048's move a third time. A horizon would delete the one row that explains what a surviving
delivery's copied url meant — and it would do it on a schedule, **unattributed**:
`crm.record_config_change` fires AFTER INSERT OR UPDATE and not on DELETE, which is exactly why
0062 made a withdrawal a nullable-column amendment rather than a deletion. A sweep that quietly
removed configuration would be the one write in this schema nobody signed.

A cap also fits the complaint better. Growth comes from **replacement**, which is an act somebody
performs; a horizon answers it with a deletion nobody performs. A cap refuses the act, at the
moment it happens, to the person performing it.

### On the running deployment's own tenant

The gate sets the cap to what that tenant already holds — rows this run created through the real
API — and then tries one more:

```
ok: the tenant's endpoint cap is set to what it already holds (2 of 2)
ok: and one more destination is refused by name, with both ways out in the sentence
ok: and raising the cap by one lets the same destination in (3 of 3)
```

The third line is what makes the second one mean something: raised by one, the identical statement
is accepted, so what refused it was the cap and not something else. And the cap is configuration,
so the gate writes it inside an attribution block — the same `DO` block §11c uses — which is the
proof that 0061's guard is on rather than worked around.

### What the suite asserts that has no code to point at

The last two tests in the new file assert an **absence**, because an absence that is a decision
looks exactly like one that is an oversight:

- no scheduled job, no platform job, and no `crm.*` function whose name contains both an endpoint
  and a retire/delete/prune/purge;
- and `crm.notification_endpoint` still has exactly one reference pointing at it —
  `notification_endpoint_change_endpoint_id_fkey`, at `ON DELETE RESTRICT`. 0070 removed the last
  cascade, so 0060's amendment log is now the only thing that would refuse a hand-written DELETE,
  and that is the obstacle a retire path would have to answer rather than a cascade.

### The default is proven by reaching it

A cap test that sets the number tests the column, not the default. A tenant has no policy row until
something writes one, which for most tenants is never — so the test creates **fifty** endpoints
against no policy row at all, asserts no row appeared, and then takes the fifty-first refusal
naming `50 of 50`. That also pins `DEFAULT_ENDPOINT_CAP` against the column's own `DEFAULT`, which
is the pair that would otherwise drift.

### Two things the schema made me get right

**The attribution guard caught the first version.** `crm.notification_policy` is under
`crm.require_config_attribution`, so the suite's first run failed seven tests with
`config-change-unattributed` — the cap lives on a configuration row, and writing it needs an author
and a reason like every other number there. The fixture now signs, through
`withFixtureAttribution`, exactly as the route signs through `asChange`.

**BEFORE INSERT only, and lowering the cap below the count is permitted.** A guard on UPDATE would
freeze the configuration of exactly the tenant trying to comply with a cap it has just lowered:
every amendment is an UPDATE of the endpoint row, so it could not disable the endpoints it had
decided it no longer wanted. A test lowers the cap to 1 against three endpoints, disables one, and
asserts that adding is still refused — the cap governs the act, not the state.

### What is still not built

- **The cap counts rows, so two endpoints pointing at one url cost two slots.** Correct — they are
  two configurations with two filters — but the bound is on configurations rather than on third
  parties, so a tenant reading "50 of 50" may hold far fewer destinations than that.
- **Nothing warns before the wall.** Both numbers are readable, and no notification fires at 90%,
  so the first thing a tenant learns is a 409 in the middle of an administrator's afternoon.
- **A `psql` prompt can still raise the cap to 500** without the configuration log, like every
  other number in this schema — which is what `crm.config_change` exists to make visible rather
  than impossible.

## The database says it too

*2026-10-13, `npx vitest run` (105 files / 2,683 tests), the migration runner on a fresh database
with 72 migrations, **the upgrade path run by hand**, `./scripts/verify-live-erp.sh` (207 ok lines)
and `pnpm client:verify` (329 checks).*

Migration 0072 — two things 0049 left in TypeScript and one index nothing referenced. The row that
recorded them deferred both, on the grounds that the allow-list spelling "matters only for
comparing endpoints, which nothing does yet". That premise expired one migration ago: 0071's cap
tells an administrator who hits it to re-enable a disabled endpoint that already points where they
want, which is an instruction to compare.

No live-gate section was added, and that is a judgement rather than an omission: the rule is a
trigger and a validated CHECK, and the contract suite exercises both against a real Postgres,
which is what the gate would do. What the gate *cannot* reach is the path that mattered here.

### The verification that found both defects was the upgrade path

A fresh database runs this migration's backfill against **no rows**. So the two things wrong with
it were invisible to every green suite, and both turned up in ten minutes of doing what a deploy
does: build a database at 0071, put one denormal endpoint in it, hand it the file.

**1. The normaliser promoted an empty allow-list to "every kind".**

```
SELECT crm.normalise_notification_kinds(ARRAY[]::text[])   →   NULL
```

`array_agg` over an empty set returns NULL. `kinds IS NULL` means **every** kind; an empty array
means none, and `notification_endpoint_kinds_not_empty` exists to refuse it so that "receives
nothing" cannot be written by accident. So the function inverted the meaning of the one value the
schema is careful about — and the migration's own header claimed, two paragraphs above the bug,
that this must not happen in either direction. 0049's suite caught it, in the test named "leaves
emptiness to the constraint that was already asking", which is exactly what that test is for.

**2. The backfill could not run on a database that had endpoints.**

```
ERROR:  crm.notification_endpoint's severity, kinds, enabled and description are derived from
        crm.notification_endpoint_change and cannot be updated directly. Insert a change row
        with an author and a reason.
CONTEXT:  PL/pgSQL function crm.notification_endpoint_guard() line 14 at RAISE
```

0060's guard, doing its job. The migration now stands it down **by name**, for one statement, and
puts it back — with the reason written where it happens: normalising storage is not an amendment,
nothing about any endpoint's meaning changes, so there is no author to name and no reason to give,
and writing a change row would be precisely the false history the rest of this migration exists to
prevent.

With both fixed, the upgrade path reads as it should:

```
before:  {erp_write_failed,call_plan_approved,erp_write_failed}
after:   {call_plan_approved,erp_write_failed}
validated=true
unique keys on crm.notification: 1        ← the dedup key; the orphaned (tenant_id,id) is gone
guard enabled=O                           ← 0060's guard is live again
```

### The log had to normalise, not just the row

`crm.notification_endpoint` is a projection of its amendment log. The apply trigger reads the live
row into the `_from` columns, compares, refuses an amendment that changes nothing, then applies it.
With the endpoint normalised and the log not, re-submitting the same three kinds in a different
order would have passed that comparison, written a log row claiming a change, and then normalised
to exactly what was already there — a history asserting an amendment that never happened. A test
submits a reordering and takes the "changes nothing" refusal, then checks the log is still empty.

### An index dropped on the strength of a direction of travel

Exactly one of the fourteen `(tenant_id, id)` unique constraints in `crm` had no foreign key
pointing at it — read out of `pg_constraint`, not out of the migrations.
`composite-fk.contract.test.ts` carried it as a declared exception with an argument for keeping it:
"what any future composite reference into the inbox would need", and re-adding it later would be a
second migration over a large table.

What settled it was that 0046, 0048 and 0070 each detached a child from its parent so the child's
record could outlive it. A **new** composite reference into the inbox would be against the grain of
three migrations — so the index was a cost paid on every inbox write, with an expiry sweep writing
thousands in one transaction, for a hypothetical pointing the other way. The exception list stays,
now empty, which is the stronger assertion: every `(tenant_id, id)` unique constraint in `crm` is
referenced.

### What is still not built

- **`normaliseKinds` stays in TypeScript and now duplicates the database.** Kept for the two things
  the SQL cannot do: name every unknown kind at once, where the CHECK can only say the array
  failed, and refuse an empty list before a round trip. The duplication is the price of a readable
  422.
- **Nothing compares endpoints yet, still.** The cap's refusal sends an administrator looking for a
  reusable destination by hand; a route answering "which disabled endpoints point where I want" is
  what normalisation makes possible, and nobody has asked for it.

## Two clocks, compared

*2026-10-13, `npx vitest run` (105 files / 2,683 tests).*

Not an increment — a CI failure run down to a mechanism. `build-and-test` went red on a commit
that touched `package.json`, the workflow, the README and one assertion, in a test from a package
none of those are in:

```
FAIL  packages/relay/src/sequence.contract.test.ts > crm.outbox.seq orders rows enqueued in one
      transaction > claims a create before the transition that acts on it, every time
AssertionError: expected [] to deeply equal [ 'create', 'transition:win' ]
```

An **empty** claim, where the test is about the ORDER two rows come back in. So the question is
not "were they ordered wrongly" but "why did a correct claim return nothing", and there is exactly
one way for that to happen to a correct implementation:

- `crm.outbox.next_attempt_at` defaults to `now()` — **Postgres's** transaction timestamp;
- `claimBatch` takes the current instant as an argument and claims `next_attempt_at <= $4`;
- the test passed `new Date()` — **Node's** clock, in another process.

Handing `claimBatch` a deliberately retarded clock reproduces the output exactly:

```
claim clock 0ms    → [ 'create', 'transition:win' ]
claim clock -50ms  → []
claim clock -2000ms → []
```

Fifty milliseconds is enough. **I cannot prove from here that skew is what happened on that run** —
the job's log is served from a host the API cannot reach, and the annotation carried the assertion
and not the clocks. What I can say is that no test in that file is about due-time: they are about
order, and they do not need to depend on two clocks agreeing. The claim's instant now comes from
the database — the same clock that stamped the rows — in that file and in the one other place the
pattern appears (`relay.contract.test.ts`'s two-worker `SKIP LOCKED` test, which would have failed
as "expected 0 to be 6" about two workers doing exactly the right thing).

Two things make the next failure legible rather than a guess:

- **`enqueuePair` asserts the enqueue happened.** `enqueueOutbox` is `ON CONFLICT DO NOTHING` on
  `(tenant, entity, operation, target)`, so a row left behind by anything else makes it a silent
  no-op — and an empty claim then looks like an ordering fault instead of a dirty tenant.
- **The assertion carries the rows' own state.** On failure the message prints each row's
  operation, state, `next_attempt_at` and the database's `now()`, so "nothing was due" and "they
  came back in the wrong order" can never again look the same from a log.

This is the same lesson as the `field-client` job's missing annotations, one layer down: a red
square that cannot say why costs more than the bug.

## A tenant is what the data says

*2026-10-13, `./scripts/verify-live-erp.sh` (209 ok lines), `pnpm client:verify` (329 checks) and
`npx vitest run` (105 files / 2,689 tests). The migration runner is green on a fresh database with
73 migrations.*

Migration 0073 and `scripts/verify-tenant-registry.sh`. Nothing in `crm.*` references `crm.tenant`,
so a tenant can have rows everywhere and no registry row — and every per-tenant job walks the
registry, so that tenant is served by the API (deliberately: the join is fail-open, and a test pins
it) while being watched by **nothing**. No relay, no expiry sweep, no deletion watch.

ADR-0001 carried this with a measurement rather than a fix, because the obvious detection is a
privileged act: the tables are owned by `crm_app` with RLS **forced**, so the owner is confined
too, and `SELECT count(DISTINCT tenant_id) FROM crm.rep_profile` with no tenant context answers 0
where an admin answers 2.

### The migration's contribution is a refusal

```
ERROR:  tenant-enumeration-confined: crm_app is subject to row-level security, so this question
        can only be answered as zero tenants — which is not an answer. Run it as the migration
        admin (a role with BYPASSRLS or SUPERUSER); scripts/verify-tenant-registry.sh is the
        supported caller.
```

That is 0066's `unverifiable` and 0067's `self_test_failed` in a third place. A reconciliation that
answered **zero** under the application role would print a clean verdict on every deployment
forever, about a database with thousands of rows.

### On the deployment this gate builds

```
ok: every tenant with data in crm_live1 is registered, and the check proved it can say otherwise
ok: and the application role is refused by name, not answered with zero
```

The second clause of the first line is the one that matters. The script **plants** a tenant with
data and no registry row, inside a transaction it rolls back, and confirms the check sees it — so
"every tenant is registered" cannot be a derivation that quietly stopped working. The gate asserts
both halves of the script's output, not just its exit code, for the same reason.

Nothing in CI gates on it: a test database legitimately holds 31 unregistered tenants, because
every suite invents a tenant id and writes rows under it without provisioning anything. That is
also the measurement that makes the open half of this row concrete.

### It reports and does not fix

Provisioning a tenant means deciding a `display_name` and a status, and 0050 makes `erp_deleted`
terminal — so a reconciliation that inserted a registry row would be inventing the one fact the
row exists to carry. The script prints the tenants, says what each one is missing out on (no relay,
no expiry sweep, no deletion watch), and exits 1.

### Two corrections, both found by a test rather than by reading

**The register contains the registry.** `crm.tenant` is in `crm.data_disposition` like any other
tenant-scoped table, so the first version counted a registry row as data — which makes the whole
check **circular**: every registered tenant then has data by virtue of being registered, and
`registered_tenants_without_data()` could never return a row on any database. It failed the first
time its test ran, as `Cannot read properties of undefined (reading 'status')`. The one table the
derivation excludes is now the list being checked against, and a test asserts both halves: a
tenant whose only row is its registry row has no data, *and* `crm.tenant` really is in the register,
so the exclusion is a deliberate subtraction rather than a table the register happens not to list.

**A `${var:?word}` message cannot contain an apostrophe.** The word is expanded, so the quote in
"one deployment's database" opened a quoted string and bash failed to parse the entire script:

```
scripts/verify-tenant-registry.sh: line 84: unexpected EOF while looking for matching `''
```

Line 84 was the last line of the file, which is what that class of error always points at.

### What is still not built

- **Detection, not prevention.** A foreign key from every tenant-scoped table to `crm.tenant` is
  what would make an unregistered tenant impossible. It is a change to forty-odd tables plus every
  fixture in the suite — each of which invents a tenant id and writes under it without provisioning
  anything, which is exactly why the test database reports 31. It is the right end state and it is
  not a line in a migration about detection.
- **Nothing runs the script on a schedule.** It is a deploy-time or on-call tool; a cron would need
  the admin credential in a process that currently never holds one, which is a property of the
  deployment rather than an oversight.
- **The count is "tables with rows", not rows.** Enough to tell one stray write from a populated
  tenant; not enough to decide what to do about either.

## A comment that runs a command

*2026-10-13, `pnpm client:verify` (329 checks, and five fewer lines of stderr than before),
`npx vitest run` (105 files / 2,692 tests) and `./scripts/verify-live-erp.sh`.*

The `field-client` job went red twice on commits that touched nothing in its path, and the second
time it could say something, because the job had just been taught to re-emit its output as
annotations. What it said was not the failure:

```
./scripts/verify-client-live.sh: line 115: verify-live-erp.sh: command not found
./scripts/verify-client-live.sh: line 115: SnapshotRefresher: command not found
./scripts/verify-client-live.sh: line 115: Warehouse: command not found
./scripts/verify-client-live.sh: line 115: work_email_hint: command not found
```

Line 115 is `psql … <<SQL`, an **unquoted** heredoc — unquoted because `$TENANT` has to expand,
which means the whole body is expanded, which means a backtick in it is **command substitution**.
Four identifiers were quoted that way in SQL *comments*, so every run of that gate really did
execute `work_email_hint`, `Warehouse`, `SnapshotRefresher` and two script names. Harmless,
because each failed to nothing. Invisible, because the stderr went where nobody read it. Present
in every local run I had called green, five lines at a time.

A comment that runs a command is a comment that could run any command, and the next person writing
prose into one of those heredocs has no reason to know it. So the rule is now a test
(`shell-heredoc.contract.test.ts`): it tracks heredoc openers across every script in `scripts/`,
reports a backtick in any unquoted body, and — because a scanner that matched nothing would also
report an empty list — asserts that it finds the shape in a sample that has one. It found one more
pair in `verify-live-erp.sh` the moment it was written.

### And the job that dies without saying so

The first red run said less than that: the last `ok:` line and nothing else. No `FAIL:`, because
nothing called `fail`. That is the signature of an **unchecked command under `set -e`** —
`VAR="$(psql …)"` takes the failure's status as the assignment's, so the shell exits silently, and
that script has dozens of those lines. Two changes make the next one legible:

- **An ERR trap in the script**, with `set -E` so it fires inside functions and subshells too. Every
  silent death now prints `FAIL: scripts/verify-client-live.sh:<line> exited <code> — the command
  there failed and nothing checked it`. Verified not to misfire: a `cmd || fail "…"` list is a
  *checked* command and does not trigger it, so a full green run prints no FAIL lines at all.
- **The CI step annotates the log's tail as well as its matches.** The grep finds lines that look
  like a cause; the tail says where it stopped, which is the only thing that helps when it stopped
  without saying anything. The first version of that step had the grep alone — and its annotations
  were the five "command not found" lines above and no cause at all.

### Every job, not just the one that failed

The same treatment went onto `migration-runner`, `deploy-stack` and `build-and-test`, and the
deploy gate is the one that makes the point. ADR-0001 carries a row about it going red once at the
scheduler's key check, on a commit whose whole diff was a comment and three documents; the gate's
failure path was then rebuilt to print the expected kid, every credential line, the generator's
published line and the last twenty log lines, and the row's deadline column reads "recurrence will
now carry its evidence". That promise was **false in CI**, where all of that evidence went to a job
log served from a host the API cannot reach. A recurrence would still have been a red square.

Both halves of each step were checked against a deliberately failing script before being committed,
because a snippet that annotates nothing is exactly as useful as no snippet:

```
# a script that fails loudly
::error::FAIL: the thing failed
::error::--- the last 20 lines before it stopped ---
::error::step one ok
::error::FAIL: the thing failed

# a script that just exits 9
::error::--- the last 20 lines before it stopped ---
::error::step one ok
::error::step two ok
```

The second case is the one the grep alone cannot serve, and it is the case that actually happened.

### A third instance of the two clocks, and the guard catching its author

CI then reported the same clock defect in a third place, and this time the test said so itself:

```
AssertionError: expected one notify_dispatch line per tick; got
  ["claimed=0 … pending=0",
   "claimed=0 … pending=0",
   "claimed=0 … pending=0 | coverage covered -> unsendable: no sender register…"]
```

Three lines for four ticks, with the third carrying the transition the test was about — so the
assertion was right and the FIXTURE was wrong. `claimDueJobs` compares `next_run_at` against the
instant the *scheduler* supplies (`this.now()`, Node's clock) and the fixtures wrote Postgres's
`now()`: a Node clock a few milliseconds behind leaves the job not due, the tick skips it, and the
count comes back one short. Every `next_run_at` a test writes is now a minute in the past, which
is what those fixtures meant, and the live gate's one instance of the same line went with them.

That array in the message exists because an earlier CI failure in this same test reported
`expect(undefined).toContain(string)` and the test was taught to capture what it had. It paid for
itself here: the diagnosis took one read instead of a reproduction.

And `shell-heredoc.contract.test.ts` — written an hour earlier — failed on the comment explaining
the fix, because that comment went into an unquoted heredoc with backticks in it. The guard caught
its own author, which is the only real evidence a guard like that works.

### What this does not explain

**I still do not know why those two runs failed.** Both greens since (CI on the following commits)
and every local run, over a socket and CI-shaped, pass 329 checks. The two defects found here are
real and were fixed; neither is a plausible cause of an exit on its own, and I am not going to
dress either up as the diagnosis. What changed is that the next occurrence arrives with a line
number and twenty lines of context instead of a red square.

## What was typed, and the form the draft forgot

*2026-10-13, `pnpm client:verify` (331 checks — two more than before, and both of them new),
`npx vitest run` (105 files / 2,692 tests).*

The annotations earned their keep on the run after they were added. `field-client` went red with a
sentence instead of a red square:

```
FAIL: the destination is a row, and it is what she typed rather than what the ERP guessed —
      expected "[{"who":"Ada Lovelace","address":"ada.lovelace@field.example.test"}]",
      got      "[{"who":"Ada Lovelace","address":"ada@erp.example.test"}]"
```

A real defect in the app, not in the gate. `ada@erp.example.test` is `work_email_hint` — the
value 0003 carries as a **reconciliation hint** and forbids being load-bearing, and the exact
thing chapter 23 exists to show an administrator can overrule. The write went out carrying the
guess.

### The cause: one form, where the screen has two

`render()` snapshots what has been typed before it rewrites the DOM and puts it back afterwards,
and the comment on that mechanism promises "a typed address and a typed reason must survive a
re-render". It captured `document.querySelector("form[id]")` — **the first** form with an id. The
administrator's screen renders the approvals list before the notification addresses, so the
approvals form's typing survived and the address form's did not.

So: a background re-render between typing an address and pressing **Set** restored nothing, the
input was re-rendered with `value="<the ERP's hint>"`, and the click read the hint out of the DOM
and sent it. On this machine the window never opened; on a slower runner it did.

### Reproduced deliberately, because a race nobody can assert against is a race that comes back

The app re-renders on an `online` event — a phone regaining signal mid-round — so the driver now
fires one between the typing and the press, and asserts the box before clicking. With the old
`main.ts` restored, the new assertions fail exactly as CI did:

```
FAIL: a re-render between typing and pressing Set keeps what was typed, not the ERP's guess
      — expected "ada.lovelace@field.example.test", got "ada@erp.example.test"
FAIL: and keeps the reason with it, which the database will not take the write without
      — expected true, got false
```

With the fix — the draft keyed per form id, every `form[id]` on screen captured and restored —
331 checks, 0 failures.

### The two details that keep the fix honest

- **Restored by id, never by position.** A screen that renders its forms in a different order
  must not have one form's typing pasted into another, which is the failure a positional restore
  would produce.
- **An empty capture does not replace a draft.** `render()` captures before it rewrites, and its
  booting and fatal branches return before any form exists — so a capture that found nothing has
  to leave the previous draft alone rather than clear it.

## Three carried lessons, and the premise that failed a third time

*2026-10-31, `npx vitest run` (108 files / 2,699 tests), `pnpm typecheck`, against a real
Postgres 16 over TCP with scram — the CI-shaped path, not the socket.*

Three rows in ADR-0001's open table had been carried for weeks not because they were hard but
because none of them was a build: one recorded a premise that had already failed, one recorded a
distinction nobody had turned into a guard, and one recorded a red CI job whose cause was never
named. Carrying a lesson is not closing it, so each was either converted into something that
fails a test or closed on evidence.

### The asymmetry that had already bitten us, now derived from the catalog

A referential check runs with row security disabled. That sentence has been in this document
since 0027 and it is only half the story. **A unique index's enforcement and a CHECK's
validation scan run with row security disabled too** — but ordinary DML and a foreign key's bulk
validation do *not*, which is precisely why 0027 had to lift FORCE to validate one. The practical
consequence is narrow and sharp: a unique key is compared across every tenant's rows whether the
writer can see them or not.

0043 found that live, before this guard existed.
`uq_outbox_dead_letter_attempt (outbox_id, attempt)` was an existence oracle, because `attempt`
was allocated by **counting the rows the allocator could see**. A per-tenant counter behind a
global key: tenant B's second attempt collided with tenant A's, and the `23505` said so.

So the rule is now derived rather than remembered.
`packages/db/src/unique-index-tenant.contract.test.ts` reads every unique index on a
tenant-scoped `crm` table out of `pg_index` — 83 of them today — and requires each one to be
prefixed with `tenant_id`, or keyed on a `uuid`, or **declared in `CONFINED_BY_CONSTRUCTION` with
the sentence that says why**:

```sql
SELECT count(*) FROM pg_index i
  JOIN pg_class ic ON ic.oid = i.indexrelid
  JOIN pg_class tc ON tc.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = tc.relnamespace
 WHERE n.nspname = 'crm' AND i.indisunique
   AND EXISTS (SELECT 1 FROM pg_attribute a
                WHERE a.attrelid = tc.oid AND a.attname = 'tenant_id'
                  AND a.attnum > 0 AND NOT a.attisdropped);
-- 83
```

Two indexes are declared, and the declarations are the content of the guard rather than an
escape from it. `uq_disposal_obligation_seq` is confined because `seq` is
`nextval('crm.disposal_obligation_seq_seq')` — **one sequence for the whole table**, not a
per-tenant counter, which is exactly the distinction 0043 turned on. `tenant_tombstone_pkey` is a
`text` column holding `crmtomb_` followed by the 32 hex digits of a random uuid — a uuid wearing a
prefix, so the uuid argument applies; it is listed rather than inferred because the rule reads
*types*, and `text` is the type a per-tenant code would also have.

0043's repaired key is asserted **by name** — `tenant_id,outbox_id,attempt` — because the generic
rule cannot see that a rename undid the repair, and a rename is the failure mode a by-name
assertion exists for. (It caught one immediately: the first draft asserted
`uq_outbox_dead_letter_attempt`, which 0043 itself had renamed.)

Four more things keep it from being decorative:

- **The guard on the guard.** A `pg_index` query that matched nothing would report a clean
  schema, which is the vacuous green this repository has been bitten by twice. So the file first
  asserts that it found more than sixty rows, `rep_profile_pkey` among them.
- **One list, not one failure per index.** The message names the offending index, its columns, and
  *both* ways out, because the reader is somebody who just added a key and wants to be told what
  to do about it.
- **Unused declarations fail too.** An index named in `CONFINED_BY_CONSTRUCTION` that does not
  exist, or that the generic rule would have passed anyway, fails the test — a registry that
  silently accumulates stale entries stops being evidence of anything.
- **Partial indexes are listed with the opposite assertion.** Seven exist, and **no predicate
  mentions `tenant_id`** — asserted, because a predicate is evaluated with row security disabled
  as well, and a predicate that reads like a per-tenant statement is not one. Nobody should start
  believing it is.

And the asymmetry is demonstrated, not described. Inside a transaction that rolls back:

```sql
CREATE UNIQUE INDEX uq_probe_employee_number ON crm.rep_profile (employee_number)
  WHERE tenant_id = ANY (ARRAY['…ff01'::uuid, '…ff02'::uuid]);
-- tenant …ff01 inserts employee_number 'E1'  → ok
-- tenant …ff02 inserts employee_number 'E1'  → 23505, uq_probe_employee_number
```

with both the SQLSTATE and the constraint name asserted, so a CHECK or a trigger firing first
fails the test rather than passing for it, and with `pg_class` asserted clean afterwards.

**The probe's predicate is not what makes it safe — it is what stops the demonstration depending
on other suites' rows.** `crm.rep_profile` is shared and every suite numbers its reps from `E1`,
so the unqualified index this started as **cannot even be created** in a full run:

```
ERROR:  could not create unique index "uq_probe_employee_number"
DETAIL:  Duplicate keys exist.
```

It created fine when the file ran alone. That is the same premise-that-depends-on-the-shared-table
trap the next section was corrected for twice, found by the full run rather than by reading, on
the same afternoon.

### The ordering claim: the unachievable half stays unachievable

ADR-0001 carried a row saying `crm.open_disposal_obligations`'s tie-break order could not be
proven invariant, because the obvious demonstration — force a heap move and re-read — depends on a
page being full, which depends on whichever suite ran first. That is still true and the row is
still right about it.

What the row never asked is whether the **plan** could be varied instead. It can:
`open_disposal_obligations` is a SQL function, so it inlines, and the planner can be pushed off
its chosen path inside one transaction. The test now reads the answer twice — once under the
default plan, once with `enable_indexscan`, `enable_indexonlyscan` and `enable_bitmapscan` set
`off` by `SET LOCAL` — and asserts the two answers equal and
`Sort Key: o.due_by, rp.display_name, o.seq` present in **both** plans, printing both plans in
every failure message.

It took two corrections to get there, and both are the row's own lesson arriving again.

1. **`enable_seqscan = off` moved nothing.** The planner had already chosen index scans, so the
   knob that reads like "vary the plan" was a no-op. Disabling the index paths is what moves it.
2. **Asserting that the two plans DIFFER passed alone and failed in the full suite.** On freshly
   wiped tables the planner picks a sequential scan whatever the knobs say:

   ```
   FAIL: the two runs produced the SAME plan, so this test proves nothing
   ```

   A premise about the shared database, for the third time in this one row's history. So the
   plans are **reported, never required to differ**, and what is asserted is the sort key and the
   equal answers — properties of the function, which is what the test was about.

Both corrections came from the full run, not from re-reading the file. That is the honest summary
of this section: the repository's own suite did the reviewing twice in one afternoon, and the
carried row turned out to be righter than it knew.

### The deploy gate's red, closed on evidence rather than on silence

The third row recorded that `deploy-stack` had gone red once with no cause named. Closing it by
noticing it had not recurred would have been exactly the move this document exists to refuse, so
the history was queried instead: **93 runs on this branch, 66 green `deploy-stack`, five
failures — and every one of the five is attributed to a named step with a found cause**, including
one that happened *after* the per-job annotations landed, was diagnosed from them, and was fixed
in the same pass. (That is the fix in the previous chapter but one: "running" is not "listening on
TLS".) The remaining non-green runs never reached the job.

The gate itself cannot be exercised in this container and that is recorded rather than worked
around: Docker Hub answers `429`, and an in-container build fails `SELF_SIGNED_CERT_IN_CHAIN`
behind the TLS-intercepting proxy. CI is the only place `scripts/verify-deploy-smoke.sh` runs, so
CI's own record is the evidence, and the annotations are what make that record readable at all —
the job logs are served from a blob host the API cannot reach.

## Two races in a browser, and the one that got away

*2026-10-31, `pnpm client:verify` (334 checks — three more than before), plus twelve
further runs of the same gate with six spinners on four cores, which is the only way this
box resembles a two-core runner.*

The run after the previous chapter went red in `field-client` with six failures, and the
annotations the chapter before closed its row on did exactly what that row promised: every
one arrived as a sentence.

```
FAIL: and pressing Sync as the other rep sends nothing of hers — the row is held, not filed
      under the wrong name — expected 0, got 1
FAIL: the second transfer is in the ledger, which is why it can only be recalled
      — expected 1, got 2
FAIL: the queued recall names the transfer it takes back
      — expected "01a19303-cd3d-71d4-811f-a9b7ef7685b8", got "01a19303-d110-75c4-86c3-257769a9ff6a"
FAIL: with the receiver untouched — they never had it — expected "3.000|0.000", got "2.000|1.000"
FAIL: and she holds the three she accepted — expected "3.000|0.000", got "2.000|1.000"
FAIL: her balance is down by what she sent back — expected "2.000|0.000", got "1.000|1.000"
```

Six sentences, one cause: a `transfer_out` of 1.000 belonging to the second rep existed in
`crm.sample_transaction` when §13 said it should not. Every one of the other five is
downstream of it — §14 picks "the transfer of 1.000" out of the ledger, got hers instead of
the sender's, and compared the recall's id against the wrong row; and her balance carries
1.000 in transit for the rest of the run.

### What the evidence proves, and it is not what the assertion said

`POST /v1/samples/transfers` sets the sender from `ctx.principal.repProfileId` and from
nowhere else — the body cannot name a sender. The row was attributed to **rep-grace**, so it
went out under *her own* credentials. The misattribution §13 is named for — her record filed
under the colleague who happened to be signed in on her device — **did not happen**. Three
assertions on the same run confirm the other half: her device still held the row, `pending`,
with `attempts: 0`, and the screen read "Held for another sign-in".

So the chapter's property held and the assertion standing in for it did not, because the
assertion was an absolute claim (*no transfer of hers exists anywhere*) doing duty for a claim
about one sync (*this sync sent nothing of hers*).

### How it got out is not established, and that is recorded rather than guessed

The code says it should be impossible. §13 goes offline before she saves; `drain()` returns
early when `state.online` is false; the save's own `void drain({ manual: false })` therefore
does nothing. A purpose-built probe of the harness settled the one assumption that mattered:

```
before    navigator.onLine = true
offline   navigator.onLine = false
after nav navigator.onLine = false
back      navigator.onLine = true
```

`Network.emulateNetworkConditions` does make the page believe it is offline, and keeps it
believing that across the navigation §13 performs mid-chapter — so the page that re-boots
there boots offline too, and `state.online = navigator.onLine` is false. That mattered because
the harness's own comment says Chromium does not fire the `online`/`offline` events itself,
which left open whether it changes the renderer's state at all. It does.

The one state this repository already knows can produce "in the ledger and still queued" is
the one §14's own comment names: *a reply lost after the row was written*. Nothing in §13
should be able to issue that request. Twelve contended runs and two clean ones have not
reproduced it. So it is an open row, not a closed one.

### The three assertions now state their properties

Each change replaces a proxy with the thing it stood for:

- **The ledger is snapshotted before the sync and the assertion is the delta** — "pressing Sync
  as the other rep adds nothing of hers" — narrowed to her rows, because the other device is
  live and online throughout the chapter and a whole-ledger count would be a claim about its
  queue too.
- **Her queued row's id is read before the sync**, and the misattribution property is asserted
  directly. `upsert-by-device-id` makes that id the ledger's primary key, so "her row under his
  name" is a question about one id and is caught however long ago the row arrived. That check is
  EMPTY on a passing run, so it carries a guard on the guard: the id is asserted to *be* an id
  first, since an `undefined` would match nothing and report clean for the same reason a broken
  query does.
- **§14 identifies the sender's transfer by rep and quantity**, not by quantity alone. That is
  what turned one unexplained row into four wrong-looking assertions.

And `ledgerMovements()` exists for the failure message rather than for an assertion: every
movement with its `recorded_at` to the millisecond, printed on both sides of the sync.

```
ok: and pressing Sync as the other rep adds nothing of hers to the ledger (before:
    [{"kind":"transfer_in","rep":"rep-grace","quantity":"3.000","at":"17:50:14.135",
      "id":"01a19315-6025-7ac6-9437-ef89b9cbc0f4"}] / after: [ … the same row … ])
ok: her record is never filed under the wrong name ([])
```

The question the next occurrence answers in one read — did the row arrive during this sync or
minutes earlier — is the question `expected 0, got 1` could not answer either way.

### The second race, reproduced under load and fixed

The contended loop did not reproduce §13. It reproduced something else, on the fourth attempt:

```
FAIL: the rep is told where their own signals go (Where your notifications are emailed
      Nowhere. Everything this app tells you is in the list above and nothing is emailed )
      — expected true, got false
FAIL: and the "nowhere" wording is gone now that there is somewhere — expected false, got true
```

The address had been written — `notifyAddressRows()` showed it, the heading moved to
`Notification addresses (1/2)`, and the rep left the to-do list, all on the same run. What was
stale was one section of one snapshot.

`setNotifyAddress` sets its confirmation message and then awaits `refreshReference()` **without
rendering in between**, so that sentence reaches the screen on whichever render comes first.
Any concurrent render will do — and this chapter dispatches an `online` event a few lines
earlier, which starts a drain whose `state.syncing = true; render()` paints the message while
the refresh is still in flight. The gate read the section at that instant, and "Nowhere.
Everything this app tells you is in the list above" was a true statement about that snapshot
and a false one about the tenant.

The app is not at fault: it does refresh, and the administrator's assertions after this one
passed on the same run, which is what shows it. The gate now polls the section for the address
instead of reading it once — the same correction §14 already carries in its own words: "Polled
on the SCREEN, not on the store. The queue is written before the render that reflects it, so a
loop that waits for IndexedDB to be empty and then reads the DOM is racing a repaint."

### The third race, and the thing that made it unreadable

Attempt five of the same loop died differently — not a failed assertion but a dead run:

```
Error: timed out waiting for the missing-signature refusal (last value: false)
    at Object.waitFor (scripts/client/cdp.mjs:245)
    at async main (scripts/client/drive-app.mjs:567)
```

`last value: false` is a true statement about the expression and tells nobody anything. Every
one of this gate's forty-odd waits is for a **sentence the app was supposed to show**, so the
useful fact is which sentence it showed instead — and that decides between the two possible
causes, which want opposite fixes: the message never appeared (the click went somewhere else,
or an earlier refusal fired first) or it appeared and a later render replaced it.

So `waitFor` now reads the screen after the loop and says so. The app's own message bar first,
because that is where a refusal goes, then a window of the body; normalised, truncated, and
wrapped so that a page which throws while being inspected reports *that* rather than replacing
the timeout with a different error. Read after the loop, so a passing run pays nothing. Proven
against a page that says the wrong thing on purpose:

```
timed out after 1s waiting for the missing-signature refusal (last value: false);
the screen said {"message":"Type a quantity first.","body":"Type a quantity first.rest of…"}
```

That is the difference between a diagnosis and another loop. The timeout itself is **not**
"fixed": its cause is one of the two above and the gate could not say which, which is the
same position as §13 and recorded the same way.

## The bytes that are not a table

*2026-10-31, migration 0074 against a real Postgres 16 over TCP with scram: all 74 migrations
applied through the runner on a fresh database, `npx vitest run` (109 files / 2,711 tests),
`pnpm typecheck`, and `pnpm client:verify` (334 checks) on a database built from nothing.*

ADR-0001 carried a row saying the erasure receipt is complete about 41 **tables** and would go
silent about an object store the moment one existed, because `crm.undeclared_tenant_tables()`
enumerates `pg_catalog` and a bucket is not a table. The row asked for a subsystem attestation
*and* the guard that refuses a tombstone while it is missing. This is the guard.

### The column stopped being a list

`CHECK (storage_backend IN ('postgres'))` was the right thing to write in 0033 and the wrong
thing to keep: widening it is a one-word edit nothing would make anybody think about. It is now
a reference into `crm.attachment_storage_backend`, whose own CHECK demands exactly one of two
answers per row, and refuses both the other outcomes by constraint name:

```
INSERT … ('probe_neither', note, declared_by)           → attachment_storage_backend_covered_xor_subsystem
INSERT … ('probe_both', 'attachment_blob', 'object_storage', …) → the same constraint
```

and a trigger refuses a covering table that could not do the covering:

```
ERROR: storage-backend-unknown-table: there is no table crm.no_such_table — a backend claiming
       to be covered by a table that does not exist is a gap wearing a declaration
ERROR: storage-backend-not-tenant-scoped: crm.data_disposition has no tenant_id, so erasing a
       tenant does not erase anything in it and it cannot cover a backend
```

That second probe names `crm.data_disposition` and the first draft named `crm.tenant`, which is
the mistake worth recording: the tenant registry is keyed **by** `tenant_id`, so it passes a
column check while being just as unerasable. A platform table is not "a table without the word
tenant in it".

And the reference is enforced, which is the half that matters:

```
INSERT INTO crm.attachment (… storage_backend 's3_unregistered' …)
  → 23503, attachment_storage_backend_fkey
```

Enforcement, not validation. The migration records the distinction rather than discovering it:
this ran as `crm_app`, which **owns** `crm.attachment`, and 0027 established that a foreign
key's bulk validation scan is confined by row security — so with no tenant context the scan saw
nothing and the constraint was accepted on a vacuous pass. It is safe here for a reason that
will not hold next time: the CHECK being dropped allowed exactly one value, so no row could have
failed. The refusal above is a different mechanism and is not confined.

### The gap is derived, and the function refuses rather than answering zero

```
SELECT * FROM crm.uncovered_storage_backends('f474…0037');
ERROR:  storage-backend-scan-unscoped: asked about tenant f474…0037 while app.current_tenant_id
        is unset. Every row this counts is under FORCE row-level security, so the answer without
        the context is ZERO uncovered backends — which is not an error, it is a signed receipt
        that is silent about the bytes.
```

0066's `unverifiable`, 0067's `self_test_failed` and 0073's refusal, in a fourth place. It
refuses an unset context *and* a context naming a different tenant, which is the subtler
version: the context is set, nothing looks wrong, and every row the count reaches belongs to
somebody else.

With a probe subsystem backend registered inside a transaction that rolls back, and one
attachment naming it:

```
 backend        | reason            | subsystem      | objects
----------------+-------------------+----------------+---------
 objstore_probe | no_covering_table | object_storage |       1
```

the plan becomes unactionable and says so in the words an operator has to act on — "objstore_probe
holds 1 of this tenant's attachment(s) and nothing in Postgres destroys its objects, so the
object_storage it belongs to owes an attestation of its own… a bucket is not a table" — and
`assembleTombstone` refuses the same case independently, before anything is signed.

The second reason is the one nothing else would have noticed. Mark `crm.attachment_blob` a
receipt store — one column, which 0054 excludes from every receipt's scope — and `postgres` stops
being covered: the bytes are still destroyed, but no attestation in the receipt says so.

```
 backend  | reason
----------+-----------------------------
 postgres | covering_table_not_in_scope
```

### Four things the probes taught, all of them by failing

- **`seq` is `GENERATED ALWAYS`.** The first probe supplied it and got `428C9`, which replaced the
  `23503` the test was written to assert. A probe that supplies a column it should not is a probe
  asserting the wrong error.
- **`attachment_purpose_subject` wants `crm.expense_claim`, not `expense_claim`.** The subject
  table is stored schema-qualified.
- **`uploaded_by` is a real reference.** A probe cannot invent an uploader, so the suite commits
  one rep and attributes every planted attachment to it.
- **The triggers cannot be re-enabled in the same transaction.** `crm.attachment` carries a
  `DEFERRABLE INITIALLY DEFERRED` self-reference, so after an INSERT the transaction has pending
  trigger events and `ALTER TABLE … ENABLE TRIGGER` is refused outright. `DISABLE TRIGGER` is
  transactional, so the rollback is what restores them — and the suite's last test asserts that
  from `pg_trigger` rather than trusting it, because triggers left off would stop
  `crm.attachment` validating its subject and being append-only for every suite that runs after,
  a failure nobody would trace back here. The first version also wrapped the re-enable in a
  `finally`, which ran inside an aborted transaction on the probe that is *supposed* to fail,
  raised `25P02`, and swallowed the refusal on its way out. Savepoints now isolate each probe.

### And three of this repository's own guards failed on it

That is the part worth keeping. `schema.contract.test.ts` refused the new platform table until it
was argued for in `PLATFORM_WIDE`. `subject-coverage.contract.test.ts` refused the removal of the
CHECK it was asserting — and now asserts the **registry** against `ATTACHMENT_STORAGE_BACKENDS`,
which is a stronger coupling than before: a backend registered in SQL with no `BlobStore` behind
it is a value an attachment row could carry and nothing could read, which is rule 29's "a channel
that cannot be constructed is not a channel" one subsystem over. And the one-migration-per-table
grep matched `crm.attachment_storage_backend` by prefix, so it now asserts the creations **by
name** rather than by count — a count can be satisfied by two creations of one table and none of
another.

### What is not built, and what the guard cannot see

The subsystem attestation format is not built. The field that matters in it — what the object
store destroyed — can only be written by something that can destroy objects, and a record shape
with no producer is the built-and-unreachable failure this repository has recorded four times. A
manifest `v3` whose only possible content today is "postgres, covered by attachment_blob" would
be a version bump carrying a fact the attestation list already implies. The guard is what makes
the format unavoidable the day a bucket appears.

And the gap is derived from `crm.attachment.storage_backend`, so it sees backends that this
tenant's **surviving** rows name. An object left in a bucket with no attachment row — the orphan
0033's own header predicts an S3 store will produce, since its object lands before the row and an
aborted transaction leaves it behind — is invisible to this and to everything else in Postgres.
That is the sweeper that header already asked for. A catalog test asserts `storage_backend` is
the only column in `crm` naming a store, so the migration that adds a second one fails on the day
it is written.

## A tenant nobody registered

*2026-10-31, migration 0075 against a real Postgres 16 over TCP with scram. Two databases on
purpose: the development one, which had rows to backfill, and one built from nothing, which is
the CI shape and the run that mattered. All 74 migrations through the runner, `npx vitest run`
(109 files / 2,712 tests) on both, `pnpm typecheck`, `pnpm client:verify` (334 checks), and
`scripts/verify-tenant-registry.sh`.*

ADR-0001 has carried this row since 0035: a row whose `tenant_id` is absent from `crm.tenant`
is invisible to the cross-tenant pre-flight, "because nothing can enumerate it: no table
references the registry", and giving every tenant-scoped table a foreign key "would close it and
is a much larger change". It was 45 keys. 0053 had added the first.

### The first run found the defect it was written to close

```
NOTICE:  backfilled the registry from crm.account_assignment: 12 row(s) named a tenant it had
         never heard of (for example 55555555-5555-4555-8555-555555555555)
NOTICE:  backfilled the registry from crm.config_change: 175 row(s) …
NOTICE:  backfilled the registry from crm.outbox_dead_letter: 36 row(s) …
NOTICE:  backfilled the registry from crm.rep_profile: 19 row(s) …
         … eleven tables in all …
NOTICE:  tenant registry references: 45 added, 11 table(s) needed a backfill first
```

Eleven tables held rows for tenants the registry had never heard of. They were all fixture
tenants, and that is not a mitigation: every one of those suites was writing a state the schema
is supposed to forbid, and none of them noticed, because nothing could notice. That is the
production hole in miniature.

### The validation trap, which this migration would otherwise have walked into

`ADD CONSTRAINT … FOREIGN KEY` validates existing rows. 0027 established what that costs here: a
foreign key's **bulk validation scan is confined by row security**, and this migration runs as
`crm_app`, which OWNS these tables and is FORCEd under their policies. With no tenant context the
scan sees nothing, and the constraint is accepted on a vacuous pass.

That is not a hypothetical in this migration, it is the exact defect being closed: the rows the
constraint has to find are, by definition, rows nobody can enumerate. So FORCE is lifted per
table for the check and restored immediately — 0027's pattern, and the only sanctioned use of it.
Without that, a deployment holding orphan rows would have ended up with 45 constraints created,
trusted and wrong.

### Backfill, not refusal — and the argument was already in the repository

The first draft refused: it counted the orphans, named the table and an example, and told a human
to decide.

```
ERROR:  unregistered-tenant-rows: crm.account_assignment holds 12 row(s) whose tenant_id is not
        in crm.tenant (for example 5555…). This migration cannot repair them… Register the
        tenant, or erase it through crm-erasure, then migrate again.
```

Finding twelve on the first database is the strongest argument that the row was real, and also
the argument against refusing. `packages/api/src/principal.ts` had carried the reason in its own
words since 0050: refusing unregistered tenants "would be a different and much larger change — a
real one, and arguably right — but making it a side effect of adding a deletion signal would lock
out every such deployment on upgrade". A migration that cannot be applied leaves the hole open on
exactly the deployments that have it.

So the registry is backfilled from the data — 0073's measurement turned into a repair — with the
one inference named rather than buried. Existence is **derived**: the rows are there.
`status = 'active'` is **inferred**, and it is the only value that is not a regression, because
every consumer of this registry filters on it (`activeTenants`, the channel-coverage check, the
deletion watcher), so backfilling `paused` would register the tenant and leave its work undone —
the state being fixed. The provenance goes in the display name, and a NOTICE names each one,
because the scheduler will now do work it was silently skipping.

### The fresh database is the run that mattered

The development database passed the full suite after 27 suites were repaired. A database built
from nothing then failed 20 more:

```
Test Files  20 failed | 89 passed (109)
```

Every one was a suite whose tenants the development database had already *backfilled*, so they
never needed to register anything there. The backfilled database was being kinder than reality,
which is the same trap as a fixture that is kinder than reality wearing different clothes. The
only honest verification of a migration that changes what rows may exist is a database that never
held the old ones.

Forty-seven suites in total now register their tenants. Three classes of repair:

- **Never registered at all** → `registerFixtureTenant`, which deliberately does not update an
  existing row: a suite that set its tenant to `erp_deleted` must not have it quietly reset, since
  the whole point of that status is that nothing walks it back.
- **Deleted the registry row in teardown** → reset it instead. The delete is refused while the
  tenant holds anything, and the first run after 0075 showed how badly the old shape failed:

  ```
  error: update or delete on table "tenant" violates foreign key constraint
         "outbox_dead_letter_tenant_id_fkey" on table "outbox_dead_letter"
  ```

  and in the api suite, whose `afterEach` delete raised and left the tenant `erp_deleted`:

  ```
  AssertionError: expected 'tenant 8a11… has been deleted at the ERP…' to match /suspended/
  Tests  201 failed | 27 passed (228)
  ```

  One broken teardown, 201 failures, all of them true statements about a tenant that should have
  been handed back.
- **Waited on a clock** → wait on the condition. One tick walks every ACTIVE tenant, and since
  every suite's tenants stay registered, a tick now provisions dozens before it reaches the
  scheduler suite's own — so a fixed 120ms wait stopped the loop before any drain happened. That
  slowdown is a real operational fact and not only a test artefact: the backfill puts previously
  invisible tenants onto the scheduler's list, which is the fix rather than a side effect.

### The claims that had to be rewritten, because they were true and are now false

Four assertions in this repository stated things 0075 makes impossible. Each was rewritten to
assert the new truth rather than relaxed:

- **"is served normally when the registry does not list it at all"** (the api suite) → **"cannot
  be unlisted at all while it has a rep"**, asserted by the constraint that refuses the DELETE.
  The old test existed so that "the next person to tighten the join would not lock out every
  deployment that never filled the registry"; the backfill is what makes tightening safe.
- **"carries no foreign key at all"** (`outbox_dead_letter`) and **"declares no foreign key to
  EITHER parent"** (`notification_delivery`) → "names no PARENT whose lifetime could govern the
  history", with the registry reference asserted by name. Every reference 0046 and 0048 removed
  was a parent whose deletion took the record with it; `ON DELETE RESTRICT` to the registry can
  only stop the registry row going away.
- **0073's "finds a tenant that has data and no registry row"** → **"cannot be planted at all any
  more"**, taking `23503` from `notification_policy_tenant_id_fkey`. That is the clearest
  statement of what this closes: the function 0073 built to MEASURE the gap now has nothing to
  find, and the test says why. It stays because it derives from `pg_catalog` and would still
  catch a tenant-scoped table that acquired rows without the key.
- And `scripts/verify-tenant-registry.sh`'s control was inverted the same way. It planted a row
  and expected a sighting; it now expects the refusal, plus a separate non-vacuity check that the
  derivation enumerates any tenants at all:

  ```
  NOTICE:  refused by insert or update on table "notification_policy" violates foreign key
           constraint "notification_policy_tenant_id_fkey"
  ok: and a tenant with data and no registry row cannot be planted at all (0075)
  ok: and the derivation still enumerates tenants with data, so a clean verdict means something
  ```

### One production path changed, for the better

`recordTenantDeletionCheck` now asks the registry **before** it writes. The check log is
tenant-scoped, so an entry for an unlisted tenant is refused by the key — correct, with the wrong
sentence: a driver's `violates foreign key constraint "tenant_deletion_check_tenant_id_fkey"`
tells an operator nothing, where `TenantNotRegisteredError` says the ERP has deleted a tenant this
CRM has no row for and names what did not happen as a result. The old shape recorded the
observation and let `watchTenantDeletion` notice that nothing had been marked, which could only
run after the write the key now refuses first. Losing that record costs nothing: since 0075 an
unlisted tenant holds no rows anywhere, so there was never any data of theirs to stop processing.

And `crm.tenant_is_registered` is that question in SQL, with exactly one caller. That is the
honest number rather than a disappointing one: nothing else needs to ask, because everything else
is answered by a key.

## Which mechanism settled it

*2026-10-31, migration 0076 against a real Postgres 16 over TCP with scram: `npx vitest run`
(110 files / 2,724 tests) on the development database and on one built from nothing, `pnpm
typecheck`, all 76 migrations through the runner, `pnpm client:verify` (334 checks). The live
ERP gate was **not** run — see the last section, which says why.*

ADR-0001 carried a row saying the CRM's idempotency guarantee "rests on the ERP leaking a driver
message to clients", and that closing it meant "asking for a stable error code, or having the
relay re-`GET` the target record on an ambiguous 500 — the second is a design change, not a
defect fix, so it is a decision rather than a task".

### The first finding was that the work was already done

The re-`GET` exists. `dispatch` has `disambiguate`; `isAmbiguousWriteFailure` draws the line on
whether the ERP **told** us an outcome rather than on a list of its codes — 500 and above, or a
failure that is not an `ErpError` at all — with the reason written down in the function's own
comment: "enumerating codes instead would be the same defect one layer up from the one this
closes". `probeAnswersDelivery` restricts it to creates, because an `update`'s record existed
before the write and a `transition`'s question is the record's state. The probe OUTRANKS the
regex, and a probe that cannot answer raises the original error unchanged, so nothing is
dead-lettered because a check failed.

And `scripts/live-erp/drive.mjs` already pinned it with a control: byte-identical error bodies,
one target id the ERP holds and one it does not, and the assertion "a landed write settles as
already_delivered against an ERP that leaks nothing — THE OPEN ITEM, CLOSED".

So the row was stale. The honest action on a row whose work shipped under another number is to
close it and say when, which is what happened — not to build it again.

### What was genuinely left is the gap that gate pinned in its own words

```
PINNED GAP: a delivered row records no reason, so which mechanism settled it is not readable
from the queue — `markDelivered` takes none
```

That matters for exactly the reason the original row gave. The regex is still there, as the
documented fallback for when the probe cannot answer — so a deployment settling every redelivery
by a sentence the platform never promised to keep looks **identical** to one settling none that
way. The dependency went from load-bearing to invisible. Better, and not the same as gone.

So the question becomes a query:

```sql
SELECT settled_by, count(*) FROM crm.outbox WHERE state = 'delivered' GROUP BY 1;
```

Five values, each one something a reader can act on: `accepted` (the ERP answered this attempt),
`read_back` (the probe asked and the ERP had it — evidence), `conflict_status` (a real 409 — a
statement), `duplicate_key_text` (the regex — an inference from a sentence), and `unrecorded` for
rows delivered before the column existed. That last one is **named rather than guessed**:
backfilling `accepted` for rows whose mechanism nobody knows is the shape of lie the column
exists to stop.

### The pairing, and the five fixtures it caught

`outbox_delivered_records_its_mechanism` pairs the state with the column in both directions: a
delivery must say, and nothing else may.

```
UPDATE crm.outbox SET state = 'delivered'    WHERE id = … → outbox_delivered_records_its_mechanism
UPDATE crm.outbox SET settled_by = 'accepted' WHERE id = … → the same constraint
UPDATE … settled_by = 'probably_fine'                     → outbox_settled_by_vocabulary
```

It found four fixtures planting a delivered row by hand and one raw `UPDATE` in the api suite,
each of which now supplies the pairing itself. That is the CHECK doing its job rather than
obstructing: a fixture writing a state the schema forbids is a fixture modelling something that
cannot happen.

And the CHECK and the TypeScript union are asserted to be the **same list**, derived from
`pg_constraint`, so a migration that widens one without the other fails on the day it is written.

### The type had to carry the pairing, after the first version did not

`Outcome` first gained an optional `settledBy`, which left the relay writing:

```ts
const settledBy = outcome.kind === "delivered" ? "accepted" : (outcome.settledBy ?? "duplicate_key_text");
```

A default that would have **misreported** the mechanism for any future branch that forgot to set
one — the same lie the column exists to stop, one layer up, written while writing the thing that
stops it. `Outcome` is a discriminated union now: both delivered kinds require the field, so the
omission is a type error. That change also forced the `TargetConfirmedAbsentError` branch to say
what it does when the classifier and the probe disagree about a fact — it refuses to settle on
the contradiction and retries — where before the narrowing was implicit and unexamined.

### The surface somebody reads

`crm.outbox_settlement_exceptions(tenant)` counts the delivered rows whose mechanism was not
`accepted`, under the caller's own row security, and the drain's log line appends
`settled=read_back:3` only when there is something to say — the same rule the `LOST=` prefix
follows, because a line that always carries a number nobody reads is a line nobody reads.
`accepted` is excluded on purpose: it is the overwhelming majority of every queue, and a number
that is always large sits badly next to the ones that matter.

One diagnosis in this increment came from a stub rather than from the product, and it is worth
the line: the scheduler suite's fake relay is cast through `unknown`, so adding `settlements` to
`RelayResult` could not be caught by the compiler. The drain reported
`TypeError: Cannot read properties of undefined (reading 'size')` as a **job error**, which read
as "the relay is broken" until the job's own `last_error` was queried. Six stubs, one field.

### Two scheduler tests, and the evidence that finally named the cause

The loop tests failed in CI on the previous increment and the message said nothing useful:

```
Error: the scheduler never reached: a drain for any tenant (within 25000ms)
```

So `until` learned to report what the scheduler **did**, and the next run answered it in one
read:

```
4526 tick(s), each seeing one of [1] tenant(s); 0 job event(s):
```

One tenant — so the pause the suite now performs worked and the loop was looking at the right
registry — and not one job ever came due. The tests had been relying on `ensureJobs` to create
`relay_drain` and on it being due immediately, which is the provisioning path's timing and not
the loop's. They plant one due job now, `now() - interval '1 minute'`, which is this
repository's own lesson rather than a flourish: `claimDueJobs` compares `next_run_at` against
the instant the **scheduler** supplies — Node's clock, in another process — and a fixture that
wrote Postgres's `now()` leaves the job not-quite-due on a server a few milliseconds ahead.

### What was not run, and why

The flipped assertion in `scripts/live-erp/drive.mjs` — `settled_by === "read_back"` in place of
the sentence describing the gap — is the one thing in this increment that has **not** been
executed. That gate needs CrossEngin installed and built, and this phase's instruction is to
read that repository and not modify anything in it; it has no `node_modules` here, so the gate
cannot run without changing it. The assertion is the live form of the one the contract suite
proves against a real database, which is as safe as an unexecuted assertion gets — and it is
unexecuted, which is the part worth writing down rather than leaving for somebody to discover.

And the stable error code is still the ERP's to offer. With one, the regex could go entirely
rather than remaining as a fallback that now, at least, counts itself.

## 2026-12-16 — the CRM as an ERP agent, against the ERP as it ships

*`./scripts/verify-live-erp.sh` (rewritten), CrossEngin `1dcc386` (its dist built from `cb87a3c`;
the later commit changes no non-test source), PostgreSQL 16.15. 37 driver checks plus the shell's
own, 0 failures. docs/ADR-0002 is the decision.*

**Why the gate had to change.** The ERP's shipped compose runs `--credential-login`, and its CLI
refuses `--jwks-url` beside it. The gate shows it: it boots the ERP with both and the process exits
naming them "mutually exclusive". So the arrangement every section above verified cannot be set up
against the ERP as shipped.

**How the ERP is booted.** The shipped compose's `api` command, minus `--ai-design*`,
`--require-design-review`, `--design-review-role`, `--ai-max-*`, `--record-import`,
`--unusual-entries-*`, `--fx-rates-source ecb` and `--agent-runs` (a model provider or the network,
and nothing the CRM calls). Secrets generated per run. As the cluster superuser, not the shipped
`crossengin_app` role.

**What is provisioned, through the ERP's own routes.** A tenant (`POST /v1/platform/tenants` with
the bootstrap api-key) and its starter chart; an ERP person with `erp_admin` plus the roles the
agent will hold, a password and a session (`/v1/auth/token`); the CRM's agent
(`erp_viewer` + `warehouse_clerk`, `erp_accountant`, no automatic writes); and a control agent
holding `erp_admin`. On the CRM side, one `crm.erp_service_principal` row,
`credential = 'agent_key'`, pinned to the agent's id — and the same row refusing an `erp_role`
(`erp_service_principal_credential_shape`).

**What was measured.**

| | result |
|---|---|
| credential built from `ERP_AGENT_KEYS_FILE` alone | `per_tenant`, no signing key, identities by id only |
| `GET /v1/agent/self` | the pinned agent, roles `erp_viewer, warehouse_clerk, erp_accountant` |
| `GET /v1/meta/schema` as the agent | 54 entities; byte-identical to the recaptured baseline |
| Item / Warehouse / Account / Employee list | all served |
| `Item.standard_cost`, `Employee.work_email` | redacted for the agent, present for the admin |
| headers the CRM sent (9 requests) | `x-api-key` on every one, `authorization` on none |
| a CRM rep's login token at `/v1/items` | **401**; the agent key on the same path 200 |
| the agent key with another tenant's `x-tenant-id` | 401 `tenant_mismatch` |
| `/v1/admin/agents` as the agent | 403 `agent_person_only` |
| an agent holding `erp_admin` | refused by the CRM after one request (`/v1/agent/self`) |
| StockMovement create, no grant | one proposal filed, nothing written, no second proposal on retry |
| …approved by the person | record exists, `created_by` = the person; row `delivered`, `settled_by = read_back` |
| …a second one rejected with a note | row `dead`, reason names the rejection and the note |
| …with `StockMovement.create` granted | `delivered`, `settled_by = accepted`, no proposal |
| Expense reimburse | proposal; person approves; expense `reimbursed`; row `settled_by = person_approved` |
| Expense create as the CRM builds it | proposal; person approves; **the ERP refuses it `lifecycle_state_not_initial`**; row dead-letters with that reason |
| agent suspended | the CRM refuses with "suspended or revoked" |
| scheduler binary, `NODE_ENV=production`, only `ERP_AGENT_KEYS_FILE` | boots, logs its agent identity, refreshes a snapshot; the key's secret appears in none of its output |
| retention vocabulary vs the ERP's source | unchanged |
| ERP checkout | untouched |

**The finding.** The CRM's expense posting creates an `Expense` already in `approved`; the ERP
now permits a create only in a lifecycle's initial state (CrossEngin ADR-0419). Pre-existing, on
any credential, and an owner decision (ADR-0002, "Known defect").

**Not proven here.** The older service-token gate (not re-run). The ERP's confined database role.
More than one tenant or scheduler. The `update` path through a proposal (unit-tested only).

## 2026-12-16 (later): a person approves each expense claim in the ERP (docs/ADR-0003)

The finding above is closed. The CRM now creates the `Expense` in `draft`, and the `expense_post`
job asks for `submit` and then `approve`, each only after the previous one executed, each a
request a person approves. `scripts/verify-live-erp.sh` section H drives a real CRM claim through
it with the CRM's own store, sweep and progression; only the ERP people's approvals are done by
the driver.

Run against CrossEngin `e1884c4` (its source is identical to `1dcc386` apart from one deleted
stray file; dist built from `cb87a3c`). The agent now holds `controller` as well, so it may ask
for `approve`; `packages/acl/schema/baseline.json` was recaptured, and the only change is the
agent's role list in the `viewer` block. A second ERP person (`controller` + `ap_clerk`) is
provisioned beside the `erp_admin` one.

| | default | `LIVE_SEGREGATION_OF_DUTIES=1` |
|---|---|---|
| driver checks | **47, 0 failures** | **52, 0 failures** |
| the sweep posts the claim | create queued with `state = draft` | same |
| while the create waits | claim reads `waiting_for_erp_approval` / `create`; nothing more filed; reimburse refused `ErpApprovalPendingError` | same |
| person 1 approves the create | ERP `Expense` in `draft`; row `delivered` (`read_back`) | same |
| next pass | files `submit` and not `approve` | same |
| person approval #1 (submit) | ERP `submitted`; next pass files `approve` | same |
| person approval #2 (approve) | person 1 approves; ERP `approved` | person 1 (the creator) approves: HTTP 200, proposal fails `422 maker_cannot_approve`; row dead with "a second person must approve"; claim `refused_in_erp`, `secondPersonRequired: true`; manager told "needs a second approver"; row revived → one fresh request; **person 2** approves; ERP `approved` |
| next pass | `erp_approved_at` recorded | same |
| repeated sweeps and passes | one row per step, one ERP `Expense` | same |
| reimburse | a request; person 1 approves; ERP `reimbursed`, `person_approved` | a request; person 2 approves; ERP `reimbursed` |

## 2026-12-16 (later still): the ERP as its confined role; rotation and standing (docs/ADR-0008)

The gate now runs the ERP's API **as `crossengin_app`**, the role the shipped compose's
`app-role` step creates: `migrate` and `document-indexes` run as the owner, then the ERP's own
`deploy/postgres/roles/app-role.sql` is run with the name and a fresh password in the
environment, and `operate-server` is booted with `PGUSER=crossengin_app`. The gate reads the
role back from `pg_roles` (LOGIN, NOSUPERUSER, NOBYPASSRLS), checks it owns no relation, and
checks the ERP's own boot line: `[pg] row-level security: role crossengin_app is confined on all
120 policied table(s) in schema meta`. Every request the CRM made in this run was under the
ERP's row-level security.

Run against CrossEngin **`3d442d8`** (HEAD of `/home/user/CrossEngin` at the time), built from a
clone of that checkout (`pnpm install`, then `pnpm -r --filter @crossengin/operate-server...
--filter @crossengin/kernel-pg... build`) so that no other reader of the original checkout saw a
half-built `dist`; the clone was clean before and after, and fingerprinted unchanged. The CRM's
Postgres was a throwaway PostgreSQL 16 cluster.

| | default | `LIVE_SEGREGATION_OF_DUTIES=1` |
|---|---|---|
| driver checks (`drive-agent.mjs`) | **47, 0 failures** | **52, 0 failures** |
| shell checks | 34, all passed | 34, all passed |
| `packages/acl/schema/baseline.json` vs what the ERP serves the agent | byte-identical (54 entities) | same |

New in this run, both modes:

| §9 / 9b / 9c | result |
|---|---|
| first probe of the write path (empty `POST /v1/agent/proposals`) | passes the ERP's gate; `crm.erp_tenant_standing` = `open` |
| a second agent created in the ERP | both agents' keys answer `GET /v1/agent/self` 200 at once |
| next agent staged before its key is loaded | scheduler logs `ROTATION_REFUSED:<id>`; `crm.switch_to_next_erp_agent` refused `erp-agent-rotation-refused` |
| scheduler restarted with both keys | `rotation=verified:<id>`, roles `erp_viewer,warehouse_clerk,erp_accountant,controller` recorded |
| switch | the principal's agent is the new one; the next pass probes as it and records `current_confirmed_at`; `previous_agent_id` is the old one |
| old agent revoked in the ERP | its key 401, the new key 200; the scheduler's next pass `standing=open`, no job error, no hold. Events: `staged, refused, verified, switched, confirmed` |
| ERP suspends the tenant (`/v1/platform/tenants/{id}/suspend`) | within the ERP's 30 s status cache and one relay pass: `HELD=writes_blocked`, `erp_status = suspended`, **both** CRM administrators notified |
| ERP reactivates it | `standing=open changed`; both administrators notified again |
| ERP suspends the CRM's agent | `HELD=key_refused` — recorded as a refused key, not as a deletion |
| ERP reactivates the agent | `open` again. Standing history: `->open, open>writes_blocked, writes_blocked>open, open>key_refused, key_refused>open` |
| any agent key's secret in the scheduler's output | none |

**Not proven here.** `pending_deletion` and `deleted`: the shipped compose mounts no
deletion-request route, so the gate cannot put the tenant there; those answers are covered by
`packages/relay/src/standing.contract.test.ts` and the classifier's tests. A relay pass that
holds real queued writes during the suspension (the outbox was empty by then; the hold is
proved in `standing.contract.test.ts`). The older service-token gate (not re-run). More than one
tenant or scheduler.

## 2026-12-17: a movement says what moved, and a sample leaves custody by name (docs/ADR-0009)

Run against CrossEngin **`29f4d76`** (ADR-0522), built from a clone of that commit in its own
scratch directory, the clone fingerprinted unchanged before and after. The ERP was booted with the
shipped compose's flags as **`crossengin_app`** (LOGIN, NOSUPERUSER, NOBYPASSRLS, owning nothing;
the ERP's own boot line says it is confined on all 120 policied tables). The CRM's Postgres was a
throwaway PostgreSQL 16 cluster.

| | default | `LIVE_SEGREGATION_OF_DUTIES=1` |
|---|---|---|
| driver checks (`drive-agent.mjs`) | **64, 0 failures** | **69, 0 failures** |
| shell checks | all passed | all passed |
| `packages/acl/schema/baseline.json` vs what the ERP serves the agent | byte-identical (54 entities), recaptured from this ERP | same |

New in this run, section S of the driver, all through the shipped dist (snapshot sweep, issue poll
over the scheduler's reader, the rep's confirmations, the mirrors, the relay, the reconciliation):

| step | result |
|---|---|
| ERP person creates a lot-tracked and a serial-tracked item, a `field_custody` warehouse for the rep's employee, stock at the depot and three issue pairs | each `transfer_in` names its `transfer_out` |
| snapshot sweep as the agent | `product_snapshot.tracking` = `lot`/`serial`, `expiry_tracked`; the custody warehouse with its custodian |
| the rep's location | resolved from the ERP (`source: erp`), no hand-set map |
| first poll, at two movements a page | full read, **two list requests through the cursor**, 3 issues, all paired by link |
| the lot-tracked issue | lot and expiry from the movement's fields (`lot_source: movement`) |
| the serial-tracked issue | `issued_serials` = the three the warehouse issued |
| one more issue pair, second poll | incremental: the request carries `created_at[gte]` = watermark − 10 min; 1 new issue |
| the same reader from just past the watermark | **0 rows** — the ERP applies the filter |
| confirming with a serial that was not issued | refused, pointing to `wrong_serials` |
| confirming with no serials | the rep holds exactly the three issued units |
| a return of 2 | `transfer_out` at the custody location (destination: the depot) + `transfer_in` at the depot naming it, with lot and expiry; both delivered |
| a disbursement | `sample_disbursement` at the custody location, `recipient_reference` = `crm:hcp:<uuid>`, `responsible_employee_id` = the rep's employee; the agent reads the reference back; the prescriber's name is nowhere in the ERP's record |
| a destruction witnessed by a colleague | `destruction` naming both employees |
| ERP-side issue of 11 at the location, then a return of 3 | dead-lettered `stock_insufficient` with `dead_facts.shortfall` = `{available: 1.000, requested: 3.000, lotNumber, warehouseId, …}` |
| ERP-side `sample_disbursement` of 1, poll, reconciliation | `erp_refused_stock_insufficient` with the same shortfall; `disbursement_differs` ERP 2.000 against CRM 1.000; no `destruction_differs` |

**Not proven here.** An ERP that predates ADR-0522 (the reader's full-read fallback and the legacy
`reason` convention are covered by unit and contract tests only). A transfer between two reps'
custody locations (contract test only). The CRM's `GET /v1/admin/samples/stock-locations` against
the live ERP.

## 2026-12-24: the baseline recaptured, canonical slugs, numbers compared as numbers (docs/ADR-0024)

Run against CrossEngin **`02448069`** (the agent gate) and **`0b2c03db`** (the service-token gate:
another session merged into the checkout between the two runs; the served schema was the same, and
each gate's own check found no file changed during its run). The ERP's `dist` was not rebuilt here.

| gate | result |
|---|---|
| `LIVE_RECAPTURE_BASELINE=1 ./scripts/verify-live-erp.sh` (first run) | recaptured `baseline.json` (59 entities), then failed in codegen: the ERP now serves a `file` input (`Expense.receipt`, `Candidate.cv_file`, `JobApplication.cv_file`) the ACL's schema did not know; added and regenerated |
| `./scripts/verify-live-erp.sh` (second run) | **71 driver checks, 0 failures**, every shell check passed; `baseline.json` byte-identical to what the ERP serves the agent |
| `./scripts/verify-live-erp-service-token.sh`, **without** `LIVE_ALLOW_BASELINE_DRIFT` | **145 checks (94 + 51), 0 failures**; the baseline identical apart from the caller's own block |

New in these runs:

| check | result |
|---|---|
| `resourceSlug` against the served schema | equal for 59 of 59 entities; the five respelled: `activities`, `bills-of-materials`, `currencies`, `journal-entries`, `opportunities` |
| each canonical path, and each old spelling | canonical 200 with no `Deprecation`; old spelling 200 with `Deprecation: @1797552000` |
| every request the shipped CRM code made in the agent run (83) | none named a deprecated slug |
| `list_price[gte]=100` with `sort=list_price` through the ACL, four items priced 1500, 9, 100, 1000 | `["100.000","1000.000","1500.000"]` — numeric, where text order would put 1000 before 9 |
| descending sort | `["1500.000","1000.000","100.000","9.000"]` |
| `list_price[lt]=100.5` | `["100.000","9.000"]` |
| raw `list_price[ne]=n/a` | 200 with **every** row; the ACL refuses that value before sending it |

**Not proven here.** The `.xlsx` export and the deadline reminder do not touch the ERP; they were
verified against the CRM's own database (ADR-0024, *Verified*).
