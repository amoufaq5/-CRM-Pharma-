# ADR-0001: CRM ↔ ERP Integration Architecture

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-09-28) — all eleven open questions answered 2026-09-26 |
| **Date** | 2026-09-01 (questions resolved 2026-09-26) |
| **Authors** | amoufaq5 (with AI assistance) |
| **Reviewers** | amoufaq5 |
| **Supersedes** | _N/A_ |
| **Superseded by** | in part: item 10's CRM → ERP credential by `docs/ADR-0002-the-crm-is-an-erp-agent.md`; item 11's "create the `Expense` already approved" by `docs/ADR-0003-a-person-approves-the-expense-in-the-erp.md` |
| **Related** | `docs/ERP_INTEGRATION_REPORT.md`; CrossEngin ADR-0002 (Multi-Tenancy Model, *Proposed*), ADR-0078 (operate-runtime serving), ADR-0279 (tenant-scope audit), ADR-0283 (emitter reconciliation) |

## Context

We are building a pharma field-force CRM. It must integrate with **CrossEngin**
(`../CrossEngin`), an existing AI-native multi-tenant ERP platform: 82 packages, 3 apps,
139 platform Postgres tables, ~239k lines of TypeScript, ~9,285 tests, no CI.

The full survey is in `docs/ERP_INTEGRATION_REPORT.md`. The findings that constrain this
decision:

**What the ERP is genuinely good at.** A hand-written, deterministic Postgres migration
applier. Uniform row-level security (`tenant_id = current_setting('app.current_tenant_id',
true)::UUID`) on every tenant-scoped table, entered through a `withTenantContext`
transaction wrapper. A column-mapped entity store that emits **real typed tables with
composite tenant-scoped foreign keys** — `(tenant_id, <ref>_id) REFERENCES
<target>(tenant_id, id)`, with reference columns deliberately `TEXT` so this type-checks.
A double-entry GL that actually posts: recognition with per-`TaxCode` breakdown, credit
notes, bills, payment application, realised and unrealised FX, period locks, posted-entry
immutability, unbalanced-journal refusal. Document-numbering sequences. A durable
Postgres job queue with claim/lease that is safe across workers. A manifest-compiled REST
surface with keyset pagination, typed filters, trigram search and projection pushdown.
Manifest-driven RBAC with classification-driven, fail-closed response redaction.

**What it cannot do, that a field-force CRM is made of.**

- **No identity.** It verifies Ed25519 JWTs and matches static in-memory API keys. It
  issues no tokens, has no login endpoint, and `meta.users` / `meta.user_tenant_membership`
  are read by exactly one module (notification recipients) — not by authentication.
  There is **no link from any login to an `Employee` record**.
- **No row-level authorisation.** `RbacGrant.abac` is parsed, `rbacCheck` returns
  `requiresAbac`, and **nothing consumes it**. Any `sales_rep` token can list every
  `Lead`, `Account`, `Opportunity` and `Invoice` in the tenant. "My accounts" is
  inexpressible.
- **No outbound events.** `meta.webhook_endpoints` and `meta.webhook_deliveries` are
  fully specified tables with a complete delivery state machine and **no code that writes
  or delivers them**. No broker, no `LISTEN`/`NOTIFY`, no CDC writer.
- **No lot, expiry, serial or custody model**, and **nothing keeps `StockLevel`
  consistent with `StockMovement`** — grep returns zero hits for either outside the pack
  declaration. `Warehouse` has no owner field of any kind.
- **No therapeutic taxonomy.** No ATC, INN, molecule, strength, dosage form, Rx/OTC
  schedule, marketing authorisation or shelf life. One free-text `category`. No pack/UoM
  hierarchy.
- **Contracts without runtimes** for the four things a mobile CRM needs most: `files`
  (attachments), `search`, `pwa` (IndexedDB outbox, background sync, conflict strategies),
  and `i18n`/RTL — `packages/i18n` is complete and consumed by no application;
  `app/layout.tsx` is hard-coded `<html lang="en">` with no `dir`.
- **Idempotency and rate limiting are in-memory in the deployed binary.** Postgres
  implementations exist in `api-gateway-pg`; `apps/operate-server` never wires them.
- **No CI** (`.github/` does not exist), no `/healthz`, no `/metrics`, no tracing
  exporter, and `meta.audit_log` is neither chained nor signed (ADR-0279).

**Two facts that shape the options directly.**

1. The ERP's implemented tenancy is **shared-schema + RLS**, not the schema-per-tenant
   ADR-0002 describes. Its entity tables live in one schema in one database with
   `tenant_id` columns and composite `(tenant_id, id)` primary keys. A second schema in
   the same database can therefore hold **declarable, enforced foreign keys into ERP
   tables**. This is not true of any cross-database arrangement.
2. `resolveRecordId` **accepts a client-supplied `id`** matching `^[A-Za-z0-9_-]{1,200}$`,
   and every entity is unique on `(tenant_id, entity, record_id)` (JSONB store) or
   `(tenant_id, id)` (column store). Deterministic client-minted ids give us idempotent
   writes that do not depend on the ERP's broken idempotency store.

**And one fact that qualifies the first.** Fact 1 describes the **column store**
(`--store pg-columns`). **Every deployment artifact in the repo runs `--store pg` — the
JSONB store** — where all records of all entities of all tenants live in one
`meta.operate_entity_records` table with the business data in an untyped `document JSONB`
column. There are no per-entity tables and therefore nothing to point a foreign key at.
`deploy/docker-compose.yml` and `deploy/docker-compose.ai.yml` pass `--store pg` as
hardcoded list items with no env override; `deploy/VERCEL-SUPABASE.md` documents the same;
the dev script and the CLI both default to `memory`. Nothing deploys `pg-columns`.

Worse, `pg-columns` is not merely unused, it is **new**: ADR-0283 (2026-08-26, Accepted,
the second-newest ADR in the repo) records that `pack-erp-core` **booted on `pg-columns`
for the first time** in that change — before it, the flagship pack died at startup on
`gin_trgm_ops does not accept data type character` (a `country_code` → `CHAR(2)` field),
and any manifest that gained a field bricked the server on restart. The column store is
days old in usable form, has never been deployed, and has no CI behind it.

This does not change the recommendation, but it changes what the recommendation is
*conditional on*. Resolved 2026-09-26: we build **3-degraded** (decision item 3). See
R17/R18/R19 in the report.

**The stated prior.** The CRM is a system of engagement with a very different write
pattern from the ERP — high-frequency, mobile-originated, offline-tolerant, mostly its own
data — but it must never hold a second copy of the truth for employees, products, or
money. Option (b) is the presumed answer. The instruction was to argue against it if the
code says otherwise. **The code does not say otherwise. It says (b), more strongly than
expected.** But it also says (b) is not sufficient on its own, and the reasons matter more
than the label.

## Decision

**Adopt option (b): a separate CRM service with its own Postgres schema in the same
database cluster and the same database as the ERP, with an anti-corruption layer (ACL) for
reads and a transactional outbox for writes.**

Concretely, and these specifics are the decision, not commentary on it:

1. **Separate repository, separate service, separate deployable.** The CRM is not a
   CrossEngin package and does not join its pnpm workspace. It has its own CI (which the
   ERP lacks), its own release cadence, and its own runtime.

2. **`crm` schema in the ERP's database**, owned by a **`crm_app` role that owns no ERP
   object and is neither superuser nor the ERP migration role**. RLS **plus `FORCE ROW
   LEVEL SECURITY`** on every CRM table, with the ERP's exact policy text so one mental
   model covers both:
   ```sql
   USING (tenant_id = current_setting('app.current_tenant_id', true)::UUID)
   ```
   The policy text carries **one deliberate divergence**: ours wraps the setting in
   `NULLIF(current_setting('app.current_tenant_id', true), '')`. The ERP's un-guarded form
   raises `invalid input syntax for type uuid: ""` rather than returning no rows on any
   connection that has previously held a tenant context — the normal state of a pooled
   backend after its first request (report R20, verified live). `NULLIF` collapses both
   cases to "no rows", so a forgotten `withTenantContext` fails identically every time.
   Same security, predictable failure.

   `FORCE` is not optional for us and the reason is specific: **a table's owner bypasses
   RLS**, and `crm_app` *owns* `crm.*`. Without `FORCE`, our own application role would
   read every tenant's CRM rows regardless of context — the policy would be decoration.
   Verified live on Postgres 16.13 (see `packages/db/src/rls.contract.test.ts`): an owner
   with tenant-1 context read all 3 rows of a 2-tenant table; under `FORCE` it read 2.

   The ERP does **not** use `FORCE` on its own tables, which is why its isolation depends
   on ownership discipline rather than on the policy. We therefore provision, at minimum:
   `erp_owner` (ERP migrations), `erp_app` (ERP runtime), `crm_app` (CRM runtime, owns
   `crm.*`, `SELECT`-only on the ERP). `crm_app` owning an ERP object is a cross-tenant
   leak, so CI asserts it owns none.

3. **No foreign keys into ERP tables. Integrity is enforced by the ACL plus a scheduled
   orphan check** ("3-degraded", ratified 2026-09-26). The FK design in the Alternatives
   section remains the target if the platform ever moves to `--store pg-columns`, but it
   is not what we build. Two answers force this jointly and independently:
   - The ERP runs `--store pg` (R17): all records live in `meta.operate_entity_records`
     as untyped JSONB, so there are no per-entity tables to reference.
   - `--per-tenant-manifests` is **on** (Q11, R18): even after a `pg-columns` migration,
     custom-manifest tenants would fall back to the JSONB store, making any FK guarantee
     per-tenant rather than per-deployment. Building on a guarantee that holds for only
     some tenants is worse than not claiming it.

   Concretely: CRM columns hold the ERP's `TEXT` record id (`erp_employee_id`,
   `erp_item_id`, `erp_account_id`), **not null**, with a CHECK matching
   `^[A-Za-z0-9_-]{1,200}$`. The ACL validates existence on write. A nightly
   `crm.referential_check` job reports orphans per entity per tenant; a non-zero count
   pages, it does not auto-heal. The honest statement of this ADR's central claim is
   therefore **"our code prevents a second copy of the truth"**, not "the database does".

4. **Read path: an anti-corruption layer, always.** No CRM feature code touches an ERP
   table or endpoint directly. The ACL is one module exposing CRM-shaped domain types
   (`Rep`, `Product`, `Customer`, `CreditStatus`) over ERP records. Inside it:
   - Direct **read-only SQL** against ERP tables for hot mobile paths (product catalogue,
     rep roster, account list) — same transaction, same RLS context, no HTTP hop.
   - The **HTTP API** for anything with business logic behind it, and for every write.
   - **Types generated from `GET /v1/meta/schema` at build time**, with the build failing
     on drift. Slugs, filterable fields and enum values are derived, never hand-written:
     the pluraliser is naive (`/v1/opportunitys`, `/v1/currencys`) and an unknown filter
     param is **silently dropped**, so a mistyped filter widens the result set instead of
     erroring.
   - **`/v1/meta/schema` is fetched and cached _per tenant_, not once at boot.** Q11 is
     yes, so a tenant on a custom manifest has a different entity set from the boot pack.
     A single global schema cache would be wrong for those tenants. Build-time generation
     covers the boot pack; runtime resolution covers the rest, and an entity the calling
     tenant does not have is a typed "unsupported for this tenant" result, never a crash.
   - **No numeric filtering, sorting or aggregation through the ERP.** On the deployed
     JSONB store every predicate is a text comparison (R19): `?total[gt]=1000` is wrong,
     `?sort=amount` is lexicographic. ISO dates are safe; money and quantities are not.
     Numeric work goes to the snapshot tables in item 8.
   - Both ERP error shapes handled — RFC 9457 `application/problem+json` from the gateway,
     bare `{error, detail}` from handlers.

5. **Write path: CRM-local transaction + outbox, never a cross-schema write.** The CRM
   **never writes ERP tables directly**, even though the database permits it. A rep action
   commits to `crm.*` and appends to `crm.outbox` in one transaction; a relay drains the
   outbox and calls the ERP's HTTP API, so every ERP invariant runs — RBAC, write-guards,
   period locks, GL write-effects, sequences, audit. Bypassing the API to write GL-relevant
   rows would silently defeat the double-entry engine, which is the ERP's single most
   valuable asset.

6. **Idempotency by deterministic client-minted ids.** The relay derives a stable
   `crm_<uuidv7>` record id per outbox row and sends it as the record's `id`, plus an
   `Idempotency-Key` header. Dedup then rests on the ERP's `(tenant_id, entity, record_id)`
   unique constraint — a durable database guarantee — not on the ERP's in-memory
   idempotency store, which dies on restart and does not span instances. Treat a unique
   violation on replay as success.

   **Corrected 2026-10-05, from the live gate.** The `Idempotency-Key` is per dispatch
   EPISODE, not per row: `crm-<row id>-r<revive count>`. A fixed-per-row key meant a
   revived write re-asked under a key the gateway had already answered, and that store
   keeps a reply's status without its body — so a second 422 arrived bodiless, failed both
   error parses, and the death history recorded `rejected: unrecognised_error_shape` where
   the first episode had the ERP's own sentence. The operator who pressed retry was told
   less than before they pressed it, and `is_repeat_of_previous` called an identical cause a
   new one. A revive asks what the ERP says NOW; it has to ask in its own name. Safe
   because, exactly as this item says, the dedup that matters is the record-id constraint:
   a write that already landed collides on the id and settles `already_delivered`, proved
   live with the driver message stripped (`docs/LIVE_ERP_VERIFICATION.md` §6i).

7. **Ownership boundary, written down once and enforced in review.**

   | Domain | System of record | CRM holds |
   |---|---|---|
   | Employee, Department, Position, manager line | **ERP** | FK + a CRM-owned `rep_profile` (territory, targets, device, login mapping) |
   | Item, PriceList, TaxCode, Currency | **ERP** | FK + a CRM-owned `product_profile` (ATC, INN, molecule, strength, form, brand family, detailing priority, sample-eligible) |
   | Account, Contact | **ERP** | FK + CRM-owned engagement attributes (segment, potential, call frequency, HCP speciality, KOL tier) |
   | Invoice, Payment, Bill, JournalEntry, GL, FiscalPeriod | **ERP** | read-only, never written except through documented transitions |
   | SalesOrder, Quote | **ERP** | CRM originates via API; ERP owns the record |
   | Lead, Opportunity, Quote | **CRM** (Q2) | the whole pipeline; only won deals cross over as `SalesOrder` |
   | Expense claim | **ERP record, CRM approval graph** | CRM routes approval, then drives `submit`/`approve` |
   | Visit, call plan, route, territory, objective, detailing, sample custody, consent, e-signature, attachments, offline sync state | **CRM** | everything |

8. **Typed snapshot tables are the CRM's read path — a correctness requirement, not a
   cache optimisation.** `crm.product_snapshot`, `crm.rep_snapshot` and
   `crm.account_snapshot` are materialised from the ERP with **real column types**
   (`NUMERIC`, `DATE`, `BOOLEAN`), because the ERP cannot answer a numeric query correctly
   (R19) and the CRM cannot add an index to `meta.operate_entity_records` without owning
   it (R16). Every numeric filter, sort, aggregation and offline bundle assembly reads
   these tables.

   They remain **derived, never authoritative**: every row carries the ERP `id` and its
   `updated_at`, refresh is incremental on `updated_at`, no user ever writes one, and a
   full rebuild from the ERP must be one command, exercised in CI. Each table declares a
   staleness budget and exposes its lag; the UI shows "as of" wherever a snapshot value
   drives a decision. This is the one place a physical second copy exists, and it is
   legitimate precisely because it is rebuildable and never the source.

9. **Change detection by polling `updated_at`, not by webhooks.** The ERP has no outbound
   delivery code. Every entity carries `updated_at` from the `auditable` trait, and the
   list API supports `?updated_at[gte]=`, so incremental pull works today. Where lower
   latency is needed, read the ERP tables directly inside the ACL. Do **not** build on
   `--emit-entity-events`: it enqueues rows into `meta.job_runs` (a queue the CRM would
   have to claim from) and it is **best-effort — a sink failure is swallowed so it never
   fails the user's write**, which means events can be lost. Revisit only if the ERP
   implements `meta.webhook_deliveries` — which the platform has now committed to (Q9,
   answered yes). Because it is coming, change detection sits behind a `ChangeSource`
   interface from day one, with `PollingChangeSource` as the only implementation; swapping
   in `WebhookChangeSource` later must not touch a single caller.

10. **The CRM owns identity, and authorises every user-facing read itself.** The ERP
    cannot scope a read to a rep, so it is never asked to. The ACL holds **one ERP service
    credential per tenant**; user-level authorisation happens in the CRM against
    CRM-owned territory and assignment data. A CRM user's JWT is never forwarded to the
    ERP. This also sidesteps two ERP constraints: only the **first** JWT scope is read as
    the principal's role, and the JWKS parser accepts **Ed25519 only** — an RS256 IdP
    would not work.

    > **Superseded in part by `docs/ADR-0002-the-crm-is-an-erp-agent.md` (2026-12-16).** The
    > two tiers stand; the CRM → ERP tier is now an ERP **agent** key per tenant, because the ERP
    > ships with `--credential-login` and refuses `--jwks-url` beside it. The service-token design
    > below remains as a non-default option, and the CRM no longer mints as `erp_admin`.

    **The credential design (Q8, "recommend the optimum for security") is two-tier:**

    | Tier | Purpose | Algorithm | Lifetime |
    |---|---|---|---|
    | **Human → CRM** | a standard OIDC IdP (Entra ID, Auth0, Keycloak — any will do) authenticates people into the CRM | **RS256 is fine** — this token never reaches the ERP | normal session |
    | **CRM → ERP** | the ACL mints its own service JWT per tenant | **Ed25519**, as the ERP's verifier requires | **5–15 minutes** |

    The CRM publishes a JWKS endpoint; the ERP is pointed at it with `--jwks-url` +
    `--jwks-refresh-ms` and the matching `--jwt-issuer` / `--jwt-audience`. The private key
    lives in a KMS or secret manager, never on disk and never in an argument. Rotation is
    publishing a new `kid` beside the old one and retiring the old after one TTL — the ERP
    already refetches on an unknown `kid`, rate-limited, keeping the last good set. The
    single scope in each token is that tenant's ERP service role; the tenant rides in
    `x-tenant-id` and the gateway cross-checks it against the claim.

    **Correction (2026-10-05), from a live run — see `docs/LIVE_ERP_VERIFICATION.md`.**
    That cross-check is **conditional on the claim being present**. The gateway's test is
    `authTenant !== null && headerTenant !== null && authTenant !== headerTenant`
    (`api-gateway-runtime/src/auth.ts`), and `principals.ts` sets the principal's tenant to
    `null` for a `tenant_id` claim that is absent or not a UUID — so a validly signed token
    carrying no usable tenant claim is accepted with `x-tenant-id` **alone** selecting the
    tenant. One signing key plus a header then reads any tenant. Verified live: 200 with
    the correct rows, and 200 again with no header at all (falling back to the claim).

    So the claim is authoritative **when present**, and what guarantees it is present is on
    OUR side: `mintServiceToken` refuses a non-UUID `tenantId`. That check was written as
    tidiness — its own comment says the ERP "sets the principal's tenant to NULL and the
    request proceeds without one" — and it is now a load-bearing security control. It must
    not be relaxed, and the live gate asserts it beside the gap it covers.

    **This replaces `--api-key` entirely, and that is the point.** Static API keys are
    passed as argv (visible in `ps`), held in memory, and need a process restart to rotate
    — three properties that make them the weakest credential in the system. Minting our own
    short-lived Ed25519 tokens removes all three, and it means no third-party IdP has to
    support Ed25519 for us to satisfy the ERP's verifier.

    **Built** (`packages/credential/`, migration 0014). Three things the implementation
    learned that this item did not anticipate:

    - **The ERP only checks `exp`, `iss` and `aud` when the claim is present.** A token
      minted without `exp` never expires there and nothing downstream reports it, so
      emitting all three is entirely our responsibility. The minter requires them.
    - **One scope, not a list.** The gateway parses every space-separated scope, but
      `principalFromJwtClaims` takes only `grantedScopes[0]` as the role. A value like
      `sales_rep controller` therefore grants `sales_rep` while reading as deliberate
      least privilege. A CHECK constraint on `crm.erp_service_principal.erp_role` forbids
      whitespace, and the minter refuses it again.
    - **The JWKS endpoint must never serve an empty 200.** `RemoteJwksProvider` keeps its
      cached keys on a non-200 and replaces them with whatever a 200 carries, so an empty
      document disarms every verifier that fetches it. Ours returns 503 instead.

    **"The private key lives in a KMS" needs checking before it is committed to.** The ERP
    accepts EdDSA only, and Ed25519 signing is not universally offered by managed key
    services — Vault's transit engine signs ed25519; several cloud KMS offerings have
    historically exposed only ECDSA and RSA. Confirm against current documentation. The
    signer is therefore an interface with an async `sign` and no way to read the key out,
    so a hosted signer is a swap rather than a redesign; what ships is a local signer
    loading a PEM from a secret at boot, which is weaker and is stated as such.

11. **Rep expense claims post to a SEPARATE Sales & Marketing expense account,
    which can optionally be hooked to a cost centre** (Q6, resolved 2026-09-29).
    Not a cost-centre tag on the ERP's existing expense account, and not per
    campaign — campaign stays a CRM reporting dimension and never reaches the GL.

    This is the ordinary `JournalLine` shape: `ledger_account_id` is required and
    carries the S&M account, `cost_center_id` is optional and carries the
    dimension. The distinction matters because the ERP's `FinanceSettings`
    already has a single `expenseAccountCode`, used for AP bill recognition;
    reusing it would merge rep spend into supplier invoices in the P&L, which is
    the thing a separate account exists to prevent.

    - `crm.expense_account_map` maps the CRM's own (richer) category vocabulary
      to a `LedgerAccount.account_code` of type `expense`, plus an optional
      `CostCenter.code`. **Codes, not record ids** — that is the ERP's own
      convention (`FinanceSettings` holds `account_code` strings and resolves
      them at posting time via `resolveAccountId`), and a code survives the
      record-id churn a JSONB-store reload can cause.
    - The account and cost centre are **snapshotted onto the claim at
      submission**, never looked up at posting time. Re-mapping a category next
      quarter must not retroactively re-attribute a claim that is already
      posted; an accountant reading a journal entry needs it to still mean what
      it meant. Enforced by `expense_claim_snapshot_before_submit`.
    - A NULL cost centre is valid and is the right default until Finance names
      the codes: `JournalLine.cost_center_id` is nullable, so "post to the S&M
      account with no dimension" is a legitimate posting.
    - On `reimburse`, the relay posts a balanced `JournalEntry` — debit the S&M
      account, credit employee payable — carrying `cost_center_id` on each line
      where one is set, then drives the ERP `Expense` transition. The journal
      entry is the attribution; the `Expense` record is the claim.
    - The relay retries into the next open period rather than dead-lettering
      when `lockedDocumentGuard` refuses a closed `FiscalPeriod` — a late claim
      against a closed month is routine, not an error.
    - **The approval graph is the CRM's**, and four-eyes is enforced in the CRM
      schema (`expense_claim_four_eyes`, and `expense_claim_reject_four_eyes`
      since 0030) because nothing downstream will: the ERP's `Expense` workflow
      is a flat role check that never reads `Employee.manager_id`, has no amount
      bands and no separation of duties, so the same principal can submit and
      approve (report R7).
    - **"In the schema" is not enough on its own, and finding out why cost a
      shipped hole.** A CHECK can only compare columns the table has, so it
      covers `approve` and `reject` — which record an actor — and cannot cover
      `post` or `reimburse`, which do not. Those two gated on supervision alone,
      and `crm.rep_can_supervise` answers yes for the caller themselves, so a rep
      could hand their own claim to the ledger and mark it paid. The rule now
      lives in the route for all four, which is also where a refusal can say
      which rule was broken; the CHECKs stay as the backstop under it.
    - Posting needs the `controller` role, so the tenant's ERP service
      credential must hold it. That widens the credential; it is the price of GL
      attribution and should be reviewed as such rather than waved through.

12. **Deploy as separate containers against a shared database.** The CRM API and the
    ERP `operate-server` are independent processes with independent restarts and
    independent scaling. `operate-server` must stay long-running (its schedulers are
    in-process); the CRM read path can scale horizontally on its own.


13. **Administrative authority is a dated GRANT, not a column and not supervision.**
    Decision item 10 put user-level authorisation in the CRM, and until now that meant
    exactly two things: *is this your record* and *do you supervise this rep*. Both are
    answers about a rep's own work. Neither can govern a **tenant-wide parameter**, and two
    increments in a row proved it by declining to build an admin write route at all —
    `crm.disposal_policy` (0020) and `crm.notification_endpoint` (0021) were settable only
    at a psql prompt, which means settable by anyone holding the application password, with
    no record of who changed what.

    **Two roles, held by nobody implicitly:** `administrator` configures the tenant (where
    its signals are pushed, and who holds roles); `compliance` owns the SOP parameters reps
    are measured against (the disposal grace period, the promo auto-write-off switch). The
    list is a CHECK constraint, not a lookup table — a role nothing checks is worse than no
    role, so adding one should require a migration *and* the route that honours it.

    **A grant, because the question an auditor asks is dated.** "Who was the compliance
    officer when this obligation went overdue" cannot be answered by a column on
    `rep_profile`; `crm.rep_role` is effective-dated like territory assignment (0010), with
    `granted_by` / `granted_at` / `revoked_by` / `revoked_at` and reasons on both ends. The
    row is the audit trail, so it is append-only: a grant may be *ended*, never edited or
    deleted, and the one permitted UPDATE is a revocation from unrevoked to revoked.

    **Supervision is deliberately not accepted in its place.** A district manager is the
    most privileged principal the CRM had before this, and a tenant-wide SOP parameter is
    precisely what they must not change — their own team is measured against it. The two
    predicates (`crm.rep_can_supervise`, `crm.rep_has_role`) stay separate and no route
    takes either for the other.

    **Four eyes, and the lockout that follows from it.** Nobody grants themselves a role and
    nobody revokes their own. That is the same rule as a call-plan approval (0015), and it
    has a consequence worth stating plainly: a tenant with no administrator **cannot be
    given one through the API**, because a grant cannot name its own holder as grantor. So
    the last administrator leaving is a one-way door, and both ways through it are closed in
    the database — revoking the last administrator is refused, and so is taking their
    profile off `active`, since `crm.rep_has_role` requires an active profile and HR is
    therefore the same door as security. A one-day gap is refused too: an
    administrator-less day is a locked-out day, and the remedy is to date the successor's
    grant from the same day rather than accept the gap.

    **The first administrator of a tenant is inserted in SQL**, by whoever runs the
    migrations. Not a gap — a closed system has to be started from outside it, and an API
    that could mint its own first administrator would be a way in.

    **Built** (`packages/role/`, migration 0023, `requireRole` in `@crm/api`). Five things
    the implementation learned:

    - **`valid_to = valid_from` must be allowed.** It is an *empty* half-open range: a grant
      made and revoked the same day, which is the normal shape of correcting a mistake
      within the hour. Refusing it would force the corrector to backdate the revocation or
      delete the row, and deleting it is what the append-only trigger exists to prevent.
      Because an empty `daterange` overlaps nothing, the exclusion constraint keeps ignoring
      it, so the correction does not block a fresh grant the same day. Both halves were
      verified live.
    - **A revocation must be clamped INTO the grant's window, not written over it.** Written
      the obvious way — `valid_to = GREATEST(on_date, valid_from)` — revoking a lapsed
      interim appointment after its end date would hand it the extra months back.
    - **Tenant scoping cannot be left to RLS here, and the test suite cannot catch that.**
      The first `crm.revoke_rep_role` matched on the grant id alone. The API contract suite
      connects as `postgres`, a superuser, which bypasses row-level security even under
      `FORCE` — so the call succeeded and a rep of one tenant ended a grant in another. The
      fix is the convention every other store already follows (`AND tenant_id = $n`), and
      the policy is the backstop rather than the check. Confirmed afterwards against the
      real `api` binary running as `crm_app`, where RLS *is* in force and the answer is 404.
    - **The lockout guard answers before the four-eyes CHECK.** `BEFORE UPDATE` row triggers
      run ahead of constraint evaluation, so an administrator who is the only one and tries
      to revoke their own grant gets the 409 lockout refusal, not the 403 self-revoke one.
      Both are correct; the order is pinned by a test, because a client that only ever saw
      the 409 would report the wrong reason. Reaching the 409 *legitimately* over HTTP takes
      a future-dated revocation that outlives the caller's own grant — an interim
      administrator scheduling the permanent one's departure.
    - **A `COALESCE` omitted from one date comparison emptied the whole listing.** With no
      `asOf`, `r.valid_from <= $4::date` was NULL, the filter was NULL, and the live grant
      list came back empty — indistinguishable from "nobody holds a role". Every function in
      0023 defaults to `CURRENT_DATE`; the one query that did not, lied.

    Roles are resolved **once per request, with the principal, as of today** — never as of a
    `?on=` parameter, which several reads honour. A date on the path that authorises a write
    is a date somebody eventually passes from a query string.

14. **The application role is enforced at runtime, not merely configured.** Decision item
    2 made ownership and role separation the isolation guarantee, and `deploy/README.md`
    has always said what happens if an application process connects as the admin: "every
    query would see every tenant's rows and every RLS policy in the schema would be
    decoration." That sentence was true, load-bearing, and checked by nothing.

    `withTenantContext` — already the only sanctioned way to reach a `crm.*` table — now
    asks the server which role its statements will actually run under and **refuses** a
    role that is `SUPERUSER` or `BYPASSRLS`. It reads `current_user`, so it follows a
    `SET ROLE` rather than reporting whatever the connection was opened with, and it
    fails closed on a role the catalog has no row for. `GET /healthz` reports the same
    condition as `503 degraded` naming the role, so an orchestrator never sends traffic
    to a deployment that cannot serve a single tenant request.

    **The cost is the design.** Asking the catalog for the role's attributes in the same
    statement as `set_config` measured ~82 µs per transaction against a live cluster —
    too much to pay on every request. Asking only for `current_user` is free. So the
    attributes are looked up separately and cached **by role name**, once per distinct
    name per process: keyed on the name rather than on the client, because a connection's
    role changes under `SET ROLE` and a per-client cache would answer for whichever role
    it saw first. Warm, the guard is free within measurement noise (median ~3 µs over
    interleaved rounds of 2,000 transactions).

    **What the contract suite was proving, and was not.** The API suite handed the ADMIN
    pool to `startApi`, so every route in it ran as a superuser and row-level security was
    switched off for the whole suite. Three more suites did the same for the scheduler,
    the outbox relay, the snapshot refresher, the service-credential boot and the
    per-tenant ERP role source. The worst case was `role-source.contract.test.ts`, whose
    fixture inserted `crm.erp_service_principal` rows **with no tenant context at all** —
    something only a privileged connection can do — and then asserted that each tenant
    "never" sees the other's role. That assertion was about a `WHERE` clause on data
    written outside any policy. All of these now connect as `crm_app` and seed through
    `withTenantContext`, and `appPool()` in `@crm/db/testing` is the one place that choice
    is made, with the reason attached.

    **Verified** by deliberately putting the misconfiguration back: pointing the API
    suite's pool at the admin role again fails 97 of its 113 tests immediately, so the
    blind spot cannot return quietly. Then live, through the real binaries against a real
    Postgres — as `crm_app`, `/healthz` 200 and `/v1/me` 200; as the admin role,
    `/healthz` 503 naming the role and the remedy, `/v1/me` 500 with a generic body and
    the full reason in the structured log, and the scheduler reporting `tick_error` per
    tenant rather than doing the work with RLS off.

    One thing worth recording about what this does NOT do: it would not have caught the
    cross-tenant write in item 13. That defect relied on no tenant predicate at all, and
    with RLS genuinely in force the policy stops it — which is the point. The guard makes
    RLS *apply*; the explicit `AND tenant_id = $n` in every store is the second layer. The
    suite now exercises both instead of neither.


15. **An inbox has two retention horizons, and an unfinished subject outlives both.**
    `crm.notification` grew without bound — every signal the CRM had ever raised stayed in
    the table, read by an index that grew with it. ADR-0001 recorded this twice, both
    times with the same blocker: a retention period is a tenant's decision and there was
    no principal to restrict the setting to. Item 13 answered that half.

    **Two horizons, not one** (`crm.notification_policy`, migration 0024): 30 days for a
    read notification, 365 for an unread one. A read notification has done its job; an
    unread one has NOT, and deleting it deletes a message nobody ever saw. A CHECK forbids
    the unread horizon from being the shorter of the two, so `read=90, unread=7` is refused
    rather than quietly losing exactly the notifications that still mattered — and it is
    enforced on a PARTIAL update too, because raising only the read horizon above the
    stored unread one is the same mistake arriving from the other side.

    **What makes pruning safe at all** is that a notification is a COPY of a signal. The
    obligation, the dead letter, the transfer and the plan live in their own tables and a
    prune never touches them, so it loses an inbox entry and never a fact.

    **What makes it correct** is the exemption that follows from that: a notification about
    something UNFINISHED is not old news, however old it is. `crm.notification_subject_open`
    decides, with one branch per producing table — an obligation still `open` or `overdue`,
    an ERP write still `dead`, a `transfer_out` with no acceptance recorded against it, a
    call plan still `submitted`. Each branch is tested with BOTH answers, because a
    predicate that always says "open" and one that always says "closed" both pass a
    one-sided test. A webhook push still pending, in flight or dead holds a notification
    back too: `crm.notification_delivery` cascades from this row, so pruning would erase
    the evidence that a push failed along with the thing it failed to push.

    **An unknown subject table prunes, and is counted.** That is deliberately the opposite
    of fail-closed, and the reasoning is specific to what is being fixed: the failure here
    IS unbounded growth, so "keep forever when unsure" would reintroduce it silently for
    any kind whose producer forgot a branch. The job reports `unknownSubjects` instead —
    the same trade `crm.outbox_recipient` (0022) makes with its unattributed rows, where
    the alternative to counting it is never finding out.

    **Capped at 50,000 rows a pass**, reporting `moreRemaining`. A tenant turning retention
    on after a year of growth has a backlog, and deleting all of it in one transaction
    holds a snapshot open for as long as it takes; the job runs again tomorrow. Oldest
    first, so a capped pass is not an arbitrary slice.

    **The role is `administrator`, not `compliance`**, and the compliance officer is
    explicitly refused. The disposal policy next door is `compliance` because it is an SOP
    parameter reps are measured against; retention is a statement about the system's own
    storage and no rep's performance turns on it. That the regulated facts survive a prune
    is what makes the split defensible rather than a coin toss. Reading it is open to every
    rep, like the disposal policy: a rep whose notification disappeared is entitled to know
    it was a rule and not a bug.

    Also landed, as the insurance item 14 asked for: a schema test that **no `crm` function
    is `SECURITY DEFINER`** and no `crm` view is owned by a role that bypasses RLS. Item
    14's guard asks which role a CONNECTION runs under, which is the wrong question for a
    definer function — it runs as its owner, so one owned by a privileged role would read
    every tenant's rows whoever called it, and the guard would have said yes. Verified by
    adding such a function on purpose and watching the test name it. The new
    `crm.notification_prune_candidates` view is owned by `crm_app`, which is subject to the
    policies, and its tenant scoping was checked live rather than reasoned about.

    **Verified** live: the retention routes through the real `api` binary as `crm_app` (a
    rep reads the policy and is refused the write; the administrator shortens the unread
    horizon to 200 days; `unread < read` comes back 422 with its sentence intact; the
    candidate listing shows `open=true` on the dead-ERP-write row and `unknown=true` on a
    made-up subject table), and then the job through the real `scheduler` binary, which
    reported `deletedRead=2 deletedUnread=0 keptSubjectOpen=1 keptDeliveryUnsettled=0
    unknownSubjects=1 more=false retainRead=30d retainUnread=200d` — picking up the 200-day
    horizon set over HTTP minutes earlier, which is the two halves proving they are wired
    to each other.

16. **A transfer can be taken back, and the ledger says so twice.** A `transfer_out`
    moved material out of the sender's `quantity_on_hand` and into their
    `quantity_in_transit`, where it stayed forever if the receiver never accepted — the
    sender had no way to retrieve it and an adjustment only touches `on_hand`. The recall
    (migration 0025) is a NEW ledger kind, never an edit: the material went out and came
    back, and both halves stay in the log. `crm.sample_effect` is still the one place
    direction is decided.

    **Exactly one terminal event per transfer**, and the symmetry is the point: an
    accepted transfer cannot be recalled, a recalled one cannot be accepted, and the
    refusal names which event already happened and when — the sender needs to know the
    material is somebody else's now. A partial recall is refused, because the remainder
    would be stranded with no second terminal event able to clear it.

    **Only the sender may recall**, since it is their transit balance the recall draws
    down; a receiver refusing delivery is a different act and is not built. That refusal
    is a **403**, not the 404 the supervision helpers return, because an outstanding
    transfer is already visible to both reps and hiding it from the one who can see it
    buys nothing.

    **An expired or withdrawn lot is deliberately NOT refused** — the same reasoning 0020
    gives for not refusing a `transfer_in`. Material already in custody has to be
    somewhere, and refusing the only exit from transit strands it with nobody accountable,
    which is the bug being fixed. A withdrawn lot is the likeliest reason to recall.

    **And the receiver is told** (`sample_transfer_recalled`, migration 0029).
    `transferOut` told them material was waiting; after a recall that notification names
    stock in somebody else's bag, and a rep who goes looking for it has been sent on an
    errand by us. The correction is raised in the same transaction as the ledger row.

17. **A prune may be refused for taking too much, and the way past it expires.** Item 15
    shipped with its own objection recorded: a prune is irreversible, so the two horizons
    were the only thing between a tenant and a deleted inbox, and an administrator who
    means to type 365 and types 1 loses a year of unread messages that night.

    The guard (migration 0026) is a **share** — 25% of the inbox by default — not an
    absolute row cap. The choice is the design: a cap of 5,000 stops a tenant with two
    million notifications from ever running a legitimate steady-state prune, and a cap of
    500,000 lets a tenant with 800 lose all 800 unnoticed. The failure being defended
    against is a horizon wrong by an order of magnitude, and that failure has the same
    signature at every scale — it takes most of the inbox at once, where a correct nightly
    prune takes a day's worth. An absolute number appears anyway, as a **floor**
    (`prune_guard_floor_rows`, 100): beneath about a hundred rows the ratio is noise, and
    a guard that refuses nightly becomes a nag operators learn to override by reflex.

    **It refuses wholesale and deletes nothing.** A half-applied prune is still
    irreversible and leaves the operator unable to tell whether the number in front of
    them is the whole mistake or a slice of it.

    **Measured against what the pass WANTS, not what tonight would take.** The 50,000-row
    batch cap is a throttle; judging the guard on the batched number would let a
    two-million-row inbox with a one-day horizon propose 2.5% every night, pass every
    night, and empty itself in forty passes with no refusal ever logged. A pass that hits
    the batch cap is normal; a pass that trips the guard is not.

    **The override is a window, not a flag**, and that distinction is the whole value. A
    boolean — or a `force` option on the job — gets set once for one night's reason and
    then outlives the reason, silently, leaving the next horizon typo unguarded. This one
    names who opened it, expires on its own, is capped at seven days by a CHECK, and takes
    an `hours` argument with no default, because a caller that must say how long is a
    caller that has thought about how long. Every pass it admits reports `overridden`.

    The ceiling stops at 99: a ceiling that permits 100% is not a ceiling, and stored as a
    number it would read like a configured value rather than a disabled guard.

18. **The outbox has a monotonic sequence, and the claim order is now observable.** Two
    rows enqueued in one transaction shared `created_at` to the microsecond, so
    `ORDER BY next_attempt_at, created_at` did not order them — a create and the
    transition acting on it could be dispatched either way round.

    What the sequence guarantees and what it does not is the useful part. It gives a total
    order WITHIN one transaction, which is the actual problem. It does **not** make the
    order gap-free — a rolled-back enqueue burns a value permanently, and so does an
    `ON CONFLICT DO NOTHING` collapse, because the column default is evaluated before the
    unique index is consulted — so nothing may read `seq` as a count. And ACROSS
    transactions it is allocation order, not commit order: a lower `seq` can become
    visible later and be claimed by a later drain. The `retry_ordering` classification
    therefore **stays**, as the backstop for the case the sequence does not fix.

    **The sequence alone would have fixed nothing**, which is the finding worth keeping:
    `UPDATE … WHERE id IN (SELECT … ORDER BY …) RETURNING` does not return rows in the
    subquery's order, it returns them in the order the update's scan found them. The claim
    is now a sorted SELECT over a data-modifying CTE, and that is the half that is
    actually observable.

19. **A 409 from the ERP is not one thing, and reading it as success was dropping
    writes.** `classify` treated every `kind === "conflict"` as `already_delivered` —
    correct for the duplicate target id it was written for, and wrong for the other thing
    the ERP answers 409 to: `invalid_transition`, which means the write did not land and
    never touched the record. The outbox row was marked delivered and the transition
    silently lost, leaving the CRM and the ERP disagreeing about a record's state with
    nothing anywhere reporting it.

    Found by reading, not by a failing test, while building the expense posting — which is
    the kind of multi-row transition chain that makes it bite. Now classified as
    `retry_ordering`, for the same reason a 404 on a transition is: the sibling write that
    moves the record into the right state is very likely still queued behind. If the state
    is genuinely unreachable, the attempt cap ends it and the dead-letter alarm puts it in
    front of a human, which is where a disagreement no retry can settle belongs. Pinned by
    tests that were confirmed to fail against the old classification.

20. **Email is a real channel now, and the reason it was not is worth recording as
    wrong.** This ADR carried "no email or SMS sender" as open, with the justification
    that an SMTP client "could not be verified from here and the ERP's own stack shows
    where unverifiable senders end up". The first half was simply false: a minimal SMTP
    sink is a few hundred lines, and writing one makes the client verifiable end to end.
    The lesson is not about email — it is that "cannot be verified" deserves a second look
    before it becomes a reason not to build something.

    No new dependency (`node:net`, `node:tls`). The classification is the heart of it:
    4xx retries, 5xx dead-letters, and a positive code at the wrong stage is dead because
    the conversation has lost step. Getting that backwards means either a bounced address
    retried forever or a greylist — extremely common, and a 4xx — thrown away. TLS is
    required by default and refused in the CONSTRUCTOR rather than per send, so a relay
    configured without it fails the scheduler at boot instead of dead-lettering
    everything; certificate verification is genuinely exercised, with an untrusted
    certificate yielding a retry and nothing sent. Subjects are RFC 2047 encoded, because
    this product's locales include Arabic and a raw 8-bit header is a real bug here.

    Migration 0029 was needed before any of it could be configured: `channel` admitted
    only `'webhook'`, so the channel had no legal value. The url shape is now per channel
    rather than a flat disjunction — the flat version would have accepted a webhook
    pointed at a mailbox and an email endpoint pointed at an HTTPS host, two
    configurations with no sender and no error.

    **Correction (2026-10-05): 0029 was necessary and not sufficient, and this item said
    otherwise.** It claimed the channel could now be configured. It could not.
    `createEndpoint` wrote `'webhook'` as a LITERAL in its INSERT, so no route could name
    the channel 0029 had just legalised, and nothing outside the tests ever called
    `new SmtpSender` — so the boot-time TLS refusal this item makes a point of was
    unreachable, and a row inserted by hand produced permanently dead deliveries. Three
    independent gaps, each of which had to close for the channel to exist:
    `createEndpoint` now takes a required `channel` with no default; the scheduler builds
    the sender at boot when `SMTP_HOST` is set, and reports the channels it registered on
    its first log line; and a delivery for a channel this process has no sender for
    RETRIES with a readable reason instead of dead-lettering, because a missing sender is a
    fact about the binary and not about the destination.

    One more thing this item got wrong by implication. The encoding was chosen from
    `payload.body` while the message was built from a composed body that also carries the
    recipient's `displayName` — so the Arabic case it makes a point of handling was the
    case it got wrong: an English notification to a rep named in Arabic went out declaring
    `7bit` over raw 8-bit octets. Verified now against a real SMTP conversation driven by
    the real scheduler binary: `8bit` with the name intact where 8BITMIME is offered,
    `base64` where it is not.

21. **Expense claims are built end to end, and the Finance dependency is now a single
    row.** `crm.expense_account_map` and `crm.expense_claim` had existed since migration
    0006 with not one line of TypeScript. `packages/expense` is the lifecycle
    (`draft → submitted → approved → posted → reimbursed`, with `rejected` from
    `submitted`), the account map, and the outbox payload.

    The behaviour the whole design rests on: **submitting a claim whose category has no
    active mapping is refused**, with a sentence naming the category, the table, and the
    `LedgerAccount.account_code` Finance must supply. That refusal reached clients as a
    **500 "an unexpected error occurred"** until it was caught in live verification —
    every one of the package's twelve errors fell through, because the structural test in
    `problems.test.ts` did not cover the new package. It does now, which is the fix that
    matters: the test exists precisely to catch a new domain package, and it only works if
    the package is in its list.

    The account is **snapshotted at submit**, not read at posting time, so re-mapping a
    category next quarter cannot re-attribute a claim already submitted. Two guards sit in
    TypeScript rather than SQL because Postgres will not provide them, both verified
    against the live cluster: `'NaN'::numeric(14,2) > 0` is TRUE, so 0006's
    `CHECK (amount > 0)` admits a NaN that would poison every `sum(amount)`; and
    `'us'::char(3) = 'us '` is TRUE, so `currency` pads rather than refusing.

    **The journal entry is NOT posted**, and the reasons are in the Still-open table
    rather than worked around. An `Expense` record posts and carries the account and cost
    centre in its description so the manual journal entry is readable off it. Item 11 says
    the entry posts "on reimburse"; 0006's `idx_expense_claim_unsent` and the existence of
    a `posted` state before `reimbursed` both say approve→post, and the schema is right —
    the GL recognises the expense when it is approved, not when cash leaves. That text
    wants reconciling.

22. **Test files are typechecked now, and were not before.** Every package excludes
    `src/**/*.test.ts` from `tsc` — correctly, so tests are not emitted into `dist` — and
    vitest transpiles without typechecking. The consequence went unnoticed for the whole
    life of the project: not one of ~1,100 tests was ever typechecked, in a codebase whose
    stated discipline is strict TypeScript with no `any`.

    What it hid, found the hour the gate was written: `outcome.test.ts` typed its ErpError
    `kind` through `Parameters<typeof ErpError>`. A class is not callable, so that fails
    its constraint and the parameter collapsed to `never` — meaning the test that proves
    ERP write-guard codes are told apart by CODE and not by status was providing no type
    safety at all on the codes. `scheduler.contract.test.ts` had the same mistake via
    `typeof X.prototype.constructor`. Both passed at runtime; both were lying about what
    they checked. `pnpm typecheck:tests` is now a CI gate, and it caught two more real
    violations in code written the same day, including one of this session's own.

23. **The deployment stack is verified by running it, and the day that started it could
    not build.** Every file in `deploy/` carried the same status for six weeks — "never
    been built or run: no Docker daemon has been available in any session that touched
    this repo" — and `scripts/verify-deploy-stack.sh` was written to hold the compose file
    to a real standard in spite of that, with seven static properties and the honest
    disclaimer that the image's own `RUN` steps were unverified.

    The disclaimer was accurate and the premise was never checked. **`dockerd` starts
    fine in that container.** One command. The first real `docker build` failed, and the
    image had not been buildable since `deploy/` landed, for four independent reasons,
    each of them fatal and none of them visible to reading the file:

    1. the manifest layer copied 8 of the 16 workspace `package.json` files, so the other
       eight were not pnpm importers, got no `node_modules`, and the build died on
       `TS2307: Cannot find module '@crm/db'` from inside `packages/notify`. A clean
       build emitted no `packages/api/dist/bin/api.js` at all — the compose file was
       impeccable and named an entrypoint that could not exist;
    2. `@crm/erasure` was absent from the root `tsconfig.json`'s references, and the root
       `build` script is `tsc --build`, so the Article 17 executor and the tombstone
       signer were compiled by nothing — not in the image, and not by `pnpm build`;
    3. `pnpm prune --prod` rewrites `node_modules`, asks before doing it, and refuses
       with no TTY. A docker build has none, so that step could never have run;
    4. and had it run, prune empties every workspace importer's `node_modules` and
       relinks only the root, so the api would have died on `Cannot find package
       '@crm/callplan'` at its first import. Measured: 12 links before, zero after.
       `pnpm -r prune` does not exist. The fix is a second
       `pnpm install --frozen-lockfile --prod`, which keeps the promise the prune was
       there for — nothing is re-resolved — and leaves the links in place.

    **Why six weeks of CI said nothing — and "green CI" is the wrong phrase, which
    is item 24's subject: there was no `.dockerignore`.** `COPY
    packages/ packages/` landed the host's `dist/` and `tsconfig.tsbuildinfo` on top of
    what pnpm had just installed, `tsc` found every project up to date, emitted nothing,
    and the image shipped artifacts compiled on a developer's machine while its own build
    step was decorative. A laptop build looked right for the wrong reason; only a clean
    context — CI, which was not building — would have shown otherwise. **Three defects in
    the build were hidden by a fourth property that made local builds succeed.**

    The rule this sets: **a deployment artifact is unverified until it has been run, and
    "we cannot run it here" is a claim to test, not to inherit.** Three gates now, in
    increasing cost — `pnpm deploy:verify` (ten static properties), `pnpm deploy:image`
    (replays both Dockerfile stages without a daemon, interpreting the file rather than
    restating it, and runs the entrypoints out of the runtime stage's own file set), and
    `pnpm deploy:smoke` (builds the image and brings the stack up against a real
    Postgres). CI runs all three. `docs/LIVE_ERP_VERIFICATION.md` records the run: the
    `0001` ERP precondition refusing a real deploy for the first time, 54 migrations
    applied and a second run a no-op, the api healthy *as* `crm_app`, the JWKS answering
    503 rather than an empty key set, and the scheduler signing with exactly the key the
    api publishes — the credential design working across two containers and a database.

    One correction belongs here too, because it was mine and it was in a gate: the smoke
    script's first version asserted `200` on `/.well-known/jwks.json` before any key was
    published. It failed, and the script was what was wrong — `routes.ts` answers 503
    deliberately, because the ERP keeps its last good key set on any non-200 and replaces
    it on a 200, so an empty document would silently disarm every verifier that fetched
    it. The gate now asserts the refusal.

24. **A third of the test suite has never run in CI, and "green" was never checked
    either.** Item 23 said six weeks of green CI went over an unbuildable image. Reading
    the actual runs to confirm that — which the increment had not done, because it looked
    at the files rather than the results — found the phrase was wrong in a way that
    matters more than the correction. The `deploy-stack` job was green. **`build-and-test`
    was RED**, on every run, and had been.

    The cause, reproduced exactly against the same `postgres:16` image over TCP:

    ```
    FATAL:  password authentication failed for user "crm_app"
    DETAIL:  User "crm_app" has no password assigned.
            Connection matched pg_hba.conf line 128: "host all all all scram-sha-256"
    ```

    `appPool()` connects as `crm_app` on purpose — decision item 2, and the reason is in
    that function's own comment: the API suite once ran as the admin, so RLS was off for
    the entire suite and `crm.revoke_rep_role` ended one tenant's grant from another
    tenant with every test passing. But `0001` creates the role with `CREATE ROLE crm_app
    LOGIN` and no password. Over a unix socket, peer auth ignores that. Over TCP against
    the official image, it is fatal — and CI connects over TCP.

    Measured: **32 of 82 test files failed and 1,073 of 2,117 tests never ran**, against a
    tree that is 82/82 green over a socket. The two numbers differ by more than the
    failures, and that is the part worth keeping: after a `beforeAll` fails, vitest
    reports the rest of the file as SKIPPED, and a skipped contract test is
    indistinguishable from a passing one in a summary line. The suite did not report
    1,073 missing tests. It reported 17 failures.

    **Two fixes, because the first is forgettable.** `PGAPPPASSWORD` is set in CI and
    `setup-test-db.sh` applies it — and then that script OPENS the suite's own connection
    with exactly what `appPool()` would use and refuses to finish if it cannot. A test
    database the suite cannot authenticate to is worse than no database: it does not
    fail, it hollows out, and the summary line still looks like an answer. With the fix,
    the same container over TCP runs 82/82 and 2,117/2,117.

    **And a second cause, which only became visible once the failures could be read.**
    The password fix left the job red, and the failure reproduced nowhere locally — not
    over a socket, not over TCP against the same image, not with `CI=true`. The log was
    no help either, for a structural reason worth knowing: every job with a service
    container ends by dumping that container's whole log, and `postgres:16` under this
    suite writes ~90 KB of expected negative-test errors, which is more than the logs API
    will serve. So the Test step now re-emits its failures as workflow ANNOTATIONS, which
    have their own endpoint. The next run named it in one line: `spawnSync rg ENOENT`.

    Two coverage suites shelled out to **ripgrep**, which a GitHub runner does not have —
    a test whose verdict depends on a binary nobody declared. Installing it in the
    workflow would have fixed the symptom; instead the dependency is gone. `grepRepo` in
    `packages/db/src/testing.ts` is the same scan in Node, and **it throws when it matches
    nothing**, because `rg` exited 1 and failed the test while a Node version returning
    `[]` would hand a coverage suite an empty producer set to pass vacuously. That refusal
    is pinned by `testing.test.ts`, along with the one the helper's own comment tripped:
    it contained the literal token the notify suite greps for, and that suite caught it.

    **The rule, and it is item 23's rule pointed at a different thing: read the result,
    not the configuration.** Item 23 came from never running `docker build`. This came
    from never reading a CI run — including, for one commit, my own, which is why the
    correction belongs here in the record rather than in a quietly amended sentence
    upstream. A red job that nobody reads is not a gate. It is a habit.

25. **There is a client, and what it proves is the protocol rather than the product.**
    Every increment before this one built for a consumer that did not exist. The ids
    minted on the device (0012), `POST /v1/sync/visits` answering per row, the upsert that
    makes a replay idempotent, `tenant_deleted` given its own problem type so "an offline
    client holding a queue of unsent visits" would know to stop — all of it was a guess
    about something that had never run. `packages/client` and `apps/field` are that
    something.

    **The split is the repo's own.** `@crm/client` is the contracts-and-engine layer: the
    wire schemas, the outbox state machine, the backoff, the id minting, and
    `classifyRowOutcome` — which maps every problem kind the API can answer with onto one
    of five dispositions. It has no DOM, no `fetch` and no clock of its own, so 102 tests
    cover the offline protocol without a browser. `apps/field` is the impure sibling:
    IndexedDB, `fetch`, PKCE, a service worker, and a hand-rolled renderer. No framework,
    for the reason the rest of this repo has no runtime dependencies — a rep's phone on
    rural 3G should not download a framework to show eight accounts and a form.

    **The classification is the design.** An offline queue gets this wrong by default in
    one of two ways, both silent: retry everything, and it spins forever on a visit the
    server will never accept; drop what failed, and a rep's call report disappears because
    a lot expired. So every kind is classified by hand — `retry` for the three transient
    ones, `permanent` for the sixteen the server understood and refuses, `reauthenticate`
    for 401, and `stop` for `tenant_deleted`, the one disposition that condemns the whole
    queue because every other row is bound for the same dead tenant. An UNKNOWN kind is
    permanent, deliberately: a refusal this client has never heard of is far likelier to be
    a rule it is breaking than a hiccup, and it is surfaced by name as "the server refused
    this with X, which this client does not recognise" — a bug report rather than a loop.

    **A refused visit is kept, not dropped.** It sits on screen as `rejected` with the
    server's own sentence, and only a person's click discards it. A visit that happened is
    not deleted by a 403.

    **THREE DEFECTS THE LIVE RUN FOUND**, none of which a unit test would have:

    1. **"Sync now" did nothing for up to half an hour.** One failed attempt backs a row
       off 15 seconds, doubling to thirty minutes. The rep then regains signal, sees
       "online", presses the button — and `dueEntries` correctly answers that nothing is
       due. The fix is `reviveDue`: a connectivity transition and an explicit request are
       both new information that the backoff's premise is gone, so the wait is void for
       pending rows and untouched for refused ones.
    2. **An entry whose key was not its own visit id was immortal.** The server echoes the
       id it was sent, the fold matches on the entry's key, the two never meet — so the row
       was re-sent on every drain, never accepted, never rejected, never reported. Produced
       by a test fixture that minted two ids while testing something else;
       `enqueueVisit` cannot produce it, but an older build or a hand-edited store can.
       Now refused visibly by `rejectUnreconcilable` before anything is sent.
    3. **The image built the app's manifest but not its sources.** `COPY packages/` without
       `COPY apps/`, so `tsc --build` passed, pnpm linked the workspace correctly, and the
       bundle step had nothing to bundle. Caught by `verify-image-build.sh` before Docker
       ever ran it.

    **A FOURTH defect, found by reading the service worker a second time.** Its one rule
    is "cache the app's files, never an API answer" — a stale bundle is an inconvenience,
    a stale answer is a lie — and it enforced it with
    `pathname.startsWith("/v1/")`. `apiBaseUrl: "/"` is a plausible way for an operator to
    write "same origin, at the root", and it makes every request `//v1/accounts`: the same
    resource to any proxy, a different string to a prefix test. The worker would have
    started caching API responses, silently. Fixed on both sides — `loadConfig` strips a
    trailing slash so the URL cannot be built, and the prefix test now collapses repeated
    slashes — and the prefix list itself moved into `@crm/client` as
    `isApiPath`, because four things need that answer and three of them are code (the
    worker, the harness's static server, and the Caddyfile). The fourth cannot import it,
    being Caddy configuration, so a test parses the Caddyfile's `@api path` matcher and
    compares the two. The same single-declaration pattern migration 0049 established for
    SQL vocabularies.

    **Deployment is one origin, and that is why there is no CORS anywhere.** The
    Dockerfile's new `web` target is caddy:2 plus the bundle the build stage produced;
    Caddy serves `/srv` and proxies `/v1`, `/healthz` and `/.well-known` to the API. A
    browser that never makes a cross-origin request needs no preflight to be allowed, so
    the API still has no CORS layer and does not need one — and
    `scripts/verify-client-live.sh` reproduces the same split with a static server rather
    than assuming it. The production bundle also has the paste-a-token login path compiled
    OUT entirely (`NODE_ENV=production` at build time, not a runtime flag), which the
    replay script asserts by grepping the built file — the same rule the scheduler applies
    to `ERP_TOKEN`, applied where no config file can flip it.

    **What this does not settle.** Roughly 90 of the 104 routes still have no screen: every
    sample path, call plans, expenses, notifications, the manager's views, all of admin.
    The client's copy of the wire schemas can drift from the server's, and nothing compares
    them statically — the live run is what catches it, and a generated client is the real
    fix. Push is polling. There is no Capacitor wrapper, no iOS Safari run, and no device
    under memory pressure.

26. **Samples on the device, and the two-stage sync a signature forces.**
    `apps/field` now covers the act at the centre of a pharma field visit: see what I am
    carrying, disburse a quantity to an account, take the recipient's signature on glass,
    offline, and sync. It is also the first thing in this repo that needed the outbox to be
    more than a list.

    **The server's design is what makes it interesting.** `DisbursementBody.signatureSha256`
    is required, so the LEDGER commits to the digest of bytes the device captured; the
    image itself goes up separately, to `POST /v1/samples/disbursements/:id/signature`,
    which answers 404 until that ledger row exists — and a 404 is permanent. So one
    disbursement recorded at a clinic desk with no signal is TWO queued rows in a fixed
    order, and the second cannot be attempted until the first has been accepted.

    **The outbox grew kinds and dependencies.** `OutboxEntry` is a discriminated union now
    (`visit | disbursement | signature`), the engine drains kinds in a declared order with
    dependencies last, and `dependsOn` names the row that must land first. "Landed" is read
    as "no longer in the queue", which is the only definition that survives a restart: the
    queue is this device's whole memory of what is unsent, so absence is acceptance. A
    disbursement accepted at the top of a drain unblocks its signature within the same
    pass, so a rep gets both halves on one reconnection.

    **And a dependent whose prerequisite was refused is refused too, in the same pass**
    (`rejectOrphanedDependents`). Without that it is the immortal row in another costume: a
    signature behind a refused disbursement would never be sent — its dependency is still
    in the queue — never reported, and counted as "waiting to send" on a screen telling a
    rep their day has not gone in yet. The refusal propagates with the parent's own
    sentence attached, because "your signature could not be filed because the disbursement
    was refused: lot LOT-1 expired" is what a person can act on. Discarding cascades for
    the same reason.

    **The signature is hashed once, from the bytes that are uploaded.** `capture()` returns
    the digest and the base64 together, from one `Uint8Array`, rather than offering two
    functions a caller could pair up wrongly — because the mismatch they would produce is
    `signature_mismatch`, which is permanent, and which the API's own comment describes as
    the case where "re-sending the same bytes can never work".

    **Verified by drawing.** `scripts/verify-client-live.sh` now takes the browser offline,
    draws a stroke on the canvas with real synthesized pointer input, and checks the result
    in SQL: one `crm.sample_transaction` row at `2.000`, one `crm.attachment` of 11 KB of
    PNG attached to it, the holding fallen from `10.000` to `8.000` by the ledger's own
    trigger — and `a.content_sha256 = t.signature_sha256`, which is the commitment working:
    the ledger committed to that digest before the image existed anywhere but a canvas, and
    the blob trigger recomputed it from the stored bytes. The rep's stock was granted
    through the real receipt route rather than inserted, because holdings are maintained by
    0018's triggers and a fixture that wrote them directly would be verifying its own
    arithmetic. **63 browser checks, 0 failures.**

    Three harness mistakes worth keeping, because each named a real property:
    `Input.dispatchMouseEvent` takes VIEWPORT coordinates and the pad sits below the fold,
    so the first stroke landed on nothing and read as "pointer events do not reach a
    canvas"; the samples step was written after the tenant-deletion step, which 0053 made
    terminal, so nothing could sync after it; and the UI printed `8` where the server prints
    `8.000`, which is two spellings of one `numeric(16,3)` on the same screen.

    **The review of this increment found a defect the SQL could never have shown: a phone
    regaining signal erased the signature being drawn on it.** `render()` rebuilds the DOM
    from state, it is called from thirty-one places, and three of them fire without anyone
    touching the screen — the browser's `online` and `offline` events, and returning to a
    backgrounded tab. Each replaced the `<canvas>`, so the strokes went with it: a rep
    halfway through a doctor's signature in a clinic would have watched it vanish with no
    message, drawn it again, and never known why. The form's typed fields survived because
    their values are in state; the canvas is the one part of this app whose content lives
    only in the DOM.

    So the pad carries its strokes across a render: `snapshot()` before the DOM goes,
    `restore` when the new pad is built. **The first implementation of that was wrong in a
    way worth recording** — it snapshotted a data URL and redrew it through an `Image`,
    which decodes asynchronously, so a pad was *not empty* while still blank, and the
    second render of a reconnection (the `online` handler renders, then drains, and the
    drain renders again) snapshotted the blank and overwrote the strokes it was meant to
    preserve. The browser check reported `0 dark pixels` and was right to. It now carries
    `ImageData` and restores with `putImageData`: synchronous, so the pad holds the strokes
    before the constructor returns, and pixel-exact — the gate reads the same 1,473 dark
    pixels after the re-render as before it, which a redraw would not have guaranteed.

    Two smaller things the same review fixed. The signature pass asserted its batch with
    `batch[0] as SignatureEntry`, which is the one place a wrong `SEND_ORDER` would have
    been silently reinterpreted rather than caught; it narrows and throws now. And the
    custody refresh after a drain read the queue *after* draining to decide whether a
    disbursement had settled, so it refetched holdings on every accepted visit; it collects
    the disbursement ids before the drain and compares against what the drain reported.

    **Still not built:** transfers, counts, write-offs, returns, the disposal obligations
    with their regulatory deadlines, and the expiry sweep — the rest of custody. Roughly 85
    of the 104 routes still have no screen.

27. **Transfers on the device, and the two things a shared phone breaks.**
    `apps/field` now covers the whole of a rep-to-rep hand-over: send material to a
    colleague, see what is on its way to you, accept it, and take back what nobody
    accepted. It is the first act in this product that needs TWO people, and that is what
    made it worth doing next — every screen before it belonged to one rep on one device.

    **The server could already do it; nobody could see it.** `POST /v1/samples/transfers`,
    `/:id/accept` and `/:id/recall` have existed since 0017 and 0025, and so has
    `crm.recallable_transfers(rep)` — a sender-scoped list with the lot, the expiry and the
    receiver's name, exactly what a recall button needs. The RECEIVER had no equivalent.
    Their half was reachable only as a notification and as raw ids from
    `GET /v1/samples/transfers`, which returns `crm.sample_transaction` rows for either
    side: no names, no lot number, no expiry. So no screen could say "Grace sent you 3 of
    LOT-FIELD-1, expiring next year — accept it?", and the material sat in the sender's
    `quantity_in_transit` indefinitely, which is the open end 0025 closed for the sender
    and left open here. Migration 0055 adds `crm.incoming_transfers(rep)` as its mirror
    image, scoped in SQL for the reason 0025 gives about its own: only the receiver may
    accept, so a list offering the action to the sender would be a button the database
    refuses, and scoping after the fact in a route is one forgotten `AND` from showing a
    rep somebody else's work. Two mirrored functions beat one with a direction flag,
    because the flag has to be trusted by every caller.

    **The peer list is as wide as the write, deliberately.**
    `GET /v1/samples/transfer-peers` offers every ACTIVE rep in the tenant except the
    caller, because that is precisely what the write accepts: 0017's rules are a foreign
    key to `crm.rep_profile` and `counterparty_rep_profile_id <> rep_profile_id`, and RLS
    is what makes "in the tenant" true. A narrower picker — territory peers, a manager's
    team — would restrict the screen and not the system, and narrowing the RULE would
    refuse hand-overs that really happen: a congress, a colleague covering a district, a
    manager taking stock off somebody who is leaving. The consequence is stated rather than
    hidden: every rep can read every active colleague's name and employee number inside
    their own tenant. The one place the list IS narrower is `status = 'active'`, which is
    not a rule either — a departed rep is a destination nobody should be offered, while the
    write stays open because material already sitting with one has to be movable.

    **The queue grew three kinds and learned who wrote each row.** `transfer`, `acceptance`
    and `recall`, and the engine's `if (kind === "signature")` special case became a
    `Record<OutboxKind, KindPlan>` table — `batchMax`, `reply`, `send` — so a new kind that
    nobody taught the engine to send does not compile. The interesting one is the
    ACCEPTANCE: it carries the transfer's id and does NOT depend on it, because that
    transfer was recorded on somebody else's device and is already on the server; a
    dependency would have been a wait for a row this queue can never hold. A recall is the
    opposite and depends on its transfer only when the transfer is still unsent here.

    **And a shared device turned out to break two different ways.** Both were found by the
    browser run, both were real, and neither was visible to any unit test:

    - *The queue belongs to a device; the record belongs to a person.* Every write route
      attributes a record to the caller in the token, so a second rep signing in on a
      shared phone would have drained the first rep's unsent rows under their own name. For
      a drug-sample hand-over that is a false custody record naming a real person, and
      nothing downstream could detect it. Rows now carry `createdBy`, the engine sends only
      the signed-in rep's rows, and everything else is HELD — not sent, not deleted, and
      said out loud on screen, because the two tidy-looking alternatives are misattributing
      somebody's work and destroying a record a regulator may ask for. An unattributed row
      from an older build is held too: a device that cannot say whose a record is must not
      guess.
    - *The CACHE belongs to a person as well.* This one was worse and was found by the
      first defect's own test timing out. The device caches a rep's identity, accounts,
      stock and transfers so the app opens offline — and after a sign-in with no network,
      `/v1/me` never answers, so the app carried on with the PREVIOUS rep's identity: their
      name in the header, their stock on screen, and `authorId()` returning their id, which
      would have stamped the new rep's work with it. The same misattribution, arriving
      through the cache instead of the queue. A session now records which rep it turned out
      to be once `/v1/me` has said so, the cache is adopted only when the two agree, and a
      session that has never reached the server adopts nothing and says so. A drain that
      finds itself unidentified asks again rather than waiting for somebody to press
      Refresh — without that the queue stays unsendable for as long as nobody notices.

    **Verified by two browsers.** `pnpm client:verify` is **117 checks, 0 failures**: two
    reps, two Chromium profiles (two devices, not two tabs — separate IndexedDB and
    separate `localStorage`), and the arithmetic checked in SQL at every step. 10 received,
    2 disbursed, a transfer of 2 queued and cancelled before it was ever sent, 3
    transferred and accepted, 1 transferred and recalled: the sender ends on
    `5.000|0.000`, the receiver on `3.000|0.000`, the two balances still sum to the 8 that
    were left after the disbursement, and no transfer is left without its one terminal
    event. The cancel is not a recall and the run proves the difference — a cancelled
    transfer leaves NO ledger rows, where a recall writes the second half of a round trip
    for material that never moved.

    Three things the gate taught us about itself, each a rule it had forgotten: a fixture
    injecting a raw IndexedDB row had to start carrying `createdBy` or the row it was
    testing was simply never sent; "the queue is empty" is never true, because §8's refused
    visit is deliberately kept for a person to look at; and a transfer can be queued and on
    the server AT THE SAME TIME — a reply lost after the row was written leaves it pending
    for a retry — so an assertion about what the screen offers has to wait for the steady
    state rather than catch it mid-drain.

    **Still not built:** counts, write-offs, returns, the disposal obligations with their
    regulatory deadlines, and the expiry sweep. The peer picker is a plain select of the
    first 500 colleagues by name: the route takes a `?q=` filter and no screen uses it yet,
    so a rep in a tenant larger than that cannot reach everybody.

28. **The count, taken where the stock is — and the three things that stopped it.**
    A cycle count is the one custody document whose whole purpose is to happen away from a
    desk: a rep empties their bag and counts it, in a car park, a clinic corridor, a hotel
    room. 0017 and 0018 built it as an interactive document — open it, record a line per
    lot, commit — and that shape is right. It simply could not be done offline, for three
    reasons, each of which had to be fixed in the schema before a screen could exist.

    **It had no device-minted id.** `POST /v1/samples/counts/:id/lines` needs the count's id
    in its path, and `openCount` never accepted one, so the id existed only after a round
    trip: a rep with no signal could not start a count at all. Everything else a device
    records here has had a device-minted id since 0012 and 0017 — a visit, a disbursement, a
    transfer, a recall — and the count was the lone exception. Nothing about it wanted to
    be.

    **Committing was not idempotent**, which an offline queue cannot live with.
    `crm.commit_sample_count` raised `check_violation` on a count that was not `open`, so a
    reply lost after the commit committed came back on retry as a 409 — classified as
    permanent, correctly, which means the rep was told their count was REFUSED while the
    ledger held the adjustments it had written. The worst shape of failure available: the
    screen and the database disagree and the rep believes the screen. A committed count now
    answers with the number of adjustments it wrote the first time; a CANCELLED one still
    refuses, because that is a repeat of nothing.

    **And an adjustment knew which count wrote it only in prose.** The reason string reads
    `cycle count <uuid>: counted 9, held 10` — the link written as text because there was no
    column for it. `count_id` makes it structural, which is both what lets a repeated commit
    answer with the same number and what turns "which movements did this count produce?"
    into a `WHERE` clause. The reason string is unchanged: it is what a person reads.

    **The two-variance column, which is the part worth arguing about.** 0017 snapshots
    `expected_quantity` when a line is written, and its comment says why: "so the variance a
    reviewer sees is the one the counter saw". A count taken offline breaks that sentence
    without touching it — the line arrives hours later, so the balance it snapshots is the
    balance AT ARRIVAL. The device knows what it actually showed the rep, so it now sends
    it, and it lands in its own column rather than over the server's. That direction is the
    whole decision: a client able to overwrite `expected_quantity` could make any variance
    disappear from review — send expected equal to counted, and the ledger still writes the
    real adjustment while the reviewer sees a clean count. Two columns means a reviewer sees
    all three numbers (shown, held, counted) and nobody can hide the gap between them.

    **`dependsOn` became a list, because a commit waits for several things.** A signature
    waits for its disbursement and a recall for its transfer — one parent each — and the
    field doubled as the route's path parameter, which worked only because every dependent
    had exactly one parent. A count's commit must wait for the count AND every line in it,
    or it writes adjustments for the lots that happened to arrive and leaves the rest of the
    bag unreconciled, with the late lines landing against a closed count where nothing will
    ever reconcile them. Order alone cannot express that: a line that fails and backs off
    leaves its kind's pass empty, and the commit would sail straight past it. So the
    dependency is a list, the signature's path parameter became its own field
    (`disbursementOf`), and a stored row from before the change is normalized once, by name,
    where the store is read.

    **A dead end, closed before it could exist.** A count whose LINE is refused permanently
    stays OPEN, and `uq_sample_count_one_open` then refuses every count that rep tries
    afterwards — with the commit unable to go and no screen able to settle it. So cancelling
    is a queued kind too, it works from the car park where the problem is found, and
    `cancelCount` is idempotent for an already-cancelled count for exactly the reason the
    commit is. A COMMITTED count still refuses to cancel: that would claim to withdraw
    findings that are already adjustments in the ledger.

    **Every field on the count form starts empty**, and that is the most important decision
    on the screen. The expected figure is shown beside each lot and never pre-filled: a form
    that arrives holding the answer is a form a tired rep taps through, and what that
    produces is a document saying somebody counted when nobody did. A blank field means "not
    counted" and no line is sent for it — so a count of three lots out of eleven is a count
    of three lots and says so, rather than writing off the eight nobody looked at.

    **Verified against something moving while the count was in the bag.** That is the case
    the second column exists for, so the gate arranges it: the rep counts 4 where the device
    shows 5, a warehouse receipt of 2 lands from elsewhere while the count sits unsent, and
    then the count syncs. The line records counted `4.000`, expected `7.000` (the server at
    arrival) and device-expected `5.000`; the two variances are `-3.000` and `-1.000`, and
    the 2 between them is the receipt. One adjustment of `3.000`, linked by `count_id`, and
    the balance ends at `4.000` — exactly what was counted, because the commit reconciles
    against what is HELD rather than against either snapshot. **148 browser checks, 0
    failures.** The run also proves every balance still equals the sum of its own movements:
    the count adjusted, it did not edit.

    Three things the guards caught within the hour, each worth keeping:
    `sample_transaction.count_id` was written single-column and the composite-key contract
    refused it — a reference into a tenant-scoped table is stopped from naming another
    tenant's row by RLS alone, and referential checks bypass RLS; the registry then demanded
    a live probe proving the key refuses, which it now has. Two test fixtures deleted
    `sample_count` before `sample_transaction` and the new key stopped them, which is the
    ordering hazard made visible (the production erasure derives its order from the FK graph
    and refuses a retained child of an erased parent, so it was never at risk). And the
    strict test typecheck caught `entry.body.id` on a union where a count line's body has no
    id at all — the same fact that made `rejectUnreconcilable` need to learn the difference.

    **Still not built:** write-offs, returns, the disposal obligations with their regulatory
    deadlines, and the expiry sweep. A count covers only the lots the device has cached, so
    material a rep holds that the device has never heard of cannot be counted into
    existence — which is the right conservative default and still a gap.

29. **Getting expired stock out of custody, and the date the record got wrong.**
    Expired stock in a rep's bag is the most common sample-audit finding there is, and the
    write-off is the only thing that ends it. The routes for it have existed since 0017 and
    0020 — `POST /v1/samples/write-offs` already takes a device-minted id and already
    demands a reason — so this increment is mostly a screen. What it found on the way is
    not.

    **A disposal was recorded as happening on the day the SWEEP noticed.**
    `sweepExpiredStock` closes an obligation whose holding has reached zero and attributes
    the resolution from the ledger rather than from a claim — `disposal_resolving_movement`
    returns the last decreasing movement, which is 0020's rule and a good one. It then wrote
    `resolved_on = today`: the cron job's clock. The movement is right there, carrying the
    date it happened, and the one field recording WHEN a regulated disposal took place was
    filled in from when a sweep next ran. A rep with a seven-day grace period who destroys
    expired stock on day three, swept on day nine — a weekend, a paused scheduler, a device
    that synced late — has it recorded as two days overdue. It was four days early, and
    nothing in the record contradicts the wrong version: the ledger says the third and the
    obligation says the ninth. 0057 returns the movement's own date and the sweep uses it,
    bounded by the sweep's date so a device clock running fast cannot date a disposal next
    week. No lower bound is needed — the attribution query only considers movements at or
    after the obligation was discovered. **This increment is what made it worth fixing
    now**: a write-off recorded with no signal carries the moment the rep did it and may not
    reach the server for days, so "when the sweep noticed" and "when it happened" stop being
    nearly the same date.

    **A refusal silently wiped everything the rep had typed.** Found by the browser run, and
    it is the signature defect from item 26 in the part of the form nobody had checked.
    `render()` replaces the DOM from every state change — including the one that reports a
    refusal — so "you are carrying 6, so 99 cannot be written off" arrived with the reason
    field blank. For a write-off that reason is the only record of why regulated material no
    longer exists, and what a retyped one says is shorter every time. On a COUNT form it is
    worse: a number per lot plus a note, all of it lost to one mistyped digit, which is the
    difference between fixing a character and counting the bag again. Both earlier gates had
    hidden it by re-filling each field after every refusal. The open form's values are now
    snapshotted before the DOM goes and restored after, keyed by the form's id, and cleared
    wherever a form is opened or closed — because "a fresh form starts blank" is a rule two
    earlier increments wrote down and this would otherwise have broken.

    **Three states per obligation, and naming them is the screen's whole value**: a deadline
    still ahead or already past (the server's own `status` and `days_overdue`); a write-off
    QUEUED here, so the rep does not do it twice — the second would be refused for
    insufficient stock, or worse, succeed against a different carton; and the material GONE
    with the obligation still open, because only the sweep closes one. That lag is real and
    the screen says so instead of showing a deadline for something already dealt with. The
    RECORD is not late even when the sweep is, which is what 0057 bought.

    **The two kinds stay apart.** `destruction` says it was destroyed; `expiry_writeoff`
    says it stopped being counted. A single "dispose" button would have made the ledger
    unable to answer which happened, which is the question an inspector asks first. The form
    defaults by where it was opened from — expired, from an obligation; destroyed, from the
    stock list — and offers both either way.

    **Verified against stock that really went stale.** There is no honest way to put expired
    material into a rep's hands through the API: 0020 refuses a receipt of it outright,
    because a warehouse that ships expired stock takes it back. So the gate does what
    reality does — receives it twenty days ago, fifteen days before the lot expired, through
    the real route, and asserts that receiving it TODAY is refused with a 409. The REAL
    nightly sweep then raises the obligation; one the gate wrote itself would prove nothing
    about the one a rep sees. The rep disposes of it offline with a reason, it syncs, and the
    sweep runs **three days late** — at which point the obligation is resolved,
    `written_off`, attributed from the ledger, and dated **the day the material actually
    left**, inside the deadline it was given. **178 browser checks, 0 failures.**

    **Still not built:** the return to a warehouse — the other resolution path, and the
    better one for stock a warehouse can dispose of centrally. That route exists, mirrors to
    the ERP as a receipt, and has no screen, so this device currently offers only the
    destructive exit from an obligation. The form says so in as many words rather than
    leaving a rep to assume there is nothing else. Also unbuilt: the disposal policy is
    read-only everywhere (no screen sets a grace period), and the expiry sweep itself has no
    surface — it is a scheduler job whose findings a rep only ever sees as obligations.

30. **Back to the warehouse — and the first write the ERP has to be told about.**
    The other exit from a disposal obligation, and the better one for stock a warehouse can
    dispose of centrally. `POST /v1/samples/returns` has existed since 0017; what makes it
    different from everything else this client records is the last four words of its own
    comment: it **mirrors to the ERP as a `receipt`**. Every other movement a rep records is
    CRM-only, because the material had already left the warehouse and the ERP's balance was
    already right. A return puts it back.

    **So "accepted" stops meaning "finished".** The route answers 201 whether or not the
    mirror enqueued — deliberately, and the comment says why: the CRM ledger IS correct, and
    a 4xx would tell the rep their return was not written when it was. The engine therefore
    accepts the queued row (keeping it would re-send a movement the server already has), and
    the app reads `GET /v1/erp-writes/failed` on every refresh instead. A return the ERP
    never hears about leaves a warehouse short in its own books with nothing on the device
    saying so, and that list — named for what it means to a rep rather than for the table
    behind it — is the only honest answer available.

    **The warehouse is shown, not offered.** The CRM models no warehouses: an
    `erp_warehouse_id` is an opaque CHECKed text id, not a reference (Q1), and no route
    lists them. A device that let a rep type one would be inviting a return addressed to a
    depot that does not exist — or worse, to a real id belonging to the wrong site. The only
    non-fabricated answer is where the material came from, which is also where returned
    stock actually goes, so `holdingsFor` now carries `last_received_from`: the warehouse of
    this rep's most recent receipt of that lot, read off the ledger rather than stored on
    the balance, because the receipt is the fact and a column would be a second copy that
    could disagree.

    **And it is NULL for material that arrived by transfer**, which is the honest gap rather
    than a convenient default: the depot that sent it to a colleague never sent it here, and
    naming it anyway would attribute a return to a warehouse that never had it. The form
    says so and offers the write-off instead. A warehouse list synced from the ERP is what
    would close it, and the CRM has no concept for one. **Item 31 built it.**

    **The retry is the one action in this client that is not queued.** Everything the outbox
    holds is a record of something that happened in the field and must survive a dead
    battery; this is an operator action on a queue that lives on the server, where nothing
    happens offline anyway. Queuing it would also mean classifying "that write is no longer
    dead" — which is good news — as a refusal. The button is disabled with no network and
    says why.

    **A misleading error, found by a gate assertion that kept being overwritten.** The
    reference refresh is three requests; if the first succeeded and a later one failed, the
    app said *"the server's reply did not match the contract this app was built against"* —
    which sends somebody hunting a version mismatch that does not exist, when the truth is
    that the network went away mid-refresh. A request that failed is not a contract
    mismatch, and the two are now separate: a dropped network says so in those words, a
    server error quotes the server, and the contract message is reserved for a reply that
    arrived and did not parse.

    **Verified end to end.** The return goes up with the warehouse off the holding, lands as
    `return_to_warehouse`, and leaves exactly one `StockMovement` in the outbox with
    `movement_type: receipt` — the ERP's word for stock arriving, which is the inverse of
    the CRM's and caught an assertion that matched every StockMovement and found the three
    receipts' mirrors too. The gate then plays the relay's verdict (marking that row dead,
    labelled as the fixture it is, since this harness runs no relay), and the screen names
    it in the ERP's own words with something the rep can do about it; pressing it re-queues
    the same payload with `revive_count` at 1. **201 browser checks, 0 failures**, run twice.

    Two gate races worth recording, because both had been passing by luck: a loop that
    waited for IndexedDB to be empty and then read the DOM was racing the repaint that
    reflects it, and a `waitFor` on a button that already existed for another lot was true
    before the refresh it was meant to wait for. Neither was a product defect; both made one
    look intermittent, which is worse.

31. **A warehouse is a place — the fourth snapshot, and the end of the opaque depot id.**
    Item 30 left two things open and they turned out to be the same thing. A rep holding
    stock a colleague had handed them could not return it at all — `last_received_from` is
    null for material that arrived by transfer, so the device had no destination it could
    name and offered only a write-off, destroying material a depot could have put back on a
    shelf. And `POST /v1/samples/receipts` accepted any `erp_warehouse_id` matching
    `^[A-Za-z0-9_-]{1,200}$`, because the CRM modelled no warehouses and the domain checks a
    SHAPE. Both are answered by the CRM knowing what a warehouse is.

    **`crm.warehouse_snapshot` (0058), built exactly like the other three.** `Warehouse` is
    a `pack-erp-core` entity served at `/v1/warehouses`, and the generated types already
    knew it. The migration is 0005's and 0008's pattern with no deviation —
    `(tenant_id, erp_warehouse_id)` primary key, `erp_updated_at` / `synced_at` /
    `sync_token`, three indexes, `apply_tenant_isolation` — plus a `WAREHOUSE_PROJECTION`
    whose `project` is hand-written for the reason `packages/sync` states in its own header:
    deriving it from `/v1/meta/schema` would absorb an ERP field rename as "the column is
    now always null", where a hand-written projection fails at the coercion that no longer
    finds its field.

    **`refreshAll` was enumerating the snapshot names a second time.** It read
    `["product", "rep", "account"]`, so a fourth snapshot could be declared, projected,
    migrated, tested — and never refreshed, because the only job that drives all of them had
    its own list. It is now derived from `PROJECTIONS`, `projectionFor` already refuses a
    name with no projection, and a test pins the order so the two cannot part again. That
    was the one real defect this increment found in existing code, and it was found by
    writing the fourth snapshot rather than by reading the third.

    **WHY IT IS NOT A FOREIGN KEY**, which is the first thing to reach for. A snapshot is a
    cache of another system's truth, and a full sweep DELETES the rows that vanished at the
    ERP — the only mechanism by which a deletion ever reaches the CRM, since `pack-erp-core`
    entities are `auditable` and not `soft_deletable` and the ERP emits no tombstones. A
    composite FK from the append-only ledger into this table would break the sweep the
    moment a depot closed and was removed upstream: `ON DELETE RESTRICT` pins the snapshot
    row for ever and the refresh fails, `CASCADE` would delete custody history, `SET NULL`
    would violate `sample_tx_warehouse_fields`. The ledger must not depend referentially on
    a table another system can retract.

    So the rule is `requireActiveWarehouse`, called by the receipt and the return, and it is
    a check **at the moment of the write** rather than an invariant over history: a movement
    keeps the depot it was posted against even after that depot closes, because the movement
    happened. Same reasoning 0017 applies to a lot.

    **Three refusals, not one**, because a client does three different things with them. An
    unknown id is the caller's mistake (422, pick again from the list). A known but inactive
    depot is a conflict (409) — a well-formed request the depot's own state refuses, the
    same reading `lot_expired` and `insufficient_stock` get — and the sentence names the
    status, so a status the ERP adds later reads as "not active" rather than crashing or
    being admitted by a `NOT IN ('inactive','closed')` test nobody updated. And a list that
    has NEVER SYNCED is an integration state (503): answering 422 there would tell a rep
    their warehouse id is wrong when the truth is that the CRM has not fetched the list yet,
    and they would go looking for a typo that is not there. It **fails closed** deliberately
    — the tempting alternative, accepting any id while the list is empty, is validation that
    stops validating exactly when the integration is unhealthy.

    **The depot became a choice, and nothing is pre-selected without grounds.** The form
    offers the open depots, pre-selects the lot's own origin where it has one (so the common
    case is still one tap and says why that option is the default), and pre-selects nothing
    where it does not — a default depot would be a guess with a lorry attached. The picked
    id is checked against the cached list before the row is queued and again by the server
    against the live snapshot: the first catches an option that did not come from the list,
    the second catches a depot that closed while the return sat in the queue, which the
    device cannot know about and must not pretend to. A device with no list at all — a cache
    older than the feature, or one that has never been online since — behaves exactly as it
    did before: origin shown, not offered. Worse than the list gives, never worse than
    before.

    **0051's register caught the new table within the minute.** The retention guard treats
    SILENCE as a refusal — a tenant-scoped table with no disposition makes a stopped
    tenant's erasure plan unactionable and names it — so five of its assertions went red the
    moment the migration created the snapshot. That is the guard working: a new tenant-scoped
    table is a new retention question. `erase`, with 0051's own reasoning for the other
    three snapshots: a copy of ERP master data we were only ever a cache for, with no source
    left to be a cache of once the tenant is gone. The ledger that CITES a depot is governed
    by its own row.

    **Verified against a real ERP, not a fixture.** `verify-live-erp.sh` now seeds three
    warehouses through the ERP's own HTTP API and syncs them into the CRM with the shipped
    `SnapshotRefresher` before any rep can record a receipt — which is also production's
    ordering, and §11 proves the scheduler is what maintains it. Then, at the live server: a
    receipt from a depot the ERP does not have is refused 422 at the point of entry, one the
    ERP says is closed is refused 409, neither leaves a movement or an outbox row behind,
    and `snapshot_full` through the scheduler binary fills `crm.warehouse_snapshot` with all
    three depots, two of them active.

    **And the case that was impossible, in a real browser.** `pnpm client:verify` adds a
    third Chromium profile: the rep who received her stock from a colleague, with no receipt
    of her own, opens the return form, is offered the two open depots and not the closed
    one, is shown nothing pre-selected, is refused at the keyboard when she saves without
    picking — with the quantity she typed still in the box — and then sends material back to
    a depot that never shipped it anywhere. Two returns in the ledger, two `StockMovement`
    rows for the ERP, and a closing assertion that every depot named by any movement in the
    run is one the ERP's own list has. **221 browser checks, 0 failures** (201 before).

    **Still open.** The list is as fresh as the snapshot: a depot opened at the ERP five
    minutes ago is not yet addressable and one closed five minutes ago is still offered —
    `crm.snapshot_freshness` carries the age and nothing shows it on this screen yet. Nobody
    can pick a depot for a RECEIPT from a screen, because the receipt has no screen at all
    (item 30's note about a warehouse-initiated issue with rep acknowledgement is still the
    stronger model and still unbuilt). And the picker is the first 500 open depots with no
    search box, exactly as the peer picker is: the route's `?q=` has no screen.

32. **A policy change is a record — the half of 0023 that was never built.**
    0023's header names the debt it was written to clear, and names it exactly:
    `crm.disposal_policy` was "settable only by someone with a psql prompt — which in
    practice means settable by anyone with the application password, WITH NO RECORD OF WHO
    CHANGED WHAT". It built the role model and answered the first clause.
    `PUT /v1/admin/samples/disposal-policy` has required the `compliance` grant since, and a
    district manager with a full team is refused. The second clause was never touched. The
    write was still

        UPDATE crm.disposal_policy SET grace_days = 7, updated_at = now()

    which leaves a timestamp and nothing else: not who, not what it was before, not why.

    **And the shape of it made the absence invisible.** `updated_at` moves, so the row looks
    maintained — a policy loosened last Tuesday by somebody who has since lost the role read
    exactly like one that had stood untouched for a year. These are the SOP parameters every
    rep in the tenant is measured against, and the question an inspector asks about an SOP
    parameter is never "what is it now".

    **THE RULE WAS ALREADY IN THE SCHEMA, one table over.** 0018 refuses a direct write to
    `crm.sample_holding` because "the balance is a projection of the ledger. Allowing a bare
    UPDATE would reopen exactly the gap this file closes — a number that disagrees with the
    movements behind it and no way to tell which is wrong." A policy knob is a balance and a
    policy change is a movement, so 0059 applies the same arrangement: an append-only
    `crm.disposal_policy_change`, an INSERT on it as the ONLY way to change the policy, and
    `pg_trigger_depth() > 1` — 0018's own test — refusing anything else.

    **The `from` values are the database's, never the caller's.** A log where the previous
    value is whatever the writer claimed is not evidence of anything: a client could record
    "30 → 7" over a row that was already 7, or "7 → 7" to make a real loosening read as a
    no-op. The trigger reads the live row `FOR UPDATE` and overwrites whatever arrived, so
    the caller supplies only what the policy should BECOME, and the reason.

    **A reason is required, not required-when-it-tightens.** Conditional evidence is the kind
    that is missing in the one case somebody wanted it missing — and the direction a change
    "tightens" in is not even obvious: a shorter grace period is stricter on reps and better
    for compliance, while turning promo auto-write-off ON is the one setting that lets a
    scheduled job take material off a balance with no person involved, which is what 0020's
    entire header argues against for drug samples.

    **Not four-eyed, and that is operational rather than principled.** 0023 accepted that a
    tenant needs two administrators to stay administrable, because a role grant is rare. An
    SOP parameter is rarer still, and requiring a second compliance officer for every change
    would mean a tenant with one officer cannot set its own grace period — the only
    workaround being the psql prompt this whole lineage exists to get away from. Attribution
    plus an append-only history is the level that fits; four eyes is a rule to add over a log
    that now exists, rather than a reason not to build the log.

    **Two things the guard deliberately still allows**, both argued at length in 0059. A bare
    INSERT of the DEFAULT row, because it is created lazily on first read (0020: "a policy
    row for a tenant that has no samples is noise") — but an INSERT that NAMES a value is
    refused, since a tenant whose policy was created at seven days by a psql prompt would be
    a policy nobody set, the same defect in a new costume. And DELETE, because
    `crm.data_disposition` says `erase` for this table and `executeTenantErasure` removes it
    with a plain statement at trigger depth 1: a guard that refused would break a tenant
    erasure, which is far worse than what it would prevent, and the deletion happens under a
    signed tombstone attesting the row count anyway.

    **THE FIRST ADMINISTRATIVE SCREEN IN THE APP**, and the first consumer of a route built
    for exactly this. `GET /v1/me/roles` has carried the comment "so a client can decide
    which admin screens to show" since 0023 and had nobody reading it. Now the device reads
    it, shows the policy and its provenance to every rep — the rule they are measured against
    is not a secret from them — and shows the form to the holders of the grant. Nothing is
    pre-selected that was not already in force, the form cannot be submitted without a
    reason, and the change is NOT queued: everything the outbox holds is a record of
    something that happened in the field and must survive a dead battery, while this is a
    decision about a tenant-wide rule taken at a desk. A queued one would take effect
    whenever a phone next found signal and would overwrite a colleague's in the meantime.

    **One defect introduced and caught in the same session, worth recording because the fix
    was the cause.** The form opens on the LIVE values rather than the cached ones, since an
    officer deciding from a screen showing thirty days while a colleague moved it to seven an
    hour ago is reasoning about a rule that is not in force. The first version opened the form
    and refreshed behind it — and a refresh re-renders, so an officer who started typing in
    the beat before it landed had their input discarded: precisely the defect `formDraft`
    exists to prevent, reintroduced by the thing meant to make the form accurate. The read is
    now strictly before the form exists, which costs a beat where the button has been pressed
    and nothing has appeared, and the button is only enabled with a network.

    **One stale comment fixed, which was worse than a missing one.** `GET
    /v1/samples/disposal-policy` said "No write route, deliberately… Until there is a role
    model, this is set by an administrator in SQL." True when written, false from the day
    0023 landed, and left describing the opposite of the code for nine migrations.

    **Verified live.** Thirteen contract assertions against a real Postgres, and the three
    that cannot be faked are all the database refusing something: a direct UPDATE, an upsert
    smuggling the change into its `DO UPDATE` clause, and an edit of the history. One of them
    caught a defect in its own first draft — a `FOR EACH ROW` trigger cannot refuse an UPDATE
    that matches nothing, so the test passed against a tenant with no policy row while
    proving the opposite. In the browser: the compliance officer is shown the rule, shown
    that nobody has changed it, refused at the keyboard when she saves without a reason (with
    her typed value still in the box), and her change lands as one row carrying `30 → 7`, her
    name, and her sentence — while the same `UPDATE` the write used to be is refused by the
    database with the harness's own superuser connection, because a trigger is not a
    permission. The rep with no grant sees the same rule and the same author, is offered no
    form, and is refused 403 when the screen is bypassed. **248 browser checks, 0 failures**
    (221 before).

    **Still open — the four-eyes half answered by item 35.** The promo auto-write-off switch is
    the one setting here that lets a job
    remove material from a balance, and it is guarded by nothing beyond the role and the log —
    four eyes is the obvious candidate and is not built. The history is capped at five on the
    device with no way to page further. And `crm.notification_endpoint` (0021) is the OTHER
    table 0023's header named: its writes are still an UPDATE with no record of who changed
    where a tenant's signals are pushed, which is the same defect in a more sensitive place.

33. **Who opened this route out of the tenant — 0023's header, closed.**
    That migration named two tables as the debt it existed to clear: `crm.disposal_policy`
    and `crm.notification_endpoint`, both "settable only by someone with a psql prompt —
    which in practice means settable by anyone with the application password, WITH NO RECORD
    OF WHO CHANGED WHAT". Item 32 answered the policy. This is the endpoint, and it is the
    more consequential of the two.

    **Because an endpoint is not a parameter, it is an egress.** 0021 is explicit about what
    travels through one — a notification "carries a rep's name, an account id and sometimes a
    lot number", which is why its url CHECK admits `https://` and loopback and nothing else.
    Adding a row to this table opens a route out of the tenant for exactly that, and the row
    recorded when it was created and nothing about by whom or why. Disabling one is the
    mirror image: the signals stop, the nightly sweep goes on raising obligations, and nobody
    is told — the `enabled`-but-silent state 0034's probe exists to expose, arrived at by an
    UPDATE nobody can attribute.

    **TWO MECHANISMS, BECAUSE THERE ARE TWO KINDS OF FACT HERE.** Using one for both would
    have been the mistake, and the shape fell out of a rule that was already there:

    * What an endpoint IS — channel, url, secret_env — has been FROZEN for the life of the
      row since 0049, because a delivery record names the destination it went to and a
      repointed url makes every earlier record wrong. A frozen fact is row data rather than
      an event, so the creation's author and reason join it as columns and 0049's own frozen
      list is extended to cover them. The creation record is then as immutable as the
      destination it describes, by the mechanism that already guards it.
    * How an endpoint is TUNED — min_severity, kinds, enabled, description — changes over
      time, so it gets a log, and `crm.notification_endpoint_change` is what those four
      columns are a projection of. Same arrangement as item 32's policy and as 0018's
      holding-over-ledger, including `pg_trigger_depth() > 1` as the test for "we were
      reached from the log's trigger rather than from a client statement".

    **One frozen list, one trigger, two sentences.** Extending the frozen set exposed a flaw
    in reusing it: 0049's refusal explains a destination — "endpoint X has delivery records
    naming url = …, so it cannot become … — every notification already pushed would start
    claiming it went somewhere it did not" — and measured against a `created_by` rewrite that
    sentence sends an operator hunting through delivery records for a problem that is not
    there. The columns are frozen for related but distinct reasons: one so the delivery log
    stays true about WHERE, the other so it stays true about WHO AUTHORISED it. So the trigger
    now branches, and the list stays queryable, which is 0049's reason for publishing it as a
    function in the first place. Same class of fix as `visit_final` versus
    `invalid_transition`.

    **The complete state goes into an amendment, not just what moved**, and the reason is a
    NULL. `kinds` NULL means every kind and `description` NULL means none, so in a partial
    record "not specified" and "set to null" are indistinguishable and a COALESCE against the
    live row reads "clear the allow-list" as "leave it alone". The caller therefore merges a
    partial PATCH against a row read `FOR UPDATE` and sends all four `*_to` values; the
    trigger stamps all four `*_from` itself, because a log whose previous value is whatever
    the writer claimed is not evidence of anything. That lock is load-bearing rather than
    decorative: without it two administrators amending at once would each merge a stale copy
    and the second would silently revert a knob it never meant to touch.

    **NO BACKFILL, which is 0047's distinction rather than a concession.** The two new columns
    are nullable and a BEFORE INSERT trigger requires them, because the rule is about the ACT
    of creating an endpoint — "a freeze governs an act, so no existing row can be wrong"
    (0040, quoted by 0049). An endpoint created before this migration is not in violation; it
    is from before the rule, and its NULL author is the honest record of that. A NOT NULL with
    a default would have invented an author, which is worse than admitting there is none.

    **DELETE is still allowed, and that is deliberate.** `crm.data_disposition` says `erase`
    for this table and `executeTenantErasure` removes it with a plain statement at trigger
    depth 1, so a guard that refused would break a tenant erasure — far worse than what it
    would prevent. Nothing else deletes an endpoint: there is no DELETE route, and
    `enabled = false` is how one stops.

    **NO SCREEN, and the line is principled rather than lazy.** Item 32 put the disposal
    policy on the device because it is a rule every rep is measured against and the read is
    open to all of them. An endpoint is the opposite: a list of the third parties a tenant
    talks to, administrator-only, and exactly the shape of information an attacker would want
    first. It belongs in an admin console, which does not exist — so the surface stays the
    API, and `GET …/:id/history` is the read that was missing.

    **The fixture tax, which is the guarantee being real.** Eight suites inserted endpoint
    rows directly and seven wiped them; all of them now attribute the row and retire the log
    first. Two shared helpers in `@crm/db/testing` rather than eight copies —
    `endpointAuthor` and `wipeEndpoints` — because seven copies of a trigger-disable is how
    one of them ends up missing the re-enable. Two tests got *stronger* on the way: the
    kinds-vocabulary check now arrives by the amendment path, which is the only way an
    allow-list changes at all, rather than by an UPDATE nothing uses.

    **A latent defect the churn exposed, unrelated to any of this.**
    `packages/expense/src/store.contract.test.ts` and
    `packages/notify/src/retention.contract.test.ts` seeded their reps with the same three
    uuids in DIFFERENT tenants. `crm.rep_profile.id` is a global primary key, so the two
    suites were claiming the same rows: whichever ran first created them in its tenant, the
    other got `ON CONFLICT DO NOTHING` and no row at all, and its next insert failed a
    foreign key on a rep it believed it had seeded. Which suite won depended on file order,
    so the pair was flaky by construction and had been passing on luck for as long as both
    files existed. The ids are now derived from the expense suite's own tenant, and its
    `ON CONFLICT` is narrowed to `(tenant_id, subject)` so the next primary-key collision
    raises instead of being swallowed.

    **Verified live.** Twenty-eight contract assertions in the endpoints suite, the ones that
    matter being the database refusing something: an endpoint that names nobody, a rewrite of
    the creation record, a direct amendment, a no-op, an edit of the history. Then through the
    API BINARY at a running `operate-server`, because the claim is that the author comes from
    the TOKEN and not the body: an endpoint created with no reason is refused 422, one created
    with a reason names the rep in the token, turning the signals off lands as a record
    carrying `true → false` and the officer's name, and the same INSERT typed at a psql
    prompt with no author is refused by the database — with the harness's own superuser
    connection, because a trigger is not a permission. **133 live-ERP checks, 0 failures**
    (129 before).

    **Still open — answered by item 34.** `crm.notification_policy` (inbox retention), `crm.notification_prune_guard`
    and `crm.expense_account_map` are the same shape of tenant configuration with the same
    gap, and three bespoke logs is the point at which this should become one mechanism rather
    than a fourth copy — a generic `(table, row, before, after, actor, reason)` with the actor
    taken from a transaction-local setting the way `app.current_tenant_id` already is, and a
    trigger that REFUSES a write with no actor set. Recorded here rather than built, because
    the generic version is only worth its indirection once the third instance is real.

34. **A configuration change is a record — and this time a mechanism rather than a third copy.**
    Item 33's closing note set the condition: "three bespoke logs is the point at which this
    should become one mechanism rather than a fourth copy — a generic
    `(table, row, before, after, actor, reason)` with the actor taken from a transaction-local
    setting the way `app.current_tenant_id` already is, and a trigger that REFUSES a write with
    no actor set. Recorded here rather than built, because the generic version is only worth its
    indirection once the third instance is real." The third instance is real and it is two
    tables, not one: `crm.notification_policy` (the inbox retention horizons, the delivery-
    evidence horizon, the prune guard and its override window) and `crm.expense_account_map`
    (which ERP ledger account a category posts to). Both are settable through administrator
    routes and neither recorded who.

    **0061 is that mechanism.** One append-only `crm.config_change`, attached to a table with
    one statement — `SELECT crm.require_config_attribution('crm.some_table')` — shaped after
    `crm.apply_tenant_isolation` (0002) for the same stated reason: a thing attached by hand
    five times is a thing attached five ways. The next tenant-wide setting costs that one line
    instead of the ~200 that items 32 and 33 each cost.

    **OBSERVATION RATHER THAN PROJECTION, and that is the design.** 0059 and 0060 make the
    configuration row a projection: the log is the only write path and a direct `UPDATE` is
    refused outright. 0061 writes the row normally and has an `AFTER` trigger record what
    moved, refusing the write when nothing has said who is making it. The guarantee is the
    same — the trigger is unconditional and raises rather than skipping, so there is no path
    that changes the row without a record — but observation costs one trigger per table instead
    of one apparatus per table, and it needs **no change to any store function's signature**.
    `setNotificationPolicy` has no idea this exists.

    **The price is `jsonb`, and the rule for the next table is worth stating because it cuts
    both ways.** A history a SCREEN renders gets typed columns: the field client draws
    "30 → 7 day(s)" out of 0059's `grace_days_from`/`grace_days_to`, and a jsonb dig would be a
    worse contract for a device to depend on. A history that exists to be AUDITABLE gets this.
    0059 and 0060 are deliberately **not** converted — their shapes are already served over
    HTTP and one of them is on a screen, so converting would change two shipped contracts for
    no gain in guarantee.

    **THE ACTOR TRAVELS IN A SETTING, the way the tenant already does.** `withTenantContext`
    has set `app.current_tenant_id` with `is_local = true` since 0003 and every row-security
    policy in the schema reads it; `app.change_actor` and `app.change_reason` are the same
    mechanism for the same reason — a value belonging to the whole transaction rather than to
    one function call. `withAttribution` in `@crm/db` sets both in ONE statement, so a
    connection cannot sit between them holding an author with no reason, and clears both in a
    `finally`.

    **SCOPED, NOT ONE-SHOT.** The alternative was for the trigger to CONSUME the reason, so a
    second write in the same transaction had to state its own. More precise and worse:
    `PUT /v1/admin/notifications/probe-limits` legitimately writes twice —
    `setProbeCooldownSeconds` and `setProbeBudget` are two functions over one row — and would
    have failed on its second write. The honest unit is the administrative ACTION: one author,
    one sentence, however many rows it touches. That route is now the worked example, and the
    assertion is that one request lands two records under one reason.

    **AN INSERT IS EXEMPT ONLY IF EVERY ATTRIBUTABLE COLUMN HOLDS ITS DECLARED DEFAULT**, and
    this is the part that makes one rule do the work of 0059's hand-written special case. Both
    tables are provisioned lazily — `policyRow` does
    `INSERT (tenant_id) … ON CONFLICT DO NOTHING` on every read, from the scheduler, with no
    human anywhere near it — and a row that exists at the values a migration declared is not a
    decision anybody made. But a row created at values somebody CHOSE is exactly a decision, so
    the exemption is tested against the defaults read from `pg_attrdef` and cast to each
    column's own type, rather than against literals restated in a trigger. 0059 hardcoded
    `(30, false)` and needed a test to catch the day those defaults moved; this reads them. It
    is also what makes `crm.expense_account_map` work with no special case:
    `erp_ledger_account_code` is NOT NULL with no default, so every mapping that exists at all
    was decided by somebody.

    **A subtlety the database taught, recorded because the test was written expecting the
    opposite answer.** A `now()` default IS exempt, and a `gen_random_uuid()` one is not. The
    rule compares the stored value against the declared default evaluated now, and `now()` is
    the TRANSACTION clock — so inside the inserting transaction it re-derives to exactly the
    value the column holds, which is precisely what the exemption asks. `gen_random_uuid()`
    never re-derives, reads as chosen, and demands an author. That is the safe direction and the
    reason the rule is not a correctness hazard: the failure mode is a refusal asking who, never
    a silent exemption. A `clock_timestamp()` default would behave like the uuid.

    **A WRITE THAT MOVES NOTHING IS NOT RECORDED AND NOT REFUSED**, which is where this parts
    from items 32 and 33 on purpose. Those refuse a no-op, and for their routes that is the
    better answer: each is an explicit "set this knob", so a request naming the value already in
    force deserves a 409 saying so. This mechanism also serves routes with ENSURE semantics —
    `PUT /v1/admin/expense-accounts/:category` is an upsert, and refusing "make sure this
    category maps to 6200" because it already does would make an idempotent route
    non-idempotent. So the universal half is kept (an empty change is never recorded, because
    the one log a reader relies on to be short must not fill with rows that say nothing) and the
    opinionated half is left to the route, which is the only layer that knows what its verb
    promised. An unattributed no-op is therefore allowed too, and that is not a hole: there is
    nothing to attribute, because nothing changed. This was not the first design — the no-op was
    refused, and the expense sweeper's fixture, which re-upserts identical mappings, is what
    said so.

    **The refusal is OURS, not the caller's, and the mapping says so.** A missing `reason` in a
    request body is refused by the route's own schema long before the database sees it, so
    reaching `config-change-unattributed` means the code forgot to open a block.
    `UnattributedChangeError` is therefore a 500 with the generic detail — dressing it as a 422
    would send an administrator looking for something to retype, and the trigger's own sentence
    names a schema object, which no 500 body in this API does.

    **DELETE is not covered**, for items 32 and 33's reason: `crm.data_disposition` says `erase`
    for both tables and `executeTenantErasure` removes them at trigger depth 1, so a guard would
    break a tenant erasure. Nothing else deletes either row — the expense map is DEACTIVATED
    rather than deleted (0006, so a submitted claim's snapshot still has something to point at),
    and the policy is one row per tenant that nothing removes.

    **The guard found two writers no reading of the routes had turned up.**
    `setProbeCooldownSeconds` and `setProbeBudget` also write `crm.notification_policy`, and
    they surfaced as a refusal the moment the trigger was attached. That is the mechanism paying
    for itself before it shipped: a bespoke fourth log would have covered the writers somebody
    remembered.

    **A SCREEN, because a route reachable from nothing is the defect this repository has shipped
    five times.** `GET /v1/admin/config-changes` is administrator-only and the device shows it
    under *Configuration history* — generic by necessity, so it reads
    `probe_cooldown_seconds: 120 → 600` rather than a sentence, which is honest for an
    administrator reading their own settings and is exactly what you would not put in front of a
    rep. Both values are looked up THROUGH `changed_columns`, never by walking the documents: a
    client that iterated them would print every column the table happens to have. It is the one
    reference read the client does NOT cache, and not for want of plumbing — a tenant's
    configuration history written to a shared device's IndexedDB would sit there for whoever
    signs in next, which is the hazard the rep-change reset exists to close. The read is also
    the only conditional one in `refreshReference`, taken on the roles that same refresh just
    learned: asking unconditionally would mean every rep's device taking a 403 on every refresh,
    and a read expected to fail trains whoever watches the logs to ignore them. A rep with no
    grant gets no section at all rather than an empty one, because "nobody has ever changed
    anything" is a claim the device has not been told.

    **The fixture tax, and the shape it took.** Eleven suites write configuration; each now
    signs. Where the suite's subject is something else, its own tenant helper is wrapped once
    (`withTenantContext(tx, T, (c) => withFixtureAttribution(c, T, fn))`) rather than thirty
    call sites being edited, because the signature there is a precondition for writing
    configuration rather than the thing under test. Where the subject IS the table —
    `packages/expense/src/accounts.contract.test.ts` — the suite signs with its own named rep
    and asserts on the log. One shared helper, `wipeConfigChanges`, joins `wipeEndpoints` for
    the teardowns: the log names its author ON DELETE RESTRICT, so a suite that deletes its reps
    has to retire the history first, explicitly, where it is named.

    **Verified live.** Twenty-four contract assertions over the mechanism itself, against
    scratch tables built to pose one question each — the production tables cannot pose them,
    because neither has a column with a volatile default, neither lacks a primary key, and
    `crm.notification_policy` has exactly one shape of key, so a suite using only them would be
    asserting each rule against the one case it happens to meet today. The scratch tables carry
    `data_disposition` rows and force row-level security while they exist, because two suites
    derive their claim from the live catalog and relying on `fileParallelism: false` is the
    "it happens to be set" reasoning this repository has been bitten by. Seven more in the
    expense-map suite and four through the API. Then in the browser, driven through the API
    rather than a form because the notification horizons have no form: reading the probe limits
    provisions the policy row and records NOTHING; an `UPDATE` nobody signed is refused by the
    database through the harness's own superuser connection, because a trigger is not a
    permission; one signed request lands two records under one sentence with `before` carrying
    the 120 the row was provisioned at, which no part of the request mentioned; a second
    identical request answers 200 and records nothing; and Grace, holding no grant, gets no
    section and a 403. **97 files / 2,473 tests, 272 browser checks** (248 before), **133
    live-ERP checks**, migration runner green on a fresh database.

    **One assertion sequenced rather than assumed, for the reason item 32 recorded.** A
    `FOR EACH ROW` trigger cannot refuse an `UPDATE` that matches zero rows, and
    `crm.notification_policy` is provisioned lazily — so the browser gate's unsigned-`UPDATE`
    check "passed" on the first run having updated nothing. It now reads the probe limits first,
    which both provisions the row and asserts the exemption, and only then tries the write. The
    same defect, caught the same way, two migrations apart.

    **Still open — the four-eyes note answered by item 35.** The two tables with typed logs are not converted, by design, so there are
    now two arrangements in the schema and the rule for choosing between them lives in 0061's
    header rather than anywhere a reader would look first. `crm.config_change`'s own retention
    disposition is `undecided`, and the question is a real one: the log records which ledger
    account a category posted to, and `crm.expense_claim` is retained for seven years under
    `financial_transactions_7y` with its account snapshot — so a retained claim whose mapping
    history was erased is a posting nobody can explain. The screen is capped at five with no way
    to page further, and there is no filter by table or by column on the device although the
    route takes both. And item 32's open note still stands: the promo auto-write-off switch is
    guarded by nothing beyond the role and its log, and four eyes is not built.

35. **Two people for the dangerous ones — the four-eyes rule items 32 and 34 both left open.**
    Item 32 closed its own note with "the promo auto-write-off switch is the one setting here
    that lets a job remove material from a balance, and it is guarded by nothing beyond the role
    and the log — four eyes is the obvious candidate and is not built". Item 34 closed with the
    same gap on the other table: "an administrator can re-point an expense category to any
    ledger account alone, and the only thing stopping a quiet redirection of a tenant's spend is
    that the log will say who did it."

    **WHAT A LOG CANNOT DO.** 0059, 0060 and 0061 answered "who changed this, and why" for every
    tenant-wide setting in the schema. None of them answered "and was anybody else asked" — and
    for two settings that is the question, because they are **irreversible in effect while being
    perfectly reversible on paper**. Turning the switch off does not bring the material back;
    pointing the category back does not move the postings. The record says who did it and the
    stock is still gone.

    **PER COLUMN AND DIRECTIONAL, which is the whole design and the thing that had to not break
    0059's reasoning.** That migration refused blanket four eyes for a stated operational
    reason: "requiring a second compliance officer to approve every change would mean a tenant
    with one compliance officer cannot set its own grace period at all — with the only
    workaround being the psql prompt this whole lineage exists to get away from." Still true. So
    the rule covers `auto_writeoff_promo` **to true** under `compliance`, and
    `erp_ledger_account_code` **on any change** under `administrator`, and nothing else. Four
    eyes to ARM the unattended job and one signature to disarm it; four eyes to MOVE the money
    and one signature to stop it moving. Deactivating a mapping stays one signature because it
    fails SAFE; creating one stays one signature because a category that posts nowhere cannot
    post wrongly; a cost-centre change stays one signature because the money still lands in the
    right account.

    **THE RULE IS DATA.** `crm.four_eyes_rule` is a table, so "which changes need two people" is
    a query rather than a reading of two triggers — 0049's reason for publishing the frozen
    column list as a function, one step further. It is platform-wide and has no `tenant_id`,
    which matters more here than for `crm.data_disposition` beside it: a tenant that could edit
    its own four-eyes rules would be a tenant with no four-eyes rules. `GET /v1/four-eyes-rules`
    publishes it to every rep, because an administrator who can SEE that re-pointing an account
    needs a colleague asks for one instead of meeting the rule as a refusal.

    **A PROPOSAL IS A RECORD, AND APPROVING IT IS WHAT APPLIES IT.** The write route answers
    **202 with a proposal** rather than 200 with a change — not refused, because a refusal leaves
    the officer with nothing to do but try again, and not applied, because that is the rule. The
    alternative considered and rejected was for approval to mark the row and leave the proposer
    to re-issue the write: it opens a window in which an approved proposal exists and the setting
    has not moved, so the tenant's configuration and its approved intent disagree and nothing
    says which is current. Here the decision IS the act — one transaction, approve and apply —
    and a refusal at the write rolls the approval back with it, because an approval standing over
    a change that was refused is the worst of the three possible outcomes.

    Five rules hold it, all in the database:

    * **`decided_by <> proposed_by`**, written the way this schema has written four eyes since
      0015. A proposer who changes their mind WITHDRAWS; only somebody else REJECTS. Without the
      distinction "rejected" would cover both, and a reader counting refused changes could not
      tell a disagreement from a second thought.
    * **An approval is good for one change.** `applied_at` is stamped by the statement that lets
      the write through, so it cannot be replayed — otherwise one person could re-arm the switch
      every time somebody else turned it off, on an approval given months ago for a different
      occasion.
    * **It must match the row and the values.** An approval to point a category at 6200 does not
      authorise 9999, and one about `congress` does not authorise `hospitality`.
    * **Both actors are re-checked as the write lands**, through `crm.rep_has_role`, not only
      when the approval was given — the gap between the two is exactly where a revocation falls.
      And an approval that could ONLY fail is refused at the approval instead, with the remedy
      ("reject it, and propose the change again"), because succeeding and then failing one
      statement later reads as a bug in the approval rather than as what it is.
    * **The author of record is the approver**, and `proposal_id` on the log row names who asked.
      Before the approver acted, nothing had changed, which is what every other `*_by` column in
      this schema means by the principal whose action changed the state. Both names, both
      reasons, both timestamps, and no column that has to mean two things.

    **WHOEVER CAN APPROVE IS TOLD.** `config_change_awaiting_approval` joins the kind vocabulary
    and goes to every OTHER holder of the grant — the same shape as `call_plan_submitted`, whose
    own comment reads "a rep submitted a call plan; whoever can approve it is told". Without it
    the queue is a screen somebody has to think to visit, which is how a four-eyes rule becomes
    a reason to go back to the psql prompt.

    **A TENANT WITH ONE OFFICER CANNOT ARM THE JOB**, and that is the correct answer rather than
    a limitation — it is the entire point of the rule for that switch. But it is not a silent
    one: the proposal is accepted and waits, `eligible_deciders` reports **0**, and the screen
    says a second holder of the grant has to be appointed. A refusal at proposal time would be
    worse, because the second officer may be appointed tomorrow and a pending request is exactly
    the right thing for them to find.

    **A SCREEN, on two devices.** The officer's own device shows the queue under *Waiting for a
    second signature*: what would change in the database's own column names, who asked, why, and
    either approve/reject or — for the person who asked — withdraw and nothing else, because a
    button that produces a 409 teaches the reader to distrust the screen. One form for the whole
    list with a reason field per row, because `captureFormDraft` finds the first `form[id]` and
    several forms would mean only the first one's typing survived a re-render.

    **Three defects found by running it, each in something that had been asserted rather than
    measured.**

    * **`any_change` fired on a CREATION**, so the first live run refused the INSERT that maps a
      tenant's first expense category — the exact write the migration's header promised would
      stay on a single signature. Worse, that header had claimed the direction vocabulary
      deliberately could not express creation. The missing distinction was not a direction; it
      was whether anything had a previous value, and `crm.require_four_eyes` now takes
      `p_is_creation` and exempts one before it reads the rule table at all.
    * **`crm.notification_subject_open` lost a branch.** 0062 rewrote it to add the proposal
      case, copying 0024's text — which has four branches, where the version the database is
      RUNNING is 0031's and has five. Every notification about a claim the sweeper could not
      hand over would have pruned at the normal horizon while a rep was still owed money.
      `subject-coverage.contract.test.ts` caught it on the first run, which is exactly what it
      is for: it reads branches out of `pg_proc` rather than out of a file. The lesson is about
      `CREATE OR REPLACE` on a function several migrations have touched — the newest definition
      is not in the file that created it.
    * **A `<button>` in a form with no `type` defaults to `submit`.** The approve, reject and
      withdraw buttons sit inside `#approvals-form`, so the first version navigated the page on
      every click and the decision never left the device. The browser gate caught it as a
      timeout waiting for a message that could not arrive.

    **And two corrections to earlier increments, both of which this one made load-bearing.**
    `withAttribution` CLEARED its settings on exit and 0061 argued for it on the grounds that
    "the only thing a restore would buy is nesting, which no caller does" — while that same
    file's interface comment had said "restored rather than cleared" all along. 0062 gave it a
    caller (`withFourEyes` in the test helpers), clearing left the enclosing block's writes
    unattributed, and the failure arrived as a refusal in a test about the expiry sweep. It
    restores now, and the two comments agree. And 0061 put error translation inside
    `withAttribution`, which was right for every refusal it knew about and wrong for these:
    rejecting and withdrawing touch a table that is not under attribution, so their routes open
    no block, and the first version answered **500** to "you cannot reject your own proposal".
    Translation belongs with the statement that can raise, not with a wrapper that happens to
    enclose most of them.

    **A fixture tax paid the long way round.** Ten call sites needed a four-eyed value — the
    expiry sweep wants the switch ON and is not about how it got there — and `withFourEyes` in
    `@crm/db/testing` gives them one line each. It goes the WHOLE way round rather than reaching
    past the rule: two reps are seeded, one proposes through the same store function the route
    uses, the other approves through the same database function, and the write names that
    approval. A fixture that inserted an approved proposal directly would be a fixture asserting
    the mechanism it depends on, and the guard is never disabled anywhere.

    **A latent coupling the rule exposed.** Two tests in
    `packages/expense/src/lifecycle.contract.test.ts` mapped `congress` to different accounts and
    the map survived between them, so whichever ran second was silently RE-POINTING the first
    one's mapping. It had been there before the rule and was invisible; the map is cleared per
    test now and each mapping is its own creation, which is what both tests actually mean.

    **Verified.** 98 files / **2,514 tests** green against a real Postgres, 23 of them over this
    mechanism alone and driven against scratch-free production tables through raw SQL — because
    what is under test is the guard on the TABLE, and a writer that is not one of the domain
    packages is exactly the case 0059's header says the guard exists for. **310 browser checks**
    (272 before) across six Chromium profiles, with the two-person dance driven through the
    screens on two devices. 133 live-ERP checks unchanged — nothing here touches the ERP, and
    the gate re-confirms not one file under `/home/user/CrossEngin` changed. Migration runner
    green on a fresh database: 62 migrations, idempotent second run, an edited applied migration
    refused. The composite-key registry demanded four new live cross-tenant probes; 0051's
    register took the undecided count to 23 of 46 tenant-scoped tables.

    **Still open.**

    * **A proposal made before a second officer exists notifies nobody, and appointing one later
      sends no signal** — **answered by item 36**, which builds the sweep. Measured rather than
      assumed: the browser gate asserts the zero case.
    * **Nothing expires.** A proposal nobody decides sits pending forever, and a tenant that
      asked for something in March will find it waiting in December with its original reason.
      A TTL would need a decision about what expiry MEANS — rejected by the system is not a
      refusal anybody made.
    * **`crm.four_eyes_rule` has no screen**, only `GET /v1/four-eyes-rules`. Adding a row is a
      migration, which is the right level for now, and means the register is only readable by
      whoever thinks to ask the route.
    * **The applier is one branch per table, by hand.** That is deliberate — a generic applier
      built from `changes` would be a route that writes arbitrary columns from a request body —
      but it means a rule added to the register without a branch is an internal error at
      approval time rather than a refusal at migration time. `crm.four_eyes_role` already
      refuses a table whose columns answer to two different grants; nothing yet refuses a table
      the applier has never heard of.
    * **`crm.config_proposal`'s retention disposition is `undecided`**, and it has to be decided
      WITH `crm.config_change`: a retained change whose proposal was erased names an approver
      nobody can find, and a retained proposal whose change was erased is an agreement about
      nothing.
    * **The queue is not paged and not filtered**, and the device shows every pending proposal.
      For two columns across the whole schema that is the right size; it is not a general
      approval inbox.

36. **A proposal nobody was told about — the first of item 35's open notes.**
    That item closed with a limitation its own browser gate had MEASURED rather than guessed:

        ok: and nobody was notified, because at that moment nobody could approve it  (0)

    `config_change_awaiting_approval` goes to whoever holds the governing grant at the moment a
    proposal is made. That is right and it is not sufficient, because the audience MOVES
    afterwards, and the two states a single raise cannot cover are the two that matter: a
    tenant whose only compliance officer asks for something (nobody to tell, and nothing tells
    the second officer when one is appointed next week), and an officer appointed into a tenant
    that already had one (now eligible for everything pending, told about none of it).

    **A SWEEP, NOT A TRIGGER ON THE GRANT**, and item 35 offered both. A trigger on
    `crm.rep_role` would be immediate and is the wrong mechanism twice: it would raise
    notifications from inside a role grant, so an administrator appointing a colleague would own
    the failure of a webhook enqueue; and it would cover only the second case — a proposal made
    with nobody to tell, in a tenant whose roster never changes again, would stay invisible
    forever. `notify_approvals` answers "who should know about this now" from the live roster
    every tick, which is the question.

    **THE ROUTE CALLS THE SAME FUNCTION**, scoped to the proposal it just made. Item 34's
    arrangement had the proposal store RETURN the people who should be told and the route tell
    them, defended at the time because "a route that ignores a list of people is more obviously
    wrong than one that ignores a number". The seam is gone rather than better defended: there
    is one function, both callers call it, and the immediate notice and the scheduled catch-up
    cannot drift into two sentences about one fact. `ProposeResult.deciders` is removed and the
    comment that justified it now says what happened to it.

    **IT CLOSES THE LOOP RATHER THAN ONLY REPORTING IT.** A proposal with no eligible decider is
    blocked on an act its author cannot perform — appointing a second holder of the grant is an
    administrator's job, and a compliance officer cannot do it for themselves. So the
    administrators are told what it NEEDS, with a different sentence and a different dedup key,
    because "approve this" to somebody who may not is worse than silence. Same notification
    kind: 0049 made that vocabulary a closed list so a reader routing it to a webhook knows
    what they will get, and "a configuration change is waiting" is one fact with two audiences
    rather than two facts.

    **IDEMPOTENT, WHICH IS THE ONLY THING THAT MAKES A FIFTEEN-MINUTE JOB SAFE.**
    `crm.notification`'s uniqueness is `(tenant_id, recipient, dedup_key)` and the sweep reuses
    the key the proposal's own notice carries, so an officer told at proposal time is not told
    again every tick forever. The cost is stated rather than hidden: there is NO escalation. A
    proposal that sits for months produces exactly one notice per person, and that is a
    deliberate choice against nagging rather than an oversight.

    **FIFTEEN MINUTES, and the number is an argument about what the job is FOR.** The common case
    is already immediate. What this catches is the audience moving, and the act that moves it is
    a role grant — which happens in a session an administrator is sitting in. So what matters is
    "before they have moved on", not "within the minute". Longer than `expense_post` (5 min)
    because nothing here is owed to anybody; far shorter than daily, because the thing waiting is
    a person. One query returning zero rows on a tenant with nothing pending.

    **Three counters, and two of them are prefixed for the reason the relay's `LOST=` is.**
    `notified` is zero on a healthy tenant and non-zero exactly when the audience moved;
    `BLOCKED=` is the one condition the product cannot fix for itself; `UNREPORTABLE=` is the end
    of the chain — a tenant whose only administrator proposed an administrator-governed change is
    both the person waiting and the only person who could appoint a colleague, so there is
    nobody to tell and never will be. All three are legible at a glance in a line that is
    otherwise all zeroes.

    **Two fixture defects of my own, both found by running it.** The suite's `beforeEach` reset a
    HAND-PICKED list of grants and left one behind, so a test that appointed one officer saw two
    and the number it asserted depended on which test ran before it — the same shape of coupling
    item 35 found in the expense-lifecycle suite, written fresh. It resets every role on every
    rep now, because the roster is what is under test. And the live-ERP gate's new assertion read
    the FIRST log line matching the job name, which is `job_start` — a line that ends before
    `detail` — so it reported a sweep that had notified nobody while the `job_ok` line beside it
    said `notified=1`. Also: backticks inside that gate's unquoted heredoc are command
    substitution, and a comment I wrote there ran `notify_approvals` as a shell command.

    **Verified.** 99 files / **2,526 tests** green against a real Postgres, twelve of them over
    this sweep and every one of them changing the ROSTER under a pending proposal, which is the
    only way to assert a moving audience. The live-ERP gate now asserts what this job DID rather
    than only that it ran — the one job besides the relay and the snapshots for which that is
    true, and the limitation its own header records for the others: the fixture leaves a proposal
    pending with a second officer who was never told, the deployed scheduler binary's tick
    reports `notified=1`, and the notice is a row in that officer's inbox. 310 browser checks and
    133 driver checks unchanged, migration runner green on a fresh database with 63 migrations.

    **Still open.**

    * **No escalation** — **answered by item 37**, which gives a proposal a deadline and makes
      crossing it a state change rather than a cadence. A weekly reminder would have been
      nagging by construction, which is why this stayed open rather than being bolted on.
    * **A blocked proposal still needs somebody to read the log line.** `BLOCKED=` and
      `UNREPORTABLE=` are in the scheduler's output and in no screen and no route; an operator
      watching a tenant sees them, an administrator inside it does not. The screen shows
      `eligible_deciders: 0` per proposal, which is the same fact one proposal at a time — and
      since item 37 it also shows the deadline and counts the late ones, which is the other
      half of this note answered.
    * **Nothing expires**, which item 35 already carried and this does not change.
    * **The sweep is per tenant per tick**, like every other job here, so a deployment with
      thousands of tenants runs thousands of queries that almost always return nothing. That is
      the scheduler's shape rather than this job's, and it is the first job cheap enough that a
      single cross-tenant query would have been a plausible alternative.

37. **A deadline is not a reminder — item 36's escalation note, answered.**
    That item closed by arguing against the obvious fix, and the argument was right:

        NO ESCALATION, as above: one notice per person per proposal, forever. A weekly
        reminder would need a dedup key carrying a period, which is nagging by construction,
        and the honest alternative is an age in the queue read on a screen rather than pushed.

    A proposal somebody made in March is still pending in December, its notice was read and
    forgotten in March, and nothing says the waiting has become a problem. That is not fixed by
    sending the same sentence on a cadence: a reminder whose dedup key carries a week number
    arrives forever, and what it trains a reader to do is ignore the kind.

    **ESCALATION IS A STATE CHANGE, NOT A CADENCE**, and this schema already had the shape. 0020's
    disposal obligation has a `due_by` stamped at discovery and a SECOND kind for crossing it —
    `disposal_obligation_overdue`, at `urgent`, to the rep AND up the hierarchy, exactly once.
    One-for-one here: `decide_by` stamped when the proposal is made,
    `config_change_approval_overdue` at `urgent` when it passes, to the people who can decide it
    AND to the administrators — who are told even when the proposal was perfectly decidable,
    because what has gone wrong is that nobody decided it and that is the layer which can ask
    why. The dedup keys still carry no period: `…:awaiting` once, `…:overdue` once. Two states,
    two notices, per person, ever — and the escalation says so in its own words, *"This is the
    only reminder: nobody will be told again."*

    **STAMPED BY THE DATABASE AND THEN FROZEN**, in both directions. The column default covers
    every code path, and a BEFORE INSERT trigger overwrites whatever a raw INSERT supplied — not
    a four-eyes bypass, but a deadline set to the next century silently disables the escalation,
    which is the same idea in a quieter coat, and it is 0059's rule for a policy change's `from`
    columns applied to a date. `config_proposal_decided_once` then covers `decide_by`, because a
    deadline that can be moved after it was set is not a deadline. **The cost is that there is no
    extension**: an officer legitimately waiting on Finance cannot buy another week, and the exit
    is to reject the proposal with a reason and propose it again — which resets the clock and
    leaves both the refusal and the new request in the record. That is the answer this lineage
    gives everywhere else, and it is better than a mutable deadline whose history is a column
    that used to say something else.

    **SEVEN DAYS, argued rather than defaulted.** What waits is one colleague's decision on
    another colleague's request, so the unit is working days: one day is too short (an officer on
    leave on Tuesday makes everything overdue by Wednesday) and a month is long enough that the
    asker has stopped expecting an answer. A week crosses one weekend and one working week,
    which is the interval after which "I will look at it" has stopped being true.

    **NOT PER RULE**, and this is the one place the shape is deliberately coarser than the rule
    it serves. `crm.four_eyes_rule` could carry a `decide_within` and arming the unattended
    write-off could have a shorter fuse than a ledger re-pointing — but a proposal may span
    columns, so two rules would need a `min()`, a test for the mixed case and a decision about
    what a proposal matching no deadline means. Nothing wants two numbers today, and when
    something does it is a column on that table rather than a redesign of this one; the deadline
    being DATA on the proposal is what makes that cheap.

    **NOTHING EXPIRES**, which 0062 recorded and this does not change. "A TTL needs a decision
    about what expiry MEANS — rejected by the system is not a refusal anybody made" is still the
    objection and still unanswered. What the deadline buys is most of an expiry's value without
    inventing a refusal: it exists, crossing it is loud, and the proposal stays decidable by the
    two people whose job it is.

    **AND THE OTHER HALF OF ITEM 36'S NOTE, which said so.** "The honest alternative is an age in
    the queue read on a screen rather than pushed" — so the queue carries `decide_by` and the
    server's own `overdue` verdict, the device shows the date on every row, sorts the late ones
    first and counts them in the heading. `overdue` is computed in SQL against the server's clock
    rather than by the reader, so a phone with a wrong clock cannot put a red flag on one screen
    and not another.

    **One defect, in the thing I had just finished arguing for.** The escalation branch spread the
    shared notice fields and overrode the severity, the sentence and the dedup key — and not the
    KIND. So an `urgent` escalation went out as `config_change_awaiting_approval`, which is
    precisely the kind an operator routes somewhere quiet, and the counters all said the right
    thing while the notice said the wrong one. Caught because the suite asserts on KINDS rather
    than on counts; a test that had checked `escalated: 1` and stopped would have passed.

    **Verified.** 99 files / **2,537 tests** green against a real Postgres — nineteen over the
    sweep, seven of them crossing the deadline by INJECTING A CLOCK rather than back-dating a
    frozen column, which is how every other sweep in this repository is tested and the only way
    to exercise a deadline without undoing the guarantee that it cannot be moved. **315 browser
    checks** (310 before): the queue carries the date, and back-dating it with the trigger
    explicitly off turns the row OVERDUE with the heading counting the late ones. The live-ERP
    gate now asserts the escalation in the DEPLOYED binary — the fixture leaves the proposal two
    days past its deadline, the tick reports `ESCALATED=1 overdue=1 notified=2`, both kinds are
    rows in the officer's inbox, and the escalation's severity is `urgent` where the first notice
    was a `warning`. Migration runner green on a fresh database with 64 migrations.

    **Still open.**

    * **Nothing expires**, as above, and that is now the only thing a deadline could still buy.
    * **No per-rule window**, as above: one number for both rules, and a column on
      `crm.four_eyes_rule` when something wants two.
    * **No extension.** Rejecting and re-proposing is the exit, which is correct and is also
      three actions where an operator wanted one.
    * **The escalation is in-app and webhook only.** ~~There is still no email or SMS sender in
      this repository~~ — **this was wrong when it was written**, and item 38 below records
      what was actually missing. `SmtpSender` had been a real SMTP client over
      `node:net`/`node:tls` since item 20, exercised against a real server and constructed by
      the scheduler binary. The sentence was written from memory rather than from the code,
      which is the one failure this repository keeps a whole file of lessons about. What was
      true is narrower: email went to a tenant's ENDPOINT, and an endpoint is one frozen
      mailbox for everybody, so an `urgent` notice about a week-old request reached a shared
      inbox rather than the one person who had to act. Item 38 closes that; SMS, push and voice
      are still unbuilt.

38. **A notification is addressed to a person. An email was not.**

    **The correction first, because it is the point.** Item 37's closing note said this
    repository had no email sender. It had one, and had had one since item 20. The lesson is
    not about email: a closing note written from memory is a claim nobody checked, and this one
    survived a whole increment and shipped in two documents. The rule that follows is to read
    the code before writing down what it lacks — which is how the real gap was found.

    The real gap is structural and nothing above SQL could close it. `crm.notification` is
    addressed to a PERSON (`recipient_rep_profile_id`, NOT NULL).
    `crm.notification_delivery` pairs that notification with an ENDPOINT, and endpoints are per
    TENANT — `raiseNotification` fans out to every enabled row. For `channel = 'email'` the
    destination is the endpoint's own `url`, a single `mailto:` fixed by item 20's migration and
    frozen for the life of the row by the destination-immutability rule. So every rep's signals
    went to the same mailbox. Nobody was personally addressed, so nobody was personally
    responsible.

    **And `crm.rep_profile.work_email_hint` had sat in the schema since migration 0003 with no
    consumer in any TypeScript** — while 0003 is explicit about why it must not become one:
    "work_email is carried as a RECONCILIATION HINT ONLY: it changes on marriage, rebrand and
    domain migration, and must never be the join key." That rule is kept rather than broken.
    The hint becomes a SUGGESTION an administrator confirms, and what a notification is sent to
    is a separate, deliberately-set, attributed fact. Mailing a rep's name and a lot number to
    an address nobody confirmed is the "fixture kinder than reality" failure wearing a mail
    header.

    **A third channel, because the policy and the destination are different facts.** An endpoint
    row holds the POLICY — which kinds, which minimum severity, enabled or not — and for
    `email_recipient` the destination comes from whoever the notification names. Its `url` is
    therefore not a destination at all and is pinned to the literal `mailto:*`: a marker that
    reads as "whichever mailbox this is addressed to". The fixed `email` channel stays, and the
    two are two policies rather than an old one and a new one: one answers "tell the team", the
    other "tell the person".

    **Its own table, not a column on `crm.rep_profile`.** A destination for a person's signals
    is exactly the class item 34's attribution mechanism exists for, so it wants an author and a
    sentence — but `crm.rep_profile` is written by the ERP reconciler from the scheduler with no
    human anywhere near it, and `crm.require_config_attribution` would refuse every one of
    those background writes. A column would have to be either unattributed (the gap item 34
    closed, reopened) or attributed at the cost of breaking reconciliation.

    **A withdrawal is an amendment, not a deletion**, and that constrains every table that
    joins item 34's mechanism: `crm.record_config_change` fires `AFTER INSERT OR UPDATE` and
    reads `NEW`, so a DELETE is neither attributed nor recorded. Removing somebody's mailbox by
    DELETE would be the one change to this table that nobody signed and nothing logged — the
    exact hole items 33 and 34 exist to close, reopened at the end that matters, since "stop
    telling this person" is as consequential as "start". So `address` is nullable and clearing
    it is an ordinary amendment with a before-image. Teaching the mechanism about DELETE is a
    change to the mechanism and belongs to its own migration.

    **A recipient with no address produces no delivery, and is counted.** The alternative was a
    `dead` row saying "this rep has no notification address", which is better evidence and worse
    behaviour: it would be re-created and re-killed on every raise, forever, filling the one
    table the delivery-record migration exists to keep honest with rows that describe a
    configuration gap rather than a push. So the raise counts it, and
    `GET /v1/admin/notify-addresses` is the to-do list an administrator acts on — the same shape
    as `unmappedCategoriesWithClaims`, which is Finance's.

    **`to_address` on the delivery**, which is the frozen-destination argument applied to a
    destination that varies per row. A delivery record outlives the notification it describes
    *and* the endpoint, and for this channel the endpoint's url says nothing — so the row
    carries the mailbox it was actually addressed to, copied when the delivery is created, and a
    CHECK pairs it with the channel in both directions. Both history functions return it, or the
    column's entire justification would be unreadable by the only two queries a human uses.

    **One sender class, two channels.** `SmtpSender` already took a `channel` option; all that
    changed is that the delivery's own address wins over the endpoint's url. The conversation,
    the encoding choice, the AUTH ladder and every refusal are identical, so a second class
    would be a copy of 983 lines differing in one field. The scheduler registers two instances
    over one relay config, unconditionally — the alternative is a deployment that mails the ops
    mailbox and silently retries every personally-addressed signal until it dead-letters.
    There is no second prober: an `email_recipient` endpoint has no fixed mailbox to probe, and
    the prober says so in those words rather than reporting that `"*"` is not a mailbox, which
    is true and useless.

    **Verified live.** The live gate boots a real SMTP server in a process of its own, demanding
    AUTH PLAIN, and the DEPLOYED scheduler binary — `NODE_ENV=production`, the relay from
    `SMTP_*` as `docker-compose.yml` spells them — delivers item 37's `urgent` escalation to the
    officer's own mailbox: `RCPT TO` names `grace@live.example.test`, which the endpoint row
    (`mailto:*`) does not contain, the AUTH line proves it read the password the endpoint named
    by variable, and the delivery row records both the marker url and the mailbox. The browser
    gate drives the administrator's screen end to end: the ERP's guess fills a box, pressing Set
    with no reason is refused by the device with the typed address surviving, and the row that
    lands carries her own corrected address and her sentence. 141 live-ERP checks, 329 browser
    checks, 2,581 tests, migration runner green on a fresh database with 65 migrations.

    **Still open.**

    * **No per-rep opt-out, and no per-user quiet hours** — consistent with the rest of the
      notification stack, which has neither (item 30's note), rather than a new gap. An
      administrator withdraws a destination; a rep cannot.
    * **One mailbox per rep.** A second would be a second verdict per signal with nowhere to
      record which bounced, which is item 20's reason for one mailbox per endpoint.
    * **Nothing re-resolves an address.** A delivery already enqueued keeps the mailbox it was
      written with, which is deliberate — the record must stay true — but it means correcting a
      typo does not rescue the notice already queued to the wrong address. It will dead-letter,
      and the to-do list will not show the rep as a gap, because they have an address now.
    * **Still no SMS, push or voice sender**, and still no provider webhook feeding bounces into
      the suppression table that exists for exactly that.
    * **A `dead` delivery on this channel does not say the address was wrong** in any way a
      query can group by: `last_error` carries the relay's sentence as text. A bounce taxonomy
      is the suppression work above, not this.

39. **The orphan check Q1's answer promised, ten migrations after the table built to hold it.**

    Q1 chose "3-degraded" over migrating the ERP to typed columns, and the answer was not "no
    foreign keys". It was "no FKs; ACL-enforced integrity **plus a nightly orphan check**".
    `crm.referential_check_run` has existed since migration 0005 — with a partial index on
    `orphan_count > 0` and a header naming the only two things an orphan can be — and nothing
    wrote a row for sixty-one migrations. The scheduler registered nine jobs and none was this
    one, so the half of Q1 meant to catch what the absent foreign keys cannot was never
    delivered.

    **The objection that kept it unbuilt was right about the obvious design and wrong about the
    useful one.** The open row said: "a snapshot row naming an ERP record that no longer exists
    is the obvious case and is also the expected steady state of a full sweep against a system
    that keeps no per-record tombstone, so an orphan count that is always non-zero teaches
    nobody anything." That kills checking the SNAPSHOTS against the ERP — and the snapshots are
    a mirror of somebody else's master data, which drifts by design and is reconciled by
    `deleteStale`, not by a report. The check that earns its place runs the other way: the CRM's
    **own operational rows** against the CRM's **own mirror**. `crm.visit.erp_account_id` is NOT
    NULL and the ACL validated it against `crm.account_snapshot` when the visit was recorded;
    `crm.sample_lot.erp_item_id` was validated against `crm.product_snapshot`. A CRM row its own
    snapshot cannot resolve is therefore not a steady state — it is an ERP deletion nobody told
    us about, or an ACL bug, which is exactly what 0005's header said and both of which want a
    human.

    **Fail closed, which is what separates this from a liar.** Every row would read as an orphan
    against a mirror that has never synced, and most would against one a week behind. So a
    reference whose mirror is `never_synced`, or stale past the tenant's own
    `block_after_seconds`, is recorded `unverifiable` and counts NOTHING — a database CHECK
    enforces that pairing. "We could not look" must not read like "there is nothing there", the
    distinction `ChannelCoverageReport.unreadable` draws and the one item 28's register draws
    between `undecided` and no row at all. A merely *stale* mirror is still counted, with its age
    recorded: a check that refused past the warn threshold would be unverifiable on most real
    deployments most of the time, which is a check nobody reads.

    **And a register, because the check is only as good as its completeness.** A runner driven by
    a list in TypeScript is a list that goes stale the first time somebody adds a column — which
    is how the table came to be empty for sixty-one migrations in the first place. Item 28 solved
    this shape already, so this is that solution for a different population:
    `crm.erp_reference_register` declares every column of the `crm.erp_record_id` domain,
    `crm.unregistered_erp_references()` derives the gap from `pg_catalog`, and the contract suite
    asserts it empty. 23 columns: 10 checkable references, 7 references with no mirror that carry
    the QUESTION each is waiting on (should the CRM mirror ERP Contacts, or is a contact id
    carried through without the CRM ever resolving it?), 4 mirror keys and 2 of the CRM's own
    deterministic ids. A reference with no mirror is declared with its question rather than
    omitted, so "we cannot check this one" is in the register instead of being the silence that
    looks like completeness.

    **Three kinds, because not every column of that domain is a reference.**
    `account_snapshot.erp_account_id` IS the mirror's key — the thing references are checked
    against. `crm.outbox.target_record_id` is the CRM's own id for a record it is about to create
    at the ERP, so before the write lands there is deliberately nothing there. Calling either an
    "unverifiable reference" would be false, and a register that said so would train whoever
    reads it to ignore the real ones.

    Item 36's lesson applied without being asked: the finding raises
    `referential_orphans_found` to the administrators, `warning` rather than `urgent`, with no
    period in the dedup key — and `notification_subject_open` reads the newest run, so a later
    clean check closes the notice rather than a human having to. `GET
    /v1/admin/integrity/references` is the read side, carrying the unmirrored references and
    their questions beside the findings, because showing only the findings would make the schema
    look fully covered.

    **Verified live.** The deployed scheduler's tenth job ran against the real ERP and reported
    `references=10 clean=10`, writing the first rows that table has ever held — and the assertion
    is deliberately non-vacuous, which cost a correction: the first version asserted `clean` on
    `visit.erp_account_id` on the strength of a comment claiming the gate seeded a visit. It does
    not; it records a sample receipt. The assertion passed with `checked=0`, which is a claim
    about nothing. It now asserts `sample_lot.erp_item_id` with `checked=1` against a
    `crm.product_snapshot` the live ERP filled, plus a non-zero total across the sweep. 23 new
    contract tests, 101 files / 2,610 tests, migration runner green on a fresh database with 66
    migrations.

    **One defect of my own**, and it is the one an offline fake cannot catch: `array_agg` over the
    `crm.erp_record_id` DOMAIN comes back from node-postgres as the literal string
    `{acct-1,acct-2}`, because the driver has no parser registered for a domain's array type. The
    row shape is declared rather than inferred, so TypeScript was happy and `.slice()` threw at
    runtime. A `::text` cast fixes it; running it is what found it.

    **Still open.**

    * **Seven references have no mirror and the questions are not mine to answer.** Three are
      contacts (`visit`, `call_plan_target`, `sample_transaction`), and the third matters most: a
      sample disbursed to a contact the ERP cannot identify is a custody record with a gap in it.
      Two are ids the ERP ASSIGNED to records the CRM created (`expense_claim.erp_expense_id`,
      `erp_journal_entry_id`), which need an ERP read per claim — a different mechanism, and the
      question is whether this check grows an ERP-reading mode or the relay re-verifies on
      settle. Two are projected and unread (`rep_snapshot.position_id`, `department_id`): mirror
      them or stop projecting them.
    * **The check reports and never heals**, which is 0005's own rule and stays deliberate — but
      nothing yet helps an operator act on a finding. The sample gives them an id to look up by
      hand.
    * **A reference with no rows reads `clean`**, and that is a true statement about an empty
      table rather than a claim about the schema. `checked_count` is recorded so a reader can
      tell the two apart; nothing makes them look different at a glance.
    * **The cadence is forced rather than chosen.** Daily, because the only thing that observes
      an ERP deletion is `snapshot_full`, which is daily because the ERP keeps no tombstones. The
      webhook producer Q9 is waiting on would make both of them a fallback rather than the
      signal.

40. **A receipt nobody re-checks, and the work that belongs to the deployment rather than to a
    tenant.**

    0052 writes a cryptographic receipt when a tenant is erased, 0054 versioned the manifest
    format so one stays checkable for as long as it is kept, both tables are append-only, and
    `verifyTombstone` recomputes both hashes and is pure. **Nothing ever called it** except an
    operator typing `crm-erasure receipts <tenant>`. The ERP solved the same shape with a
    scheduled integrity proof; this CRM had every piece of the cheap version and no decision.

    **The decision the open row said was missing, and it is answerable rather than a judgement
    call.** The row put it exactly: "a receipt that no longer recomputes is either a bug in our
    own canonicalisation or evidence that somebody with database access rewrote a deletion
    record, and those want very different responses… a job that cried wolf about its own hashing
    bug would be worse than no job." The two can be told apart decisively, by a **known-answer
    self-test**. Before a single stored receipt is read, the sweep hashes a fixed vector — a
    committed set of attestations with a hard-coded digest, one per entry in `MANIFEST_VERSIONS` —
    and compares. A hashing bug cannot hide from a known-answer test, and no amount of tampering
    with stored rows can make one fail. From there:

    | | verdict | what it means |
    | --- | --- | --- |
    | self-test fails | `self_test_failed` | this build cannot hash. **Nothing is read**, nothing is called tampered |
    | all of a version fail | `unreproducible` | a format change shipped under an existing version number. Our bug |
    | some fail, siblings pass | `tampered` | a row was rewritten after it was written |
    | nothing fails | `verified` | |

    The cohort is what makes the third arm sound — "one of forty failed" is not a shape a
    canonicalisation bug can produce, because a bug does not pick rows. The one genuinely arguable
    boundary is a version with a single receipt, where there is no sibling to compare against:
    that is decided towards `unreproducible`, because accusing somebody of rewriting a record on
    that evidence would be exactly the wolf-crying the row refused. The vector exercises all three
    attestation outcomes and is deliberately unsorted, so a removed sort cannot pass it, and v1
    and v2 have separate expected digests — if they were equal the version field would be
    decoration.

    **And the structural problem the job ran into, which is why this is two things.** A receipt
    belongs to a tenant that has been **erased**, and `activeTenants` is `status = 'active'` —
    deliberately, since 0050's whole point is that a deleted tenant's background work stops. So
    there is no per-tenant job that can ever reach a receipt, and the alternative was putting a
    deleted tenant back into the loop 0050 took it out of. 0067 therefore adds the concept that
    was missing: **platform work**. `crm.platform_job` is `crm.scheduled_job` with the tenant taken
    out, same columns and same semantics, and receipt verification is its first instance. Where
    the per-tenant claim races on a row per tenant, this one races on one row for the whole
    deployment, so the claim-time advance under `FOR UPDATE SKIP LOCKED` is doing more work here
    than there.

    **Nobody is notified, and that is not an oversight.** `crm.notification` is addressed to a rep
    and endpoints are per tenant; a deleted tenant has no reps, and telling every live tenant's
    administrators about another tenant's erasure receipt would be the cross-tenant disclosure the
    erasure exists to prevent. So the channel for a platform finding is the process's own log line,
    with `TAMPERED=` capitalised for a shipper to alert on, plus the row and
    `GET /v1/admin/integrity/receipts` — which carries a receipt id and a tenant id and **nothing
    from inside a receipt**, because the exclusion this package used to have was right about the
    thing that still matters: "the tenant's own API is precisely the surface that must not answer
    questions about its data."

    **The audit caught its own case, twice.** `@crm/erasure` and `@crm/sync` were both EXCLUDED
    from the error-mapping audit on the **grounded** claim "not a dependency of @crm/api", and the
    routes in items 39 and 40 made them both dependencies — so the test failed the same day rather
    than leaving two packages' errors unmapped behind sentences that had gone stale. Five error
    classes now have explicit decisions, and `ErasureRefusedError` needed a `PROBE_ARGS` entry
    because its constructor reads `plan.refusals.length`, which the audit refuses to let anybody
    paper over with a `DELIBERATELY_INTERNAL` line.

    **Verified live.** The deployed scheduler ran its first platform tick against the real ERP:
    `verdict=verified tenants=1 receipts=0`, with the self-test recorded as `ok,ok` in the stored
    run and the answer on the `crm.platform_job` row itself. The vacuousness is stated rather than
    hidden — the gate's tenant has never been erased, so there are no receipts; what is **not**
    vacuous is that a deployed binary really reproduced the committed digests before looking at
    anything, which is the whole thing that lets a rewritten row be told from our own bug. 19 new
    contract tests, 4 new API tests, 2 new scheduler tests, 102 files / 2,637 tests, migration
    runner green on a fresh database with 67 migrations.

    **Still open.**

    * **There is no platform notification channel at all.** A `tampered` finding reaches a log
      line, a row and a route, and nothing else. Giving the CRM one means deciding who the
      deployment's operator *is* in a multi-tenant product, which is a real question and not this
      increment's.
    * **The window is a day**, and what that costs is a day in which evidence of a rewritten
      deletion record sits unreported. The real answer is an append-only guarantee the application
      role cannot defeat, which is what the open row on the registry's authority is about.
    * **The self-test covers the manifest and not the proof.** The proof commits to who did it,
      for whom, under what authority, and there is nothing to pin that against without a stored
      receipt — so a vector for it would have to invent a tenant, which would suggest a coverage
      it does not have.
    * **A CI failure in a test neither increment touched**, which turned out to be a real
      defect in the scheduler and not a flake. `expect(undefined).toContain(string)` meant a
      tick's `notify_dispatch` had errored and the helper collected only successes. It did not
      reproduce (three full runs on a fresh database, eight of the file alone) — and the
      mechanism was there to find: `tickTenant` holds a pool connection for the whole tenant and
      **six job cases opened a second one on top of it**, for nothing, since the held client is
      not inside a transaction between jobs. A hundred test files in parallel against one server
      reach `too many clients`, and a job that dies that way disappears from the line an
      assertion is counting. `execute` now takes the tick's own client; the helper captures
      `job_error` and `tick_error` and asserts one line per tick with the array in the message.
    * **A sweep that cannot read a tenant reports it and carries on**, which is right, but
      `unreadable` rides in the `failures` column rather than having one of its own: there is no
      honest count to pair it with, and a verdict for it would be a fifth value nobody could act
      on differently.

41. **Stopping a tenant stranded its queued work. `abandoned` is not `dead`.**

    0050's mark removes a tenant from `activeTenants`, which is the intent: pushing a deleted
    tenant's rep names and account ids to a third party after the controller ended the
    relationship is the disclosure the deletion exists to stop. But its `pending` rows in
    `crm.outbox` and `crm.notification_delivery` then sat **forever** — never sent, never
    dead-lettered, never pruned, because the delivery prune keys on `delivered` and a row that
    never ran will never reach it. The open row called it "unbounded and nobody decided it", and
    named exactly what was cheap and what was not: "a settlement that says 'abandoned because the
    tenant was deleted' is cheap, and whether these rows should then be destroyed or retained is
    the decision that is not."

    **This does the cheap half and leaves the other where it already lives.** Both tables are
    `undecided` in `crm.data_disposition` with their questions written out (item 28's register),
    and 0068 does not answer them. A settlement is a STATE, not a retention decision.

    **Why a fifth state and not `dead`, which was the first thing I tried.** `dead` already exists
    and carries a `dead_reason`, so `dead_reason = 'tenant-deleted: …'` is the cheapest possible
    change — and it is wrong two files away. `dead` means a destination refused us: it is the
    state `crm.outbox_dead_letter` keeps a history for, the state the dead-letter listing offers
    an operator to **retry**, and the state the alarm counts. Worse, that alarm raises
    `erp_write_failed` **at a rep**. Marking these `dead` would put writes nobody will ever make
    in front of somebody to retry, and notify the reps of a tenant that no longer exists — which
    is the disclosure 0050 stopped, arriving one tick later by a different door.

    **Who does it, and this is where item 40 pays for itself.** The tenant is stopped, so no
    per-tenant job can reach it — the same wall the receipt verification hit, and 0067's header
    said its first platform job "will not be its last". This is the second. Two paths, and the
    first is the mechanism: `watchTenantDeletion` settles **in the same transaction that stops the
    tenant**, so there is never an instant in which a deleted tenant has live pending work. The
    platform sweep is the backstop, for rows of a tenant stopped before this shipped or stopped by
    hand in SQL, and it takes `settle: false` for the dry run an operator wants before letting a
    nightly job make somebody's queue unsendable.

    **Terminal in the database rather than by reachability.** `abandoned` is unreachable from every
    live code path today, and that is an argument, not a guarantee: the relay's `markDead` guards
    on `state <> 'delivered'` and its `releaseForRetry` on `state <> 'dead'`, so either would
    overwrite an abandoned row if ever handed its id — the only thing stopping them is a fact two
    files away about a different table. A trigger makes it a property of the row, which is 0052's
    append-only shape applied to a state.

    **And one thing it deliberately does NOT do**, asserted by a test because an omission that is
    correct looks exactly like an omission that is a bug. `delivery_unsettled` in the prune view
    is an allow-list (`pending`, `in_flight`, `dead`), so an abandoned delivery does **not** hold
    its notification back — the opposite of what the same view does for `dead`. A dead delivery is
    an unresolved disclosure attempt somebody may act on; an abandoned one is resolved,
    definitively, by the tenant ceasing to exist. Holding its notification back would make a
    deleted tenant's inbox unprunable forever, which is this migration's own unboundedness moved
    one table over.

    **Two of my own mistakes, both caught by writing it down.** I wrote
    `crm.stopped_tenants_with_unsent_work()` as `SECURITY DEFINER` so a platform sweep could count
    without a tenant context — which `schema.contract.test.ts` refuses in so many words, and which
    would not have worked anyway: such a function runs as its owner, the owner is `crm_app`, and
    every table it counts is RLS-FORCED, so with no context the policy yields nothing and every
    deployment reports clean. It is now a plain tenant list that the caller enters each context
    from, which is `checkChannelCoverage`'s shape. And the evidence pairing was one constraint
    where it needed two: `(state = 'abandoned') = (at IS NOT NULL AND reason IS NOT NULL)` accepts
    a **reason alone** on a pending row, because both sides are then false — so the row would
    carry an explanation for a settlement that never happened.

    **Verified live.** The deployed scheduler's second platform tick reported
    `stopped=0 tenants=0 outbox=0 deliveries=0` — the line a healthy deployment shows — and the
    gate then asked the database to abandon the queue of the **live** tenant it had spent the whole
    run writing to, and was refused by name. 12 new contract tests, 104 files / 2,653 tests,
    migration runner green on a fresh database with 68 migrations.

    **Still open.**

    * **Whether these rows are destroyed or retained is still undecided**, which is the half the
      open row said was not cheap, and it stays in `crm.data_disposition` with its question. An
      `abandoned` row is now prunable in principle — it is settled — and nothing prunes it.
    * **A re-registered tenant id would find abandoned rows waiting.** 0050 makes `erp_deleted`
      terminal so this cannot happen through the application, and nothing stops a DBA.
    * **The dry run is not reachable over HTTP.** `sweepAbandonStoppedWork(pool, { settle: false })`
      is a function call; an operator wanting to see what tonight will settle needs a route or the
      CLI.

42. **Three reports that said less than they knew.** Three open rows, each one a sentence or a
    privilege that was not quite true, closed together because they are the same kind of defect.

    **(a) The CRM's SQL reach into the ERP, deleted.** Migration 0001 required
    `meta.operate_entity_records` and gave the reason as "the CRM reads ERP master data over SQL
    and grants itself SELECT on that table", then granted `USAGE ON SCHEMA meta` and `SELECT` on
    that table. The CRM does not read ERP master data over SQL and never did: every read goes over
    HTTP through `ErpClient`, which is what Q5 decided ("entity names, not tables"); the only
    occurrences of that table's name in `packages/` are two tests quoting an ERP
    unique-constraint message. An unused grant is not neutral — it is an invitation to the thing
    item 5 forbids — and the ERP's ADR-0314 made the path actively wrong: a tenant serving an
    activated manifest is served from its own schema, so the SQL read returns zero rows for them,
    silently, under a fail-closed rule that reads an empty set as "no products".

    Both grants are **revoked**, not merely deleted from the file. 0001 is a DBA migration and
    those run on every deploy, so removing the GRANT lines would have left the privilege standing
    on every already-migrated database with nothing to take it away. The precondition stays, with
    its subject narrowed from one table to the schema and the reason that survives: ADR-0001
    deploys the two side by side, and a CRM migrated beside the wrong database would come up,
    serve reps and queue writes over HTTP to an ERP whose own data is somewhere else, with nothing
    downstream saying so. `schema.contract.test.ts` now asserts `crm_app` holds **nothing** in
    `meta` — no schema privilege and no object privilege — where it used to assert `["SELECT"]`,
    so "never over SQL" is a property of the privileges rather than a convention.

    **(b) The live gate records which ERP it verified against.** This gate is the strongest
    evidence in the repository and for most of its life recorded nowhere which ERP it was evidence
    *about* — and on 2026-10-06 the checkout was eleven commits behind `origin/main`, so every
    "verified live" claim was made against an ERP two days stale. The claims survived because the
    six ERP-side facts were re-read afterwards, but that was luck confirmed after the fact.

    The open row said the real question was whether a stale checkout should FAIL. Three states,
    three answers. **Dirty** — uncommitted changes — is **refused**: the output would name a
    commit that is not what ran, so the evidence is unreproducible by anybody including us.
    **Behind** its own local `origin/main` is **warned**, not refused, because freshness needs a
    fetch this gate must not require and a CI runner would fail for a reason unrelated to what it
    is testing. **No git at all** is reported as unknown rather than skipped, because a provenance
    line that is absent reads exactly like one that was never added. The first run under this rule
    printed `verifying against CrossEngin 92cfc09e288a … clean checkout` and then warned that it
    is **still eleven commits behind** — which is the row's own observation, now made by the gate
    instead of by somebody reading it afterwards.

    **(c) A probe no longer says a message was refused.** `SmtpSender` and `SmtpProber` drive the
    same `SmtpConversation`, so a no-STARTTLS or no-AUTH-mechanism refusal ended "Refusing to
    send" **in a probe row**, where nothing was ever going to be sent. A probe row *is* the
    sentence an operator reads to decide whether a relay is usable, and one that implies a
    notification was lost sends them looking for it. The conversation now states the fact about
    the relay and stops; each caller appends its own consequence — the sender "Refusing to send.",
    the probe "Nothing was sent — this was a test." A single test asserts both sides, because the
    property is that they differ, and it checks the sink received nothing so the sentence is true
    rather than merely reworded.

    **Verified.** 104 files / 2,654 tests; the migration runner green on a fresh database with
    68 migrations and the corrected 0001; the REVOKE proven on the **upgrade** path, which is the
    path that matters — a database carrying the old grants went `usage=true select=true` →
    `usage=false create=false select=false` on the next run of 0001, with `crm`'s own privileges
    untouched as the control; and the live gate green with its new provenance line.

    The deploy-smoke gate's refusal grep was updated and then found to be **broken by the update**:
    the refusal reaches that log inside the runner's own JSON, where `schema "meta" was not found`
    is written with escaped quotes, so the new pattern could not match and the gate would have
    failed about a refusal that was correct. The old pattern worked only because it contained no
    quote characters. Both patterns are now quote-free and were checked against the log of a real
    refusal. It was found by running the step directly, because the image cannot be built in this
    container at all — `pnpm install` inside the build fails `SELF_SIGNED_CERT_IN_CHAIN` against
    this environment's TLS-intercepting proxy — so that gate is **not** claimed to have run.

    **Still open.**

    * **The ERP checkout is eleven commits behind**, which the gate now says out loud. Making it
      current is a decision about this environment, not a code change.
    * **`origin/main` is only askable when it is already local.** A deployment with no ERP remote
      configured gets "cannot say how fresh it is", which is honest and is not freshness.
    * **The precondition is weaker than it was**, deliberately: it asserts an ERP is in this
      database, not that it is a *compatible* one. The captured-baseline drift check
      (`erp:codegen:check`) is what answers compatibility, and it runs in CI rather than at
      migration time.
    * **`verify-deploy-smoke.sh` has no home that can run it.** It needs a Docker daemon *and* an
      unintercepted package registry, and this environment has neither together; CI does not run
      it either. A gate nothing runs is a gate that rots, and this increment found one broken
      assertion in it by hand.

43. **A push nobody refused is not dead** (migration 0069). One clause of the endpoint/delivery
    open row, and the clause that was actually unbounded: `crm.notification_delivery`'s prune keys
    on `unsettled = (state <> 'delivered')`, so a delivery settled `dead` is never pruned at any
    horizon and holds its notification back with it. For a push a destination really refused that
    is right — it is the evidence of a disclosure that did not happen, and this migration does not
    touch it. But `settleOrphanedDeliveries` wrote `dead` for a push **nobody ever answered**: its
    notification has been deleted, so the payload cannot be rebuilt (0046 copies no `subject`,
    `body` or `payload`), or its endpoint has, so the `secret_env` it names cannot be read (0048
    deliberately does not copy it). No byte was sent. So the one state retention could not reach
    was the one the dispatcher mints on its own schedule.

    **0068 had already written the answer for the other table.** `dead` means a destination refused
    us: it is the state `last_error` and `last_status` account for, the state a dead-delivery
    listing would offer somebody, and the state the alarm counts. An orphan is `abandoned` —
    "settled, definitively, by the thing it was for ceasing to exist" — and 0068 built that state
    on this very table. Three things follow, and the first is what a state earning its keep looks
    like:

    * `crm.notification_prune_candidates.delivery_unsettled` is already an allow-list that omits
      `abandoned`, so the inbox hold released itself with **no edit**.
    * `crm.notification_delivery_prune_candidates.unsettled` becomes the same allow-list, so
      `retain_delivery_days` applies to these rows like any other settled push — at their horizon,
      not immediately, because "abandoned prunes" must not become "abandoned is deleted".
    * The settle moves into SQL (`crm.abandon_orphaned_deliveries`), because `abandoned` is three
      columns bound by two CHECKs and a length floor, and because the predicate that defines an
      orphan was already written in SQL twice — `claimDue`'s two EXISTS terms and the prune view's
      `orphaned`. A third copy in TypeScript was the drift waiting to happen. 0068's
      `abandon_stopped_tenant_work` is the same shape; this also makes the settle reachable from
      `psql` for a tenant whose dispatcher is not running.

    **And NOT a trigger refusing `dead` for an orphan**, which is where this repository's instinct
    points. A row can become an orphan *after* a genuine refusal — claimed, answered 410, endpoint
    deleted by hand in the meantime — and the trigger would then refuse `markDead`, losing the
    destination's own answer and leaving the row to be abandoned next tick as though nobody had
    replied. The guard would protect a rule by destroying the evidence the rule exists for. The
    invariant is carried instead by there being exactly one statement that settles an orphan, in
    the database, beside the constraints that define the state — and by a test that seeds a real
    410 and proves it is left alone.

    **Two things 0068 left that this needed.** Its terminality trigger said "was abandoned because
    the ERP deleted its tenant", which was true of every abandoned row then in existence and is now
    true of some of them; the message stops asserting a cause and **quotes the row's own**, which is
    the column 0068 added for exactly this. And `OutboxState` and the delivery-history row type both
    still enumerated four states — harmless while nothing could write the fifth, a type that lies
    the moment something can.

    **The read side, or the state says less than the row knows.** `abandoned` lands with a null
    `last_error` and a null `last_status` *by design*, and those two columns were the whole of what
    both history functions returned about a push that did not arrive. So `abandoned_at` and
    `abandoned_reason` are returned too — otherwise the admin history reads "abandoned" beside two
    blanks, which is the defect item 42 was about, one table over.

    **Verified.** 104 files / 2,661 tests; the live gate's new §15, after §14 has proved every
    process gone, seeds two pushes in the live tenant whose endpoint it then deletes — one pending,
    one refused `410 Gone` — and proves the settle takes exactly one, that the abandoned row is
    prunable and its notification released, that the refused row and its `last_error`, `last_status`
    and inbox hold are untouched, and that the abandoned row cannot be moved out of the state, in a
    refusal that quotes its own reason.

    **Still open.**

    * **An abandoned row is bounded by `retain_delivery_days`, which defaults to 730 days.** That
      is the policy applying rather than a number anybody chose for this case; a tenant that wants
      its orphans gone sooner has to shorten the horizon for every delivery record it holds.
    * **The backfill names a timestamp it cannot know.** Rows the old code already settled are
      relabelled with `abandoned_at = now()` and a reason that says so, because nothing on the row
      records when it was settled. Expected to be zero rows on any real database.
    * **Nothing reads `dead` deliveries over HTTP**, so `idx_notification_delivery_dead` — a
      partial index since 0021 — is still the index for a listing that does not exist. It is now
      exactly the right index for one: since this migration, `dead` means a destination refused us
      and nothing else.

44. **A probe is about a destination** (migration 0070). The second clause of the same open row,
    and the one that was a trap rather than a leak: `notification_endpoint_probe_endpoint_id_fkey`
    was `ON DELETE CASCADE`, and 0045's hourly probe budget counts rows in that table. So deleting
    an endpoint did not only erase the record that a destination had been tested — it **refunded
    the tenant's spend**, which the open row named in advance as "the same bypass 0045 found in the
    retention ring, by a different route". It also leaves `routes.ts` carrying a reason that had
    **expired**: the comment explaining why there is no DELETE route cites
    `crm.notification_delivery`'s cascade, which 0048 dropped.

    This is 0046 and 0048 a third time, on the third child of one subsystem: copy `endpoint_channel`
    and `endpoint_url` onto the probe at request time, let the guard that makes the copies be the
    tenant check the key used to provide (stronger, because a referential check runs with row
    security disabled and would find another tenant's parent where an invisible row reads as
    absent), and drop the key. 43 composite references remain of the original 46, and the rule is
    unchanged: a reference that *exists* in `crm.*` is composite.

    **The cooldown moved with the copy, and that is a change of rule.** 0034's cooldown keyed on
    `endpoint_id`, so it bounded how often a ROW could be probed — but what it protects is a third
    party's server, and since 0049 froze a live endpoint's url, "disable the old one and create a
    new one" is the only way to move a destination and already produced a fresh row with **no
    cooldown at all**. An administrator who wanted to hammer one url twice in a minute never needed
    a DELETE route; they needed a second endpoint. The cooldown now keys on `(tenant, channel, url)`
    — possible only because the row carries the destination. Two endpoints sharing a url share a
    cooldown, and the refusal says so in those words, because an administrator looking at a row
    that has never been probed would otherwise read it as a bug. Per tenant, deliberately: telling
    one tenant to wait for another's probe would be a disclosure that the other tenant exists.

    **What the schema refused, and was right to.** The obvious answer to "a probe can now outlive
    its endpoint" was 0069's: a settle function moving an unanswerable probe to `complete` with
    `unknown`. 0034's `notification_endpoint_probe_settle_once` refuses it by name — it admits
    `requested → in_flight` and `in_flight → complete` and nothing else, because **an answer comes
    from a claim**, or it is an answer nobody obtained. So the claim takes the orphan with a LEFT
    JOIN, hands the runner a probe with no `secret_env` and `endpoint_present = false`, and the
    runner answers it `unknown` beside the two cases already there ("no prober for this channel",
    "claimed too many times and never answered"). No new SQL, a rule kept, and one fewer function:
    the trigger caught a design that would have put a verdict on a row no process ever ran.

    **And the history is readable over HTTP after the deletion**, which it was not:
    `GET /v1/admin/notification-endpoints/:id/tests` 404'd on a missing parent, so the probe rows
    became unreachable the moment they became the only copy — built and unreachable, the trap this
    repository has fallen into five times. It now answers an empty list for an id with no probes,
    which is also the honest answer for an id that never existed (the delivery-history route's
    existence-oracle rule, arriving here for the same reason).

    **Verified.** 104 files / 2,666 tests, including the inverted assertions — the suite used to
    *require* that probes went with the endpoint — and the live gate's §15, which requests a probe
    through the real guard, is refused on a twin endpoint pointing at the same url (naming the url
    and "per DESTINATION"), then deletes both endpoints and asserts in one statement that the probe
    survived and the budget's `used` is **unchanged**.

    **Two fixtures were the only things that noticed the key was gone**, which is worth recording
    because it is what a dropped cascade costs: `wipeEndpoints` relied on it to hand a borrowed
    tenant back empty, so the next test read `used = 78` against a ceiling of three; and the
    fixture that backdates probes (standing the guard down, because 0034 overwrites `requested_at`
    on purpose) now has to supply the destination the guard would have copied.

    **Still open.**

    * **The last clause of that row stands: nothing bounds `crm.notification_endpoint`.** There is
      still no DELETE route and no cap. What changed is that the obstacle is now *nameable*:
      nothing cascades away any more, and the only reference left is `crm.notification_endpoint_change`
      (0060's amendment log) at `ON DELETE RESTRICT` — the audit-child convention. A retire path has
      to answer that log, not a cascade.
    * **A retired endpoint's last twenty probes are kept forever.** 0034's ring trims on insert, per
      endpoint, so an endpoint nothing probes again is never trimmed. Bounded (twenty rows) and
      deliberate, since they are the record of the destination's last tests.
    * **`uq_notification_endpoint_probe_outstanding` is still per endpoint**, not per destination. It
      is about a row's own claim rather than about traffic, and the destination cooldown subsumes it
      — a just-requested probe on a sibling endpoint is now that destination's `previous`.

45. **A bound, not a horizon** (migration 0071). The last clause of the endpoint row —
    "`crm.notification_endpoint` with no horizon and no cap while every replacement adds a row" —
    and the one where the obvious answer is the wrong one.

    **The horizon is deliberately refused**, and the refusal is the decision. Every earlier
    decision in this subsystem says the same thing: 0048 dropped a cascade so a delivery record
    outlives its endpoint, 0049 froze a live endpoint's destination so its history cannot be
    re-attributed, 0060 made the amendment log the source of truth and refused a direct UPDATE,
    and item 44 (0070) did 0048's move a third time. A horizon would delete the one row that
    explains what a surviving delivery's copied url meant — and it would do it on a schedule,
    **unattributed**: `crm.record_config_change` fires AFTER INSERT OR UPDATE and not on DELETE,
    which is exactly why item 35 (0062) made a withdrawal a nullable-column amendment rather than
    a deletion. A sweep that quietly removed configuration would be the one write in this schema
    nobody signed.

    **So the bound is a cap, and it fits the complaint better.** Unbounded growth here comes from
    REPLACEMENT, which is an act somebody performs; a horizon answers it with a deletion nobody
    performs. A cap refuses the act, at the moment it happens, to the person performing it —
    `crm.notification_policy.max_endpoints`, default 50, hard ceiling 500 (above that the fan-out
    per signal is the problem rather than the table, since `raiseNotification` writes one delivery
    row per matching endpoint). Per tenant and raisable, like 0045's probe budget and 0034's
    cooldown, because a number this migration cannot know is right for everybody is a number the
    tenant has to be able to move.

    **The refusal names both ways out**, which is what makes a cap a bound rather than a cliff:
    re-enable a disabled endpoint that already points where you want (one destination, one row,
    one history), or raise the cap, which is a configuration change with an author and a reason
    like any other. A 409 and not a 429 — a probe budget is rate limiting and frees on its own,
    where a quota on configuration frees only when somebody acts, so an answer that invites a
    retry would be the wrong answer.

    **Counted with 0045's advisory lock, for 0045's verified reason.** Two administrators creating
    an endpoint in the same moment each read `used = max - 1`, both pass, both commit, and the
    ceiling holds at `max + 1` once per concurrent request. The lock is taken before the count and
    is xact-scoped, because the row being inserted becomes visible to the next counter only at
    COMMIT. A test interleaves two real transactions rather than reasoning about it.

    **BEFORE INSERT only, deliberately.** Lowering the cap below what a tenant holds is permitted:
    the cap governs the act of adding a destination, not the state of a table somebody may be in
    the middle of tidying. A guard on UPDATE would freeze the configuration of exactly the tenant
    trying to comply, since every amendment is an UPDATE of the endpoint row.

    **Verified.** 105 files / 2,681 tests — a new suite whose last two tests assert the *absence*
    of a horizon (no job, no function, no route that deletes an endpoint, and 0060's log still
    refusing a hand-written DELETE), because an absence that is a decision looks exactly like an
    oversight. The default is proven by reaching it: fifty endpoints, no policy row, and the
    fifty-first refused naming "50 of 50", which also pins `DEFAULT_ENDPOINT_CAP` against the
    column's own DEFAULT. The live gate sets the cap to what the running deployment's tenant
    already holds (2 of 2), is refused one more destination by name with both ways out in the
    sentence, then raises it by one and the same statement is accepted (3 of 3).

    **Still open.**

    * **The cap counts rows, so two endpoints pointing at one url cost two slots.** That is
      correct — they are two configurations with two filters — but it means the bound is on
      configurations rather than on third parties, and a tenant reading "50 of 50" may hold far
      fewer destinations than that.
    * **Nothing warns before the wall.** `GET /v1/admin/notifications/endpoint-cap` returns both
      numbers, and no notification is raised at, say, 90% — so the first thing a tenant learns is
      a 409 in the middle of an administrator's afternoon.
    * **The cap is not enforced on a tenant's behalf anywhere else.** A `psql` prompt can raise it
      to 500 without the configuration log, like every other number in this schema, which is what
      `crm.config_change` exists to make visible rather than impossible.

46. **The database says it too** (migration 0072). Two things 0049 left in TypeScript and one
    index nothing referenced — the row that recorded them and deferred both, on the grounds that
    the allow-list spelling "matters only for comparing endpoints, which nothing does yet".

    **That premise expired one migration ago.** Item 45's cap tells an administrator who hits it to
    "re-enable a disabled endpoint that already points where you want", which is an instruction to
    *compare* endpoints — and an allow-list whose stored spelling depends on the order somebody
    typed it in makes exactly that comparison harder. So `crm.normalise_notification_kinds` is now
    the database's copy of what `normaliseKinds` always did, applied by a trigger on insert and
    update, with a **validated CHECK** behind it so a denormal row cannot exist (and so the scan
    proves none does — 0039's asymmetry).

    **The amendment log had to normalise too, and that is the interesting half.**
    `crm.notification_endpoint` is a projection of `crm.notification_endpoint_change` (0060): the
    apply trigger reads the live row into the `_from` columns, compares, refuses an amendment that
    changes nothing, and then applies it. With the endpoint normalised and the log not,
    re-submitting the same three kinds in a different order would have passed that comparison,
    written a log row claiming a change, and then normalised to exactly what was already there — a
    history asserting an amendment that never happened. The log normalises `kinds_to` before the
    comparison, so a reordering is refused as the no-op it is.

    **And `crm.notification`'s `UNIQUE (tenant_id, id)` is dropped.** Nothing has referenced it
    since 0046 detached the delivery table, which was verified from `pg_constraint` rather than by
    reading migrations: exactly one of the fourteen `(tenant_id, id)` unique constraints in `crm`
    had no foreign key pointing at it. `composite-fk.contract.test.ts` used to carry it as a
    declared exception with an argument for keeping it — "what any future composite reference into
    the inbox would need" — and the argument that settles it is the **direction of travel**: 0046,
    0048 and 0070 each detached a child so its record could outlive its parent, so a new composite
    reference *into* the inbox would be against the grain of three migrations. Weighed against
    that, a second index maintained on every inbox write, with an expiry sweep writing thousands in
    one transaction, is a real cost paid for a hypothetical. The exception list stays, now empty,
    which is the stronger assertion.

    **Two defects, each found by a guard rather than by reading.**

    * The first normaliser turned `ARRAY[]::text[]` into **NULL**, because `array_agg` over an
      empty set returns NULL — promoting "receives nothing", the thing
      `notification_endpoint_kinds_not_empty` exists to refuse, into **every kind**. 0049's own
      suite caught it in the test named "leaves emptiness to the constraint that was already
      asking". The migration's own header had claimed, two paragraphs earlier, that this must not
      happen in either direction.
    * The backfill could not run on any database that had endpoint rows: 0060's guard refuses a
      direct UPDATE of `kinds` by name. On an empty database it touches nothing and every test
      passes, so this was invisible until a throwaway database was migrated to 0071, given one
      denormal endpoint, and handed the file. The guard is now stood down for that one statement
      and put back, with the reason written where it happens: normalising storage is not an
      amendment — nothing about any endpoint's meaning changes — so there is no author to name,
      and writing a change row would be the false history the paragraph above prevents.

    **Verified.** 105 files / 2,683 tests, on a database built from these files; the migration
    runner green on a fresh database with 72 migrations; the **upgrade** path run by hand, which is
    the one that mattered — a database at 0071 carrying
    `{erp_write_failed,call_plan_approved,erp_write_failed}` came out
    `{call_plan_approved,erp_write_failed}` with the CHECK validated, the orphaned unique key gone,
    and 0060's guard live again; 329 browser checks; and the live gate green at 207 ok lines.

    **Still open.**

    * **`normaliseKinds` stays in TypeScript**, and now duplicates the database. It is kept for the
      two things the SQL cannot do: name every unknown kind at once (where the CHECK can only say
      the array failed) and refuse an empty list before a round trip. The duplication is the price
      of a readable 422.
    * **Nothing compares endpoints yet, still.** The cap's refusal tells an administrator to go
      looking for a reusable destination by hand; a route that answered "which disabled endpoints
      point where you want" is the thing normalisation makes possible and nobody has asked for.

47. **A tenant is what the data says** (migration 0073). The registry row ADR-0001 carried with a
    measurement attached: 0053 stopped a stopped tenant's row being *removed*, which closed the
    bypass but did not make "data with no registry row" impossible — and such a tenant is served
    by the API while being watched by **nothing**: no relay, no expiry sweep, no deletion watch,
    because every per-tenant job walks the registry.

    **The principle is 0051's and the obstacle was real.** A completeness claim derived from a list
    is a claim about the list, so the tenant set has to come from the rows — and that question is
    one the application cannot ask. These tables are owned by `crm_app` with RLS enabled and
    FORCED, so the owner is confined too: `SELECT count(DISTINCT tenant_id) FROM crm.rep_profile`
    with no context answers 0 where an admin answers 2. `SECURITY DEFINER` is refused in `crm` by
    contract and would be owned by `crm_app` anyway. The row named the two remaining routes: a
    foreign key from every tenant-scoped table to the registry, or a reconciliation run with admin
    credentials from `scripts/`. This builds the second.

    **The migration's contribution is a refusal.** `crm.tenants_with_data()` unions
    `SELECT DISTINCT tenant_id` across every table in `crm.data_disposition` in one statement (one
    snapshot, `planTenantErasure`'s rule) — and **refuses a caller row-level security confines, by
    name**, naming the credentials the question needs. That is 0066's `unverifiable` and 0067's
    `self_test_failed` in a third place: "I could not look" must never read like "there is nothing
    there". `crm.unregistered_tenants()` is the defect as a query, and
    `crm.registered_tenants_without_data()` is the other direction, which is not a defect and is
    printed anyway.

    **`scripts/verify-tenant-registry.sh` is the privileged caller**, and it reports rather than
    fixes: provisioning a tenant means deciding a display name and a status, and 0050 makes
    `erp_deleted` terminal, so a reconciliation that inserted a registry row would be inventing the
    one fact the row exists to carry. **It carries its own control** — it plants an unregistered
    tenant inside a transaction it rolls back and confirms the check sees it — so a clean verdict
    cannot be a query that found nothing. No CI job gates on it: a test database legitimately holds
    31 unregistered tenants, because every suite invents a tenant id and writes rows under it.

    **Two corrections it needed, both found by a test rather than by reading.**

    * **The register contains the registry.** `crm.tenant` is in `crm.data_disposition` like any
      other tenant-scoped table, so the first version counted a registry row as data — which makes
      the whole check **circular**: every registered tenant then has data by virtue of being
      registered, and `registered_tenants_without_data()` could never return a row on any
      database. The one table the derivation excludes is the list being checked against, and a test
      asserts both halves of that.
    * **A `${var:?word}` message cannot contain an apostrophe.** The word is expanded, so the quote
      in "one deployment's database" started a quoted string and bash failed to parse the whole
      script, reporting an unexpected EOF at its last line.

    **Verified.** 105 files / 2,689 tests, including a suite that exercises both roles against the
    same question — `crm_app` gets `tenant-enumeration-confined` with code 42501 and the admin gets
    an answer; the migration runner green on a fresh database with 73 migrations; 329 browser
    checks; and the live gate green at 209 ok lines, where the new block runs the script against the
    deployment it just built (clean, with its control proving it could say otherwise) and then
    asserts the refusal on the identity the product actually runs as.

    **Still open.**

    * **Detection, not prevention.** A foreign key from every tenant-scoped table to `crm.tenant`
      is what would make an unregistered tenant impossible, and it is a change to forty-odd tables
      plus every fixture in the suite, each of which currently invents a tenant id and writes under
      it without provisioning anything. It is the right end state and remains unbuilt.
    * **Nothing runs the script on a schedule.** It is a deploy-time or on-call tool; a cron that
      ran it would need the admin credential in a process that currently never holds one, which is
      a deliberate property of the deployment rather than an oversight.
    * **The count it reports is "tables with rows", not rows.** Enough to tell one stray write from
      a fully-populated tenant, and not enough to decide what to do about either.

48. **Three carried lessons, resolved** — two become guards and one closes on its own evidence.
    None of them was a defect; all three were rows that had been carried because the thing they
    recorded could not be enforced where it mattered. That is now untrue of two of them.

    **(a) A unique index is enforced with row security disabled — and now a test says so.** The
    row carried three forms of one asymmetry, learned the hard way: a FOREIGN KEY's bulk
    validation and ordinary DML are confined (0035, 0032), where a CHECK's validation scan and a
    UNIQUE INDEX's enforcement are not (0043). The rule only helps at the moment a key is being
    chosen, and both migrations that got it wrong were written by someone who had already learned
    it — so `unique-index-tenant.contract.test.ts` derives every unique index on a tenant-scoped
    table from `pg_index` (83 of them) and requires each to be **prefixed with `tenant_id`**,
    **scoped by a uuid first column**, or **declared in `CONFINED_BY_CONSTRUCTION` with the reason
    its values cannot collide**. Today's two declarations are a sequence-backed `bigint`
    (`uq_disposal_obligation_seq` — one sequence for the table, which is exactly what 0043's
    per-tenant *counter* was not) and a text primary key holding `crmtomb_` plus 32 hex digits of
    a uuid.

    It carries the demonstration as well as the rule: one test creates the forbidden shape inside
    a transaction — a unique index on `rep_profile.employee_number`, the archetype, since every
    tenant numbers its own staff from 1 — inserts the same number in two tenants, and takes the
    `23505` naming that index. Proven to have teeth the other way too: creating that index for
    real fails the catalog assertion by name, and dropping it restores green.

    0043's repaired key is asserted **by name** beside the generic rule, because the generic rule
    cannot see what made it wrong: `(outbox_id, attempt)` would pass — `outbox_id` is a uuid — and
    what made it an oracle was the per-tenant allocator, so a future "simplification" back to that
    shape has to argue with a test. Writing that assertion is also what caught my own error: the
    0043 repair *renamed* the index, so the first version asserted a key that no longer exists.

    **(b) The ordering claim, pushed as far as it goes.** The retired version of
    `disposal-sequence`'s invariance test tried to force a heap move, and ADR-0001 recorded why it
    cannot work: an UPDATE relocates a tuple only when its page is full, which depends on which
    suite ran first. That stays true. What the row did not answer is the question a reader asks
    next — did anybody try varying the **plan** instead of the heap? — so now something does. The
    function is SQL, so it inlines and `EXPLAIN` shows the real scans; the query runs twice inside
    one transaction, once under the default plan and once with `enable_indexscan`,
    `enable_indexonlyscan` and `enable_bitmapscan` set `off` by `SET LOCAL` — no DDL, nothing
    committed — and the two answers are asserted equal. On a populated table that is an index-scan
    plan with an *incremental* sort against a sequential-scan plan with a full sort; on a freshly
    wiped one it is the same plan twice, which is the finding below.

    **And the premise failed again, which is the actual finding.** Two attempts: `enable_seqscan =
    off` changed nothing, because the planner had already chosen index scans, so the two plans came
    back character for character identical; disabling the **index** paths did move it, and
    asserting "the plans differ" then passed when the file ran alone and FAILED in the full suite —
    where every table is freshly wiped, so with one row in each the planner chooses a sequential
    scan whatever the knobs say, and both runs produce the same plan again. The heap premise
    depends on page fullness; the plan premise depends on what the planner can see. Neither is
    ours to fix, and the row was righter than it knew.

    So the plans are **reported, never required to differ**, and what the test asserts instead is
    the mechanism that is always true: the ORDER BY survives into both plans as a sort key, on all
    three terms, in order — a plan that had lost the tie-break would show a shorter key. The claim
    is weaker than the retired one and it is the strongest one that does not depend on something
    outside the test.

    **(c) The deploy smoke gate closes on a recurrence that carried its evidence.** The row's
    deadline column read "recurrence will now carry its evidence", and that is what happened. Over
    93 workflow runs on this branch, `deploy-stack` ran 66 times green and failed five times:
    twice on 2026-10-08 at **Build and run the stack** (the §6 key-check incident the row is
    about — cause found: the gate waited on `"type":"started"`, which the scheduler logs *after*
    the credential line carrying the kid, so a slow boot read as a wrong key); twice on 2026-10-12
    at **Replay the image build**, which was the `@crm/erasure` project-reference drift, diagnosed
    and fixed under item 42's sibling commit; and once on 2026-10-13, again at **Build and run the
    stack** — §7's TLS edge, where the gate waited forty seconds for the Caddy container to report
    *Running* and then fired exactly one request at `https://localhost/healthz`. Running is not
    listening on TLS.

    That last one is the row closing itself: the failure was legible from the annotations within a
    minute, the cause was a race by construction, and the fix shipped in the same pass. A gate that
    fails and says why is a gate, not a mystery — so the row goes from *watched* to closed, and the
    §6 cause it could not confirm stays recorded in case it ever returns.

49. **Two races in the browser gate: one reproduced and fixed, one instrumented and left open.**
    The run after item 48 went red in `field-client` with six failures, and the annotations item
    48 (c) closed its row on did their job — every one arrived as a sentence. What they said is
    that the gate asserts ABSOLUTE STATE in three places where the property is a TRANSITION, and
    that is a defect in the gate rather than in the app.

    **(a) The rep's own notification line was read from a snapshot the confirmation does not
    certify — reproduced under load and fixed.** `setNotifyAddress` sets its "Set. Signals your
    tenant sends by email now reach that person" message and then awaits `refreshReference()`
    *without rendering in between*, so that sentence reaches the screen on whichever render comes
    first. Any concurrent render will do, and this chapter dispatches an `online` event a few
    lines earlier, which starts a drain whose `state.syncing = true; render()` paints the message
    while the refresh is still in flight. The section then still reads "Nowhere. Everything this
    app tells you is in the list above" — true of that snapshot, false of the tenant.
    Reproduced on the fourth attempt of a loop run with six spinners on four cores, where the
    administrator's own assertions on the SAME run passed (`Notification addresses (1/2)`), which
    is what shows the app refreshes and the gate was early. It now polls the section for the
    address instead of reading it once.

    **(b) A transfer of Grace's reached the ledger in CI by a path no local run reproduces, and
    the attribution was RIGHT.** The row the gate found was `transfer_out`, quantity 1.000,
    attributed to **rep-grace**. `POST /v1/samples/transfers` takes the sender from
    `ctx.principal.repProfileId` and from nowhere else, so that record went out under Grace's own
    credentials — the misattribution this chapter is named for did NOT happen. Her device still
    held the row, `pending`, `attempts: 0`, and the screen said "Held for another sign-in", so
    Ada's sync had not touched it either. What failed was an assertion reading
    `transferRows().filter(rep === "rep-grace").length === 0`: a claim about the whole run
    standing in for a claim about one sync.

    How the row got out is **not established** and is recorded as open rather than guessed at.
    Twelve contended runs of the gate — six spinners on four cores — and two clean ones did
    not reproduce it. The code
    says it should be impossible: §13 goes offline before Grace saves, `drain()` returns early
    when `state.online` is false, and a probe confirmed that this harness's
    `Network.emulateNetworkConditions` does make `navigator.onLine` false and keeps it false
    across a navigation — so the page that re-boots mid-chapter boots offline too. The one state
    the repository already knows can produce "in the ledger and still queued" is the one §14's
    own comment names: a reply lost after the row was written. Nothing in §13 should be able to
    issue that request.

    **So the assertions now state the properties, and the next occurrence carries the fact the
    last one could not.** Three changes, each replacing a proxy with the thing it stood for:

    - The ledger is snapshotted BEFORE Ada's sync and the assertion is the **delta** — "pressing
      Sync as the other rep adds nothing of hers" — narrowed to her rows, because Ada's device is
      live throughout the chapter and a whole-ledger count would be a claim about her colleague's
      queue too.
    - Her queued row's **id** is read before the sync, and the misattribution property is asserted
      directly: `upsert-by-device-id` makes that id the ledger's primary key, so a row of hers
      filed under ADA's name is a question about one id and is caught however long ago it arrived.
      That check is EMPTY in the passing case, so it carries a guard on the guard — the id is
      asserted to be an id first, since an `undefined` would match nothing and report clean for
      the same reason a broken query does.
    - §14 identifies Ada's transfer by **sender and quantity** rather than by quantity alone. That
      is what turned one unexplained row into four wrong-looking assertions: `sentAgain[0]` picked
      the earlier 1.000 row, which was Grace's, and the recall's id comparison then reported a
      mismatch that said nothing about recalls.

    And `ledgerMovements()` exists for the failure message rather than for an assertion: every
    movement with its `recorded_at` to the millisecond, printed on both sides of the sync. The
    question the next occurrence will answer in one read — did the row arrive during this sync or
    minutes earlier — is the question `expected 0, got 1` could not answer either way.

    **(c) And a third race, found by the same loop, which was unreadable for a reason worth
    fixing once.** Attempt five died rather than failed:
    `timed out waiting for the missing-signature refusal (last value: false)`. That is a true
    statement about the expression and tells nobody anything — and every one of this gate's
    waits is for a SENTENCE the app was supposed to show, so the useful fact is which sentence
    it showed instead. It decides between the two candidate causes, which want opposite fixes:
    the message never appeared (the click reached a different refusal first), or it appeared and
    a later render replaced it. `waitFor` now reads the screen after its loop and reports the
    app's own message bar plus a window of the body, wrapped so a page that throws while being
    inspected says that rather than replacing the timeout with a different error, and read
    after the loop so a passing run pays nothing. Proven against a page that says the wrong
    thing on purpose: *"the screen said {"message":"Type a quantity first.", …}"*. The timeout
    itself is NOT fixed, and is recorded the same way as (b).

50. **The bytes that are not a table** (migration 0074). ADR-0001 carried a row saying the
    erasure receipt is complete about 41 TABLES and would go silent about an object store the
    moment one existed, because `crm.undeclared_tenant_tables()` enumerates `pg_catalog` and a
    bucket is not a table. The row asked for two things: "a subsystem attestation beside the
    per-table ones, AND THE GUARD THAT REFUSES A TOMBSTONE WHILE IT IS MISSING". This builds the
    guard and deliberately not the attestation.

    **WHY ONLY THE GUARD, stated first because it is the part somebody will want to argue with.**
    An attestation shape with no producer would be the fifth built-and-unreachable thing in this
    repository, and the field that matters in it — what the object store destroyed, and how many
    objects — can only be written by something that can destroy objects. A manifest `v3` whose
    only possible content today is "postgres, covered by attachment_blob" would be a version bump
    carrying a fact the attestation list already implies. The guard is what makes the format
    unavoidable at the moment it becomes possible: the first deployment that registers an object
    store cannot sign a receipt until somebody writes the attestation, because the plan refuses
    and `assembleTombstone` refuses again. That is the difference between this and a warning.

    **THE COLUMN STOPPED BEING A LIST.** 0033's `CHECK (storage_backend IN ('postgres'))` was the
    right thing to write then and the wrong thing to keep: widening it is a one-word edit that
    nothing would make anybody think about, which is how a byte ends up outside a receipt.
    `crm.attachment.storage_backend` now references `crm.attachment_storage_backend`, a
    platform-wide registry whose CHECK demands, for every row, **exactly one** of the `crm` table
    whose attestation destroys its bytes or the subsystem it owes one under — never neither (a gap
    wearing a declaration), never both (two things cannot have destroyed the same bytes). Plus the
    sentence saying why, as `RLS_EXEMPT`, `UNREFERENCED_TARGETS` and `CONFINED_BY_CONSTRUCTION`
    already do. Seeded with one row: `postgres` → `attachment_blob`, which is why 0052's receipt
    was honest and why this starts from a declaration rather than a gap. The subsystem names are
    ADR-0317's six minus the two that ARE Postgres, since a backend whose bytes are in Postgres is
    covered by a table.

    **THE GAP IS DERIVED, 0051's rule for the third time.** `crm.uncovered_storage_backends(tenant)`
    reads the backends this tenant's own attachment rows name and reports two reasons:
    `no_covering_table` (the registry says it is a subsystem) and `covering_table_not_in_scope`
    (it names a table that is absent from `crm.data_disposition` or marked `is_receipt_store`,
    which 0054 excludes from every receipt — a covered backend whose coverer cannot attest is
    uncovered, and nothing else would have noticed). **And it refuses rather than answering zero**
    (0072's rule, 0073's refusal): every row it counts is under FORCE row-level security, so a
    caller without the tenant's context reads nothing and would be told nothing is uncovered —
    which is not an error, it is a signed receipt that is silent about the bytes. It refuses an
    unset context and a context naming a different tenant, which is the subtler version.

    **REFUSED TWICE, which is the `assertAttestationWellFormed` pattern.** A new `PlanRefusal`
    stops the plan before anything is deleted, where an operator wants to be told; a guard in
    `assembleTombstone` stops it before anything is signed, where a future second caller gets
    told. `uncoveredBackends` is a REQUIRED parameter and not an optional one defaulting to empty,
    because that default would be a fail-OPEN default and the one thing this field exists to
    prevent is a receipt assembled by a caller who never considered object storage.

    **Verified live** against a real Postgres over TCP: the registry's XOR CHECK refuses both
    directions by constraint name; the trigger refuses a covering table that does not exist and
    one with no `tenant_id` (`crm.data_disposition`, the register itself — `crm.tenant` would not
    do, which the first draft got wrong, since the tenant registry is keyed BY `tenant_id` and so
    passes a column check while being just as unerasable); an attachment naming an unregistered
    backend takes `23503` by constraint name; a probe subsystem backend registered inside a rolled
    back transaction is reported with `objects: 1`, makes the plan unactionable, and produces the
    operator's sentence; `assembleTombstone` refuses the same case; and all 74 migrations apply
    through the runner on a fresh database, idempotently, with the cross-tenant pre-flight still
    firing. 109 files / 2,711 tests, `pnpm typecheck` green.

    **Three of this repository's own guards failed on it, which is the part worth keeping.**
    `schema.contract.test.ts` refused the new platform table until it was argued for there;
    `subject-coverage.contract.test.ts` refused the removal of the CHECK it was asserting, and now
    asserts the REGISTRY against `ATTACHMENT_STORAGE_BACKENDS` — which is a stronger coupling than
    before, because a backend registered in SQL with no `BlobStore` behind it is a value an
    attachment could carry and nothing could read (rule 29, one subsystem over); and the
    one-migration-per-table grep matched the new table by prefix, so it now asserts the creations
    **by name** rather than by count, since a count can be satisfied by two creations of one table
    and none of another.

    **Left open, deliberately.** The gap is derived from `crm.attachment.storage_backend`, so it
    sees backends that this tenant's SURVIVING rows name. An object left in a bucket with no
    attachment row — the orphan 0033's header already predicts an S3 store will produce, since its
    object lands before the row and an aborted transaction leaves it behind — is invisible to this
    and to everything else in Postgres. That is the sweeper 0033 said a future S3 store needs,
    named again because this guard is the thing somebody will mistake for covering it. And a
    catalog test asserts `storage_backend` is the only column in `crm` naming a store, so the
    migration that adds a second one fails on the day it is written.

51. **A tenant nobody registered** (migration 0075). ADR-0001 has carried this since 0035: "A row
    whose `tenant_id` is absent from `crm.tenant` is invisible to 0035's pre-flight, because
    nothing can enumerate it: no table references the registry... Giving every tenant-scoped table
    an FK to `crm.tenant` would close it and is a much larger change." This is that change, and it
    is 45 foreign keys — 0053 had added the first, for `crm.tenant_tombstone`, where a vanishing
    registry row was already doing damage.

    **WHAT THE GAP COST, stated before the fix so the fix can be judged.** A row for a tenant the
    registry has never heard of is unscanned by the cross-tenant pre-flight (it loops over
    `crm.tenant`); unserved by every per-tenant job, because the scheduler walks the registry, so
    its writes were never relayed, its expiries never swept and its deletions never noticed; and
    **unerasable**, which matters most — `planTenantErasure` reads the registry for the status and
    the ERP tombstone, so a tenant with no row could never be `erp_deleted` and its data could
    never be lawfully destroyed. 0073 made the tenant set derivable and had to REFUSE rather than
    answer, because enumeration across tenants is privileged; this makes the question unnecessary,
    since the set of tenants with data and the set of registered tenants are now the same set by
    construction.

    **Single-column, and that is the one safe single-column shape.** 0035's whole subject is that a
    reference naming a ROW by id alone can name another tenant's row, because a referential check
    runs with row security disabled. Here the referenced value IS the tenant: there is no second
    column to carry and nothing to escape, which is why `composite-fk.contract.test.ts` filters its
    drift guard on `parent_cols = 'id'`. That file's assertion about this shape is now DERIVED —
    every tenant-scoped table has exactly one, `crm.tenant` itself has none, and all of them are
    `RESTRICT` — rather than a list of 46 names.

    **ON DELETE RESTRICT, which is 0053's argument amplified.** CASCADE would make
    `DELETE FROM crm.tenant` destroy every tenant-scoped row in the schema with no attestation, no
    receipt and no four-eyes — the uncontrolled deletion 0051, 0052 and 0054 exist to make
    impossible, reachable by one statement.

    **THE VALIDATION TRAP, which this migration would otherwise have walked into.** `ADD
    CONSTRAINT ... FOREIGN KEY` validates existing rows, and 0027 established that a foreign key's
    bulk validation scan IS confined by row security. This runs as `crm_app`, which OWNS these
    tables and is FORCEd under their policies, so with no tenant context the scan sees NOTHING and
    the constraint is accepted on a vacuous pass — on a deployment that really holds orphan rows,
    all 45 constraints would be created, trusted and wrong. That is not hypothetical; it is the
    exact defect being closed, since the rows the constraint must find are rows nobody can
    enumerate. So FORCE is lifted per table for the check and restored immediately, which is
    0027's pattern and the only sanctioned use of it.

    **IT BACKFILLS RATHER THAN REFUSES, and that is the decision.** The first draft counted the
    orphans, named the table and an example, and told a human to decide. It found TWELVE on the
    first database it ran against — the strongest possible argument that the row was real, and
    also the argument against refusing. `packages/api/src/principal.ts` had carried the reason in
    its own words since 0050: refusing unregistered tenants "would be a different and much larger
    change — a real one, and arguably right — but making it a side effect of adding a deletion
    signal would lock out every such deployment on upgrade". A migration that cannot be applied
    leaves the hole open on exactly the deployments that have it. So the registry is backfilled
    from the data, which is 0073's measurement turned into a repair, with the ONE INFERENCE named
    rather than buried: existence is derived (the rows are there), and `status = 'active'` is the
    only value that is not a regression, because every consumer filters on it and backfilling
    `paused` would register the tenant and leave its work undone — the state being fixed. The
    provenance goes in `display_name` and a NOTICE names each tenant, because the scheduler will
    start doing work it was silently skipping.

    **THE FAIL-OPEN DEFAULT IS GONE, and `principal.ts` said it would be arguably right.** An
    unlisted tenant used to be served, by design. That state is no longer reachable — a tenant
    with a rep has a registry row by construction — so the api suite's "is served normally when
    the registry does not list it at all" became "cannot be unlisted at all while it has a rep",
    asserted by the constraint that refuses the DELETE. And `recordTenantDeletionCheck` now asks
    the registry BEFORE it writes: the check log is tenant-scoped, so an entry for an unlisted
    tenant is refused by the key, and the named `TenantNotRegisteredError` is a better sentence
    than `violates foreign key constraint "tenant_deletion_check_tenant_id_fkey"`. The old shape —
    record the observation, then notice nothing was marked — could only run after the write the
    key now refuses first. Losing the record costs nothing: since 0075 an unlisted tenant holds no
    rows anywhere, so there was never any data of theirs to stop processing.

    **FORTY-SEVEN TEST SUITES HAD TO BE REPAIRED, and that is the finding rather than the chore.**
    They were writing reps, outbox rows and policies for tenants that did not exist — the
    production hole in miniature — and none of them noticed, because nothing could notice. Three
    classes of repair, each worth naming:

    - Suites that never registered their tenant now call `registerFixtureTenant`, which does not
      update an existing row: a suite that set its tenant to `erp_deleted` must not have it quietly
      reset, since the whole point of that status is that nothing walks it back.
    - Suites that DELETED their registry row in teardown now RESET it. The delete is refused while
      the tenant holds anything, and the first run after 0075 showed how badly the old shape
      failed: the api suite's `afterEach` delete raised, the tenant stayed `erp_deleted`, and 201
      of that file's 228 tests failed with "has been deleted at the ERP".
    - And two scheduler tests had to stop waiting on a clock. One tick now walks every ACTIVE
      tenant, and since every suite registers its tenants and they stay registered, a tick
      provisions dozens before it reaches the suite's own — so a fixed 120ms wait stopped the
      scheduler before any drain happened. They wait for the CONDITION now, with a ceiling instead
      of a cadence. That slowdown is a real operational fact and not only a test artefact: the
      backfill puts previously invisible tenants onto the scheduler's list, which is the fix.

    **0073's own test now asserts the opposite of what it did**, which is the clearest statement of
    what this closes. It planted a row for an unregistered tenant to prove
    `crm.unregistered_tenants()` could see one; the plant is refused by
    `notification_policy_tenant_id_fkey`, so the test asserts the refusal and that the enumerator
    finds nothing. The function stays and is not decorative: it derives from `pg_catalog`, so it
    would find a tenant-scoped table that acquired rows without the reference — a migration
    forgetting the key, which `composite-fk.contract.test.ts` guards from the other side.
    `scripts/verify-tenant-registry.sh`'s control was inverted the same way: it used to plant and
    expect a sighting, and now expects the refusal plus a separate non-vacuity check that the
    derivation enumerates any tenants at all.

    **Verified live** against a real Postgres over TCP: 45 constraints added and 11 tables
    backfilled on the development database; 45 added and 0 backfilled on a FRESH one, with all 74
    migrations applying through the runner idempotently and the cross-tenant pre-flight still
    firing; the full suite green on both the backfilled database and a database built from nothing
    (109 files / 2,712 tests — and the fresh run is the one that mattered, since it found 20 more
    suites the backfilled database was masking); `pnpm typecheck` green; `pnpm client:verify` green
    at 334 checks, after the gate's own seed learned to register its tenant first and the driver's
    `INSERT INTO crm.tenant` became an UPDATE, because the row now exists before the first rep
    does; and `scripts/verify-tenant-registry.sh` reporting the structural refusal.

    **Left open.** `crm.tenant_is_registered` is the SQL half of this and has exactly one caller
    (`recordTenantDeletionCheck`), which is the honest number: nothing else needs to ask, because
    everything else is answered by a key. The historical rows this migration backfilled are now
    registered as `active` with a display name saying where they came from — an operator may want
    to rename or pause them, and nothing forces that, which is a judgement nobody but they can
    make.

52. **Which mechanism settled it** (migration 0076) — and the row this closes was already closed
    in the code, which is the finding that came first.

    **THE RE-`GET` IS BUILT.** ADR-0001's row said the CRM's idempotency guarantee "rests on the
    ERP leaking a driver message to clients" and that closing it meant "asking for a stable error
    code, or having the relay re-`GET` the target record on an ambiguous 500 — the second is a
    design change, not a defect fix, so it is a decision rather than a task". That decision was
    taken and shipped in a later increment and the row was never updated: `dispatch` has
    `disambiguate`, `isAmbiguousWriteFailure` (drawn on whether the ERP TOLD us an outcome — 500
    and above, or no `ErpError` at all — rather than on a list of its codes, which would be the
    same defect one layer up), `probeAnswersDelivery` (creates only, since an `update`'s record
    existed before the write and a `transition`'s question is the STATE), and
    `TargetAlreadyPresentError` / `TargetConfirmedAbsentError`, with the probe OUTRANKING the
    regex and a failure to check raising the original error unchanged. `scripts/live-erp/drive.mjs`
    even pins it with a control: byte-identical error bodies, one id the ERP holds and one it does
    not, "a landed write settles as already_delivered against an ERP that leaks nothing — THE
    OPEN ITEM, CLOSED". So the honest action on that row is to close it and say when, which this
    item does.

    **WHAT WAS GENUINELY LEFT is the gap that gate pinned in its own words**: "a delivered row
    records no reason, so which mechanism settled it is not readable from the queue —
    `markDelivered` takes none". That matters for exactly the reason the original row gave. The
    regex is still there as the documented fallback for when the probe cannot answer, so a
    deployment settling every redelivery by a sentence the platform never promised to keep looked
    identical to one settling none that way. The dependency went from load-bearing to invisible,
    which is better and is not the same as gone.

    So `crm.outbox.settled_by` records it, and the question becomes a query:
    `SELECT settled_by, count(*) FROM crm.outbox WHERE state = 'delivered' GROUP BY 1`. Five
    values, each one something a reader can act on: `accepted` (the ERP answered this attempt),
    `read_back` (the probe asked and the ERP had it — evidence), `conflict_status` (a real 409 —
    a statement), `duplicate_key_text` (the regex — an inference from a sentence), and
    `unrecorded` for rows delivered before the column existed. That last one is NAMED rather than
    guessed: backfilling `accepted` for rows whose mechanism nobody knows is the shape of lie the
    column exists to stop.

    **PAIRED WITH THE STATE BY A CHECK**, in both directions: a delivery must say, and nothing
    else may. `outbox_delivered_records_its_mechanism` is 0051's `undecided` and 0066's
    `unverifiable` in a third subsystem — a column allowed to be silent is a column that will be.
    That CHECK found four fixtures writing a delivered row by hand and one raw `UPDATE` in the
    api suite, each of which now supplies the pairing itself.

    **AND THE TYPE CARRIES THE PAIRING, after the first version did not.** `Outcome` gained an
    optional `settledBy`, which left the relay writing `outcome.settledBy ?? "duplicate_key_text"`
    — a default that would have MISREPORTED the mechanism for any future branch that forgot to set
    one, which is the same lie one layer up. It is a discriminated union now: both delivered kinds
    REQUIRE the field, so the omission is a type error. That change also forced the
    `TargetConfirmedAbsentError` branch to say what it does when the classifier and the probe
    disagree about a fact — it refuses to settle on the contradiction and retries — where before
    the narrowing was implicit.

    **THE SURFACE**: `crm.outbox_settlement_exceptions(tenant)` counts the delivered rows whose
    mechanism was NOT `accepted`, and the drain's log line appends `settled=read_back:3` only when
    there is something to say — the same rule the `LOST=` prefix follows, because a line that
    always carries a number nobody reads is a line nobody reads. `accepted` is left out on
    purpose: it is the overwhelming majority of every queue.

    **Verified live** against a real Postgres over TCP: the pairing refuses a delivery with no
    mechanism and a mechanism on a pending row, each by constraint name; the vocabulary CHECK
    admits exactly the five values and refuses a sixth; the CHECK and the TypeScript union are
    asserted to be the SAME list, derived from `pg_constraint`, so a migration that widens one
    without the other fails; `classify` names `read_back`, `conflict_status` and
    `duplicate_key_text` for the three shapes of failure, with the duplicate-key case built as the
    live server really answers it (`unavailable` at 500 with the driver's sentence in `detail`,
    which is why the conflict branch never fired); the count excludes `accepted` and is confined to
    the caller's tenant; and a retry of a delivered row is refused by the pairing. Full suite green
    on the backfilled database and on one built from nothing (110 files / 2,724 tests), `pnpm
    typecheck` green, `pnpm client:verify` green at 334 checks, and all 76 migrations through the
    runner idempotently.

    **NOT verified live against the ERP, and that is recorded rather than glossed.** The one
    assertion in this increment that has not been executed is the flipped pinned-gap check in
    `scripts/live-erp/drive.mjs`, which now reads `settled_by === "read_back"` instead of
    describing the gap. Running that gate needs CrossEngin installed and built, and this phase's
    instruction is to read that repository and not modify anything in it; it has no `node_modules`
    here, so the gate cannot run without changing it. The assertion is the live form of the one
    the contract suite proves against a real database, which is as safe as an unexecuted assertion
    gets — and it is unexecuted, which is the part worth writing down.

    **Verified.** 106 files / 2,699 tests, and the two corrections above were both found by that
    full run rather than by reading — the single-file run passed with the unrunnable index and the
    unsatisfiable plan premise still in place. `pnpm typecheck` green as one command (packages and
    every test file). The new guard is proven in both directions: creating
    `uq_probe_employee_number` for real fails the catalog assertion by name, and dropping it
    restores green.

    **Still open.**

    * **The catalog rule cannot see an allocator.** It classifies keys, and what made 0043 wrong
      was *how a value was produced*. The by-name assertion covers that one index; a new key over
      a counter allocated per tenant would pass the generic rule if its first column is a uuid.
    * **`CONFINED_BY_CONSTRUCTION` is an argument, not a proof.** Both entries are sound today
      because a sequence and a uuid cannot repeat; nothing stops a future entry from being
      wishful, which is why the list is small and each line says what the generator does.
    * **Plan variation is not physical rearrangement, and could not even be guaranteed.** What
      survived is "the sort key is in the plan under both settings, and the answer is `seq` order
      under both" — weaker than "survives any heap layout", and weaker than the "two different
      plans" this increment tried for and could not hold on a freshly wiped database.
    * **The demonstration needs a predicate to be runnable at all.** `crm.rep_profile` is shared
      and every suite numbers its reps from E1, so an unqualified unique index on
      `employee_number` cannot be created in the full run — against rows that are all perfectly
      legitimate. Scoping the probe index to two unused tenants is what makes it deterministic,
      and it is the third time a test in this repository has had to stop depending on what the
      rest of the suite left behind.

## Alternatives considered

- **Option (a): extend the CrossEngin repo directly as new modules.**
  - **Pros:** One transaction spans CRM and ERP writes — no outbox, no eventual
    consistency, no relay to operate. Real FKs everywhere by default. Full reuse of the
    kernel, RBAC, redaction, the job queue and the GL. A new entity in the manifest gets
    typed tables, REST CRUD, lifecycle transitions **and a working admin UI** for free —
    `buildUiSchema` drives `apps/operate-web` generically, which is a genuinely
    substantial gift. One deployment, one migration story, no cross-service auth.
  - **Cons:** No CI exists, so every CRM change is validated by a several-minute manual
    `pnpm -r build && typecheck && test` across 82 packages, plus the manual live-Postgres
    verification `CLAUDE.md` insists on. The CRM inherits the ERP's release cadence and
    its blast radius: a CRM bug takes down the ERP process, because they are the same
    process. The manifest/column-store model cannot express what the CRM needs — schema
    migration is **additive only** (a removed field's column is never dropped, a changed
    type never altered, ADR-0283), and the CRM's write pattern is high-churn iteration.
    Offline sync, conflict resolution, RTL, attachments and geospatial work would all have
    to be built *inside* a codebase whose stated conventions (zod contracts, layered
    purity, an ADR per increment, no `--no-verify`) are excellent for a slow-moving
    platform and hostile to weekly product iteration. And the mobile read path could not
    scale independently of the ERP at all.
  - **Why not:** Velocity and blast radius, decisively. Also a correctness trap: the ERP's
    RBAC has **no row-level scoping**, so CRM entities added to the manifest would inherit
    tenant-wide visibility for every role. Making "my accounts" work would mean
    implementing ABAC enforcement in the ERP's `rbacCheck` — a platform change with
    platform-wide consequences, undertaken to ship a CRM feature. That is the tail wagging
    the dog. The free admin UI is real and it is not worth this.

- **Option (b): separate service, separate schema, same database cluster; ACL for reads,
  outbox for writes.** *(selected)*
  - **Pros:** The only option where "never a second copy of the truth" is **enforced by
    Postgres**, via composite `(tenant_id, id)` FKs into ERP tables — a CRM visit row
    cannot reference a deleted employee or a non-existent product. Reference reads for the
    mobile path are local SQL joins, no HTTP hop, no serialisation, no availability
    coupling on the read side. Independent deploys, independent CI, independent scaling,
    blast radius bounded to the CRM process. The outbox gives durable, replayable,
    idempotent writes that still pass through every ERP invariant. One backup, one restore,
    one PITR timeline covering both systems — which matters when a restore has to leave
    CRM and ERP mutually consistent.
  - **Cons:** Shared database is shared fate for **availability** (an ERP-side lock storm,
    a long migration, or connection exhaustion hurts the CRM) and for **operations**
    (upgrades, failover and connection-pool sizing become joint decisions). Cross-schema
    FKs create a real coupling: an ERP schema change that renames or drops a referenced
    table breaks CRM DDL, and the ERP has no CI to catch it. Reading ERP tables directly
    couples us to physical layout, which ADR-0002 (*Proposed*) would change if
    schema-per-tenant were ever implemented. Writes are still eventually consistent, so
    the outbox, its retries, its dead-letter path and its lag monitoring are real
    engineering we own.
  - **Why chosen:** It is the only option that gets referential integrity for
    employees, products and money **as a database constraint** rather than as a
    convention, while keeping the CRM's velocity, deployability and blast radius
    independent. The direct-read escape hatch also compensates precisely for the ERP's
    two worst integration gaps — no outbound events and no row-level authorisation — at
    zero latency cost.

- **Option (c): fully separate service and database, syncing via API and events.**
  - **Pros:** Maximum isolation. Independent scaling, independent backup and restore, free
    choice of engine and extensions (PostGIS for territories, pgvector for detailing
    search — neither of which the ERP's database has). Immune to ERP lock contention and
    connection exhaustion. Portable if CrossEngin is ever replaced.
  - **Cons:** **It forces exactly the thing the prior forbids.** With no shared database
    there is no FK, so employee, product and customer references become replicated rows
    the CRM must keep fresh — a second copy of the truth, maintained by us, with drift as
    the default failure mode. Worse, **the ERP cannot push**: `meta.webhook_endpoints` and
    `meta.webhook_deliveries` have no delivery code, there is no broker and no CDC writer,
    so "syncing via events" is not available. The real shape would be polling
    `?updated_at[gte]=` across every master entity, forever, with reconciliation jobs, a
    drift dashboard and an on-call runbook. Every mobile bundle assembly becomes N HTTP
    round-trips or a hit against a stale local mirror. Two backup timelines mean a restore
    can leave CRM and ERP inconsistent with no constraint to catch it.
  - **Why not:** It buys isolation we do not currently need with correctness we cannot
    afford to lose. Its one genuine advantage — engine and extension freedom, which the
    CRM does need for PostGIS — is obtainable more cheaply (see Consequences). Revisit if
    and only if the Q10 triggers fire (see Decisions taken).

**A fourth option, considered and rejected: separate database on the same cluster**
(option (b½)). It keeps operational proximity and a single cluster to run, but a
cross-database FK is impossible in Postgres, so it degrades to option (c)'s correctness
model while keeping option (b)'s shared-fate availability. Worst of both.

## Consequences

**Positive**

- Employees, products, customers and money have exactly one home. Enforced by the ACL and
  audited by the orphan check rather than by Postgres (Q1), but structurally single-homed:
  no CRM table is the source for any of them.
- The mobile read path stays in one database — no HTTP fan-out, no cross-service
  serialisation, one transaction boundary for the outbox.
- Every CRM-originated ERP write passes through the API and therefore through RBAC,
  write-guards, period locks, sequences, audit and the GL write-effects. We inherit the
  ERP's best asset instead of routing around it.
- Independent CI, deploys and scaling. A CRM incident does not take the ERP down.
- One backup and one PITR timeline covering both systems — a restore leaves CRM and ERP
  mutually consistent, which two databases could not promise.
- The ACL is a real seam: if CrossEngin is replaced, moves to schema-per-tenant, or
  migrates to `pg-columns`, the change is bounded to one module.

**Negative**

- **The integrity guarantee is ours, not the database's.** Q1 and Q11 together rule out
  foreign keys (R17, R18), so a CRM row referencing a deleted or non-existent ERP record is
  prevented by ACL validation and *detected* — not prevented — by the nightly orphan check.
  This is the largest single concession in the design, and the honest reading of what
  option (b) still buys: local reads, one backup timeline, one transaction boundary, and
  independent deployment. Not referential integrity.
- **Direct reads are JSONB reads, and we cannot index them.** With the ERP on `--store pg`
  there are no per-entity tables: everything is `document ->> 'field'` against
  `meta.operate_entity_records`, whose only indexes are `(tenant_id, entity)` and the
  unique `(tenant_id, entity, record_id)`. Adding a GIN index would require owning that
  table, which R16 forbids. Option (b)'s "local SQL join" advantage survives as
  *same-database, no-HTTP-hop* — not as *indexed*.
- **Numeric queries against the ERP are wrong, not merely slow** (R19). Every JSONB
  predicate compares as text: `?total[gt]=1000` includes and excludes the wrong rows,
  `?sort=amount` orders `100, 20, 9`, and the keyset cursor paginates that wrong order
  consistently rather than erroring. ISO dates are safe by accident. This is why the typed
  snapshot tables moved from optimisation to requirement (item 8), and it is the strongest
  practical argument for the platform eventually adopting `pg-columns`.
- **The ERP service credential must hold `controller`** to post the expense journal entry
  (item 11) — a broader grant than reading masters needs. Accepted knowingly, flagged for
  security review.
- Shared-fate availability and joint operational decisions on the database.
- The outbox, relay, retry ladder, dead-letter path and lag monitoring are ours to build
  and operate.
- Eventual consistency is user-visible: an order taken offline is not in the ERP until the
  relay drains. The UI must show sync state honestly rather than pretending.
- We inherit the ERP's operational blind spots for anything we call: no `/healthz`, no
  `/metrics`, no tracing, in-memory rate limiting at a flat 10,000, and in-memory
  idempotency that dies on restart (which is why item 6 does not depend on it).

**Neutral**

- The CRM will not use the CrossEngin manifest system, the AI Architect, or the generic
  `operate-web` renderer. That is a deliberate trade: we give up the free admin UI to keep
  schema freedom, non-additive migrations and iteration speed.
- The ERP's `Lead`, `Opportunity` and `Quote` entities go unused (Q2), along with the
  `erp.lead_created` / `erp.quote_sent` job triggers that hang off them. That is not waste
  to reclaim; it is the ERP keeping a capability we have chosen not to use.
- Two audit trails will exist. If pharma compliance requires a tamper-evident record of
  CRM↔ERP writes, the CRM produces it — the ERP's `meta.audit_log` is neither chained nor
  signed (ADR-0279).
- Offline sync, RTL/Arabic, attachments and search are CRM-owned in every option. Option
  (b) neither helps nor hurts here; the ERP's `pwa`, `i18n`, `files` and `search` packages
  are contracts with no runtime and are useful as *specifications to implement against*,
  not as dependencies.

**Reversibility**

- **(b) → (c): cheaper than first estimated, ~1–2 weeks.** 3-degraded leaves no FKs to
  drop, and the typed snapshot tables already hold the master data the mobile path reads.
  What remains is moving the ACL's reference reads from local JSONB queries to HTTP and
  adding reconciliation jobs. Conceding Q1 lowered the exit cost, which cuts both ways:
  much of what structurally distinguished (b) from (c) is gone, and what is left is
  operational — one database, one backup, one transaction boundary. **If the platform
  declines `pg-columns` permanently, Q10 deserves re-examination on those terms.** The ACL
  remains the seam, and keeping this exit open stays a standing constraint on every PR
  that touches it.
- **(b) → (a): expensive, and unattractive.** Re-expressing CRM entities as manifest
  entities inside a repo with no CI and additive-only migrations. We would not do this.
- **(a) → anything: very expensive.** Which is itself an argument against starting at (a).

## Implementation notes

**Sequencing.** All eleven questions are answered (2026-09-26), so nothing below is
blocked. Order matters for the reasons given, not for missing inputs.

1. **Roles and grants first.** `erp_owner`, `erp_app`, `crm_app`. `crm_app` owns `crm.*`,
   has `USAGE` on the ERP schema and `SELECT` on the specific ERP tables the ACL reads,
   and owns nothing of the ERP's. **Write a live cross-tenant read test and put it in CI**
   — RLS is bypassed by the table owner, so this is verified empirically, never by
   inspection.
2. **Capture the ERP's entity-name allow-list as a CI fixture** (Q5). With 3-degraded
   there is no DDL dependency on ERP tables, so this gates correctness rather than schema
   creation: the fixture records which entities the ACL may read and what fields it relies
   on, asserted against `/v1/meta/schema` on every CRM build. Enable PostGIS (Q7) in the
   same pass.
3. **ACL skeleton with generated types.** Fetch `GET /v1/meta/schema`, generate slugs,
   field names, enum values and filterable-field sets, fail the build on drift. Handle both
   error shapes. Never hand-write a slug.
4. **CRM schema**, RLS with the ERP's exact policy text, a `withTenantContext` equivalent
   as the only way in, ERP references as CHECKed `TEXT` columns (no FKs — item 3), and the
   nightly `crm.referential_check` orphan job alongside them, not after them.
5. **Outbox + relay.** `crm.outbox(id, tenant_id, aggregate, payload, target_record_id,
   attempts, next_attempt_at, state)`. Deterministic `crm_<uuidv7>` target ids. Exponential
   backoff with jitter, dead-letter, lag metric. Unique-violation-on-replay = success —
   but **not via a 409**, which is what this said and what `classify`'s own
   `kind === "conflict"` branch expects. The live server answers a duplicate record id
   `500 {"error":"write_failed","detail":"duplicate key value violates unique constraint …"}`,
   because `operate-runtime/src/handlers.ts` forwards `e.message` verbatim. That normalises
   to `unavailable`, so only the `ALREADY_EXISTS` regex over `detail` rescues it. See the
   open table: the guarantee currently rests on the ERP leaking node-postgres's message to
   clients.
6. **Typed snapshot tables + incremental refresh** on `updated_at`, with a one-command
   full rebuild exercised in CI. These are the read path, not an optimisation (item 8) —
   every numeric filter and sort in the product depends on them, because the ERP cannot
   answer one correctly (R19).
7. Only then: visits, call plans, sample custody, offline sync. **All built** (migrations 0012–0019), with the manager-facing views over them.

**API details that will bite** (all evidenced in the report):

- `x-tenant-id` is load-bearing — a JWT principal's tenant comes from the header, and the
  gateway cross-checks it against the token **only when the token carries a usable tenant
  claim**. See the correction in item 10: our minter's UUID check is what makes that
  condition hold.
- List envelope is `{ data: [...], page: { limit, nextCursor } }`; read/create/update
  return the bare record; delete returns `204`.
- Pagination is keyset, `?cursor=`, `?limit=` capped at 500. Not offset.
- Filters: `?f=v` or `?f[eq|ne|gt|gte|lt|lte|in|contains]=v`. FK fields and lifecycle
  `stateField` are filterable by default. **Unknown params are silently ignored** — assert
  on result shape, never assume a filter applied.
- Transitions are `POST /v1/<resource>/{id}/<transition>` and are role-gated only.
- `GET /v1/meta/aging` gives AR/AP buckets for rep credit checks (finance roles only).

**Rules that came out of an adversarial review of what had already shipped** (2026-10-05).
Each one is here because the code and the prose beside it disagreed, which is the failure
mode this repo is most exposed to — documentation is load-bearing here, so a comment that
has gone stale is a defect, not untidiness.

- **A reflexive predicate is right for reads and wrong for privileged writes.**
  `crm.rep_can_supervise(x, x)` is true, deliberately: it is what lets one helper serve
  "my record" and "my team's record", and a manager who could not read their own work
  would be absurd. It also meant every expense write transition — approve, reject, post,
  reimburse — admitted the claimant. Two were caught downstream by a four-eyes CHECK; the
  other two record no actor, so no constraint could ever have caught them. The lesson is
  not "add a check": it is that a predicate's correctness depends on the question being
  asked of it, and a helper named for one question must not be reused for the other.
- **A refusal computed from one value must be applied to the value actually sent.** The
  SMTP encoding was chosen from `payload.body` and the message was built from a composed
  body that also carries the recipient's name — so an Arabic rep receiving an English
  notification got `Content-Transfer-Encoding: 7bit` over raw 8-bit octets. The fix is not
  a wider check but one function producing what the other measures.
- **A channel is not shipped until a route can configure it and a process constructs it.**
  Email had the sender, the migration widening the CHECK, the README paragraph and the ADR
  item, and for one commit it was reachable only from psql and sent by nobody.
  `createEndpoint` wrote `'webhook'` as a literal and nothing outside the tests called
  `new SmtpSender`. "Both senders are real" was true of the code and false of the system.
- **A knob that short-circuits a guard is that guard's override, whatever it is called.**
  `prune_guard_floor_rows` is the left operand of the guard's `AND`, capped at a million,
  settable by the same role that opens the override window — but naming nobody, expiring
  never, and not reported as an override. 0026's own header spends four paragraphs
  explaining why an override must be a window, and then shipped one that was not.
- **A socket is a resource even when the function that created it never returns it.**
  `open()` raced a timer against `connect` and, on timeout, rejected without destroying
  the socket — which the caller's `finally` could not reach, because there was no
  conversation to wrap it in. One leaked descriptor per retry in a long-running scheduler,
  each able to complete its connect later and sit against the relay with no reader.
- **A test that needs an interleaving must produce it, not race for it.** The sweeper's
  concurrency test ran two sweeps with `Promise.all` and asserted the loser reported a
  skip; it failed about one run in five, correctly, because whether the loser SEES the
  claim depends on commit order. The deterministic version uses the database as the
  synchronisation point — a one-shot trigger on `crm.outbox` moves the second claim at the
  moment the first claim's row is written — and the real race is asserted only on what is
  genuinely invariant under it.
- **A generated file must not record where it was generated from.** The codegen header
  interpolated its source, which is a live URL on `erp:codegen` and a file path on
  `erp:codegen:baseline`, so the drift gate reported DRIFT while printing two identical
  schema hashes. The input's identity is the hash; which machine ran the generator is a
  fact about the commit, not about the types.

**A validated constraint can be added without having looked** (0035, 2026-10-05). The
plan was to let a composite foreign key refuse pre-existing cross-tenant data and fail the
migration loudly, following 0029's argument that "a constraint that is never validated is a
constraint that does not hold". Measured, that is false here. Postgres validates a new FK
with one `LEFT JOIN` over the two tables, and that is an **ordinary query** — so `crm_app`,
which owns these tables under FORCE ROW LEVEL SECURITY and holds no tenant context during a
migration, validated against **zero visible rows** and marked all 38 constraints
`convalidated = true` with a known bad row still in the table. The identical statement as
superuser refused it instantly. Per-row referential checks *do* bypass RLS, which is why
every later INSERT is correctly refused; the bulk validation does not.

So 0035 opens with a pre-flight that looks properly: it walks `crm.tenant` (the RLS-exempt
registry), derives the reference list from `pg_constraint` rather than from its own
intentions, and asks **from inside each tenant**, where RLS becomes the asset — a child row
of tenant T is visible and a parent elsewhere is not, so a cross-tenant reference shows up
as a child whose parent cannot be found. Three approaches that do not work are recorded in
the migration header so nobody retries them: a plain scan as `crm_app` sees nothing;
`SET row_security = off` is an **error** under FORCE, not a bypass; and
`NO FORCE ROW LEVEL SECURITY` for the duration would work and is refused on principle,
because it opens the exact hole that file exists to close, in the one file whose worst
failure is leaving it open.

**Explicitly out of scope for the ERP, owned by the CRM:** identity and session,
territory and assignment, row-level authorisation, offline outbox and conflict resolution,
attachments and object storage, e-signature capture, lot/expiry/custody for samples,
therapeutic taxonomy, geospatial, RTL and Arabic, CRM observability and CI.

**Explicitly forbidden:** writing ERP tables directly from the CRM; minting an `Item`,
`Employee` or `Account` in the CRM; forwarding a CRM user's JWT to the ERP; copying
salary, GL or invoice amounts into CRM tables; depending on `--emit-entity-events` as a
delivery guarantee; any CRM role owning an ERP table.

## Decisions taken (formerly open questions)

All eleven were answered on 2026-09-26. Recorded here rather than deleted, because the
reasoning behind each constrains what follows.

| # | Question | Answer |
|---|---|---|
| Q1 | Migrate to `--store pg-columns`, or build 3-degraded? | **3-degraded.** No FKs; ACL-enforced integrity plus a nightly orphan check. The FK design stays documented as the target if the platform ever migrates. |
| Q2 | Who owns `Lead` and `Opportunity`? | **The CRM owns the pipeline.** The ERP's `Lead`/`Opportunity`/`Quote` entities go unused by us; only won deals cross over, as `SalesOrder` + `SalesOrderLine`. |
| Q3 | Login → `Employee` mapping? | **A CRM-owned mapping table**, keyed on `employee_number` (the only field immutable by intent), with `work_email` as a reconciliation hint only. |
| Q4 | Samples and promo material? | **CRM custody**, first-class, with lot and expiry. Aggregate issues mirror to the ERP's `StockMovement` when material leaves ERP-controlled stock. **Built** — migrations 0017/0018 and `packages/sample`: the balance is derived from the ledger by a trigger in the same transaction (the thing the ERP's `StockLevel` does not do), transfers are linked with in-transit and acceptance, expiry is judged on the day of the hand-over, and the count document writes adjustments rather than editing a balance. |
| Q5 | Which ERP data may the ACL read directly? | **A named, versioned allow-list, asserted in CRM CI** against the live schema on every build. Note this is now a list of *entity names* read out of `meta.operate_entity_records`, not tables (R17). |
| Q6 | Expense attribution? | **A separate Sales & Marketing expense account, optionally hooked to a cost centre** (refined 2026-09-29 from the first reading). Not a cost-centre tag on the ERP's existing `expenseAccountCode`, and not per campaign. See decision item 11. |
| Q7 | PostGIS on the shared database? | **Yes.** Territories, GPS check-in and route optimisation are CRM-side with real geometry. Removes trigger (iv) from Q10. |
| Q8 | IdP and credential design? | **Two-tier** (decision item 10): any OIDC IdP for human login (RS256 fine), CRM-minted 5–15 minute **Ed25519** service JWTs for ERP calls, published via our own JWKS endpoint, private key in KMS. Retires `--api-key` entirely. |
| Q9 | Will `meta.webhook_deliveries` ship? | **Yes.** We still build polling first (it does not exist yet), behind a `ChangeSource` interface so the swap costs nothing. |
| Q10 | Triggers for moving to option (c)? | **Ratified as proposed**, minus (iv), which Q7 resolved: (i) two ERP-caused CRM outages in a quarter; (ii) CRM write volume forcing pool changes that degrade the ERP; (iii) a residency or regulatory rule requiring physical separation. |
| Q11 | Is `--per-tenant-manifests` on? | **Yes.** Confirms 3-degraded independently of Q1, and forces per-tenant schema resolution in the ACL (decision item 4). |

## Still open

**The rows owned by Platform describe a system that moves without us.** They were last
re-measured on **2026-10-06 against `amoufaq5/CrossEngin` `origin/main` at `fead907`**, which
was then 11 commits ahead of the checkout `scripts/verify-live-erp.sh` builds from. All six
of the ERP-side facts this ADR depends on were unchanged: no entity in `pack-erp-core`
declares a filterable `updated_at` (still 0 of 51, across all eleven `entities-*.ts` files),
`WhtCertificate`'s five access lists are still empty, the JWT tenant cross-check is still
`if (typeof jwt.payload.tenant_id === "string")`, an idempotent replay still answers with
`bodyBytes: null`, the `decimal` validator still coerces with `typeof value === "string" ?
Number(value) : NaN`, and `invalid_settings` still puts `parsed.error.issues` — an array — in
`detail`. What DID change is recorded in the rows below: the tenant-deletion flow (their
ADR-0316 to ADR-0320), the per-tenant schema (ADR-0314), the body cap becoming configuration
(ADR-0312), and read state and per-user quiet hours arriving on their side (ADR-0309). Date
any re-reading of this table against that measurement, not against the repository's own
commit.

| Question | Owner | Deadline |
|---|---|---|
| **Which `LedgerAccount.account_code` is the S&M expense account per tenant?** Unchanged as a question and now the ONLY thing standing between a rep and a filed claim: `packages/expense` is built, and submitting a claim whose category has no active `crm.expense_account_map` row is refused with a 409 naming the category, the table and what Finance must supply. One row per category is the whole unblock. | Finance | _set a date_ |
| **The JournalEntry still cannot be posted, for three reasons beyond the account code.** (a) `JournalLine.ledger_account_id` is a record REFERENCE and the CRM holds a code. ADR item 11 says it is "resolved at posting time via `resolveAccountId`", which is a private function inside the ERP's `write-effects.ts` and is not on the HTTP API — a hole in item 11's reasoning. **Corrected 2026-10-05 from the captured schema:** `LedgerAccount.account_code` IS filterable, so the DEBIT account can be resolved over the ordinary API; an earlier version of this row said no code→id path existed at all and that was wrong. What remains true is that `packages/sync` projects no `LedgerAccount`, so the resolution would be a synchronous ERP read on the posting path. The COST CENTRE is the harder half and the reason this stays closed: `CostCenter`'s only filterable fields are `parent_id` and `manager_id` — `code` is not among them — and the ERP drops an unrecognised filter silently, so `?code[eq]=CC-SM` returns the tenant's first cost centre and looks like a hit. (b) There is no employee-reimbursements-payable account anywhere in either system: `FinanceSettings` has `apAccountCode` (supplier AP control) and `cashAccountCode`, and crediting either mis-states something — AP would carry an employee liability with no `Bill` behind it, cash would assert money moved before it did. (c) One ERP scope cannot do both halves: `Expense.create` excludes `controller` while GL writes require it, so a tenant wanting both must grant `erp_admin`, which is wider than item 11's security note contemplated. The `Expense` record posts today and carries the account and cost centre in its description so the manual journal entry is readable off it. | Finance + Security | _set a date_ |
| Which `CostCenter.code` (if any) to hook per category. Optional by design — NULL posts to the account with no dimension. `CostCenter.segment` has no `functional` value (`operating\|geographic\|product\|service\|other`), so S&M would sit under `operating`. | Finance | _set a date_ |
| Does the CRM need more than one S&M account (e.g. splitting congresses from detailing samples), or does one account with cost-centre and CRM-side category reporting suffice? The map is per-category already, so several accounts cost nothing structurally. | Finance | _set a date_ |
| Which OIDC IdP for human login (Q8 tier 1), and does the CRM service credential holding `controller` (needed for the GL posting in item 11) pass security review? The credential itself is built; the question is whether `controller` per tenant is the right grant, and it is per-tenant configuration (`crm.erp_service_principal`) so narrowing it costs nothing structurally. | Security | _set a date_ |
| Where does the signing key live? Ed25519 signing is not offered by every managed key service and the ERP accepts nothing else, so this is a real constraint rather than a preference. Until it is answered the key is a PEM in a secret, loaded into the scheduler's memory at boot. | Security | _set a date_ |
| Staleness budget per snapshot table (item 8) — how old may a product price or a rep roster be on a mobile device before the UI blocks the action rather than warning? | Product | _set a date_ |
| **`meta.webhook_deliveries` is not pending — it is declared and unwritten, and what Q9 is really waiting for is a PRODUCER.** Re-checked against `origin/main` on 2026-10-06 and against the checkout this repo builds: `META_WEBHOOK_DELIVERIES` is a full `TableDefinition` in the kernel's meta-schema, with three indexes and tenant-isolation RLS, in BOTH — so the table never was the missing piece. Nothing in `packages/` or `apps/` writes it; the only other reference is an enum value in `rate-limiting`. This row used to ask the platform for a date for the table, which would have been answered "it already exists" without changing anything for us. Affects only when we retire `PollingChangeSource`, not whether we build it — and `packages/acl/src/change-source.ts` already says the right thing in its header ("fully specified" with nothing behind it), so the code was ahead of this row. | Platform | _set a date_ |
| Sample custody: may a rep declare their own receipt of stock? `POST /v1/samples/receipts` has the rep confirm it, because no warehouse-side admin surface exists yet. The stronger model is warehouse-initiated issue with rep acknowledgement. What makes the weaker one defensible meanwhile: the ledger is append-only, every correction carries a reason, and the cycle count reconciles against physical stock. | Compliance | _set a date_ |
| Controlled substances are flagged (`sample_lot.controlled`) and not otherwise handled. Unit-level serial custody is a stricter obligation than this schema discharges. | Compliance | _set a date_ |
| `crm.outbox_recipient` maps three producing tables to a rep (sample movements, visits, expense claims) and returns NULL for anything else. A new producer needs a branch added — deliberately a visible act in a diff rather than an inference — and until then its dead letters are unattributed: counted by the relay, listed with a null rep, and reachable only through SQL. | Platform | _set a date_ |
| **A dead letter kept only its LATEST reason, and 0036 built the table this row said it would need.** `revive_count` says a row has died more than once but not why each time; the answer was "a per-attempt history belongs in its own table if one is ever needed, not in more columns on `crm.outbox`". `crm.outbox_dead_letter` is that table, with a `seq` for the real write order (0041), and the row above records both reads becoming reachable. Closed where it was written rather than deleted, because the shape it refused — more columns on the hot row — is the one still worth refusing next time. | Platform | **closed 2026-10-06** |
| Nothing picks up `ALTER ROLE crm_app BYPASSRLS` on a running system. The privilege verdict is cached per role NAME for the life of the process, because asking the catalog costs ~82 µs and asking it on every transaction is the wrong trade. A restart notices; so does `/healthz` in a new process. Altering the role is a superuser action on a role the deployment creates `NOSUPERUSER NOBYPASSRLS`, so the exposure is an operator deliberately widening their own application role. | Platform | _set a date_ |
| **Deleting a notification took its `crm.notification_delivery` rows with it until 0046 dropped the foreign key.** By the `ON DELETE CASCADE` migration 0021 wrote, the retention period for a notification was also the retention period for the record of where that signal was pushed — coherent (the policy says the tenant no longer keeps this) but it meant delivery history could not be retained longer than the notification it described. The answer this row asked for was the one 0046 took: "separating them needs the delivery rows to stop depending on the notification row", so the key was dropped, the row copies what it needs, and the trigger that makes the copies is the tenant guard the key used to be. | Platform | **closed 2026-10-06** |
| **The SMTP sender has now spoken to one third-party server and no production relay.** `scripts/crosscheck-smtp.sh` drives it against **aiosmtpd**, which rules out a mistake the client and our own sink share — deliberately a cross-check a reviewer runs rather than a CI gate, because making the suite depend on an undeclared Python package would trade a real verification for a brittle one. Beyond that it is verified end to end against a sink written alongside it — reply classification at every stage, dot-stuffing, RFC 2047 subjects, STARTTLS with certificate verification, AUTH PLAIN and LOGIN — and the sink is faithful to RFC 5321/3207/4616 as far as it goes, but neither it nor aiosmtpd is Postfix, Exchange or SES. Untested in the wild: PIPELINING, a relay that enforces SIZE rather than advertising it, reply codes outside the ranges covered, and whether a given provider accepts `8bit`. It also does no DKIM signing, which is not claimed anywhere. | Platform | _set a date_ |
| Roles now cover six administrative surfaces — the disposal policy and the notification endpoints, both of which 0023's header named as having "no record of who changed what" and both of which now have one (0059, 0060: the configuration row is a projection of an append-only attributed log, and a direct UPDATE is refused), their probe limits, notification retention, the delivery log, dead ERP writes, and the expense account map. Since 0061 the last three of those are attributed too, by one generic mechanism rather than a third bespoke log: an AFTER trigger records every change to `crm.notification_policy` and `crm.expense_account_map` in `crm.config_change` and refuses a write nobody has signed, and `GET /v1/admin/config-changes` is the read. Since 0062 two of those changes need two different HOLDERS of the governing grant rather than one — arming the unattended promo write-off (`compliance`) and re-pointing an expense category's ledger account (`administrator`) — which is the first place in this schema where a role is necessary and not sufficient (`crm.expense_account_map` left this list when its routes landed, which is the sequence this row asks for: the route first, then the role that honours it). `crm.cycle`, `crm.territory`, `crm.territory_assignment` and `crm.sample_lot` are still SQL-only — not oversight: each needs a decision about *which* role owns it, and inventing roles ahead of the routes that honour them is how a permission model becomes decoration. | Product | _set a date_ |
| **The disposal deadline is carried per (rep, lot), so a FIRST hand-off between two cooperating reps can still move the material's effective deadline.** Closed as of 0030 for the unilateral recall path and for any pair that has each held the lot once: the sweep now asks `crm.disposal_carry_forward` and inserts a CONTINUATION obligation inheriting `discovered_on` and `due_by` verbatim, naming the row it continues. What is left open is deliberate and pinned by a test — a genuine hand-over to a rep who has never held the lot starts that rep's own grace period, because holding someone to a deadline they were never given is the mirror image of the bug. Closing it means deciding that an obligation attaches to the MATERIAL rather than to a person, which changes what the table means. | Compliance | _set a date_ |
| **`created_at` is the transaction clock, and when this was written only the outbox had a `seq` to fall back on. Five tables have one now.** 0027 added the first after proving the tie, and `crm.disposal_obligation` had nothing equivalent, so two obligations written in one transaction — which a catch-up sweep does — could not be ordered at all. 0036 gave it one and pointed `open_disposal_obligations` at it; `crm.attachment_access` (0033), `crm.notification_endpoint_probe` (0034), `crm.outbox_dead_letter` (0041) and `crm.notification_delivery` (0046) were each written with one from the start. The lesson is kept because it is the one every new append-only table has to be told: `disposal_obligation_chain` sidesteps it by walking `continues_obligation_id` recursively from the root rather than ordering by time, bounded at 10,000 so a hand-edited cycle fails short instead of hanging. `crm.open_disposal_obligations` would have the same problem if it ever needed a stable order. | Platform | **closed 2026-10-06** |
| **The prune guard's floor is capped at 1,000 rows (0032), which is a judgement and not a derivation.** The floor short-circuits the share ceiling, so an uncapped one is a permanent unattributed bypass — it shipped capped at a million. 1,000 is ten times the default and bounds what a misconfigured floor can cost to a number an operator can read and recover from, and a pass the floor lets through is now reported as `FLOOR-WAIVED` rather than reading like an ordinary pass. What nobody has decided is whether the right number for a two-million-row inbox is the same as for an eight-hundred-row one; the honest answer may be that the floor should be a share too. | Product | _set a date_ |
| **No incremental polling is possible against `pack-erp-core` at all.** Measured from the captured baseline: 0 of 51 entities declare `updated_at` and 0 expose it as filterable. `PollingChangeSource` asks the schema and returns `mode: "full_sweep"` rather than sending a filter the ERP would silently drop, so every snapshot refresh is a full read of every entity. That is correct and expensive, and it is the strongest argument for Q9's `meta.webhook_deliveries` that exists — the alternative is the platform adding `updated_at` to the pack's filterable sets. | Platform | _set a date_ |
| **34 of 51 entities expose no sortable fields**, so a `sort` on them silently falls back to the view's default order. Keyset pagination over an unordered view can revisit and skip rows, which means a paged full sweep of those entities is not provably complete. Nothing in the CRM pages them today; the snapshot refresher reads the entities that do sort. Worth knowing before anything new pages one. | Platform | _set a date_ |
| **A channel with no sender in the running process now RETRIES rather than dead-letters**, which is right (a missing sender is a fact about the binary, not the destination, and the notification is deliverable the moment a process that has the channel takes a tick) and bounded (`markRetry` gives up at `MAX_ATTEMPTS`). But it means a channel nobody ever registers burns five attempts per delivery before dead-lettering, and nothing warns an operator that their endpoint's channel is unsendable until the first delivery is already late. A boot-time check against the distinct channels in `crm.notification_endpoint` would say it once, at the right moment. | Platform | _set a date_ |
| **CLOSED — the re-`GET` was built and the row was never updated; 0076 closes what was genuinely left.** This row said closing it meant "asking for a stable error code, or having the relay re-`GET` the target record on an ambiguous 500". The second was done: `dispatch`'s `disambiguate` reads back the id the relay minted whenever the ERP failed to describe its own outcome, the probe OUTRANKS the regex, and a failure to check raises the original error unchanged so nothing is dead-lettered for a check that could not run. `drive.mjs` pins it with a control — byte-identical error bodies, one id the ERP holds and one it does not. What remained was the gap that gate pinned in its own words: a delivered row recorded no reason, so a deployment still resting on the driver's sentence looked identical to one that never used it. Migration 0076 adds `crm.outbox.settled_by`, paired with the state by a CHECK, counted per tenant and appended to the drain's log line when anything but `accepted` appears. The STABLE ERROR CODE is still the ERP's to offer, and would let the regex go entirely. | Platform + us | **closed 2026-10-31** |
| **The ERP's JWT-vs-header tenant cross-check is conditional on the claim being present** (item 10's correction). A validly signed token with no usable `tenant_id` claim is accepted with `x-tenant-id` alone selecting the tenant, so one signing key plus a header reads any tenant. ERP-side defect, reported and deliberately not fixed — `/home/user/CrossEngin` is read-only this phase. We are not exposed because `mintServiceToken` refuses a non-UUID tenant, which means that check is now a security control and must be treated as one. | Platform | _set a date_ |
| **One `waitFor` in the browser gate times out under load and the cause is one of two.** Attempt five of the contended loop died at "the missing-signature refusal" — either the message never appeared, because the click reached an earlier refusal first, or it appeared and a later render replaced it, and those want opposite fixes. Not reproduced in the seven attempts either side of it. Item 49 (c) made every `waitFor` timeout in this gate report the app's own message bar and a window of the body, so the next one names which. Left open rather than guessed at, and deliberately NOT papered over with a larger timeout: more seconds help only one of the two causes, and nothing yet says which. | us | _recurrence will now carry the sentence on screen_ |
| **A transfer reached the ledger in CI from a device that should have had no network, and no local run reproduces it.** `field-client` §13 found a `transfer_out` of Grace's in `crm.sample_transaction` while her device still held the row `pending` with `attempts: 0` and her colleague's session was correctly refusing to send it. The ATTRIBUTION was right — the row is hers, and the route takes the sender from the token alone — so this is not the misattribution the chapter guards, and item 49 (b) replaced the absolute assertion with the delta and the by-id check. What is unexplained is how the request left a page that had gone offline before the row existed: `drain()` returns early with `state.online` false, and a probe confirmed the harness's offline emulation sets `navigator.onLine` false and holds it across the navigation that chapter performs. Fourteen runs here (two clean and twelve with six spinners on four cores) have not reproduced it. Recorded rather than closed, and recorded rather than re-run: the gate now prints every movement with `recorded_at` to the millisecond on both sides of the sync, so a recurrence says whether the row arrived during that sync or earlier — which is the fact that decides between a lost reply and something worse. | us | _recurrence will now carry its timestamp_ |
| **A replay resolves three different ways depending on timing, and the ADR names only one.** Within one ERP process lifetime the same `Idempotency-Key` returns `201` with an **empty body** (the gateway's in-memory store), so `ErpClient` returns null and `erp_response` is stored null; after a restart the same replay hits the unique violation above; and a genuine first delivery returns the record. All three are handled, none is wrong, and nothing documented that there were three. **Extended 2026-10-05:** that store answers a FAILURE the same way — status without body — which is how a revived row's second refusal became `unrecognised_error_shape` instead of the ERP's sentence (item 6's correction). A key per episode means a revive no longer takes the first path; a retry inside one episode still does, deliberately. | Platform | _set a date_ |
| **A non-string `detail` fails both error parses.** `invalid_settings` puts an array in `detail`, which satisfies neither `HandlerErrorSchema` nor the problem-details shape, so it normalises to `unrecognised_error_shape` — which classifies as a transient retry and would burn the attempt cap. Unreachable from the outbox today (no outbox operation can provoke it), which is why the mapper was not widened on an unverified path. Worth closing the moment anything can reach it. | Platform | _set a date_ |
| **`WhtCertificate` is routed by the ERP with empty `access` lists on all five operations**, so no role can reach it and it 403s to everybody. Found while asserting that all 51 declared slugs route. ERP-side, reported not acted on. It matters to us only if withholding-tax certificates ever enter the CRM's read set; recorded so nobody debugs it twice. | Platform | _set a date_ |
| **Both halves closed, and the row that claimed the first one early is worth keeping.** An earlier version said `attempt-history.ts` was reachable while `attemptHistory`, `recentDeaths` and `summariseAttemptHistory` were exported from the barrel and called by no route, no job and no other package — the fourth built-and-unreachable in this repo, in the row written to close the third. `GET /v1/erp-writes/:id/history` and `GET /v1/admin/erp-writes/deaths` now reach both reads, and the per-row route deliberately does not authorise through `deadLetter`, whose `state = 'dead'` predicate would make a history unreadable the moment a revive succeeded. The receipt claim-state rule is now a trigger too (0040, `crm.attachment_validate_receipt_claim_state`), so an offline sync path and a psql prompt meet it; the route keeps the rule as the source of a readable 409, and SKIPS it for a byte-identical replay, because `putAttachment`'s retry path writes nothing and the route was stricter than the database it fronts on the one path built to be repeated. | us | **closed 2026-10-05** |
| **The unachievable claim stays unachievable; the achievable neighbour is now asserted.** Proving invariance by forcing a heap move does not work in a shared table — an UPDATE relocates a tuple only when its page is full, which depends on whichever suite ran first — and that remains true. What the row did not answer is whether the PLAN could be varied instead, so item 48 (b) does: the function is SQL, so it inlines, and the query runs twice inside one transaction — once under the default plan, once with `enable_indexscan`, `enable_indexonlyscan` and `enable_bitmapscan` set `off` by `SET LOCAL` — with the two answers asserted equal, the `Sort Key: o.due_by, rp.display_name, o.seq` asserted present in BOTH plans, and both plans printed in every failure message. It took two corrections to get there, and the row was righter than it knew. `enable_seqscan = off` moved nothing, because the planner had already chosen indexes; disabling the index paths did move it. Then asserting that the two plans DIFFER passed alone and failed in the full suite, where freshly wiped tables make the planner pick a sequential scan whatever the knobs say — a premise about the shared database again, for the third time in this one row's history. So the plans are REPORTED, never required to differ, and what is asserted is the sort key and the equal answers. | us | **closed 2026-10-31** |
| **A protocol refusal no longer reads to a probe in the sender's words — FIXED by decision item 42(c).** `SmtpSender` and `SmtpProber` drive the same `SmtpConversation`, so a no-STARTTLS or no-AUTH-mechanism refusal ended "Refusing to send" in a PROBE row, where nothing was ever going to be sent. This row called it "arguably an improvement" and recorded it "because it is a sentence an operator reads" — which is exactly why it was not: a probe row IS the sentence somebody reads to decide whether a relay is usable, and one implying a notification was lost sends them looking for it. The conversation now states the fact about the relay and stops; the sender appends "Refusing to send." and the probe "Nothing was sent — this was a test." One test asserts both sides, because the property is that they differ, and checks the sink received nothing so the sentence is true rather than reworded. | us | **closed 2026-10-13** |
| **The channel-coverage check ran once at boot; it now runs per dispatch tick and reports only the TRANSITION.** The gap was real — an `email` endpoint created a minute after a webhook-only scheduler started was not noticed until the next restart, its deliveries retrying with a readable reason and nobody told. The reason this row said "recorded rather than chosen" was the objection, not the gap: a check per tick is a log line every thirty seconds per tenant, and a line that is always there is a line nobody reads. So the Scheduler remembers the last verdict per tenant and appends to the `notify_dispatch` summary only when it changes — a deployment that boots covered and stays covered says nothing more, the tick that notices an unsendable channel says so once with the reason, and a recovery is reported too because that is also news. Absent is treated as `covered`, so a deployment that boots unsendable is told by the boot check and not again. The check is injected as a function, so the Scheduler depends on the answer rather than on how it is obtained, and a failure to ASK is swallowed into the line (`coverage UNKNOWN: …`) rather than engaging the job's failure backoff — the same rule the probe runner already follows, for the same reason: the notifications went out. What it costs, stated: the dedup is per-process, so a restart re-reports a standing gap through the boot check, which is the right surface for it. | us | **closed 2026-10-06** |
| **A probe's history is bounded at twenty per endpoint and is not an audit record.** The ring trims on insert, so "who tested this endpoint last March" is unanswerable by design. Stated because the alternative — a horizon — needs a scheduled job somebody still has to wire, which is how this schema grows its next open item. | Platform | _set a date_ |
| **CLOSED by decision item 51 (migration 0075): every tenant-scoped table references the registry.** This row said a row for an unregistered tenant "is invisible to 0035's pre-flight, because nothing can enumerate it: no table references the registry", and that giving every tenant-scoped table an FK "would close it and is a much larger change". It was 45 keys, all `ON DELETE RESTRICT`, with FORCE lifted per table for the validation — 0027's pattern, and necessary rather than tidy: a foreign key's bulk validation scan is confined by row security, so as the tables' owner every constraint would otherwise have been accepted on a vacuous pass against the very rows it had to find. The migration BACKFILLS from the data rather than refusing (it found twelve orphan rows on the first database it ran against), because `principal.ts` was right that refusing on upgrade would lock out the deployments that have the problem — and the one inference, `status = 'active'`, is named in item 51 rather than buried. Forty-seven test suites had to be repaired: they were writing rows for tenants that did not exist, which is the production hole in miniature. | us | **closed 2026-10-31** |
| **`crm.tenant` is empty in a test database, so 0035/0037's pre-flight scanned nothing — now exercised, and it works.** The `DO` block is the only thing standing between a composite key's blind bulk `VALIDATE` and a silently-wrong constraint, and it enumerates `crm.tenant`, which neither setup path populates: it looped zero times on every run and proved nothing. `scripts/verify-migration-runner.sh` now builds a database that really leaks — migrations to 0034, two registered tenants, and the leak this schema shipped once (a tenant-B `rep_role` naming a tenant-A profile through `granted_by`, single-column until 0035) — and asserts the row is visible inside tenant B and invisible without a context, that the migration refuses and names the table, the column and the tenant, and that the same database migrates once the leak is gone. Removing the leak needed `DISABLE TRIGGER USER`, because `crm.rep_role` is append-only: a leaked grant cannot be cleaned up in place, which is itself why 0035 refuses rather than repairing. What stayed open was the narrower gap the migration's own header named — a row whose `tenant_id` is not in `crm.tenant`, unscanned because nothing could enumerate it — and **0075 closed that too**: every tenant-scoped table references the registry, so the pre-flight's enumeration of `crm.tenant` is now an enumeration of every tenant that has data. | us | **closed 2026-10-06, extended 2026-10-31** |
| **Two referencing-side indexes are not tenant-prefixed**: `idx_attachment_supersedes (supersedes_attachment_id)` and `idx_notification_endpoint_probe_history (endpoint_id, seq DESC)`. Neither was before 0037 either, so nothing got slower, and 0035's rule stands — adding indexes inside a tenant-scoping migration is a different change wearing its clothes. If a `RESTRICT` check on `crm.attachment` ever shows up in a plan, these are the two to look at. | Platform | _set a date_ |
| **Nothing bounded a tenant's total outbound probe volume until 0045.** The cooldown is per endpoint, which is the right scope (each endpoint is a different third party and a quiet one should not be rationed by a noisy one) — but endpoints per tenant are uncapped, so three endpoints meant three probes back to back inside one cooldown window. Each is one signed POST or one SMTP envelope walk, so the ceiling was low and the exposure an administrator-only route; the bound belonged "in the schema beside the cooldown if it is ever wanted, not in the route". That is where 0045 put it — the same trigger, under an advisory lock — and the row below records what building it turned up. | Platform | **closed 2026-10-06** |
| **The rule is a test now, and it has teeth in both directions.** A `CHECK`'s validation scan and a UNIQUE INDEX's enforcement run with row security disabled, where ordinary DML and a FOREIGN KEY's bulk validation are confined — 0035, 0032 and 0043, three forms of one asymmetry, all learned the hard way and all written by someone who had learned it before. A rule like that only helps at the moment a key is chosen, so item 48 (a) makes it arrive then: `unique-index-tenant.contract.test.ts` derives all 83 unique indexes on tenant-scoped tables from `pg_index` and requires each to be tenant-prefixed, uuid-scoped, or declared with the reason its values cannot collide; one test creates the forbidden shape in a transaction and takes the cross-tenant `23505`; and 0043's repaired key is asserted by name, because the generic rule cannot see that what made it an oracle was a per-tenant ALLOCATOR. | us | **closed 2026-10-31** |
| **No snapshot can be refreshed incrementally, so every pass reads every record.** Not a defect any more — it is reported now, and the watermark is no longer advanced from an unbounded read — but it is the standing cost, and it is the strongest argument for Q9's `meta.webhook_deliveries` that exists. `snapshot_incremental` runs every five minutes per tenant and pages each entity in full, because 0 of 51 entities publish `updated_at` as filterable. The alternative is the platform adding it to the pack's filterable sets, which is one line on their side and removes a full pass per entity per five minutes on ours. | Platform | _set a date_ |
| **An attachment's bytes travel as base64 in a JSON envelope, not as a binary body.** `send()` JSON-stringifies every body and always writes `application/json`, so a Buffer would go out as `{"type":"Buffer","data":[…]}`. Base64 is symmetric with the upload, needs no change to the router, and inherits its `cache-control: no-store` and `x-content-type-options: nosniff`, which are right for a third party's personal data — and 512 KiB of base64 fits the ERP's body cap by DEFAULT CONFIGURATION — which used to be "by construction" and stopped being true in the ERP's ADR-0312, where the cap became a configured value enforced per chunk on both adapters. It cannot be disabled, and a value outside the band is refused rather than clamped, so the floor is bounded; but a deployment may now set a cap under what a base64 envelope needs, where before the constant guaranteed the headroom. Nothing reads that setting from here, so a lowered cap would surface as a 413 on an attachment and nowhere earlier. Teaching `send()` that a Buffer body is written verbatim with the caller's `content-type` is the change if real bytes are ever wanted; `HandlerResult.headers` already exists to carry it. | Platform | _set a date_ |
| **`problems.test.ts`'s silent skip is gone, and the module list no longer rots.** A throwing constructor is now `expect.fail` naming the class and the arguments tried, and the three classes that threw were fixed with real probe arguments read out of each package's own exported state constants — never by widening the allow-list. The list of audited packages is DERIVED from `packages/*/package.json`: every package must be audited or excluded with a reason, and each exclusion is grounded against `@crm/api`'s own `dependencies`, so "no request can reach it" is a fact about the manifest rather than prose. Coverage went from 7 packages / 64 classes to 12 / 99, and the per-package minimum counts were replaced by a scan of each package's `src` for `export class X extends …Error` asserting the barrel exports it — which is what found `ErpWriteDeadLetteredError` and `ReceiptClaimStateError` declared, thrown and absent from their barrels. Both are exported and mapped now. | us | **closed 2026-10-05** |
| **`crm.attachment_access`'s missing tenant guard was a STALE NOTE, and 0037 had already closed it.** Proved rather than reasoned, as `crm_app` under FORCE RLS with every trigger live: a row naming another tenant's attachment is refused `23503` on `attachment_access_attachment_id_fkey`, another tenant's reader the same on `attachment_access_read_by_fkey`, and with no tenant context at all the policy's `WITH CHECK` refuses before any key is consulted. The composite keys ARE the guard, because a referential check runs with row security disabled and therefore answers "same tenant?" at the same moment as "does it exist?". The note came from 0037's own header, which says the table carries no insert-time guard as the JUSTIFICATION for converting the two keys — not as a residual gap. Four tests pin it, run with triggers enabled (the pre-existing probes run under `DISABLE TRIGGER USER`, which is the wrong evidence for "does this need a trigger"). | us | **closed 2026-10-05** |
| **No virus scanning, and no retention horizon on an attachment.** Both argued in 0033's header and both still true: the ERP's own `files` package declares a `scanning` lifecycle with nothing behind it (README rule 29 territory), and an attachment IS the regulated fact, so choosing how long to keep a doctor's signature is a statutory question rather than a parameter. | Compliance | _set a date_ |
| **A client-supplied `X-Correlation-Id` made every attachment byte-read a 500 — and a refusal, not just an unlogged read.** `dispatch` read the header and fell back to a uuid only when it was ABSENT, so an empty value arrived as `''` and a long one arrived whole; `crm.attachment_access.correlation_id` is `CHECK (length BETWEEN 1 AND 64)`, nothing translated a `23514` on it, and the access row is written BEFORE the bytes are served on purpose (an unrecordable privileged read is refused, not served unaudited). So any ingress that emits a composite request id — AWS X-Ray's `Root=…;Parent=…;Sampled=1` is about seventy characters — would have made every signature in the system unreadable, including to the rep who has to produce it in an audit, with the answer "an unexpected error occurred". Reproduced end to end at lengths 0 and 65. Normalised where the column is written (`normaliseCorrelationId`: blank becomes absent, over-long is truncated, because a prefix still joins and a 500 serves nobody) and not by relaxing the CHECK; the echoed header stays byte-identical to what the caller sent, so their own tracing still joins on it. | us | **closed 2026-10-06** |
| **Every expense route that reached for the supervision helper leaked the claim owner's rep id.** `requireSupervision`'s sentence is `no rep <id> on your team`, so a caller holding a claim id they should not — a screenshot, a support ticket, a spreadsheet, a period when they did supervise that rep — was handed the identifier the 404 exists to conceal. The signature route next door had avoided it; the receipt route added in the same commit as that argument did not, and nor did `/erp`, `/approve`, `/reject`, `/post` and `/reimburse`. All six now answer `no expense claim <id> on your team`, and the test asserts the SHAPE is gone as well as the id, so a future author reaching for the supervision helper fails rather than passing because the fixture's rep id happened not to appear. | us | **closed 2026-10-06** |
| **A revived ERP write re-asked under the key the gateway had already answered, so its second refusal was the CRM's failure to read a reply rather than the ERP's reason.** The `Idempotency-Key` was `crm-<row id>`, fixed for the life of the row; the deployed gateway's idempotency store keeps a reply's STATUS without its body (the same measured fact that makes a replayed 201 arrive empty), so a replayed 422 failed both error parses and the death history recorded `rejected: unrecognised_error_shape` where the first episode had `validation_failed: request_number is required`. The operator who pressed retry was told LESS than before they pressed it, and `is_repeat_of_previous` called an identical cause a new one — the exact question `crm.outbox_dead_letter` exists to answer, answered backwards. The key is now per EPISODE, `crm-<row id>-r<revive count>`: stable within an episode so a worker that died after sending is still deduped, distinct across them because a revive is a request for the ERP's answer NOW. Safe because the dedup that matters is the record-id constraint, which §6h already proves settles a landed write with the driver message stripped. Found by the live gate; no offline test could, because the fake ERP has no memory. | us | **closed 2026-10-06** |
| **A migration that cannot succeed used to make its own repair unreachable forever.** `applyMigrations` halts on the first failure and records nothing, so a database stuck on 0032 retried it on every deploy and 0033–0041 — including 0039, written to repair exactly that state — could never run. `scripts/setup-test-db.sh` had the same shape. Reproduced: a database with the ledger at 0031 and a million-row floor fails on 0032 and stays there. The fix is a declaration in the file, like `@requires: dba` and for the same reason: `-- @supersedes: <filename>` in a LATER migration records the named file with its real hash WITHOUT running it. The hash is still recorded, so editing an applied migration is refused exactly as before, and a database that did apply the file is untouched. 0042 carries the declaration (not 0039, which is applied and therefore hash-frozen) plus the two function definitions retiring 0032 would otherwise take with it. Proved on the halted database: 10 files apply, 0039's clamp brings the floor from 1,000,000 to 1,000, and the capped constraint lands. The declaration is validated — an unknown name or one that does not sort earlier is refused by both `apply` and `--dry-run` — because a typo would otherwise be silent. | us | **closed 2026-10-06** |
| **`settleLost` was counted and no deployed process could see it.** A refused settlement means two workers raced the same row, which `reclaimStale` makes possible by design, and the loser's outcome was discarded rather than written — but it was absent from the `relay_drain` summary line AND `OutboxRelay` was constructed in `bin/scheduler.ts` with no `onEvent` at all, so every per-row `RelayEvent` went nowhere outside the tests. A race read exactly like a quiet tenant. The summary now carries `LOST=n` when non-zero and omits it otherwise (a zero that is always there is a zero nobody sees), and the binary logs `dead` and `settle_lost` per row to stderr. `delivered` and `retry` are deliberately NOT logged: two hundred lines to say what `claimed=/delivered=/retried=` already says is not observability. | us | **closed 2026-10-06** |
| **A posting intent that collapsed onto a DEAD outbox row used to be indistinguishable from a harmless duplicate.** `enqueueOutbox`'s unique key is unconditional, so a re-enqueue collapses onto a `delivered` or `dead` row as readily as a `pending` one — four states, not three. `postClaim` read `enqueued: false` as "replay, carry on" and set `posted`, which settles the claim against a write that will never reach the ERP and removes it from the only sweep that would ever look again; the job line read `posted=1 replayed=1`, healthy. It now refuses (`ErpWriteDeadLetteredError`, a 409 naming the outbox row and the retry route), the claim stays `approved`, the sweep reports `blocked(erp_write_dead)`, and the rep and their supervisors get `expense_post_blocked`. A live duplicate stays silent, which is the whole value of the distinction. The sample mirror does the opposite and deliberately: the movement IS recorded, so it answers 201 with `erpMirror.deadLettered` in the body and raises nothing — `raiseDeadLetterAlarm` already told the rep at the moment of death, keyed on `revive_count` so a second mention of one death is not news. | us | **closed 2026-10-06** |
| **`crm.expense_claim` had no lifecycle trigger at all until 0044.** The whole state machine was `packages/expense` TypeScript, so a psql prompt could move a claim `reimbursed → draft`, or set `approved` with `approved_by` null — the same class of gap 0040 had just closed for attachments, and the weaker half of the pair the receipt rule reads: the trigger that refuses a receipt on a claim that has moved on was trusting a `state` column nothing in the database defended. 0040's own fixtures depend on that looseness to build the six states, which is a fair summary of the problem. | Platform | **closed 2026-10-06** |
| **The dead-letter history is bounded at 50 episodes per outbox row, and the trim is not an audit decision anybody made.** 0041 gives `crm.outbox_dead_letter` a `seq` (the real write order, since `died_at` ties — the trigger copies a caller-supplied `Date` and a batch refused before any HTTP call settles inside one millisecond) and a ring enforced in the insert trigger rather than a scheduled job, because a ring that depends on a scheduler is unbounded whenever the scheduler is down. What it costs: the oldest episodes' REASONS, so `alwaysTheSameReason` and `neverTheSameReason` describe a page rather than a history once a row has died more than fifty times. What it keeps: the count, because `attempt` keeps counting past a trim, so `deathsEverRecorded` and `episodesMissing` still tell the truth — that property is what made a ring acceptable instead of a cascade and it is pinned by a test. 0041 deliberately trims NOTHING on application: a one-off DELETE over existing history would be a retention decision applied retroactively to records of regulated failures, by a migration, with no operator and no undo. Whether fifty is the right number is a judgement nobody has made. | Product | _set a date_ |
| **`title` and `detail` disagreed for three state-machine refusals, and now there is one type for all three.** `visit.InvalidTransitionError` and `callplan.InvalidPlanTransitionError` shared the `visit_final` / `plan_final` types with the errors that really do mean "this record is over" — so a `planned → completed` refusal came back titled "Visit is final" with a detail saying otherwise, which is the wrong sentence for a client that renders `title`, and rendering `title` is what a title is for. `expense.InvalidExpenseClaimTransitionError` answered a bare `conflict`, which was not wrong, just less than it could say and inconsistent with two sibling state machines in the same API. All three now answer `invalid_transition` (409, "Transition not allowed"); `VisitIsFinalError` and `PlanFrozenError` keep their own types, because the REMEDY differs — a transition refusal says try a legal one, a final-state refusal says there is nothing left to do to this record. And `visit.InvalidTransitionError` answers EITHER, because it covers both facts: its constructor already branched on `VISIT_TRANSITIONS[from].length === 0` to choose between "a completed visit is final" and "cannot move a visit from planned to completed", and then threw the distinction away. It now carries it as `fromIsFinal` and the mapper reads the flag rather than reconstructing the map — so `completed → in_progress` is still `visit_final` and the pre-existing route test that asserted exactly that passes unchanged, which is how I know it was asserting something true. `callplan`'s transition error takes only a message and has no map to consult, so it answers the flat type; refining `InvalidExpenseClaimTransitionError` the same way is a follow-up, left until 0044's lifecycle work lands rather than done across it. One shared type rather than one per domain: the fact is identical, the `detail` names the record and the states, and `conflict` is already shared across a dozen domains on exactly that reasoning. The test asserts through `body()`, because asserting the kind alone would have passed before the change too. A wire-contract change with no client to break, which is the cheapest moment to make one. | us | **closed 2026-10-06** |
| **`GET /.well-known/jwks.json` rendered its document outside its own try/catch.** `verifiableKeys()` was guarded and fell back to the 503; `buildJwksDocument` on the next line can throw `JwkError` when a registry row's `kid` is not the thumbprint of its own key — a row the read cannot refuse — and that escaped as a 500. Fail-closed held either way (any non-200 makes a verifier keep its last good key set), but the designed answer is the 503, and the fix is one line of scope. Pinned by a test that inserts exactly such a row. | us | **closed 2026-10-06** |
| **The expense claim lifecycle is in the database as of 0044, and the escape hatch is DDL on purpose.** The whole state machine lived in `packages/expense` TypeScript, so a psql prompt could move a claim `reimbursed → draft` or set `approved` with `approved_by` null — and 0040's receipt trigger reads `crm.expense_claim.state`, so that rule was only as strong as a column nothing defended. The map is now one queryable SQL function, a test asserts it agrees with `EXPENSE_CLAIM_TRANSITIONS` edge for edge from both sides, entering a state must supply the columns that state's record of a decision consists of, and a decision once recorded is write-once. The required-field check runs ONLY on a change of state, which is what leaves 0030's legacy `rejected` rows with no rejecter alone — the trade 0030 examined and declined. Four eyes on `post`/`reimburse` stays unenforceable because neither records an actor, but `posted` and `reimbursed` now require `approved_by` and the map admits one route into each, so a claim in either state provably passed through `approved` with a named approver who was not the claimant. The hatch is `ALTER TABLE … DISABLE TRIGGER`, not a session GUC: a GUC is cheap, per-transaction and invisible in a catalog, which makes it the thing a future writer sets once "just for this sync flush", after which the lifecycle is back in TypeScript. DDL takes `ACCESS EXCLUSIVE`, shows under `log_statement = 'ddl'`, and must be undone explicitly. 21 fixtures were reclassified and none loosened. | us | **closed 2026-10-06** |
| **A claim's SUBSTANCE was not frozen once it left draft until 0047.** `crm_category`, `amount`, `currency` and `incurred_on` could be rewritten on an `approved` or `posted` claim with no state change and no constraint objecting, so a claim approved for 120.50 could be edited to 1,205.00 and posted. 0044 closed the lifecycle and named this as owed rather than attempting it: it is a different rule. The account codes cannot simply join the write-once set — a `draft` claim may legally already carry one and `submitClaim` overwrites it with the live mapping, so sealing would refuse a legal submission. This is the same class 0016 closed for an approved call plan, and it is the sharpest thing left in the expense path. | us | **closed 2026-10-06** |
| **A tenant's total probe volume is bounded as of 0045, and the retention ring was refunding the budget.** 120 probes an hour by default across every endpoint, counted over a rolling window on `requested_at` — the cooldown's own shape, so an operator learns one mechanism for two limits — enforced in the same trigger, under `pg_advisory_xact_lock` held to commit because a count has no partial unique index available to it. Proved under a real interleaving: without the lock two simultaneous requests on different endpoints both pass a ceiling of one; with it the second is parked at the lock before it counts anything and is refused. The finding that mattered came out of building it: 0034's ring keeps the newest 20 complete probes per endpoint and the budget counts rows in that table, so the ring handed budget back — and with the cooldown at 0, which the schema permits, a single endpoint could emit unbounded probes while never retaining more than 20 rows, so the budget would not have been a bound at all in the one configuration with no other one. A bound computed from rows cannot also be the reason those rows are deleted; the ring now keeps at least 20 **and** anything inside the window, written as the strict complement of the budget's own predicate. Whether 120 is the right number for a fifty-endpoint tenant is a judgement nobody has made. | Product | _set a date_ |
| **Delivery history outlives the inbox as of 0046; the endpoint leg was the identical defect and 0048 closed it.** `crm.notification_delivery` cascaded from `crm.notification`, so an inbox horizon was also the retention period for the record of a push to a third party. The key is dropped (not `SET NULL`: a composite SET NULL nulls `tenant_id` too, which makes deleting a notification *fail*, and the column-list form would null the one value that goes out on the wire as `notificationId` — the thing a receiver quotes back), four facts are copied by the trigger that also IS the tenant guard, and `retain_delivery_days` (730, floored at `retain_unread_days`) bounds the orphans. This row's own "still open" was `notification_delivery_endpoint_id_fkey`, also `ON DELETE CASCADE`, so deleting an endpoint still erased the record of everything ever sent to it — latent only because no route deletes one. It predicted that closing it would be "the same shape", and 0048 took exactly that shape: the key dropped, the destination copied, the trigger made the second tenant guard. The table now has no foreign key at all. | Platform | **closed 2026-10-06** |
| **It recurred, it carried its evidence, and that closes the row.** The deadline column read "recurrence will now carry its evidence". Across 93 workflow runs on this branch `deploy-stack` ran 66 times green and failed five times: twice on 2026-10-08 at *Build and run the stack* (the §6 key-check incident — cause found, the gate waited on `"type":"started"`, which the scheduler logs AFTER the credential line carrying the kid); twice on 2026-10-12 at *Replay the image build*, which was the `@crm/erasure` project-reference drift, diagnosed and fixed; and once on 2026-10-13 at *Build and run the stack* again — §7's TLS edge, where the gate waited for the Caddy container to report Running and then fired exactly one request, because running is not listening on TLS. That last failure was legible from the annotations within a minute and fixed in the same pass, which is the mechanism this row was waiting for being exercised on a real recurrence. The §6 cause stays recorded in case it returns. | us | **closed 2026-10-31** |
| **The CRM's `api` and `scheduler` binaries are now driven at the live ERP, and nothing in them needed changing.** The gate had only ever driven the `dist` as a library: it built its own `OutboxRelay`, handed it a credential it assembled itself, and called `drainTenant`. §7 of `docs/LIVE_ERP_VERIFICATION.md` starts both processes instead — the API behind a stand-in IdP, the scheduler with `NODE_ENV=production` and `CRM_SIGNING_KEY_FILE` exactly as compose runs it — and the chain completes: `POST /v1/samples/receipts` writes the outbox row, the scheduler's own `relay_drain` tick mints a per-tenant Ed25519 token under the role in `crm.erp_service_principal`, and the `StockMovement` lands at the live ERP. With controls: the role flipped to `erp_viewer` makes the row die `forbidden`, a static `ERP_TOKEN` under production exits 1 while the same token outside production starts, and the CRM's API refuses a token signed by the ERP-facing service key because the two tiers publish different key sets. 34 assertions, 124 in the gate. Worth recording that this gap lived only in the verification doc and was never a row in this table until it was closed. | us | **closed 2026-10-06** |
| **A replayed refusal from the gateway was being read as an answer, and the per-episode idempotency key was only half the fix.** The commit that introduced the per-episode key argued "nothing is risked by it — the key only ever saved a round trip", and an adversarial review proved that false. `attempts` is deliberately not in the key, so every retry INSIDE an episode still re-asked under a key the gateway had already answered — and the gateway's store keeps a reply's STATUS without its body, for a handler's 4xx and 5xx as readily as a success, on a 24-hour TTL in a store that never evicts. Measured consequences, both expensive: a bodiless 422 parsed as `validation_failed` and DEAD-LETTERED a correct write with `rejected: unrecognised_error_shape` — reachable on the first retry of a claim posted into a locked fiscal period, where the backoff is 15 minutes and the attempt budget is 60 — and a bodiless 409 parsed as a bare `conflict`, past the `invalid_transition` branch written to catch exactly it, and marked a transition DELIVERED that the ERP had refused and never applied. The fix is not a per-attempt key, which would give up the one thing the header is for: `ErpClient` now recognises a replay by the gateway's own `x-idempotent-replay` header and asks again under a fresh key, once, and only for a 4xx/5xx — where the stored outcome means the handler refused, so nothing was written and nothing is applied twice. A replayed 2xx is left alone. No offline test could have caught the original: the fake ERP answers every request it is given and has no memory to replay from — the fifth occurrence of "the fixture was kinder than reality", and the first where what the fixture lacked was the ERP's MEMORY. | us | **closed 2026-10-06** |
| **`packages/api`'s `@crm/acl` dependency is NOT dead, and the row that said so was wrong — I checked by removing it.** The finding was that nothing in `packages/api/src/` imports it: no `ErpClient`, no `crm/acl` import, one outbound HTTP call in the package (the IdP JWKS fetch). All true, and the conclusion did not follow. `packages/api/src/problems.test.ts` imports it, and has to: the error-mapping audit walks each audited package's exports, and `@crm/acl` is one of them because `ErpError` is mapped. Dropping the dependency removed the pnpm symlink, the test file stopped resolving, and `problems.test.ts` reported "no tests" — which is the failure mode that test exists to prevent, arriving as a silent pass. Restored. Recorded because the original row would have been a plausible one-line cleanup for a future reader, and because "src/ does not import it" is the wrong question for a package whose test surface is part of its contract. | us | **closed 2026-10-06** |
| **The CRM was putting strings in the ERP's numeric fields, and README rule 4 was being cited for it in the wrong direction.** `StockMovement.quantity` held `"12.000"` and `Expense.amount` held `"40.00"` — node-postgres returns `NUMERIC` as text and that text went into the payload verbatim, with a comment at each site arguing for it. Rule 4 is about money coming FROM the ERP, where the destination is a `NUMERIC` column of arbitrary precision and a double in between can only lose. Outbound the destination is a field the ERP's schema calls a `decimal`, and `validation.ts` stores what it was sent without coercing: correct only while that validator keeps accepting a string, and 422 for every mirrored movement and every posted claim the day it tightens — the same shape as the leaked duplicate-key message, where correct behaviour rests on the platform not hardening something it should. `erpDecimal` now sends a number and refuses what a JSON number cannot name, which is not hypothetical: a draft of its own comment claimed every column involved was `numeric(14,2)`, and `crm.sample_transaction.quantity` is `numeric(16,3)` — 16 significant digits against a double's 15 — so the top band of that column is refused by name rather than sent approximately. Two further claims in the tests this replaced were false and are recorded as such: that the ERP's `StockMovement.quantity` is a `decimal(16,3)` "at the far end too" (the captured schema declares no precision at all, because `--store pg` has one JSONB table and no typed column there), and that a float64 round trip is how a quantity arrives as 24.999999999999996 (that is arithmetic; `JSON.stringify(Number("25.000"))` is `"25"`). The live gate now asserts `typeof` at the ERP's own storage — the previous check coerced, so it passed just as happily on the string. | us | **closed 2026-10-06** |
| **A claim's substance is frozen once it leaves draft, as of 0047.** `crm_category`, `amount`, `currency`, `incurred_on`, the snapshotted account codes, `description`, `receipt_url` and `rep_profile_id` could all be rewritten on an `approved` or `posted` claim with no state change and nothing objecting — so a claim approved for 120.50 could be edited to 1,205.00 and posted, with the approval still on the row, with its approver and its timestamp, attesting to a number nobody ever saw. `rep_profile_id` being writable was 0016's call-plan defect in the expense table: "a plan that can be re-pointed at a different rep after approval is not an approved plan." The rule is keyed on `OLD.state <> 'draft'` rather than being write-once, and that is what makes the one legitimate writer legal — `submitClaim` stamps the account codes in the SAME statement as `draft -> submitted`, so the row is still a draft when the trigger looks; write-once would have refused exactly that, and would also have left the nullable cost centre settable forever. A second trigger rather than an arm in 0044's, because `CREATE OR REPLACE FUNCTION` replaces a whole body and rebuilding 0044's from memory is how 0041 silently reverted 0038's guard. The frozen list is published as a SQL function and asserted against the table's real columns, because a typo'd name freezes nothing and fails nothing. `description` is frozen, which is a judgement: it is part of what an approver read, and annotating a decided record belongs in an append-only note beside it (0030's shape), not in rewriting the field the decision was given against. | us | **closed 2026-10-06** |
| **The endpoint cascade is closed too, as of 0048, and `crm.notification_delivery` now has no foreign key at all.** 0046 fixed the notification leg and called the endpoint leg "the identical defect, still open". It was: `ON DELETE CASCADE` meant deleting an endpoint erased the record of everything ever sent to it. The shape is 0046's — drop the key, copy what the row needs, let the trigger that makes the copies be the tenant guard — and the copies are `endpoint_channel` and `endpoint_url`, which 0046 deliberately JOINED on the grounds that "the endpoint is still joinable". That argument expired the moment the row could outlive it. It closes a second thing on the way: `updateEndpoint` refuses to repoint a url, arguing that doing so would carry the delivery history onto a different destination, and nothing in the schema said so — a copy taken at enqueue time cannot be re-attributed by anything. `secret_env` is NOT copied, because it names an environment variable and rotating which one an endpoint reads is a legitimate change; which is also why `claimDue` still joins the live endpoint to send, and therefore why the orphan hazard 0046 met had to be answered again for the second parent: the `due` CTE now requires both parents and `settleOrphanedDeliveries` reports the two kinds of orphan separately, since a missing notification means the payload cannot be rebuilt where a missing endpoint means the secret cannot be read. | us | **closed 2026-10-06** |
| **The destination is frozen and `kinds` has a vocabulary, as of 0049 — the two endpoint rules that only TypeScript was holding.** 0048 closed one of them halfway: a delivery row carries its own `endpoint_channel` and `endpoint_url`, so history written after it survives a repointed endpoint, but every row written BEFORE it read the destination through the foreign key — so a hand-written `UPDATE` would have left two indistinguishable populations of delivery records, one naming the wrong host. `channel`, `url` and `secret_env` are now frozen by a BEFORE UPDATE trigger, with the list published as a SQL function and asserted against the table's real columns (0047's shape: a misspelled frozen column freezes nothing and fails nothing). `secret_env` is frozen despite 0048 arguing that rotating it is legitimate, and the distinction is which rotation: pointing the row at a DIFFERENT variable changes which secret signs its pushes, where changing the VALUE that variable holds never touches the row. `channel` is in the list although the channel-dependent url CHECK already makes it unreachable, because it is frozen for the same reason url is and not as a consequence of url being frozen — a test asserts the trigger, not the CHECK, is what answers. The second rule: `crm.notification_endpoint.kinds` was a bare `text[]`, so `['call_plan_submited']` was accepted, matched nothing, and left an endpoint that was enabled, probe-able and subscribed to silence — 0034's dead endpoint with no probe failure to expose it, because the transport was fine. Adding the CHECK meant answering 0046's objection to a second copy of the vocabulary (widened three times already; a forgotten lockstep would refuse an administrator a kind the system was raising), so the list moved into `crm.notification_kinds()` and BOTH CHECKs call it — widening is one `CREATE OR REPLACE FUNCTION`. Narrowing is not, and the migration says so: replacing a function does not revalidate the constraints that call it, so a removal goes through `DROP CONSTRAINT` + `ADD CONSTRAINT` and the scan names the rows. One pre-existing test broke, correctly — it read the vocabulary by pattern-matching `'...'::text` out of the deparsed CHECK and saw a constraint that accepted nothing; it now hands the deparsed predicate back to Postgres to EVALUATE against every kind the code can raise, which is stronger than the string match was and indifferent to where the list lives. | us | **closed 2026-10-06** |
| **The probe cooldown and the probe budget are settable over HTTP, as one route.** Both numbers were reachable only from `psql`, which by the rule this repo holds itself to means unshipped: 0045 added a per-tenant hourly budget and 0034 a per-endpoint cooldown, and an administrator who found the pace wrong had no way to change it. `GET\|PUT /v1/admin/notifications/probe-limits` reads and writes them together because they are two rules applied in order answering one question — may I test this endpoint, and when? — and someone who finds the cooldown too slow will not guess the budget is a different page. `PUT` takes any subset, refuses an empty body, and reads current state first so changing the window does not reset the count. The legal ranges are deliberately NOT restated in the route — the setters own them, a second copy is a second thing to widen, and a test asserts the refusal carries the schema's own sentence rather than a paraphrase. | us | **closed 2026-10-06** |
| **All three clauses closed, and the third one by refusing what the row asked for.** The row wanted a horizon or a cap over `crm.notification_endpoint`, plus the probe-cascade refund and the unprunable `dead` delivery. Item 43 (0069) made an orphaned push `abandoned`, so retention reaches it. Item 44 (0070) detached the probes, so a deletion neither erases the record that a destination was tested nor refunds the hourly budget those rows are counted for — and moved the cooldown onto the url, where that bypass actually lived. Item 45 (0071) answered the bound with a **cap** and refused the horizon in so many words: `crm.record_config_change` does not fire on DELETE, so a sweep that removed configuration would be the one write in this schema nobody signed, and it would delete the row that explains a surviving delivery's copied url. The cap is `crm.notification_policy.max_endpoints` (50 by default, 500 ceiling), counted under 0045's advisory lock, BEFORE INSERT only so a tenant over a cap it has just lowered can still tidy up, and refusing with both ways out in the sentence. | us | **closed 2026-10-13** |
| **Both halves closed, and the premise that deferred one of them had expired.** `normaliseKinds` dedup'd and sorted in TypeScript while `notification_endpoint_kinds_known` only checked containment, so `ARRAY['x','x']` was legal from SQL — recorded rather than fixed because it "matters only for comparing endpoints, which nothing does yet". Item 45's cap then told an administrator to re-enable a disabled endpoint that already points where they want, which is an instruction to compare. Item 46 (0072) gives the database `crm.normalise_notification_kinds`, a trigger on insert and update, a validated CHECK behind it, and the same normalisation inside the amendment log — without which a reordering would have written a log row claiming a change and then normalised to what was already there. It also drops `crm.notification`'s `UNIQUE (tenant_id, id)`, which nothing had referenced since 0046 and which cost an index on every inbox write; the exception list in `composite-fk.contract.test.ts` is now empty, which is the stronger assertion. | us | **closed 2026-10-13** |
| **An ERP tenant deletion now really erases that tenant, and as of migration 0050 this CRM stops when it does.** Found by reading `origin/main` on 2026-10-06, 11 commits ahead of the checkout this repo builds against. The ERP's ADR-0316 to ADR-0320 give a tenant serving its own activated manifest a Postgres schema of its own, drop it on a GDPR Article 17 deletion, compose a tombstone from attestations and anchor it — closing, in that ADR's own words, a flow that issued a signed `TombstoneRecord` while "every row of the tenant's actual business data survived": the tombstone "was not incomplete. It was false, and it was cryptographically signed." The CRM holds that tenant's `product_snapshot`, `rep_snapshot`, `account_snapshot`, its `crm.outbox` rows, its `crm.expense_claim` rows carrying `erp_ledger_account_code`, and its `crm.erp_service_principal`. Nothing listened, no route and no job knew the concept, and the scheduler kept polling a tenant that no longer existed — so the ERP's proof was true about the ERP and false about the system holding copies of the same personal data. This is the identical defect ADR-0316 describes, one system over, and it is not something the ERP can close for us: it needs a deletion signal we can receive (the webhook producer Q9 is waiting on is the obvious carrier) and a decision about what a CRM tenant-erasure proof commits to. `tenant-lifecycle` is an ERP package; `crm.tenant` is a registry nothing references. WHAT CLOSED IT: `tenant_deletion_watch` reads `GET /v1/platform/tenants/{id}/tombstones` daily and gets one of three answers — `deleted` (a `tenant_deletion` tombstone in hand), `live` (200 and no such tombstone, an AFFIRMATIVE not-deleted) or `unknown` (403, 404, 503, a timeout, an unparseable body). Nothing infers a deletion from an empty list, a 401 or a vanished schema, and nothing reads a refusal as a clean bill of health: every check lands in `crm.tenant_deletion_check` with its reason, because a fail-closed signal that silently never fires is worse than none. The read is possible at all because of a property of the ERP worth recording — the tenant row is retired AFTER the deletion pipeline commits, and the request path never consults `meta.tenants` to authenticate, so a per-tenant token still works after its tenant is gone. A confirmed tombstone sets `crm.tenant.status = 'erp_deleted'`, which the scheduler's own `WHERE status = 'active'` turns into "every job stops" at one point rather than seven; the API refuses in `resolvePrincipal` with its own `tenant-deleted` problem type, so an offline client stops retrying instead of reading it as transient permissions. A CHECK pairs the status with the receipt so no prompt can quarantine a field force with one word, a second CHECK refuses a `data_subject_erasure` tombstone in that column (it is ONE person, in a tenant otherwise alive — reacting to it would stop a working tenant the first time an employee asked to be forgotten), and a trigger makes the mark terminal with the evidence write-once. | us | **closed 2026-10-06** |
| **Q1's answer is half-built: there is no nightly orphan check — BUILT by decision item 39.** The answer was "3-degraded. No FKs; ACL-enforced integrity **plus a nightly orphan check**", and `crm.referential_check_run` had existed since migration 0005 to hold its results with nothing writing it for sixty-one migrations. This row recorded the reason honestly and it was right about the design it was objecting to: checking the SNAPSHOTS against the ERP would report an orphan count that is always non-zero, because the ERP keeps no per-record tombstone and snapshot drift is reconciled by `deleteStale`. It was wrong that there was nothing worth checking. The check that earns its place runs the other way round — the CRM's own operational rows against the CRM's own mirror, which the ACL validated against on write — so a row its own snapshot cannot resolve is exactly 0005's two cases and neither is expected. 0066 adds the register that makes it complete (`crm.erp_reference_register`, 23 columns, completeness derived from `pg_catalog`), the fail-closed rule that makes it honest (`unverifiable` counts nothing against a mirror too stale to trust), the scheduler's tenth job, the notification, and the route. The live gate ran it against the real ERP: `references=10 clean=10`, with `sample_lot.erp_item_id` resolving `checked=1` against a mirror the live ERP filled. What remains is seven references with no mirror, each carrying the question it is waiting on — which is item 39's open list, not this row's. | us | **closed 2026-10-12** |
| **Migration 0001's claim and its grant — BOTH DELETED by decision item 42(a).** The precondition said "the CRM reads ERP master data over SQL and grants itself SELECT on that table", which was never true: every read goes over HTTP through `ErpClient` (Q5's "entity names, not tables"), and the only occurrences of that table's name in `packages/` are two tests quoting an ERP unique-constraint message. The ERP's ADR-0314 made the path actively wrong besides. Both grants are now REVOKED rather than merely absent — 0001 is a DBA migration that runs every deploy, so deleting the GRANT lines would have left the privilege standing on every already-migrated database — and `schema.contract.test.ts` asserts `crm_app` holds NOTHING in `meta`, where it used to assert `["SELECT"]`. This row asked "whether the precondition should check something else instead" and it does: the subject narrows from one table to the SCHEMA, because a CRM migrated beside the wrong database would serve reps and queue writes to an ERP whose data is elsewhere, with nothing downstream saying so. | us | **closed 2026-10-13** |
| **The live gate records which ERP it verified against — ANSWERED by decision item 42(b).** This row said "printing the ERP's commit in the gate's output costs one line; deciding whether a stale checkout should FAIL it is the actual question". Three states, three answers: DIRTY is refused (the output would name a commit that is not what ran, so the evidence is unreproducible by anybody including us); BEHIND its own local `origin/main` is WARNED, because freshness needs a fetch this gate must not require and a CI runner would fail for a reason unrelated to what it tests; no git at all is reported as unknown rather than skipped. The first run under the rule printed `CrossEngin 92cfc09e288a … clean checkout` and warned that it is STILL eleven commits behind — this row's own observation, now made by the gate rather than by somebody reading it afterwards. | us | **closed 2026-10-13** |
| **The CRM has the vocabulary as of migration 0051, and 19 of its 39 tenant-scoped tables are now VISIBLY undecided rather than silently so.** 0050's own header says why: `crm.expense_claim` may be a statutory accounting record, so a deletion that destroys it is as wrong as one that keeps everything, and the CRM cannot decide that for itself. The ERP solved the same shape with `retentionObligation` on a `DeletionAttestation` — "we did not delete this, and here is the law that says so" — and ADR-0316 is worth quoting on what it costs to lack it: the contracts were already right and "there was nothing that could PRODUCE the truth to put in it". The CRM is in that exact position one layer out. What is owed is a per-table decision (erase, retain-with-obligation, or anonymise) and something that composes those into a proof a data subject could be shown. Until then a stopped tenant's rows sit indefinitely, which is a lawful holding position and not an answer. WHAT CLOSED IT: `crm.data_disposition`, one row per tenant-scoped table saying `erase`, `retain` with a lawful basis, or `undecided` with the question — built on ADR-0317's rule verbatim, and complete by construction rather than by diligence. `crm.undeclared_tenant_tables()` is derived from `pg_catalog`, the migration refuses to apply while it is non-empty, and a test fails the day a new tenant-scoped table arrives without a decision. `undecided` is first-class for the reason that makes the whole design work: a table with no row is silence and refuses with "nobody looked at this", where a declared `undecided` refuses with the QUESTION, which is the difference between a bug and an agenda item. The five overlapping obligation codes are the ERP's own spellings and `verify-live-erp.sh` greps the ERP's source to keep them that way; `drug_sample_custody` carries no period because the period is jurisdictional and lives in the row's note. `crm-erasure plan` produces a plan and NEVER a tombstone — composing one before anything is erased would be ADR-0317's "correct proof of a false claim" — and it is a CLI rather than a route because 0050 makes the tenant's own API refuse every request for it, which is correct and leaves no HTTP surface that may answer. WHAT IS STILL OPEN is now two separable things, below: the 19 answers, and the execution that earns a tombstone. | us + Compliance | **closed 2026-10-06** |
| **CLOSED by decision item 51 (migration 0075) — this row named the change and 0075 is it.** The row said: "Closing it means making the registry authoritative — refusing an unlisted tenant at the API and requiring provisioning to write the row — which is a real change with a migration path, and making it a side effect of adding a deletion signal would have been the wrong way to land it." 0075 lands it on its own: every tenant-scoped table references `crm.tenant (tenant_id)`, so an unlisted tenant cannot hold a rep and therefore cannot be served — the refusal is structural rather than a predicate in `resolvePrincipal`, which is stronger, because it also closes the psql prompt and the scheduler. Provisioning writing the row is the same fact from the other side: nothing else can write a tenant's first row. And the MIGRATION PATH the row insisted on is the backfill, which is why 0075 does not refuse: it derives existence from the data and infers only `status = 'active'`, the one value that is not a regression. Item 47's `verify-tenant-registry.sh` had closed the invisible half by naming every tenant with data and no registry row; its control is now inverted, because such a row cannot be planted. The fail-open test that pinned the old default was rewritten rather than deleted: "cannot be unlisted at all while it has a rep". | us | **closed 2026-10-31** |
| **The window is a day, and a poll is the wrong mechanism for this.** `tenant_deletion_watch` runs every 24 hours, which is argued in `jobs.ts` rather than defaulted: a tenant deletion is a deliberate four-eyes human act at the other end, not an event that arrives in bursts, and every tick is an HTTP round trip per tenant to a route that answers an empty list almost always. What a day costs is bounded and worth stating plainly: up to 24 hours in which this CRM keeps serving reps, pushing webhooks to third parties and polling snapshots for a tenant whose controller has ended the relationship. If that window ever needs to be minutes the answer is not a tighter poll — it is the webhook producer Q9 is waiting on, which would make this job the fallback rather than the signal. Recorded together with Q9 because they are one decision. | us + Platform | _set a date_ |
| **Stopping a tenant stranded its queued work — SETTLED by decision item 41.** This row named exactly what was cheap and what was not: "a settlement that says 'abandoned because the tenant was deleted' is cheap, and whether these rows should then be destroyed or retained is the decision that is not." 0068 does the cheap half. `abandoned` is a FIFTH state on both tables rather than a `dead_reason`, because `dead` is the state the dead-letter history keeps, the listing offers for RETRY, and the alarm counts — and that alarm raises `erp_write_failed` at a rep, so marking these `dead` would notify the reps of a tenant that no longer exists about writes nobody will ever make. It is settled in the SAME TRANSACTION that stops the tenant, so there is no window, with 0067's platform work as the backstop for rows stopped earlier or by hand; a trigger makes the state terminal rather than leaving it terminal by reachability. The retention question is untouched and stays `undecided` in `crm.data_disposition` where it already was — a settlement is a state, not a retention decision, which is why this row closes and that one does not. | us | **closed 2026-10-13** |
| **Nineteen tables need a decision from somebody who is not an engineer.** They are declared, each with its question, and `crm-erasure questions` prints them: the drug-sample custody chain (`sample_lot`, `sample_holding`, `sample_transaction`, `sample_count`, `sample_count_line`, `disposal_obligation`), third-party HCP data (`visit`, `visit_product`, `call_plan_target`), employment and access records (`rep_profile`, `rep_role`), signatures and the log of who read them (`attachment`, `attachment_blob`, `attachment_access`), the queue (`outbox`, `outbox_dead_letter`), planning (`call_plan`, `call_plan_product`), and `notification_delivery` — which 0046 gave a two-year horizon precisely because it is "evidence about a disclosure" to a third party, so that argument says retain where the deletion says erase. Two are genuinely hard rather than merely unanswered: `rep_role` is the append-only grant history that makes every approval in this schema attributable, so erasing it would leave the RETAINED expense approvals unattributable — it is bound to whatever `expense_claim` is; and `visit` is the one place anonymisation (drop the HCP identity, keep the aggregate) may be the right answer instead of either, which is why no `anonymise` disposition was invented ahead of the decision. Nothing in this schema is a legal opinion: the decided rows say `decided_by = 'crm:0051'`, meaning the migration decided the engineering-obvious ones and any of them can be overridden by a deployment whose counsel disagrees. | Compliance | _set a date_ |
| **A plan became a proof as of migration 0052: the executor erases, attests per table, hashes and commits it all in one transaction.** 0051 stopped at a plan for ADR-0317's reason — "a proof over a scope assembled from nothing is a correct proof of a false claim" — and this is the other half of the ERP's shape, built on its three outcomes (`erased` with a count, `nothing_to_erase` with no figures, `retained` with an obligation and a reference) and its rule that assembly REFUSES while a table in scope has not attested. One divergence, stated rather than drifted: ADR-0317 forbids scope on a `retained` attestation and that is right, but `rows_retained` is a different figure — it answers "what do you still hold about me" — so it is present there and forbidden elsewhere. A `retain` disposition over an EMPTY table attests `nothing_to_erase`, because the outcome describes what was found and done rather than what the register decided. Two hashes, both domain-tagged, neither using `JSON.stringify` (its key order is insertion order, so a list rebuilt by a later reader could fail to verify) and with absent fields marked rather than omitted, because omitting them lets a value moved between two fields collide. Four-eyes in three places: the CLI, the assembler and a CHECK. Append-only with NO exception, unlike `crm.rep_role`'s one permitted update — a receipt has no second state, and rewriting one with its hash recomputed would produce a consistent proof of a claim nobody made. And it may only exist for a tenant the ERP deleted, citing that tenant's own ERP tombstone, so a CRM tombstone implies a stopped tenant implies an ERP tombstone. THE TWO GUARDS THE FK GRAPH FORCED, both found by reading `pg_catalog` rather than reasoning: a retained table may not reference an erased one (a RESTRICT edge refuses the delete, loudly; a CASCADE edge DESTROYS the retained child with no attestation while the receipt claims it was kept — and `visit_product -> visit` and `call_plan_product -> call_plan` are both CASCADE); and children are deleted before parents, explicitly even where a cascade would do it, because a child removed by its parent's cascade reports zero rows erased while its rows are gone and that zero goes into a hash. | us | **closed 2026-10-07** |
| **`withTenantContext` refused a caller's open transaction as of today, and my own diagnosis of why it could not was wrong.** The defect was real: it issued a bare `BEGIN` and a bare `COMMIT`, Postgres makes a nested `BEGIN` a no-op with `WARNING 25001`, so the `COMMIT` ended the CALLER'S transaction and a later `ROLLBACK` undid nothing — found when 0051's contract suite wrapped its mutations in a transaction for isolation and the rollback silently committed instead, redeciding nineteen retention dispositions for every test that ran afterwards while the suite stayed green because the tests that would have noticed ran earlier. WHAT I GOT WRONG when opening this row: I wrote that "detecting it is not cheap" because "Postgres offers no SQL for 'am I in a transaction block', and node-postgres does not surface the backend's `ReadyForQuery` transaction status". The first half is true and the second is false — I asserted it from reading rather than from measuring. `getTransactionStatus()` is a PUBLIC method on node-postgres's `Client` (pg 8.23, `lib/client.js:778`) returning exactly that status byte, and a probe against a real connection produced every value: `I` idle, `T` in a transaction, `E` in a failed one. It is absent from `@types/pg`, which is the only reason it needs a cast and probably the reason I believed it was not there. A second deterministic signal exists too — Postgres emits `WARNING 25001` on the nested `BEGIN`, delivered before the query resolves — and is not used, because one measured mechanism beats two. IT REFUSES RATHER THAN NESTING with a `SAVEPOINT`, on two grounds: the tenant GUC is set with `is_local = true` so it lives for the transaction, and nested it would still be set after the inner block returned, silently confining every later statement the caller believed was unscoped — wrong rows instead of a wrong commit; and callers read this function as "my work committed under this tenant's RLS", where nested it could only promise "staged in somebody else's transaction". And the mechanism was already documented in this repository: `ClientAlreadyInTenantContextError` in the expense sweeper states it exactly and has since that sweep was built — it guarded one caller, while the function issuing the `BEGIN` and `COMMIT` had none. Both stay, layered: the sweeper's proxy question answers earlier with a better-aimed sentence, this one catches a caller's own `BEGIN` that no GUC reveals. | us | **closed 2026-10-06** |
| **`planTenantErasure` had to be split in two, and the bug that forced it was caught by the guard landed hours earlier.** The executor opens one transaction for the whole erasure and called `planTenantErasure` inside it; that function wrapped its row counts in `withTenantContext`, whose `COMMIT` would have ended the executor's transaction — committing the erasure and never writing the receipt, which is precisely the failure the atomicity exists to prevent. `TransactionAlreadyOpenError` refused it instead, in the first increment that exercised the guard for real. The fix is two entry points rather than one that guesses: `planTenantErasure(client)` wraps, `planTenantErasureWithin(tx)` requires the context, named after the ERP's `appendWithin(tx, …)` which exists for the same reason. The `…Within` form ASSERTS the context rather than trusting the caller, and that assertion is why it is safe to be public: every count is of a table under FORCE row-level security, so a client without the context does not fail — it answers ZERO for every table, and a plan reporting nothing to erase is the worst wrong answer available here. | us | **closed 2026-10-07** |
| **The erasure is per table and the ERP's is per subsystem, so neither proof covers what the other holds.** ADR-0317 attests across six subsystems — `tenant_schema`, `shared_tables`, `object_storage`, `backups`, `search_indexes`, `caches` — and this CRM attests across 41 tables. Both are complete about themselves and neither says anything about the other, so a data subject asking "what became of my data" gets two receipts, each true and each silent about half the answer. Nothing joins them: our tombstone cites the ERP's id, which is a pointer and not a composition, and no reader can check that both exist without being told to look in two systems. What is owed is a decision about which document is authoritative — a combined attestation on the ERP side with the CRM as a seventh subsystem would be the clean shape, and it needs the ERP to offer a way in that today's `POST /v1/platform/tenants/{id}/delete` does not. Recorded now rather than later because the gap is structural and invisible: both sides look finished. | us + Platform | _set a date_ |
| **The guard exists; the attestation waits for something that can produce one — CLOSED by decision item 50.** This row asked for a subsystem attestation and the guard that refuses a tombstone without it. 0074 builds the guard: `crm.attachment.storage_backend` references a registry whose CHECK demands, per backend, either the table whose attestation destroys its bytes or the subsystem it owes one under; `crm.uncovered_storage_backends(tenant)` derives the gap from the tenant's own rows and REFUSES rather than answering zero without the context; and an uncovered backend refuses both the plan and `assembleTombstone`. The attestation FORMAT is not built, and that is the decision rather than the omission: the field that matters in it can only be written by something that can destroy objects, and a record shape with no producer is the fifth built-and-unreachable thing here. What the guard buys is that the first deployment to register an object store cannot sign a receipt until somebody writes it. The orphan it CANNOT see — an object in a bucket with no attachment row, which 0033's header predicts an S3 store will produce — is the sweeper that header already asked for, and is named in item 50 so this guard is not mistaken for covering it. | us | **closed 2026-10-31** |
| **A DELETE undid the whole deletion chain, and 0053 closed it.** Found by reading 0050 to 0052 back together rather than by a failing test — every suite was green. 0050's terminal trigger was `BEFORE UPDATE`, so `DELETE FROM crm.tenant WHERE tenant_id = …` succeeded as `crm_app` and did three things, all measured before the fix was written: the API SERVED THE TENANT AGAIN, because `resolvePrincipal` LEFT-joins the registry and treats a missing row as "serve normally" — the fail-open argued at length in 0050 and pinned by a test, which is sound and is exactly what makes removing the row an UN-stop rather than a nuisance; the 0052 receipt was ORPHANED, since its trigger checks the registry at INSERT and nothing after and the catalog had ZERO constraints pointing at `crm.tenant`, so the chain "a CRM tombstone implies a stopped tenant implies an ERP tombstone" became false retroactively with the proof still verifying; and `TRUNCATE crm.tenant` did it to every tenant at once, because a statement-level truncation fires no row trigger. THREE LAYERS, because the three holes differ and any one left open re-opens the bypass: the trigger fires on DELETE too (a live tenant's row stays deletable — not a blanket append-only); a BEFORE TRUNCATE statement trigger refuses truncation, and the reachable path for it is CASCADE, since plain TRUNCATE is already refused by the new key; and `crm.tenant_tombstone.tenant_id` references the registry ON DELETE RESTRICT — the first foreign key into `crm.tenant` in this schema's history, RESTRICT rather than CASCADE because cascade would make the delete succeed and take the receipts with it. The trigger is the layer doing the work today: the key pins only an ERASED tenant, where the trigger pins a STOPPED one, which is every deleted tenant until somebody runs the erasure. Four test suites' cleanups broke, correctly, and each now turns the guarantee off by name through one shared helper rather than finding a statement that happens to work. | us | **closed 2026-10-07** |
| **Detectable at last, and still not prevented.** 0053 stopped a stopped tenant's registry row being removed; it did not make a tenant with data and no registry row impossible, and such a tenant is served by the API and watched by nothing. Item 47 (0073) builds the second of the two routes this row named: `crm.tenants_with_data()` derives the tenant set from `crm.data_disposition` in one statement and **refuses a caller RLS confines** rather than answering zero, `crm.unregistered_tenants()` is the defect as a query, and `scripts/verify-tenant-registry.sh` is the privileged caller — with its own control, and reporting rather than fixing, because provisioning decides a display name and a status. The first route, a foreign key from every tenant-scoped table to the registry, is what would make it IMPOSSIBLE; it is a change to forty-odd tables plus every fixture that invents a tenant id, and it stays open as its own row below. | us | **closed 2026-10-13** |
| **The receipt attested about the table it was written into, and 0054 took it out of its own scope.** Found by reading 0052 adversarially a day after shipping it; every test passed. Measured, both halves: the first erasure's receipt said `tenant_tombstone: nothing_to_erase` from inside the transaction that INSERTS a row into it — false by the time it committed, with the content hash committing to it — and said the same about `tenant_tombstone_attestation`, into which that transaction writes 41 rows. Run it twice and those two tables attested `retained` with counts of 1 and 41, counting the FIRST receipt, the second figure wrong the moment it landed because there were then two. So two signed receipts about one tenant disagreed about one table for purely structural reasons. This is the subsystem's own failure mode turned inward: ADR-0317's "a correct proof of a false claim", except self-falsifying, which is worse because the hashes verify and nothing looks wrong. THE FIX IS NOT A NEW DISPOSITION — `retain` under `deletion_evidence` is right for those tables and 0052 got that part right; it is the SCOPE, and `is_receipt_store` marks them in the register while a receipt neither counts them nor speaks about them. Faithful to the mirror rather than a deviation: the ERP's six subsystems do not include its own tombstone store either. A receipt store cannot be dispositioned `erase` by CHECK, because an erasure would destroy the proof of itself — the one row in this register that is arithmetic rather than a jurisdictional judgement a deployment may amend. THE EXCLUSION IS DECLARED ON THE RECEIPT AND INSIDE ITS HASH, which is 0051's insight one level in: a declared "deliberately silent about this" is not silence, and without it a reader comparing 41 register rows to 39 attestations finds a discrepancy with no explanation. AND THE MANIFEST FORMAT IS NOW VERSIONED, STORED AND VERIFIED BY: adding the list changed the format, and a receipt whose stored hash no longer recomputes is indistinguishable from a tampered one, so `v1` receipts stay verifiable under the rules they were made with, the version sits inside the hashed bytes as well as beside them, and there is no backfill — re-hashing a stored receipt under a new format would produce one that verifies and was never signed by the people it names. | us | **closed 2026-10-07** |
| **Nothing re-verifies a stored receipt — ANSWERED by decision item 40.** This row named the blocker rather than guessing at it: "a receipt that no longer recomputes is either a bug in our own canonicalisation or evidence that somebody with database access rewrote a deletion record, and those want very different responses… a job that cried wolf about its own hashing bug would be worse than no job." The two are told apart by a KNOWN-ANSWER SELF-TEST — a committed vector per manifest version, hashed before any stored row is read — plus the cohort: a self-test failure means this build cannot hash and NOTHING is called tampered; a whole version failing is a format change shipped under an existing version number; some failing while their siblings pass is a rewritten row, which no hashing bug can produce. 0067 adds the four verdicts, the sweep, the route, and the thing the job could not exist without: `crm.platform_job`, because a receipt belongs to a tenant that has been ERASED and `activeTenants` is `status = 'active'`, so no per-tenant job could ever reach one. The deployed binary ran it against the real ERP with its self-test recorded `ok,ok`. What remains is that the CRM has no platform NOTIFICATION channel — a `tampered` finding reaches a log line, a row and a route, and giving it one means deciding who the deployment's operator is in a multi-tenant product. | us | **closed 2026-10-12** |
| **THERE IS A CLIENT, AND IT IS A FIRST SLICE.** This row said THERE IS NO CLIENT for most of the project's life, in capitals, because a great deal of the system existed to serve a consumer that did not exist — device-minted ids (0012/0017), the per-row sync batch, the signature capture, the staleness question. `apps/field` now consumes them: sign in, see my accounts, record a visit with no network, watch it sync, read a refusal. Verified by `pnpm client:verify` — 315 checks across SIX browser profiles, taken offline mid-session, against the real API binary, counting rows in Postgres. Disbursements and their signatures landed next (item 26), then rep-to-rep transfers and the two shared-device defects they exposed (item 27), then the cycle count and the three schema changes it needed (item 28), then write-offs and the date a disposal was recorded on (item 29), then the return to a warehouse and the first write the ERP must hear about (item 30), then the warehouse list that made a return possible for stock a colleague handed over (item 31), and then the disposal policy — the first administrative screen, and the record of who changed it that 0023 left unbuilt (item 32) — and the configuration history beside it, which is 0061's generic attribution log on screen for an administrator (item 34), and the approval queue for the two changes that take two people (item 35). **What is NOT built is still most of the product**: call plans and their approval, expenses and receipts, notifications, the manager's team views, and every admin surface but those three — roughly 70 of the 113 routes have no screen. Capacitor packaging, iOS Safari and push are untouched. The shape question the row used to pose is answered: a PWA, framework-free, wrappable. | Product | _set a date_ |

| **ACME is tested nowhere, and the first deploy is the first certificate.** The edge IS exercised now — CI brings Caddy up and it serves `/healthz` over TLS (`ok: caddy serves the api over TLS`, run 37655061713) — but against `DOMAIN=localhost` with Caddy's internal CA. Issuance over ACME against a real domain has never happened, and it is the last part of the stack where that is true. In this sandbox even the container could not start: Docker Hub answered 429 to every anonymous pull of `caddy:2`, so `CRM_SMOKE_SKIP_CADDY=1` exists and prints that it was used. | Platform | _set a date_ |

> The deadlines in the original table (8–26 September) all lapsed before the answers came
> in. They are left blank above rather than back-dated.

## References

- `docs/ERP_INTEGRATION_REPORT.md` — the full survey this ADR rests on. Read §13 (Risks
  and gaps) before reviewing this decision.
- `../CrossEngin/CLAUDE.md` — the accurate current state of the ERP. The ERP's
  `README.md` is badly stale (claims 51 packages / 119 tables / 5,768 tests / 1 app;
  actual 82 / 139 / ~9,285 / 3).
- `../CrossEngin/packages/kernel/src/bootstrap/meta-schema.ts` — the 139-table catalog.
- `../CrossEngin/packages/operate-runtime/src/compile.ts` — manifest → live API.
- `../CrossEngin/packages/operate-runtime-pg/src/{entity-ddl,column-plan,tenant-context}.ts`
  — composite FKs, RLS context, additive migration.
- `../CrossEngin/packages/operate-runtime/src/write-effects.ts` — the GL engine.
- `../CrossEngin/apps/operate-server/src/{principals,cli}.ts` — auth model and deployment flags.
- CrossEngin ADR-0002 (Multi-Tenancy Model) — **still *Proposed*, and does not describe the
  running system**: it specifies schema-per-tenant; the code is shared-schema + RLS.
- CrossEngin ADR-0279 (tenant-scope audit), ADR-0283 (emitter reconciliation),
  ADR-0284 (dead entity emitter removal).
- RFC 9457 — Problem Details for HTTP APIs.
- Martin Fowler / Eric Evans — anti-corruption layer; transactional outbox pattern.
