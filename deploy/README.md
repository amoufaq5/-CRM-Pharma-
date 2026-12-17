# Deploying the CRM

Three processes and a TLS edge:

| | kind | what it does |
|---|---|---|
| `migrate` | one-shot | brings the `crm` schema up to date, then exits 0 |
| `api` | long-running | the HTTP API reps and the web client talk to |
| `scheduler` | long-running | drains the outbox to the ERP, refreshes snapshots |
| `caddy` | long-running | automatic HTTPS, the field client's files, and the proxy to `api` |

The first three run the **same image** with different entrypoints, so what is tested is
what ships. `caddy` is the same Dockerfile's `web` target: caddy:2 plus the field client's
bundle, produced by that build stage from the committed sources — so the files a browser
downloads cannot drift from the API they call.

**One origin is load-bearing, not tidiness.** The app is served from this host and calls
`/v1/...` on this host, so the browser never makes a cross-origin request — which is why
the web app needs no CORS. The **phone app** (`apps/mobile`, docs/ADR-0006) is a different
origin — `capacitor://localhost` on iOS, `https://localhost` on Android — so the API carries a
deny-by-default CORS policy that allows exactly those when `CORS_ALLOW_NATIVE_APP=true`, plus
any web origins named in `CORS_ALLOWED_ORIGINS`. With neither set, every cross-origin request
is refused, which is the web deployment's behaviour unchanged.

**Push to phones** is the scheduler's: `FCM_SERVICE_ACCOUNT_FILE` (preferred, a mounted secret)
or `FCM_SERVICE_ACCOUNT_JSON`, a Firebase service account's key with the *Firebase Cloud
Messaging API Admin* role. Absent, nothing is pushed and the scheduler says so at boot.

> **Status.** The stack **has been built and run** — image, migrations, api,
> scheduler, and a real Postgres — and that is new as of 2026-10-07. Everything in
> this directory spent six weeks marked "not built, no Docker daemon available",
> and the second half of that was never checked. `dockerd` starts fine in the
> container these files were written in. Nobody had tried. The image did not
> build, in four independent and individually fatal ways, and every one of them
> was invisible both to reading the file and to a build on a laptop.
>
> Reproduce it with `pnpm deploy:smoke` (needs a daemon; it builds the image and
> brings the stack up), or `pnpm deploy:image` for the thirty-second version that
> replays the build without one. CI runs all three layers on every push.

## What is and is not verified here

Three scripts, in increasing cost, and it is worth knowing which one answers what.

**`pnpm deploy:verify`** — ten static properties, no daemon needed.
`docker compose config` is client-side and does real work: it resolves the anchors
and merges, expands every `${VAR}`, and fails on an unknown key or a dangling
service reference. On top of that:

- the compose file resolves against the committed `.env.example`, and every
  `${VAR}` without a default is documented there (a variable added to compose and
  forgotten in the example is the most likely real failure);
- `api` and `scheduler` run as `crm_app`, never the admin;
- neither serves before `migrate` completes successfully, and `caddy` waits for
  `api` to be healthy;
- no image floats on `latest`, and the runtime image is not root;
- only the `scheduler` can be given the ERP signing key;
- **the Dockerfile's manifest layer lists every workspace package**, derived from
  `pnpm-workspace.yaml` rather than by hand;
- **`.dockerignore` keeps the host's `node_modules`, `dist/` and `*.tsbuildinfo`
  out of the build context**;
- **the root `tsconfig.json` references every package with sources**, so the
  image's single `tsc --build` cannot silently skip one.

The last three exist because of what the first seven missed. They are cheap and
they are not sufficient: all seven passed for six weeks over an image that could
not build.

**`pnpm deploy:image`** — replays both stages of the Dockerfile without Docker,
against a context assembled from tracked files only, and then runs the
entrypoints out of the runtime stage's file set. It *interprets* the Dockerfile
rather than restating it, because a restatement would have been written from the
same wrong list. Thirty seconds, no daemon, and it catches all four of the
defects below.

**`pnpm deploy:smoke`** — builds the image and brings the stack up against a real
Postgres. What it proves, each of which had never run before:

- the image builds from a clean context;
- `migrate` **refuses** a database with no ERP in it, naming the real cause (the
  `0001` precondition, previously tested only in SQL);
- with the ERP stand-in present, all 54 migrations apply, and a second run
  applies nothing;
- the api comes up **healthy**, which includes "connected as a role row-level
  security applies to" — so the compose file's two identities are proven, not
  asserted;
- `/healthz` answers 200, the JWKS answers **503 rather than an empty key set**
  when nothing is published, and a real route answers 401 with an RFC 9457
  problem document;
- the scheduler refuses to start with no ERP credential and starts with one, and
  **the api publishes exactly the key the scheduler signs with** — the credential
  design working across two containers and a database.

What is still unexercised: ACME (the edge is tested against `DOMAIN=localhost`
with Caddy's internal CA), a real OIDC issuer, and the ERP itself. All three are
someone else's host.

### The four defects, since the shape of them is the lesson

| | what | why nothing caught it |
|---|---|---|
| 1 | the manifest layer copied 8 of the 16 workspace `package.json` files, so the other eight were not pnpm importers, got no `node_modules`, and `tsc --build` failed with TS2307 on `@crm/db` from inside `packages/notify` | nothing compared that list to the workspace |
| 2 | `@crm/erasure` was not a root `tsconfig` reference, so `tsc --build` never built it — the GDPR Article 17 executor and the tombstone signer were missing from the image, and from `pnpm build` | it typechecks, its tests pass, and nothing asks whether it is compiled |
| 3 | `pnpm prune --prod` rewrites `node_modules` and asks first, refusing outright with no TTY. A docker build has none, so the step could never have succeeded | only running it says so |
| 4 | and had it run, prune empties every workspace importer's `node_modules` and relinks only the root, so the api would have died on `Cannot find package '@crm/callplan'` at its first import | only running the result says so |

The reason all four survived: no `.dockerignore`, so `COPY packages/ packages/`
landed the host's `dist/` and `tsconfig.tsbuildinfo` on top of what pnpm had just
installed. `tsc` then found every project up to date, emitted nothing, and the
image shipped artifacts compiled on a developer's machine. A laptop build looked
correct; only a clean one — which is to say, only CI, which was not building —
would have shown the truth.

## The one ordering constraint: the ERP goes first

ADR-0001 chose a shared database. The CRM reads ERP master data over SQL from the
same database and grants itself `SELECT` on `meta.operate_entity_records`, so that
table has to exist before the CRM's first migration runs.

Migration `0001` checks for it and fails with a message naming the real cause,
because the alternative is a deploy dying on `schema "meta" does not exist`
thirty lines later and sending whoever is on call hunting in the wrong place.

So: **run the ERP's `crossengin apply` against this database before `migrate`.**
For local work, `scripts/setup-test-db.sh` builds a faithful stand-in instead.

## Two database identities

This is the isolation guarantee, not a convention.

| role | used by | why |
|---|---|---|
| `POSTGRES_USER` (admin) | `migrate` only | `CREATE ROLE`, `CREATE EXTENSION` — things `crm_app` cannot and must not do |
| `crm_app` | `api`, `scheduler` | owns `crm.*`, holds `SELECT` on exactly one ERP table |

A table's **owner bypasses row-level security** — verified, not assumed
(`packages/db/src/rls.contract.test.ts`). If an application process connected as
the admin, every query would see every tenant's rows and every RLS policy in the
schema would be decoration. A **superuser bypasses RLS even under `FORCE`**, so
`crm_app` is explicitly `NOSUPERUSER NOBYPASSRLS`.

**This is enforced at runtime, not just configured.** `withTenantContext` — the
only sanctioned way to reach a `crm.*` table — asks the server which role its
statements will run under and refuses a role that is `SUPERUSER` or `BYPASSRLS`.
So a wrong `PGUSER` does not quietly widen every query:

| | as `crm_app` | as the admin role |
|---|---|---|
| `GET /healthz` | `200 {"status":"ok"}` | `503 degraded`, naming the role and the fix |
| any tenant request | served | `500`, with the reason in the structured log |
| a `scheduler` tick | runs | `tick_error` per tenant, no work done |

The 503 is the one that matters operationally, and the compose file now acts on it:
`caddy` waits for the `api` service to be **healthy**, not merely started, so a
misconfigured deployment never takes traffic. It gated on `service_started` when
that paragraph was first written — the claim was ahead of the configuration, and
`scripts/verify-deploy-stack.sh` now asserts the gate so it cannot drift back.
The role name appears in `/healthz` and in the log — both read by the operator who
can change it — and never in a request response, which a tenant can read.

The migration runner enforces the same split internally: it connects as the
admin, runs the two DBA files, then `SET ROLE crm_app` before the application
migrations so the tables come out owned by the right role. That bug has happened
once already — migration `0010` created an extension, which made it a DBA file,
which left its tables owned by `postgres`. The runner now does it rather than
trusting a deploy script to remember.

The compose file hardcodes `PGUSER: crm_app` for `api` and `scheduler`; it is not
an `.env` knob, so it cannot be set wrong.

## First deploy

```bash
cd deploy
cp .env.example .env     # then fill it in
$EDITOR .env
# Precisely which values must be real, since "nothing works as shipped" was too
# strong and an operator acts on that kind of sentence: with the placeholders
# untouched, db, migrate and api come up and /healthz answers 200 (deploy:smoke
# does exactly this). The two that must be real are OIDC_* — without a reachable
# issuer every request is a 401 — and the scheduler's signing key, without which
# it refuses to start and says so. The passwords should obviously not stay
# `change-me-*`.

# 1. the ERP must already be in this database (see above)
# 2. build once, then let compose order the rest
docker compose build
docker compose up -d
```

`migrate` is gated on `db` being healthy, and both app services are gated on
`migrate` exiting 0 (`service_completed_successfully`). A failed migration
therefore stops the deploy instead of starting an API against a half-built
schema.

Check it:

```bash
docker compose logs migrate     # one JSON object per line; ends with {"type":"done"}
curl -fsS https://$DOMAIN/healthz
```

`/healthz` queries the database, so a 200 means the API can actually serve — not
merely that the process started.

### Using the ERP's existing Postgres

The bundled `db` service exists for local work. In a real deployment the database
is the ERP's, already running:

1. Delete the `db` service and the `db-data` volume from `docker-compose.yml`.
2. Remove the `depends_on: db` from `migrate`.
3. Point `PGHOST`/`PGPORT`/`POSTGRES_DB` at the ERP's cluster.

Nothing else changes. The CRM adds a schema to that database; it does not get one
of its own.

## Every subsequent deploy

```bash
docker compose build
docker compose run --rm migrate node packages/db/dist/bin/migrate.js --dry-run
docker compose up -d
```

The dry run changes nothing and reports what a real run would do. It exits **1**
if an already-applied migration file has been edited — the runner refuses those
rather than silently re-running or silently skipping, so finding out before the
deploy window is better than during it. Fix forward with a new numbered file; do
not edit history.

The two DBA migrations run on **every** deploy, by design: the ledger that would
track them is created by one of them. That makes idempotence a requirement, not a
courtesy, and the runner's failure message says so.

## Secrets

`deploy/.env` is gitignored and is the only place secrets live in this setup.
Two properties worth keeping if you move to a secret manager:

- **`CRM_APP_PASSWORD` is applied by the migration runner**, via `ALTER ROLE`.
  Rotation is: change the value, re-run `migrate`, restart `api` and `scheduler`.
  The password is never written into a committed file, and `escapeLiteral` handles
  one containing a quote (`ALTER ROLE` takes no bind parameters, so the literal
  has to be inlined — hand-rolled quote doubling there is exactly how that
  becomes an injection).
- **Admin credentials are only ever given to `migrate`.** Do not reuse them for
  the app services to save a variable.

## The ERP credential

Two tiers, and they never mix (ADR-0001 item 10, docs/ADR-0002).

**Humans into the CRM** — `OIDC_ISSUER` / `OIDC_AUDIENCE` / `OIDC_JWKS_URL` point at any
OIDC provider, RS256 included. A valid token is still not authorisation: the API resolves
`sub` through `crm.rep_profile`, and a subject with no profile gets 403 rather than a
default role. **A rep never reaches the ERP.** The `api` service holds no ERP client and no
ERP credential at all, and a rep's token is refused by the ERP if anybody tries (both
fenced: `packages/db/src/erp-isolation.contract.test.ts`, and §8 of
`scripts/verify-live-erp.sh`).

**The CRM into the ERP — an ERP agent per company (the default).** The ERP ships with
`--credential-login` and `--agent-admin-role erp_admin`. In that ERP, an *agent* is a
non-human identity an ERP administrator creates, with its own roles and its own key
(`cea_<tenant>_<agent>_<secret>`, sent as `x-api-key`). The ERP decides what an agent may
do alone:

| what the CRM does | ERP operation | an agent's answer |
|---|---|---|
| read the schema | `GET /v1/meta/schema` | automatic |
| sync items, warehouses, accounts, employees; read back a record | list / read | automatic |
| mirror a sample receipt or return (a linked `transfer_out`/`transfer_in` pair from the rep's custody location), a disbursement (`sample_disbursement`), a witnessed destruction (`destruction`), or a transfer between reps (docs/ADR-0009) | `StockMovement.create` | needs the grant `StockMovement.create`, otherwise a person approves |
| read a disbursement's `recipient_reference` back | read | automatic **only** with `warehouse_clerk` or `inventory_manager` (the field is classified and read by the roles that move stock) |
| post an approved expense claim | `Expense.create` | needs the grant `Expense.create`, otherwise a person approves — **and see the known defect below** |
| mark a posted claim reimbursed | `Expense` transition `reimburse` | **always** a person |
| watch for tenant deletion | `GET /v1/platform/tenants/{id}/tombstones` | never (`agent_person_only`); the shipped ERP does not mount the route either |

When the ERP answers `agent_approval_required`, the scheduler's relay **files the exact
request** at `POST /v1/agent/proposals` (once — it finds its own request again by a marker
in the rationale), keeps the outbox row `pending`, and checks back with a backoff from one
minute to one hour. A person approves it in the ERP (`/agent-requests`, or
`POST /v1/approvals/{id}/approve`): the ERP runs the request **as that person**, and the
next attempt settles the row (`settled_by` = `read_back` for a create, `person_approved` for
a transition). A rejection, an expiry (the ERP's default is 168 hours) or a failure of the
approved request dead-letters the row with the ERP's reason. An agent that is suspended,
revoked, rotated or holds `erp_admin`/`platform_admin` is refused by the CRM before any record
request, with an error naming what to fix.

Who holds what:

| | agent keys | signing key | ERP client |
|---|---|---|---|
| `scheduler` | yes — the only process with them | only on the older path | yes |
| `api` | **no** | **no** | **no** |

### Sample custody in the ERP (docs/ADR-0009)

For a rep's stock to be followed in the ERP, each rep needs **a custody location in the ERP**,
and the CRM needs to know which ERP employee the rep is:

1. In the ERP, a `Warehouse` with `warehouse_type: "field_custody"`, `status: "active"` and
   `custodian_employee_id` = the rep's ERP `Employee` id — one per rep. The ERP allows at most
   one active custody location per employee.
2. In the CRM, the rep's profile carries that employee id (`rep_profile.erp_employee_id`, filled
   by the employee sync or by an administrator). The CRM then resolves the rep's location from
   the ERP on every poll. `PUT /v1/admin/samples/stock-locations/:repId` is an **override**: it
   wins while it is set, and the daily reconciliation reports `location_disagrees` whenever it
   names a different warehouse from the ERP's. Clear it once the ERP's location is right.
3. Items the ERP tracks by lot or serial (`Item.tracking`) are issued with `lot_number`,
   `expiry_date` and, for a serial item, `serial_numbers` on the movement. The CRM takes them
   from there; the old `reason` convention (`lot:<lot> exp:<date>`) is read only when a movement
   names no lot.

### Setting it up (per company)

In the ERP, as a person holding `erp_admin` **and every role you will give the agent** (an
agent may only hold roles its creator holds — `agent_role_escalation`):

1. Give that person a membership carrying the agent's roles. Suggested, and what the live
   gate uses: `erp_viewer`, `warehouse_clerk`, `erp_accountant`, `controller` (the agent may
   only *ask* for an act its own roles permit, and `controller` is what lets it ask for an
   expense `approve` — docs/ADR-0003). Add `hr_manager` only if
   the CRM should see `Employee.work_email` (it is redacted otherwise; so is
   `Item.standard_cost`). **Never `erp_admin` or `platform_admin`** — the CRM refuses an
   agent holding either.
2. Settings → Agents (or `POST /v1/admin/agents`) — create the agent:
   ```json
   {"name": "Pharma CRM", "primaryRole": "erp_viewer",
    "secondaryRoles": ["warehouse_clerk", "erp_accountant", "controller"],
    "automaticWrites": ["StockMovement.create"]}
   ```
   `automaticWrites` is the company's choice. Empty means every CRM write waits for a
   person; `StockMovement.create` and `Expense.create` are the two creates the CRM makes.
   `warehouse_clerk` is what lets the agent create a `StockMovement` at all — including a
   `sample_disbursement` and a `destruction` — and read a disbursement's `recipient_reference`
   back; `erp_viewer` reads the `Item.tracking`, `Warehouse.custodian_employee_id` and employees
   the CRM needs to decide where a rep's custody is (docs/ADR-0009). Granting
   `StockMovement.create` is strongly advised: without it every disbursement and destruction a
   rep records waits for a person in the ERP.
   Transitions are never automatic. The response carries the token **once**.
3. Note the agent's id from the response.
4. Decide who approves the CRM's requests. Each person needs a role that may perform the act
   they approve. Per expense claim the CRM asks, in order, for:

   | request | who may approve it in the ERP |
   |---|---|
   | create the `Expense` (unless the agent holds `Expense.create`) | `erp_admin`, `erp_accountant`, `hr_manager` |
   | `submit` | `erp_admin`, `erp_accountant`, `hr_manager` |
   | `approve` | `erp_admin`, `hr_manager`, `controller` |
   | `reimburse` (when the CRM marks the claim paid) | `erp_admin`, `ap_clerk`, `erp_accountant` |

   If the ERP runs with `--segregation-of-duties`, **the person who approved the create may
   not approve `approve` or `reimburse`** — a second person must. The CRM names that refusal
   (`maker_cannot_approve`, "a second person must approve"); retry the dead write and have
   the other person approve the fresh request. Granting the agent `Expense.create` makes the
   agent the record's creator, and then one person may approve every step.

In the CRM:

```bash
# 4. the key, in a file only the scheduler reads. One key per tenant; whitespace or commas
#    separate several. The key names its own tenant, so nothing else is needed per key.
install -m 0600 /dev/stdin deploy/secrets/erp-agent-keys   # paste the cea_… token(s)
#   then in deploy/.env: ERP_AGENT_KEYS_FILE=/run/secrets/erp-agent-keys
```

```sql
-- 5. the tenant's principal row, pinned to the agent (see Provisioning a tenant below)
INSERT INTO crm.erp_service_principal (tenant_id, credential, agent_id)
VALUES ('<erp tenant uuid>', 'agent_key', '<agent id>');
```

At boot the scheduler logs `{"type":"credential","agentKeys":[{"tenantId":…,"agentId":…}]}`
— ids only, never a key — and on first use per tenant `{"type":"erp_agent",…,"roles":[…]}`.
If the row names an agent the key file does not hold, every ERP call for that tenant fails
with an error naming both.

**Rotating — with no window in which writes fail** (docs/ADR-0008). Do **not** use the ERP's
`rotate-token`: it revokes the old token the moment it answers. Move to a second agent instead:

1. ERP: create a second agent with the same roles and `automaticWrites`; copy its token and id.
2. CRM: stage it — `POST /v1/admin/erp-connection/rotation` `{"agentId":"<next id>","reason":"…"}`
   (an administrator).
3. CRM: put its key **beside** the current one in the key file (two keys for that tenant, two
   different agents) and restart the scheduler. Its log says `erp rotation=verified:<next id>`
   once the next key has answered `GET /v1/agent/self` — the only request it is sent on — with
   the right tenant, agent and no administrator role. `ROTATION_REFUSED:<id>` says why not.
4. CRM: `POST /v1/admin/erp-connection/rotation/switch`. Refused unless that verification is
   under an hour old. The next pass logs `confirmed`: a write-path request as the new agent
   passed the ERP's identity check (`GET /v1/admin/erp-connection` shows `currentConfirmedAt`).
5. ERP: revoke the old agent (`POST /v1/admin/agents/{old id}/status` `{"status":"revoked"}`).
6. CRM: drop the old key from the file at the next restart.

Until step 5 both agents are live in the ERP, so there is no moment without a working key.
`DELETE /v1/admin/erp-connection/rotation` with a reason abandons a staged rotation. **Revoking** is the ERP's agent status (`suspended`, `revoked`) — the
CRM's next request is refused and the error says so — or, on the CRM side,
`UPDATE crm.erp_service_principal SET enabled = false WHERE tenant_id = '…'`.

**When the ERP suspends, archives or deletes the tenant** (docs/ADR-0008). An agent cannot read
the tombstone route, so the scheduler watches what it can: before each relay pass it probes the
write path (`GET /v1/agent/self`, then an empty `POST /v1/agent/proposals` that the ERP refuses
without writing anything) and records the answer in `crm.erp_tenant_standing`. The ERP's
`--tenant-status-gate` (in its shipped compose) answers a blocked tenant with a 403 naming its
state, so the CRM records `writes_blocked` (suspended, archived, queued for deletion) or
`reads_blocked` (deleted), **holds the relay** — nothing is sent, nothing is retried or
dead-lettered — and notifies every CRM administrator once per change. The log line says
`HELD=writes_blocked`; `GET /v1/admin/erp-connection` shows the standing and its history. When
the ERP releases the tenant the hold lifts and the administrators are told. A 401 on the probe is
recorded as `key_refused` (a revoked, suspended or rotated agent) and also holds; the CRM presumes
an erasure only when that 401 follows a `pending_deletion`, because the ERP answers an erased
tenant's key exactly as a revoked one. Without `--tenant-status-gate` on the ERP, only the 401
case is visible.

### The older path: a CRM-signed service token (not the default)

The CRM can still sign its own short-lived Ed25519 token per tenant and publish its JWKS,
for an ERP that trusts it with `--jwks-url`. **A shipped ERP cannot be configured that way**:
it runs `--credential-login`, which its CLI refuses beside `--jwks-url`. Use this only for an
ERP deliberately run without credential login (or with `--jwks-key`/`--jwks-file`, which the
ERP does allow beside it but which this CRM has not been verified against). On this path the
row is `credential = 'service_token'` with an `erp_role`, and **the CRM refuses to mint as
`erp_admin` or `platform_admin`** whatever the row says. Setting it up:

```bash
pnpm key generate --note "initial"          # prints the private PEM ONCE, publishes the public half
install -m 0600 /dev/stdin deploy/secrets/crm-signing-key.pem
#   deploy/.env: CRM_SIGNING_KEY_FILE=/run/secrets/crm-signing-key.pem
pnpm key activate <kid>                     # refuses until the JWKS has propagated
#   operate-server --jwks-url https://$DOMAIN/.well-known/jwks.json --jwks-refresh-ms 60000 \
#                  --jwt-issuer "$CRM_TOKEN_ISSUER" --jwt-audience "$ERP_TOKEN_AUDIENCE"
```

Rotation is `generate` → wait → `activate` → restart → `retire` once its tokens have expired;
both waits are enforced by the registry. `pnpm key list` shows every key. Agent keys and a
signing key may coexist: each tenant's row says which it uses.

The live gate for this path is `scripts/verify-live-erp-service-token.sh`; it has **not**
been re-run since the CRM stopped minting as `erp_admin` (docs/ADR-0002).

### Running without either

`ERP_TOKEN` is a static development credential, ignored entirely when agent keys or a
signing key are set. The scheduler refuses to start with it when `NODE_ENV=production`; set
`SCHEDULER_NODE_ENV=development` to use it against a throwaway ERP.

### Expense claims: a person approves each one in the ERP

The ERP refuses a create outside a lifecycle's initial state (`lifecycle_state_not_initial`), so
since migration 0078 the CRM creates the `Expense` in `draft` and the `expense_post` job then
asks for `submit` and `approve`, each only after the previous one has executed — each a request
a person approves (docs/ADR-0003). Until the ERP record is `approved` the claim stays `posted`,
`GET /v1/expenses/{id}/erp` reports `waiting_for_erp_approval` and the step, and
`POST /v1/expenses/{id}/reimburse` answers 409. A refused step tells the rep and their manager
once; `POST /v1/erp-writes/{id}/retry` files a fresh request.

**Upgrading from a CRM that posted in `approved`.** A claim whose create already died
`lifecycle_state_not_initial` is still `approved`, behind a dead row whose stored payload says
`approved`, and a retry re-sends that payload. Correct it, then retry the row:

```sql
SET ROLE crm_app;
SELECT set_config('app.current_tenant_id', '<erp tenant uuid>', false);
UPDATE crm.outbox SET payload = jsonb_set(payload, '{state}', '"draft"')
 WHERE state = 'dead' AND entity = 'Expense' AND operation = 'create'
   AND dead_reason LIKE '%lifecycle_state_not_initial%';
```

A claim posted against an older ERP that accepted the `approved` create needs nothing: the next
pass records it approved from that delivered create.

## Provisioning a tenant

Four inserts, by hand. The fourth is permanent, not a stopgap: it bootstraps the role model,
and bootstrapping it from outside the API is the point.

```sql
-- 1. the CRM's own tenant registry. Not RLS-protected and holds no tenant data
--    (reading which tenants exist cannot require having already chosen one).
--    tenant_id must be the ERP's tenant id: it is the value every RLS policy
--    compares against and every ERP call is scoped by.
INSERT INTO crm.tenant (tenant_id, display_name)
VALUES ('<erp tenant uuid>', 'Acme Pharma');

-- 2. one rep profile per login. employee_number is the join key to the ERP
--    Employee — the only field immutable by intent. subject is the OIDC `sub`.
SET ROLE crm_app;
SELECT set_config('app.current_tenant_id', '<erp tenant uuid>', false);
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name)
VALUES ('<erp tenant uuid>', '<oidc sub>', 'EMP-0001', 'A. Rep');
```

```sql
-- 3. how the CRM reaches the ERP for this tenant. NO DEFAULT ROW: a tenant with no row
--    here cannot reach the ERP, which is the right failure. The default CREDENTIAL is the
--    agent key (docs/ADR-0002); pin the ERP agent's id so a key for a different agent is
--    refused rather than used.
INSERT INTO crm.erp_service_principal (tenant_id, credential, agent_id)
VALUES ('<erp tenant uuid>', 'agent_key', '<erp agent id>');
--    The older path instead: (tenant_id, credential, erp_role) with 'service_token' and ONE
--    non-administrator role; the CRM refuses to mint as erp_admin or platform_admin.
```

The agent's roles are the ERP administrator's to set (see **The ERP credential** above), per
tenant, because each tenant's manifest declares its own.

```sql
-- 4. the tenant's FIRST administrator. This one cannot be done over the API, ever:
--    a grant may not name its own holder as grantor (four eyes), so an empty role
--    set has no way to fill itself. granted_by is any other rep profile in the
--    tenant — it records who asked for it, and it must not be the holder.
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
VALUES ('<erp tenant uuid>', '<the administrator>', 'administrator', '<anyone else>',
        CURRENT_DATE, 'bootstrap');
```

**Appoint a second administrator from the first one's session**, before anyone goes on leave.
Nobody can revoke their own grant, so a tenant with one administrator cannot replace them
through the API; the database refuses to revoke the last one or to suspend their profile, so
the tenant stays usable — but fixing it then needs a psql prompt again. With two, the role
is self-sustaining.

Everything else an administrator needs is over HTTP: `POST /v1/admin/roles` to appoint the
compliance officer, `PUT /v1/admin/samples/disposal-policy` for the SOP parameters,
`POST /v1/admin/notification-endpoints` for the webhooks below, and
`PUT /v1/admin/notifications/retention` for how long inboxes keep things.

Scheduled jobs need no provisioning: the scheduler creates missing rows at their
default cadence on every tick, so a tenant added by hand — or a job added by a
later release — starts running without a backfill. `notify_prune` arrived that
way, and on a tenant with a long-standing inbox its first few nights will each
report `more=true` while the backlog drains 50,000 rows at a time. Ask
`GET /v1/admin/notifications/prune-candidates` first if you want to see what it
will take before it takes it.

`notify_approvals` arrived the same way and behaves the opposite way round: its
first tick on an existing deployment tells every holder of a grant about every
configuration change still waiting for a second signature, which on a tenant
that has been ignoring its approval queue is a burst of one notice per person
per pending proposal. That is the backfill working rather than a surprise — the
whole reason the job exists is that those people were never told — but it is
worth knowing before the first deploy. `GET /v1/admin/four-eyes?pending=true`
says what is waiting, before anything is sent.

`referential_check` (0066) arrived the same way and is the one to watch on a first deploy, for a
reason that is the job working rather than a fault. It checks the CRM's own rows against the CRM's
own ERP mirrors, and on a tenant whose snapshots have not synced yet **every reference comes back
`unverifiable`** — which is correct and deliberate: every row would read as an orphan against a
mirror that does not exist, so the check refuses to count rather than reporting a fault in the data
that is really a fault in the mirror. The line says so (`UNVERIFIABLE=10`), and the next tick after
a successful `snapshot_full` turns them into real verdicts. `GET /v1/admin/integrity/references`
reads the findings, with the references nothing can check listed beside them.

An `ORPHANS=` on that line means one of exactly two things, and both want a person: the ERP deleted
a record and nothing told us, or a write got past the validation that should have refused it. The
administrators are notified once per reference — not once a night — and the notice closes itself
when a later check comes back clean.

## Notifications

Two channels. **In-app** needs no configuration: a notification is a row, written by
whatever raised it, and `GET /v1/notifications` serves it. **Webhook** pushes an HMAC-signed
POST at a URL — one of these into Slack, Teams or PagerDuty is how an overdue regulated
disposal reaches someone who is not looking at the app.

An administrator configures one over HTTP — the SQL below is the same thing by hand, for a
tenant that has no administrator yet:

```http
POST /v1/admin/notification-endpoints
{"channel":"webhook","url":"https://hooks.slack.com/services/…",
 "secretEnv":"CRM_HOOK_OPS_SECRET","minSeverity":"warning","description":"ops channel",
 "reason":"ops asked for overdue disposals in their on-call channel"}
```

```sql
INSERT INTO crm.notification_endpoint
  (tenant_id, channel, url, secret_env, min_severity, description,
   created_by, created_reason)
VALUES ('<tenant uuid>', 'webhook', 'https://hooks.slack.com/services/…',
        'CRM_HOOK_OPS_SECRET', 'warning', 'ops channel',
        '<the rep_profile id of whoever decided this>',
        'why this route exists, in at least ten characters');
```

**`reason` is not optional and the author is not yours to choose.** Adding an endpoint opens
a route out of the tenant for records carrying a rep's name and an account id, so since 0060
the database refuses one that names nobody; over HTTP the author comes from the token, and
from a psql prompt it has to be supplied. `description` says what the endpoint is for and
can be amended; `created_reason` says why the route was opened at all and is frozen with the
destination.

**Changing one afterwards is an INSERT, not an UPDATE.** `min_severity`, `kinds`, `enabled`
and `description` are a projection of `crm.notification_endpoint_change`, so a direct UPDATE
is refused and every amendment carries an author and a reason —
`PATCH /v1/admin/notification-endpoints/:id` does it, `GET …/:id/history` reads it back, and
`enabled: false` is how an endpoint stops.

`secret_env` is the NAME of an environment variable, never the secret — the same discipline
as the service signing key. Put the value in `deploy/.env`, give it to the **scheduler**
(the only process that sends), and the sender signs with it. A missing variable
dead-letters the delivery rather than sending unsigned.

`min_severity` defaults to `warning`, which keeps routine `info` events (a call plan
approved) out of a paging channel. `kinds` is NULL for everything, or an allow-list — and the
API checks an allow-list against the real vocabulary, because `kinds` is a bare `text[]` with
no CHECK and an endpoint filtered to a kind that does not exist receives nothing at all.

Notifications do not accumulate forever: a nightly `notify_prune` job enforces a
per-tenant retention policy (two horizons — shorter for read, longer for unread),
and never prunes one whose subject is still unfinished or whose webhook push has
not settled. README.md has the rules; `PUT /v1/admin/notifications/retention`
sets the numbers. Deleting a notification takes its `crm.notification_delivery`
rows with it by cascade, so a retention period is also the retention period for
the record of where that signal was pushed.

An endpoint is retired with `PATCH /v1/admin/notification-endpoints/:id` and
`{"enabled":false}`. **There is no delete**, by design: `crm.notification_delivery`
references the endpoint `ON DELETE CASCADE`, so removing one would erase the record of
everything ever sent to it. The URL and `secret_env` are not editable either — repointing an
endpoint in place would carry its delivery history onto a different destination. Moving a
destination is: disable the old one, create a new one.

What a receiver must do: recompute `HMAC-SHA256(secret, "<x-crm-timestamp>.<raw body>")`,
compare it with `x-crm-signature` in constant time, and reject anything whose timestamp is
outside a few minutes. `verifyWebhook` in `@crm/notify` is the reference. Delivery is
at-least-once, so collapse duplicates on `x-crm-delivery`.

Dead letters: `SELECT * FROM crm.notification_delivery WHERE state = 'dead'`. A 4xx dies on
the first attempt (it will not succeed on retry); 408, 429 and 5xx retry eight times over
roughly twenty minutes.

### Email

**This section was wrong for several releases and is corrected here.** It said "there is no
email or SMS sender", with the justification that a provider client could not be verified from
the environment this was built in. An SMTP client landed with ADR-0001 item 20 — a real one
over `node:net`/`node:tls`, exercised against a real server — and nobody came back to this
file. SMS and push are still unbuilt and are still named as unbuilt below.

There are **three channels**, and the one you want depends on who should read the mail:

| `channel` | `url` | Destination |
| --- | --- | --- |
| `webhook` | `https://…` (or `http://` to loopback) | the url, HMAC-signed |
| `email` | `mailto:ops@example.com` | that one mailbox, for every rep's signals |
| `email_recipient` | `mailto:*` — a marker, not an address | whoever the notification names |

`email` and `email_recipient` are two policies rather than an old one and a new one. "Tell the
team" is a shared ops mailbox and is a reasonable thing to want; "tell the person" is what an
`urgent` escalation about a week-old approval needs, because the one person who has to act may
be precisely the one who has not opened the app in a week.

On `email_recipient` the destination comes from `crm.rep_notify_address`, one row per rep, set
through `PUT /v1/admin/reps/:id/notify-address` with a reason — the write is attributed and
recorded in `crm.config_change` like any other configuration change. It is deliberately NOT
`crm.rep_profile.work_email_hint`, which the ERP reconciler writes from whatever the Employee
record says; that value is offered as a suggestion by `GET /v1/admin/notify-addresses` and
nothing is ever sent to it unconfirmed. **A rep with no address produces no delivery** and is
counted on that to-do list, which is the number to watch go to zero after configuring the
channel. Withdrawing an address sets it to NULL rather than deleting the row, so the
withdrawal has an author and a reason too.

Configure the relay with the `SMTP_*` variables in `.env` (`SMTP_HOST` is what switches both
mail senders on; `SMTP_USERNAME` is what makes the process read the password an endpoint's
`secret_env` names, and without it no AUTH is attempted). TLS is required and refused in the
constructor rather than per send, so a relay configured without it fails the scheduler at boot
instead of dead-lettering everything — plaintext is permitted only to a loopback relay.

**DKIM.** Set `DKIM_PRIVATE_KEY_FILE` (or `_PEM`) and `DKIM_SELECTOR`, and the scheduler signs
every message for the From domain (`DKIM_DOMAIN` to sign for a parent domain). At boot it logs
`{"type":"dkim",…,"dns":"<selector>._domainkey.<domain>","dnsRecord":"v=DKIM1; k=rsa; p=…"}`:
publish that value as TXT before turning it on. A production relay configuration — Amazon SES's
SMTP interface, the key commands, and the SPF, DKIM and DMARC records — is written out in
docs/ADR-0008 §4. It was verified against an independent verifier (`scripts/crosscheck-dkim.sh`),
not through a production relay.
The api reads the same four variables when it sends the password-reset link itself
(`CRM_PASSWORD_RESET_EMAIL=on`, docs/ADR-0007), so that mail is signed with the same key. The api
mounts no secrets directory, so give it the key as `DKIM_PRIVATE_KEY_PEM` or mount that one file;
a key it cannot read refuses its boot rather than sending unsigned.

**Still no SMS or voice sender** (push to the phone app is FCM, docs/ADR-0006, and is not a
`ChannelSender`: it carries a kind and an id, never the text), and no provider webhook feeding bounces back into a
suppression list. `ChannelSender` is the seam and the two mail senders are two instances of one
class over one relay config, so a third channel is a class and not a redesign.

## Billing: the CRM's own module of the subscription

The CRM bills its own module — `crm_pharma` — of CrossEngin's subscription model (docs/ADR-0010).
One Stripe customer and one Stripe subscription per company, one item per module, the same Stripe
catalog the ERP's `operate-server stripe-catalog` creates (lookup keys
`crossengin_crm_pharma_<band>_<month|year>`). The CRM reads ONLY the `crm_pharma` item and counts
ONLY its own users.

**Off by default, and off is today's behaviour**: no company is gated, counted or billed, there is
no webhook route, and both processes say so at boot (`"type":"billing"`). To turn it on, in
`deploy/.env` (environment only — never argv, never a file in the image):

| Variable | |
|---|---|
| `CRM_BILLING=on` | the switch. Anything but `on`/`off` refuses the boot. |
| `CRM_STRIPE_WEBHOOK_SECRET` | the signing secret (`whsec_…`) of **the CRM's own webhook endpoint** in Stripe. Required when on; without it the api and the scheduler refuse to start. |
| `CRM_STRIPE_API_KEY` | a Stripe key for the CRM. A **restricted** key is the recommendation, with write access to Customers, Subscriptions, Billing portal, Coupons, Invoices and Invoice items, and read access to Prices. |
| `STRIPE_API_KEY` | the deployment's shared key, used only when `CRM_STRIPE_API_KEY` is unset. |
| `CRM_BILLING_PORTAL_RETURN_URL` | where Stripe's billing portal sends an administrator back to, e.g. `https://$DOMAIN/#/admin/billing`. Without it the portal link is not offered. |
| `STRIPE_API_BASE_URL` | development only: a Stripe stand-in, https or http on loopback. |

**The webhook endpoint.** In Stripe's dashboard (Developers → Webhooks), add an endpoint
`https://$DOMAIN/v1/billing/stripe/webhook` — a SECOND endpoint beside the ERP's, with its own
signing secret — for the events `customer.subscription.created`, `.updated`, `.deleted`,
`.paused`, `.resumed` and `.trial_will_end`. Stripe sends each event to both; each product reads
its own line. An event for a company this CRM does not serve is answered 200 and ignored.

**What the company gets.** `trialing` and `active` allow everything. `past_due`, `canceled` and
`unpaid` are read-only for 14 days from the lapse (writes answer `402 subscription-read-only`,
reads still work), then blocked (`402 subscription-blocked`). The billing routes, sign-in and
sign-out, `/v1/me`, device registration and the notification inbox stay reachable throughout. The
field app shows a banner in English and Arabic and holds its queued writes on the phone — nothing
is rejected — and sends them the moment the subscription is active again.

**New companies.** The scheduler's `billing_trial` job gives each company a `crm_pharma` line the
first time it sees it: a 30-day trial at the 10-user band on a new customer and subscription, or the
item added to the company's existing (ERP) subscription. On an existing paid subscription, monthly or
annual, the CRM's first 30 days are free: the item carries the coupon
`crossengin_crm_pharma_first_month_free` (100% off, restricted to the CRM product; the CRM creates it
if the catalog has not), a $0 invoice names the month, and when it ends the scheduler removes the
discount and invoices the rest of the current period at the band the company is then on. A band move
during the month charges nothing (docs/ADR-0011). Provisioning (`INSERT INTO crm.tenant`)
never waits on Stripe: if Stripe is unreachable the job retries every minute, backing off to
hourly, and the company keeps full access meanwhile. `GET /v1/admin/billing` shows the step and its
last error.

**Users and bands.** A user is an enabled CRM login (rep, manager or administrator) that can sign
in; a disabled login and the CRM's ERP connection are not counted. Enabling a login over the band
moves the line up at once, prorated and invoiced now, and tells the company's administrators once;
nobody is refused. Under the band, the move waits for renewal. Over 200 users is quoted: the
administrators are told and nothing is moved. With no Stripe key, nothing is called and the
situation is logged and notified instead. `billing_reconcile` repeats the count hourly.

**Upgrading an existing deployment**: migration 0120 adds the tables; nothing changes until
`CRM_BILLING=on`. On the first scheduler tick after turning it on, every active company gets its
trial step — a company whose ERP subscription is active has the CRM line added to it, its first
30 days free (see docs/ADR-0010 and docs/ADR-0011 for how that line is billed). Migration 0121 adds
`crm.billing_free_month`; a CRM line added before it keeps the billing it had. Give the restricted
key its three new permissions (Coupons, Invoices, Invoice items) before turning billing on, or the
step records the refusal and retries.

## Operating it

**Logs** are one JSON object per line on stdout from all three processes, ready
for a shipper whenever one appears. The ERP has no structured logger at all
(report R11), so this is the CRM's to provide.

**Shutdown** is graceful. The scheduler finishes the tick in flight before
exiting, so a deploy never kills a half-drained outbox mid-dispatch. Give it a
real `stop_grace_period` if ticks get long.

**Scaling.** `api` is stateless; run as many as you like behind Caddy. `scheduler`
is safe to run more than once — `claimDueJobs` advances `next_run_at` inside the
claim and the outbox claim uses `FOR UPDATE SKIP LOCKED` — but one is enough
until the outbox lag says otherwise.

**What to watch.** `crm.outbox` depth and oldest `next_run_at` (writes to the ERP
are backing up), `crm.snapshot_freshness.last_full_sweep_at` (a snapshot that has
only ever been refreshed incrementally cannot have observed a deletion — the ERP
keeps no tombstones), `consecutive_failures` on `crm.scheduled_job`, a 503 from
`/.well-known/jwks.json` (no key published — every ERP call is about to fail),
`crm.notification_delivery` in state `dead` (someone is not being told something),
`crm.disposal_obligation` in state `overdue` (expired stock still in a bag), and
`crm.outbox` in state `dead` — a rep's write the ERP refused permanently. The relay now
notifies the rep and their manager when one appears, and the `unattributed` count in its log
line is the case where it could not work out whose write it was.

**A dead letter is recoverable.** Most causes are configuration on the ERP side; once fixed,
`POST /v1/erp-writes/:id/retry` (or `SELECT crm.revive_outbox_letter(id, rep)`) queues the
same payload again with the attempt count reset. It is not an edit — a payload that was
wrong will die again, and `revive_count` will say so.

**Backups are the ERP's.** One database, one backup. Note that the CRM holds data
the ERP has no copy of — visits, territories, assignment history — so a restore
that rolls the ERP back rolls the CRM back with it, and an outbox entry already
delivered to the ERP may be replayed. That replay is safe: the relay mints the ERP
record id itself and the ERP is unique on `(tenant_id, entity, record_id)`.

## The API must not be published directly

`api` is on `expose`, not `ports`. It trusts the `Authorization` header and
nothing else — no IP allow-listing, no mTLS — so TLS terminating at Caddy is what
makes that trust reasonable. Moving it to `ports` to "test something quickly" puts
an unencrypted bearer-token API on the internet.

`ERP_BASE_URL` has the same property from the other side: `operate-server` is an
admin surface and belongs on a private network.
