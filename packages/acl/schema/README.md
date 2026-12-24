# ERP schema baseline

`baseline.json` is a captured `GET /v1/meta/schema` from a real `operate-server`
serving `pack-erp-core` — **59 entities**, captured 2026-12-24 by `scripts/verify-live-erp.sh`
against CrossEngin `02448069` as the CRM's ERP agent (docs/ADR-0024). It was 51 before the ERP added
`BankAccount`, `BankStatementLine` and `PaymentBankLine`, and 54 before it added `Activity` and the
recruiting entities `Candidate`, `Interview`, `JobApplication` and `JobOpening`. It exists so CI can run the drift check
without reaching a live server, and so a change in the ERP's served shape arrives
as a reviewable diff rather than as a filter that quietly starts returning the
wrong rows.

The first version of this file was hand-written and covered two entities. That is
worth saying because of what it cost: it declared `updated_at` filterable and
sortable on every entity, and six `PollingChangeSource` tests passed for the life
of the project against code that throws `UnsupportedFilterError` for every entity
the real ERP serves. **No entity the ERP serves declares `updated_at` at all.** A
fixture that is not a capture is a second opinion about reality, and the tests
believe it.

## Refreshing it

The ERP's shipped compose runs `--credential-login`, so the capture is taken AS THE CRM'S ERP
AGENT (docs/ADR-0002), with its `cea_…` key. The capture includes a `viewer` block, so it records
which roles it was taken under — the agent's, never an administrator's. The easiest way to get a
running ERP with an agent is the live gate, which does all three steps against the ERP it boots:

```bash
LIVE_RECAPTURE_BASELINE=1 ./scripts/verify-live-erp.sh
```

By hand, against an ERP you already run:

```bash
# 1. Regenerate the types from the live server (the key names its own tenant).
ERP_BASE_URL=… ERP_AGENT_KEY=cea_… pnpm --filter @crm/acl erp:codegen

# 2. Re-capture the baseline itself, so CI's drift gate sees what you saw.
curl -fsS -H "x-api-key: $ERP_AGENT_KEY" -H "x-tenant-id: <the tenant id in the key>" \
  "$ERP_BASE_URL/v1/meta/schema" | jq -S . > packages/acl/schema/baseline.json

# 3. Regenerate from the baseline, so the committed bytes are the ones CI compares.
pnpm --filter @crm/acl erp:codegen:baseline

# then commit both, with the diff reviewed.
pnpm --filter @crm/acl erp:codegen:check   # the gate CI runs
```

Put the key in a shell variable read from a file rather than typing it on a command line, which
lands in shell history.

Step 3 used to be load-bearing for a worse reason: the generated header named the
file it was produced from, so a live `erp:codegen` and the baseline gate emitted
different bytes for an identical schema and `--check` reported DRIFT while printing
two identical `SCHEMA_SHA256` values. The header no longer carries provenance —
the hash is the input's identity — so a live refresh and a baseline refresh now
produce the same file when the schema matches. Step 3 remains in the list because
it is free and it is what the gate compares.

**Read the diff, do not just accept it.** The dangerous change is a field leaving
`filterableFields`: the ERP ignores a non-filterable filter param silently rather
than rejecting it, so every query relying on that filter starts returning *more*
rows than it asked for, with no error anywhere.

## What the capture actually says

Three measured facts the CRM is built around. Each is a property of the ERP, not a
choice of ours, and each one broke something before it was known:

- **`updated_at` is served on nothing.** 0 of 59 entities declare it; 0 expose it
  as filterable. So there is no incremental polling against `pack-erp-core` at
  all. `PollingChangeSource` asks the schema and reports
  `mode: "full_sweep"` rather than sending a filter the ERP would drop — a silent
  fallback would recreate the ERP's own dropped-filter bug one layer up.
- **35 of 59 entities have no sortable fields whatsoever** (this line said 36 of 54; the 54-entity
  capture measured 35 too), so a `sort` on them
  falls back to the view's default order without saying so. Keyset pagination over
  an unsorted view can revisit and skip rows.
- **`CostCenter.code` is not filterable** — only `parent_id` and `manager_id` are.
  Asking for `?code[eq]=CC-SM` therefore returns the tenant's first cost centre
  and looks like a hit. This is why `packages/expense/src/posting.ts` refuses to
  build a `JournalEntry`: a cost centre resolved this way is silently the wrong
  one. `LedgerAccount.account_code`, by contrast, *is* filterable, so the debit
  account alone could be resolved over the API.

- **Slugs are served, not derived.** Each entity's `slug` is the path the ERP serves it at, and
  five had an old spelling the ERP now serves only as a deprecated alias with a `Deprecation`
  header (its ADR-0546: `currencys`, `journal-entrys`, `opportunitys`, `bill-of-materialss`,
  `activitys`; the entity carries it as `legacySlug`). The CRM reads the slug from this capture
  (`resourceSlug`) or from the tenant's served schema, and never requests a `legacySlug`.
- **Integer and decimal fields compare and sort as numbers** (the ERP's ADR-0333), so the ACL
  allows range filters and sorts on them, and refuses only a value that is not a plain decimal —
  which the ERP would not compare at all, answering `[ne]` with every row (docs/ADR-0024).

`baseline.json` is captured per tenant. With `--per-tenant-manifests` enabled a
tenant on a custom manifest is served a different entity set, so this file
represents the **boot pack** — the common case — and is not a claim about every
tenant. The client resolves each tenant's real schema at runtime.
