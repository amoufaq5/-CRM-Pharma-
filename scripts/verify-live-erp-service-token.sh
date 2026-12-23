#!/usr/bin/env bash
# THE OLDER, NON-DEFAULT CREDENTIAL PATH (docs/ADR-0002). This gate boots the ERP with
# `--jwks-url` trusting the CRM's own Ed25519 key set and drives the CRM's SERVICE TOKENS at it.
# A shipped ERP runs `--credential-login`, which the ERP's CLI refuses beside `--jwks-url`, so this
# arrangement exists only for an ERP deliberately run without credential login. The default
# gate is `scripts/verify-live-erp.sh`, which drives the CRM as an ERP agent.
#
# RE-RUN in docs/ADR-0021 §9, the first run since 0077 made the CRM refuse to mint as erp_admin.
# It passed (142 checks, 0 failures) once what it found was fixed (listed there), the sharpest that
# no single ERP role but erp_admin grants both what the CRM reads and what it writes, so a
# service-token tenant now carries secondary roles (0211). One check is still allowed to fail by
# LIVE_ALLOW_BASELINE_DRIFT=1: packages/acl/schema/baseline.json predates the ERP it was run against,
# and recapturing it is the agent gate's job. The fixture writes in `scripts/live-erp/seed.mjs` and
# `drive.mjs` still mint their own erp_admin tokens for the HARNESS (standing in for an ERP person),
# which the isolation rule does not cover.
#
# Run the CRM's ERP-facing code against a RUNNING CrossEngin operate-server.
#
# WHY THIS EXISTS. Everything about the CRM→ERP path was verified against the
# ERP's SOURCE and a captured schema: the Ed25519 service credential, the JWKS
# handshake, slug resolution, the silently-dropped filter the whole ACL is built
# around, both error shapes, and the outbox's three classifications. ADR-0001's
# open table said so in as many words — "no live handshake has happened — no ERP
# instance was available". Transcribing a verifier is not the same as satisfying
# one, and reading a handler is not the same as seeing the body it emits.
#
# This boots the real server on a throwaway database and does two things with it.
# Sections 1-9 drive the SHIPPED dist of @crm/credential, @crm/acl and @crm/relay
# at it as a LIBRARY. Sections 10-14 start the CRM's own `api` and `scheduler`
# BINARIES as processes and let them do the work — the gap ADR-0001's open table
# named in as many words: "the CRM's own api and scheduler binaries were not driven
# at the live ERP. The relay was driven directly."
#
# Nothing here mints its own ERP token, writes its own query string, classifies its
# own error, or drains the outbox by hand: a harness that did would verify the
# harness. The one token this file's helpers assemble themselves is the HUMAN login
# token, and only because there the CRM is the verifier and not the issuer — an
# external IdP is what it stands in for.
#
# Every check carries a CONTROL where one is possible, because this repo has been
# bitten four times by assertions that passed against inert behaviour — and once,
# in section 6, by one that FAILED while the code was correct, because a case's
# instrumented client was seeing a previous case's retry. "An
# unknown filter returns every row" is worthless without "a known filter returns
# fewer"; "a bad sort does not reorder" is worthless without "a good sort does".
#
# WHAT IT DOES NOT PROVE:
#   * Nothing about the ERP under load, concurrency, or more than one tenant's
#     manifest. One tenant on the boot pack is served here; a tenant on a custom
#     manifest (ADR-0001 Q11) has a different entity set and is NOT exercised.
#     The scheduler's per-tenant loop runs with exactly ONE tenant and ONE
#     instance, so neither tenant isolation inside a tick nor the claim/skip-locked
#     story for two instances is tested.
#   * Nothing about the jobs other than relay_drain, the snapshots and
#     notify_approvals. expiry_sweep, notify_prune, notify_dispatch and
#     expense_post all run in the first tick against the live database and are
#     observed to succeed; nothing is asserted about what they did, because the
#     rows they act on are not seeded. `notify_approvals` IS seeded — §10 leaves a
#     four-eyes proposal pending with a second officer who was never told, and its
#     deadline two days past — so §11 asserts the notice it raised, the escalation
#     beside it and the severity of each, rather than only the tick.
#   * Nothing about an RS256 human token. The stand-in IdP signs EdDSA, and RS256
#     is the format every real OIDC provider defaults to (jwt.ts supports it, and
#     only packages/api/src/jwt.test.ts exercises it).
#   * Nothing about ADR-0001 option (b)'s single-database arrangement. The ERP
#     gets its own database here, so the CRM's SELECT grant on
#     meta.operate_entity_records is still the stand-in from scripts/erp-fixture.sh.
#     Only the HTTP path to the ERP is live.
#   * Nothing about the ERP's GL, period locks or write-effects. The entities
#     driven here are the ones the CRM's own outbox touches.
#   * Nothing about TLS, a reverse proxy, or key rotation under live traffic. The
#     JWKS is served over plain HTTP on loopback.
#   * It is not a CI gate. It needs a Postgres cluster, a built CrossEngin
#     checkout and about a minute. Run it when the CRM->ERP contract changes.
#
# Usage:
#   ./scripts/verify-live-erp.sh                 # boot an ERP, run, tear down
#   CROSSENGIN_DIR=/path/to/CrossEngin ./scripts/verify-live-erp.sh
#
# /home/user/CrossEngin is treated as READ-ONLY throughout: it is read, built
# once if its dist is missing, run, and pointed at a throwaway database. Nothing
# in it is written.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ERP_DIR="${CROSSENGIN_DIR:-/home/user/CrossEngin}"

ERP_PORT="${ERP_PORT:-8788}"
JWKS_PORT="${JWKS_PORT:-8799}"
ERP_DB="${ERP_PGDATABASE:-erp_live1}"
CRM_DB="${CRM_PGDATABASE:-crm_live1}"
TENANT="${LIVE_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
ISSUER="${LIVE_JWT_ISSUER:-https://crm.test}"
AUDIENCE="${LIVE_JWT_AUDIENCE:-https://erp.test}"
# This gate used to default the CRM's ERP role to erp_admin, which the CRM now refuses to mint as
# (CRM_REFUSED_ERP_ROLES), and which the fence in packages/db/src/erp-isolation.contract.test.ts
# refuses a script to default to. The writes §6 drives are LeaveRequest's create, update and its
# four transitions, and the ERP manifest the CRM is pinned to (packages/acl/schema/baseline.json)
# grants every one of them to `hr_manager` and to no other role but erp_admin — so that is the
# default (docs/ADR-0016). LIVE_ERP_ROLE still overrides it.
ERP_ROLE="${LIVE_ERP_ROLE:-hr_manager}"
# hr_manager alone was the ADR-0016 premise, and the re-run refuted it (docs/ADR-0021 §9): the gate
# also syncs the warehouse list and writes StockMovements, which hr_manager is not granted, and no
# role but erp_admin grants all three. Since 0211 a service-token tenant carries secondary roles,
# minted after the primary one into `scope`, which the ERP reads as secondary roles (its ADR-0369).
# warehouse_clerk lists warehouses and items and creates StockMovements; erp_viewer reads what the
# library checks characterise (cost centres, the slug table). Space-separated here.
ERP_SECONDARY_ROLES="${LIVE_ERP_SECONDARY_ROLES-warehouse_clerk erp_viewer}"
for r in $ERP_ROLE $ERP_SECONDARY_ROLES; do
  case "$r" in erp_admin|platform_admin) echo "FAIL: the CRM refuses to act as $r (docs/ADR-0002)" >&2; exit 1 ;; esac
done
# The Postgres array literal for erp_secondary_roles, e.g. {warehouse_clerk}.
ERP_SECONDARY_ARRAY="{$(echo $ERP_SECONDARY_ROLES | tr ' ' ',')}"
# Exported here and not only before §10: the library driver in §9 asks which roles the CRM's token
# carries to tell a 403 that is RBAC from one that is a bad path.
export LIVE_ERP_ROLE="$ERP_ROLE"
export LIVE_ERP_SECONDARY_ROLES="$ERP_SECONDARY_ROLES"

export PGHOST="${PGHOST:-/var/run/postgresql}"
export PGUSER="${PGUSER:-postgres}"

WORK="$(mktemp -d)"
# Each phase of the binaries' driver appends "<checks> <failures>" here.
: > "$WORK/counts"
ERP_PID=""
JWKS_PID=""
# The CRM's own long-running processes (§10–§13). Every one of them is a listener,
# and a leaked listener does not fail the next run on the check that would name it
# — it fails four steps later on something that reads like a different bug. So each
# gets a variable the moment it is started and the trap kills all of them, pass or
# fail, the same way the ERP and the JWKS endpoint already do.
IDP_PID=""
API_PID=""
SCHED_PID=""
SINK_PID=""
DEV_SCHED_PID=""

fail() { echo "FAIL: $*" >&2; exit 1; }
ok()   { echo "ok: $*"; }

cleanup() {
  local code=$?
  [ -n "$ERP_PID" ] && kill "$ERP_PID" 2>/dev/null || true
  [ -n "$JWKS_PID" ] && kill "$JWKS_PID" 2>/dev/null || true
  [ -n "$IDP_PID" ] && kill "$IDP_PID" 2>/dev/null || true
  [ -n "$API_PID" ] && kill "$API_PID" 2>/dev/null || true
  [ -n "$SCHED_PID" ] && kill "$SCHED_PID" 2>/dev/null || true
  [ -n "$SINK_PID" ] && kill "$SINK_PID" 2>/dev/null || true
  [ -n "$DEV_SCHED_PID" ] && kill "$DEV_SCHED_PID" 2>/dev/null || true
  if [ "$code" -ne 0 ] && [ -f "$WORK/erp.log" ]; then
    echo; echo "--- last 25 lines of the operate-server log ---" >&2
    tail -25 "$WORK/erp.log" >&2
  fi
  # The CRM's binaries write their own diagnosis and then die; without this the
  # failure reads as "the gate timed out waiting for a tick".
  for log in api.err api.out sched.err sched.out sched2.err sched2.out sink.out sink.err; do
    if [ "$code" -ne 0 ] && [ -s "$WORK/$log" ]; then
      echo; echo "--- last 15 lines of $log ---" >&2
      tail -15 "$WORK/$log" >&2
    fi
  done
  rm -rf "$WORK"
  exit "$code"
}
trap cleanup EXIT

# Waits for a pattern to appear in a log a background process is writing, and
# gives up rather than hanging. A process that dies is reported as having died,
# which is the difference between a readable failure and a stuck gate.
#   wait_for_line <logfile> <grep -E pattern> <pid> <tries, half a second each> <what>
wait_for_line() {
  local log="$1" pattern="$2" pid="$3" tries="$4" what="$5"
  local i=0
  while [ "$i" -lt "$tries" ]; do
    if [ -f "$log" ] && grep -Eq "$pattern" "$log"; then return 0; fi
    kill -0 "$pid" 2>/dev/null || { tail -20 "$log" >&2 2>/dev/null || true; fail "$what: the process exited first"; }
    sleep 0.5
    i=$((i + 1))
  done
  tail -20 "$log" >&2 2>/dev/null || true
  fail "$what: nothing matching /$pattern/ within $((tries / 2))s"
}

# SIGTERM, then wait for the graceful stop the binary promises. Both processes
# drain an in-flight tick or request before exiting, so a check that reads their
# log must not read it while a tick is still writing to it.
stop_gracefully() {
  local pid="$1" what="$2" status=0
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" || status=$?
  echo "$status" > "$WORK/last-exit"
  [ "$status" -eq 0 ] || echo "    ($what exited $status)"
}

command -v node >/dev/null || fail "node not found"
command -v psql >/dev/null || fail "psql not found"
[ -d "$ERP_DIR" ] || fail "no CrossEngin checkout at $ERP_DIR (set CROSSENGIN_DIR)"

# Both ports must be free before anything starts. A leftover JWKS server from an
# earlier run keeps its own socket, this run's server fails to bind, and every
# token is then signed by a key the document on the wire does not carry — which
# surfaces four steps later as "the JWKS does not publish the key we just
# generated" and reads like a key-generation bug. Caught here instead, by name.
for port in "$ERP_PORT" "$JWKS_PORT" "$((JWKS_PORT + 1))"; do
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$port/" \
    && fail "something is already listening on 127.0.0.1:$port — stop it, or set ERP_PORT/JWKS_PORT"
done
ok "ports $ERP_PORT, $JWKS_PORT and $((JWKS_PORT + 1)) are free"

# ---------------------------------------------------------------------------
echo "--- 1. the CRM's own dist is current ---"
# The driver imports dist, not src. A stale dist would verify last week's ACL
# against this week's ERP and report a pass for code nobody is running.
(cd "$ROOT" && npx tsc --build) || fail "the CRM workspace does not build"
for p in acl credential relay db; do
  [ -f "$ROOT/packages/$p/dist/index.js" ] || fail "packages/$p/dist/index.js is missing after a build"
done
# The two BINARIES, by the path their package.json `bin` entries name and their
# compose services invoke — §10–§13 run these as processes, not as libraries.
API_BIN="$ROOT/packages/api/dist/bin/api.js"
SCHED_BIN="$ROOT/packages/scheduler/dist/bin/scheduler.js"
[ -f "$API_BIN" ] || fail "no built API binary at $API_BIN"
[ -f "$SCHED_BIN" ] || fail "no built scheduler binary at $SCHED_BIN"
ok "@crm/acl, @crm/credential, @crm/relay and @crm/db are built, and so are both binaries"

# ---------------------------------------------------------------------------
echo "--- 2. the ERP checkout is built, and a manifest of it is taken ---"
ERP_BIN="$ERP_DIR/apps/operate-server/dist/bin/operate-server.js"
MIGRATE_BIN="$ERP_DIR/packages/kernel-pg/dist/bin/crossengin-pg.js"
[ -f "$ERP_BIN" ] || fail "no built operate-server at $ERP_BIN — build the ERP checkout first"
[ -f "$MIGRATE_BIN" ] || fail "no built crossengin-pg at $MIGRATE_BIN"
# The ERP is somebody else's repository and this script only reads, runs and
# points it at a throwaway database. A name/mtime/size manifest taken now and
# compared at the end turns that from a promise into a check — cheap, and the one
# way a stray write would be noticed rather than assumed away.
erp_manifest() {
  find "$ERP_DIR/apps" "$ERP_DIR/packages" "$ERP_DIR/deploy" \
    -type f \( -name '*.ts' -o -name '*.json' -o -name '*.sql' -o -name '*.md' \) \
    -printf '%p %T@ %s\n' 2>/dev/null | sort
}
erp_manifest > "$WORK/erp-before.txt"
ok "operate-server and crossengin-pg are built ($(wc -l < "$WORK/erp-before.txt") ERP files fingerprinted)"

# WHICH ERP THIS RUN ACTUALLY VERIFIED AGAINST (ADR-0001 item 42).
#
# This gate is the strongest evidence in the repository and for most of its life it recorded
# nowhere which ERP it was evidence about. On 2026-10-06 the checkout was eleven commits behind
# `origin/main` and every "verified live" claim was made against an ERP two days stale — the claims
# survived, because the six ERP-side facts ADR-0001 depends on were re-read afterwards and were
# unchanged, but that was luck confirmed after the fact rather than a property of the gate.
#
# WHAT IS PRINTED AND WHAT IS REFUSED, which is the question the open row said had to be answered
# before the line could be added. Three different states, three different answers:
#
#   * DIRTY — uncommitted changes under the ERP checkout. REFUSED. The gate's output would name a
#     commit that is not what it ran, so the evidence is unreproducible by anybody, including us.
#     This is also the one state that can be caused by a previous run of this gate going wrong,
#     and §17 only checks it afterwards.
#   * BEHIND its own `origin/main`, if that ref exists locally. WARNED, not refused: freshness
#     needs a network the gate must not require, and a CI runner or an offline laptop would fail
#     for a reason unrelated to anything it was testing. The warning names the distance.
#   * no git at all, or not a repository. Reported as unknown rather than skipped silently — a
#     gate whose provenance line is absent reads exactly like one that was never added.
ERP_HEAD="unknown"
ERP_DIRTY="unknown"
if command -v git >/dev/null && git -C "$ERP_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  ERP_HEAD="$(git -C "$ERP_DIR" rev-parse HEAD)"
  ERP_SUBJECT="$(git -C "$ERP_DIR" log -1 --format=%s | cut -c1-60)"
  if [ -n "$(git -C "$ERP_DIR" status --porcelain)" ]; then
    ERP_DIRTY="yes"
    git -C "$ERP_DIR" status --porcelain | head -10 >&2
    fail "the ERP checkout at $ERP_DIR has uncommitted changes, so this run could not say which ERP it verified against. Commit or stash them."
  fi
  ERP_DIRTY="no"
  ok "verifying against CrossEngin $(echo "$ERP_HEAD" | cut -c1-12) — "$ERP_SUBJECT", clean checkout"
  # BEHIND is a warning, and only askable when the ref is already here: `git fetch` would make
  # this gate need the network and somebody's credentials.
  if git -C "$ERP_DIR" rev-parse --verify --quiet origin/main >/dev/null; then
    BEHIND="$(git -C "$ERP_DIR" rev-list --count "HEAD..origin/main" 2>/dev/null || echo 0)"
    if [ "${BEHIND:-0}" -gt 0 ]; then
      echo "    WARNING: this checkout is $BEHIND commit(s) behind its own origin/main, so every" >&2
      echo "    claim below is about an ERP that is $BEHIND commit(s) old. Not a failure — freshness" >&2
      echo "    needs a fetch this gate must not require — but date the evidence accordingly." >&2
    else
      ok "and it is level with its own origin/main, so the evidence is about the current ERP"
    fi
  else
    echo "    note: no local origin/main under $ERP_DIR, so this run cannot say how fresh it is." >&2
  fi
else
  echo "    note: $ERP_DIR is not a git checkout, so this run cannot record which ERP it verified." >&2
fi

# ---------------------------------------------------------------------------
echo "--- 3. a throwaway ERP database, migrated by the ERP's own applier ---"
psql -lqtA -F'|' | cut -d'|' -f1 | grep -qx "$ERP_DB" || createdb "$ERP_DB" || fail "createdb $ERP_DB failed"
# pg_uuidv7 is a C extension this cluster does not carry. The applier accepts a
# callable uuid_generate_v7() instead, which is the managed-Postgres path the ERP
# documents — so this is the supported fallback, not a workaround of our own.
if ! psql -d "$ERP_DB" -At -c "SELECT 1 FROM pg_proc WHERE proname='uuid_generate_v7'" | grep -q 1; then
  psql -d "$ERP_DB" -v ON_ERROR_STOP=1 -q -f "$ERP_DIR/deploy/supabase/00-uuidv7.sql" \
    || fail "could not define uuid_generate_v7() in $ERP_DB"
fi
PGDATABASE="$ERP_DB" node "$MIGRATE_BIN" apply > "$WORK/migrate.log" 2>&1 \
  || { cat "$WORK/migrate.log" >&2; fail "the ERP migration applier failed against $ERP_DB"; }
grep -q "failed:  *0" "$WORK/migrate.log" || { cat "$WORK/migrate.log" >&2; fail "the ERP migration left failures"; }
META_TABLES="$(psql -d "$ERP_DB" -At -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='meta'")"
ok "$ERP_DB migrated by crossengin-pg ($META_TABLES tables in schema meta)"

psql -d "$ERP_DB" -v ON_ERROR_STOP=1 -q -c \
  "INSERT INTO meta.tenants (id, slug, name, schema_name)
   VALUES ('$TENANT','live-verify','Live Verify','tenant_live_verify')
   ON CONFLICT (id) DO NOTHING" || fail "could not register the tenant in meta.tenants"
ok "tenant $TENANT is active in meta.tenants"

# ---------------------------------------------------------------------------
echo "--- 4. the CRM's side: a service principal for this tenant ---"
# The driver resolves the tenant's ERP role through PostgresServiceRoleSource, as
# the scheduler does, so the row has to exist and RLS has to admit it. Seeded via
# withTenantContext as crm_app would see it — a privileged INSERT with no tenant
# context is exactly the blind spot ADR-0001 item 14 records.
# THE CRM DATABASE IS REBUILT HERE, every run.
#
# It used to be required to exist already ("run the CRM migrations first"), which made the
# gate's schema whatever happened to be lying around — and that is not a hypothetical sharp
# edge: this check failed with `column "seq" does not exist` because `crm_live1` predated
# migration 0041, so section 6i read a function the database held an older signature for. A
# gate whose schema is stale proves something about a database nobody has.
#
# Built by `scripts/setup-test-db.sh` and NOT by the migration runner, deliberately. That
# script applies the files through psql and leaves `crm._migrations` empty by design (its own
# header says so), which is exactly why a database it built cannot then be handed to the
# runner — the runner would find an empty ledger over a full schema and refuse on 0003. The
# runner has its own gate in `scripts/verify-migration-runner.sh`; this one needs a current
# schema, and the cheapest way to be sure it is current is to not keep the old one.
dropdb --if-exists "$CRM_DB" || fail "could not drop $CRM_DB"
createdb "$CRM_DB" || fail "createdb $CRM_DB failed"
PGDATABASE="$CRM_DB" "$ROOT/scripts/setup-test-db.sh" > "$WORK/crm-migrate.log" 2>&1 \
  || { tail -30 "$WORK/crm-migrate.log" >&2; fail "the CRM migrations failed against $CRM_DB"; }
ok "$CRM_DB rebuilt from empty ($(grep -c '^applied' "$WORK/crm-migrate.log" >/dev/null 2>&1; \
     sed -n 's/^applied \([0-9]*\) application.*/\1/p' "$WORK/crm-migrate.log") migrations)"

psql -d "$CRM_DB" -At -c "SELECT 1 FROM crm.outbox LIMIT 0" >/dev/null 2>&1 \
  || fail "$CRM_DB has no crm.outbox after migrating"
PGPASSWORD="${CRM_PGPASSWORD:-crm_app}" psql -h "$PGHOST" -U "${CRM_PGUSER:-crm_app}" -d "$CRM_DB" \
  -v ON_ERROR_STOP=1 -q -o /dev/null <<SQL || fail "could not seed crm.erp_service_principal"
BEGIN;
SELECT set_config('app.current_tenant_id', '$TENANT', true);
INSERT INTO crm.tenant (tenant_id, display_name)
VALUES ('$TENANT', 'Live Verify') ON CONFLICT (tenant_id) DO NOTHING;
-- credential = 'service_token' is NAMED: since 0077 a row that names none is an AGENT row, and
-- the CHECK refuses an agent row carrying a role (docs/ADR-0021 §9, the first thing the re-run found).
INSERT INTO crm.erp_service_principal (tenant_id, credential, erp_role, erp_secondary_roles, subject, enabled)
VALUES ('$TENANT', 'service_token', '$ERP_ROLE', '$ERP_SECONDARY_ARRAY', 'crm-service:$TENANT', true)
ON CONFLICT (tenant_id) DO UPDATE
  SET credential = 'service_token', agent_id = NULL, erp_role = EXCLUDED.erp_role,
      erp_secondary_roles = EXCLUDED.erp_secondary_roles, subject = EXCLUDED.subject, enabled = true;
COMMIT;
SQL
ok "crm.erp_service_principal grants '$ERP_ROLE' (and secondary roles '$ERP_SECONDARY_ROLES') for this tenant"

# ---------------------------------------------------------------------------
echo "--- 5. a fresh service keypair, and the CRM's JWKS on a socket ---"
KID="$(node "$ROOT/scripts/live-erp/genkey.mjs" "$WORK" key)"
ROGUE_KID="$(node "$ROOT/scripts/live-erp/genkey.mjs" "$WORK" rogue)"
[ -n "$KID" ] && [ "$KID" != "$ROGUE_KID" ] || fail "key generation produced no kid, or two identical ones"
ok "signing key $KID generated (and an unpublished rogue key for the negative control)"

node "$ROOT/scripts/live-erp/jwks-server.mjs" "$JWKS_PORT" "$WORK/key.jwk.json" > "$WORK/jwks.log" 2>&1 &
JWKS_PID=$!
for _ in $(seq 1 40); do
  curl -fsS "http://127.0.0.1:$JWKS_PORT/.well-known/jwks.json" -o "$WORK/jwks.json" 2>/dev/null && break
  sleep 0.25
done
[ -s "$WORK/jwks.json" ] || fail "the CRM's JWKS endpoint never came up on $JWKS_PORT"
grep -q "\"kid\":\"$KID\"" "$WORK/jwks.json" || fail "the JWKS does not publish the key we just generated"
grep -q '"crv":"Ed25519"' "$WORK/jwks.json" || fail "the JWKS does not advertise Ed25519 — the ERP parses nothing else"
ok "the JWKS publishes $KID as an OKP/Ed25519 key"

# The 503-not-empty-200 rule (README rule 10) is a property of the ENDPOINT, so it
# is checked where the endpoint runs rather than in a unit test over a return value.
node "$ROOT/scripts/live-erp/jwks-server.mjs" "$((JWKS_PORT + 1))" --empty > "$WORK/jwks-empty.log" 2>&1 &
EMPTY_PID=$!
for _ in $(seq 1 40); do
  curl -s -o /dev/null "http://127.0.0.1:$((JWKS_PORT + 1))/__count" && break
  sleep 0.25
done
EMPTY_CODE="$(curl -s -o "$WORK/empty.json" -w '%{http_code}' "http://127.0.0.1:$((JWKS_PORT + 1))/.well-known/jwks.json")"
kill "$EMPTY_PID" 2>/dev/null || true
[ "$EMPTY_CODE" = "503" ] || fail "an unpublished key set served HTTP $EMPTY_CODE; it must be 503, because the ERP REPLACES its cached keys with whatever a 200 carries"
grep -q '"keys"' "$WORK/empty.json" && fail "the 503 body still carries a key set"
ok "with nothing to publish the endpoint answers 503, never an empty 200"

# ---------------------------------------------------------------------------
echo "--- 6. boot operate-server with the CRM as its only identity provider ---"
# --store pg: the deployed store (ADR-0001 R17), where every filter is a text
#   comparison on `document ->> 'field'`. The whole of rule 4 depends on it.
# --per-tenant-manifests: on in the target deployment (Q11/R18).
# NO --api-key: the CRM's JWKS is the ONLY way into this server, so a passing
#   handshake cannot be an opaque dev token sneaking in.
ERP_ARGV=(
  "$ERP_BIN"
  --pack erp-core
  --store pg
  --per-tenant-manifests
  --port "$ERP_PORT"
  --jwks-url "http://127.0.0.1:$JWKS_PORT/.well-known/jwks.json"
  --jwks-refresh-ms 30000
  --jwt-issuer "$ISSUER"
  --jwt-audience "$AUDIENCE"
)
echo "    node ${ERP_ARGV[*]/#$ERP_BIN/operate-server}"
( cd "$ERP_DIR" && PGHOST="$PGHOST" PGUSER="$PGUSER" PGDATABASE="$ERP_DB" exec node "${ERP_ARGV[@]}" ) > "$WORK/erp.log" 2>&1 &
ERP_PID=$!

for _ in $(seq 1 120); do
  if curl -s -o /dev/null "http://127.0.0.1:$ERP_PORT/v1/meta/schema"; then break; fi
  kill -0 "$ERP_PID" 2>/dev/null || fail "operate-server exited during boot"
  sleep 0.5
done
curl -s -o /dev/null "http://127.0.0.1:$ERP_PORT/v1/meta/schema" || fail "operate-server never answered on $ERP_PORT"
ok "operate-server is listening on $ERP_PORT ($(head -1 "$WORK/erp.log"))"

# An unauthenticated probe must be refused. Otherwise every "the token was
# accepted" check below is consistent with a server that authenticates nobody.
ANON="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$ERP_PORT/v1/items")"
[ "$ANON" = "401" ] || fail "an unauthenticated GET /v1/items returned $ANON, not 401 — this server is not gating anything"
ok "an unauthenticated request is refused 401, so acceptance below means something"

# ---------------------------------------------------------------------------
echo "--- 7. fixtures, through the ERP's own API ---"
export ERP_BASE_URL="http://127.0.0.1:$ERP_PORT"
export JWKS_BASE_URL="http://127.0.0.1:$JWKS_PORT"
export LIVE_TENANT_ID="$TENANT"
export LIVE_JWT_ISSUER="$ISSUER"
export LIVE_JWT_AUDIENCE="$AUDIENCE"
export LIVE_KEY_PEM="$WORK/key.pem"
export LIVE_ROGUE_PEM="$WORK/rogue.pem"
export CRM_PGDATABASE="$CRM_DB"
node "$ROOT/scripts/live-erp/seed.mjs" || fail "seeding the ERP fixtures failed"
ok "fixtures present"

# The CRM learns the ERP's depots, through the shipped refresher, before any rep can record
# receiving stock from one: since 0058 a receipt naming a warehouse the snapshot does not
# have is refused — and with an EMPTY snapshot it is refused as an integration failure (503)
# rather than a bad id, because nothing could be validated. That ordering is production's
# too; §11 proves the scheduler is what maintains it.
WH_SYNC="$(CRM_PGUSER="${CRM_PGUSER:-crm_app}" CRM_PGPASSWORD="${CRM_PGPASSWORD:-crm_app}" \
  node "$ROOT/scripts/live-erp/sync-warehouses.mjs")" \
  || fail "the CRM could not sync its warehouse list from the live ERP"
ok "$WH_SYNC"

# ---------------------------------------------------------------------------
echo "--- 8. the schema the CRM's committed baseline claims to be a capture of ---"
# packages/acl/schema/baseline.json is the file CI diffs against, and three of the
# CRM's load-bearing facts are measured from it. If it is not what a live server
# serves, those facts are a second opinion about reality — which is exactly how
# six PollingChangeSource tests passed for the life of the project against a
# hand-written fixture.
curl -fsS -H "authorization: Bearer $(node "$ROOT/scripts/live-erp/token.mjs")" \
  -H "x-tenant-id: $TENANT" "$ERP_BASE_URL/v1/meta/schema" > "$WORK/live-schema.json" \
  || fail "could not read /v1/meta/schema for the baseline comparison"
# `viewer` is removed from both sides as well as `generatedAt`: the document describes the caller,
# the baseline is a capture made AS THE AGENT (scripts/verify-live-erp.sh §7, LIVE_RECAPTURE_BASELINE)
# and this gate reads it with an erp_admin harness token, so the `viewer` block could never agree and
# the comparison failed on every run whatever the ERP served (docs/ADR-0021 §9). What is compared
# is what is the same for every caller: the entities, their access lists, formatting and roles.
#
# LIVE_ALLOW_BASELINE_DRIFT=1 reports a real drift and carries on, so the rest of the gate can still
# be run against an ERP newer than the last capture; recapturing is the agent gate's job.
if command -v jq >/dev/null; then
  jq -S 'del(.generatedAt, .viewer)' "$WORK/live-schema.json" > "$WORK/live.norm.json"
  jq -S 'del(.generatedAt, .viewer)' "$ROOT/packages/acl/schema/baseline.json" > "$WORK/base.norm.json"
  if diff -q "$WORK/live.norm.json" "$WORK/base.norm.json" >/dev/null; then
    ok "packages/acl/schema/baseline.json is identical to what this server serves, apart from the caller's own block"
  else
    # A summary rather than `diff | head`: under pipefail, head closing the pipe killed diff with
    # SIGPIPE and the script exited 141 before it could say why (docs/ADR-0021 §9).
    jq -rn --slurpfile b "$WORK/base.norm.json" --slurpfile l "$WORK/live.norm.json" '
      ($b[0]) as $B | ($l[0]) as $L |
      ([$B.entities[].name]) as $bn | ([$L.entities[].name]) as $ln |
      "    top-level keys only live: \(($L|keys) - ($B|keys) | join(", "))",
      "    top-level keys only in the baseline: \(($B|keys) - ($L|keys) | join(", "))",
      "    entities: baseline \($bn|length), live \($ln|length)",
      "    entities only live: \(($ln - $bn) | join(", "))",
      "    entities only in the baseline: \(($bn - $ln) | join(", "))",
      "    entities in both whose definition differs: \([$B.entities[] as $e | ($L.entities[] | select(.name == $e.name)) as $x | select($x != $e) | $e.name] | join(", "))"
    ' >&2
    if [ "${LIVE_ALLOW_BASELINE_DRIFT:-0}" = "1" ]; then
      echo "    WARNING: the committed baseline DRIFTS from the live server (above). LIVE_ALLOW_BASELINE_DRIFT=1," >&2
      echo "    so the gate carries on; recapture it with scripts/verify-live-erp.sh LIVE_RECAPTURE_BASELINE=1." >&2
    else
      fail "the committed baseline DRIFTS from the live server (above); recapture it with the agent gate, or set LIVE_ALLOW_BASELINE_DRIFT=1 to run the rest"
    fi
  fi
else
  echo "    (jq not found: skipping the baseline byte comparison)"
fi

# ---------------------------------------------------------------------------
echo "--- 9. drive @crm/credential, @crm/acl and @crm/relay at the live server ---"
# Through `tee` so the run's own count can be added to the binaries' below. One
# total is the number the README quotes, and deriving it beats maintaining it.
node "$ROOT/scripts/live-erp/drive.mjs" | tee "$WORK/drive.log" \
  || fail "live verification reported failures (see the ok:/FAIL: lines above)"
LIB_CHECKS="$(sed -n 's/^\([0-9]*\) checks, .*/\1/p' "$WORK/drive.log" | tail -1)"
[ -n "$LIB_CHECKS" ] || fail "drive.mjs printed no check count"

# ===========================================================================
# THE CRM'S OWN BINARIES.
#
# Everything above drives the CRM's dist as a LIBRARY. ADR-0001's open table named
# the gap that leaves, in these words:
#
#   The CRM's own `api` and `scheduler` binaries were not driven at the live ERP.
#   The relay was driven directly. The scheduler's per-tenant loop, its credential
#   boot and its refusal to start on `ERP_TOKEN` under `NODE_ENV=production` are
#   all still verified only against the fixture.
#
# What follows starts both processes for real — the API with an IdP in front of it,
# the scheduler with the signing key where production puts it — and lets them do
# the work. Nothing below calls `drainTenant`, mints a service token for the
# scheduler, or resolves a role on its behalf.
#
# THE SHELL OWNS THE PROCESSES AND `drive-binaries.mjs` OWNS THE ASSERTIONS. Every
# listener started here gets a PID variable at the moment it is started, and the
# trap above kills all of them whether the run passes or fails.
# ===========================================================================
echo
echo "--- 10. the CRM's API binary, authenticated against a JWKS, at the live ERP ---"

# The scheduler's boot check reads `crm.service_key`, not the socket: a signing key
# that is not in that table is one no verifier has, so `buildServiceCredential`
# refuses to start rather than mint tokens every ERP call rejects. The key the JWKS
# endpoint has been serving since §5 is published here, through the shipped
# registry — `crm-service-key generate` cannot be used because it generates its own
# keypair, and the ERP has already fetched this one.
export CRM_PGDATABASE="$CRM_DB"
PUBLISHED_KID="$(node "$ROOT/scripts/live-erp/publish-key.mjs" "$WORK/key.jwk.json")" \
  || fail "could not publish the service key into crm.service_key"
[ "$PUBLISHED_KID" = "$KID" ] || fail "the registry published $PUBLISHED_KID, not the $KID the JWKS serves"
ok "crm.service_key publishes $KID and it is the active signing key"

# A SECOND key set, for the human tier. ADR-0001 item 10's two tiers "never mix":
# any OIDC provider signs people into the CRM, and a short-lived Ed25519 service
# token signs the CRM into the ERP. Served on an EPHEMERAL port, so this stands up
# an IdP without reserving a fourth socket — §10c then proves the service key does
# not open the API, which is the live form of "never mix".
IDP_KID="$(node "$ROOT/scripts/live-erp/genkey.mjs" "$WORK" idp)"
[ -n "$IDP_KID" ] && [ "$IDP_KID" != "$KID" ] || fail "the IdP key is missing, or is the service key"
node "$ROOT/scripts/live-erp/jwks-server.mjs" 0 "$WORK/idp.jwk.json" > "$WORK/idp-jwks.log" 2>&1 &
IDP_PID=$!
wait_for_line "$WORK/idp-jwks.log" 'jwks listening on [0-9]+' "$IDP_PID" 40 "the stand-in IdP's JWKS"
IDP_PORT="$(sed -n 's/^jwks listening on \([0-9]*\).*/\1/p' "$WORK/idp-jwks.log" | head -1)"
[ -n "$IDP_PORT" ] || fail "could not read the IdP JWKS port"
ok "a stand-in IdP publishes $IDP_KID on 127.0.0.1:$IDP_PORT — a different key set from the ERP's"

# The rows the API's own authorisation depends on. Seeded as crm_app inside a tenant
# context, for the reason §4 gives: a privileged INSERT with no tenant context is
# the blind spot ADR-0001 item 14 records.
LOT_ID="$(psql -d "$CRM_DB" -At -c 'SELECT gen_random_uuid()')"
printf '{"lotId":"%s"}\n' "$LOT_ID" > "$WORK/binaries.json"
PGPASSWORD="${CRM_PGPASSWORD:-crm_app}" psql -h "$PGHOST" -U "${CRM_PGUSER:-crm_app}" -d "$CRM_DB" \
  -v ON_ERROR_STOP=1 -q -o /dev/null <<SQL || fail "could not seed the rep profile and sample lot"
BEGIN;
SELECT set_config('app.current_tenant_id', '$TENANT', true);
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, erp_employee_id, display_name, status)
VALUES ('$TENANT', 'rep-ada', 'E-1', 'emp-1', 'Ada Lovelace', 'active')
ON CONFLICT (tenant_id, subject) DO UPDATE
  SET erp_employee_id = EXCLUDED.erp_employee_id, status = 'active';
INSERT INTO crm.sample_lot (id, tenant_id, erp_item_id, lot_number, expiry_date, material_kind)
VALUES ('$LOT_ID', '$TENANT', 'itm-1', 'LOT-LIVE-1', CURRENT_DATE + 365, 'drug_sample')
ON CONFLICT (tenant_id, erp_item_id, lot_number) DO NOTHING;

-- A SECOND REP, and the administrator grant. 0023's four-eyes rule means nobody grants
-- themselves a role, so the second rep grants Ada — the same shape a real tenant has, where
-- the first administrator is inserted by whoever runs the migrations.
--
-- The grant is what makes §10's endpoint checks reachable at all: since 0060 adding a
-- notification endpoint is an administrator action that names its author and its reason, and
-- the whole point of the check is that the author comes from the token.
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
VALUES ('$TENANT', 'rep-grace', 'E-2', 'Grace Hopper', 'active')
ON CONFLICT (tenant_id, subject) DO UPDATE SET status = 'active';
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$TENANT', a.id, 'administrator', g.id, CURRENT_DATE - 1,
       'the live gate needs somebody who may configure where signals are pushed'
  FROM crm.rep_profile a, crm.rep_profile g
 WHERE a.subject = 'rep-ada' AND g.subject = 'rep-grace'
   AND NOT EXISTS (SELECT 1 FROM crm.rep_role x
                    WHERE x.rep_profile_id = a.id AND x.role = 'administrator' AND x.valid_to IS NULL);

-- AND A PENDING FOUR-EYES PROPOSAL, with both reps holding the grant it answers to (0062),
-- so the scheduler notify_approvals tick has something real to do. §11 asserts what it
-- DID rather than only that it ran, which is the limitation this file's header records for
-- every other job: a tick that reports zeroes proves the dispatcher case exists and nothing
-- about the query behind it.
--
-- Inserted directly rather than through the route, because the API binary is not up yet and
-- the claim being measured is the SCHEDULER's. four_eyes_columns and role are written out
-- for the same reason: the store stamps them from crm.four_eyes_rule, and a fixture going
-- through the store would be testing that here instead of where it belongs.
--
-- NO BACKTICKS ANYWHERE IN THIS HEREDOC. It is unquoted, because the fixture needs $TENANT
-- expanded — which also makes a backtick command substitution, and the first version of this
-- comment ran "notify_approvals" as a shell command.
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$TENANT', a.id, 'compliance', g.id, CURRENT_DATE - 1,
       'the live gate needs two officers so a four-eyed change can be approved at all'
  FROM crm.rep_profile a, crm.rep_profile g
 WHERE a.subject = 'rep-ada' AND g.subject = 'rep-grace'
   AND NOT EXISTS (SELECT 1 FROM crm.rep_role x
                    WHERE x.rep_profile_id = a.id AND x.role = 'compliance' AND x.valid_to IS NULL);
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$TENANT', g.id, 'compliance', a.id, CURRENT_DATE - 1,
       'and the second of the two, granted by the first'
  FROM crm.rep_profile a, crm.rep_profile g
 WHERE a.subject = 'rep-ada' AND g.subject = 'rep-grace'
   AND NOT EXISTS (SELECT 1 FROM crm.rep_role x
                    WHERE x.rep_profile_id = g.id AND x.role = 'compliance' AND x.valid_to IS NULL);
INSERT INTO crm.config_proposal
  (tenant_id, table_name, row_key, changes, four_eyes_columns, role, proposed_by, proposed_reason)
SELECT '$TENANT', 'disposal_policy', jsonb_build_object('tenant_id', '$TENANT'::uuid),
       '{"auto_writeoff_promo": true}'::jsonb, ARRAY['auto_writeoff_promo'], 'compliance', a.id,
       'the live gate asking to arm the unattended promotional write-off'
  FROM crm.rep_profile a
 WHERE a.subject = 'rep-ada'
   AND NOT EXISTS (SELECT 1 FROM crm.config_proposal p
                    WHERE p.tenant_id = '$TENANT' AND p.decision IS NULL);
COMMIT;
SQL
ok "crm.rep_profile maps rep-ada → Employee emp-1, and lot LOT-LIVE-1 of itm-1 exists"
ok "rep-ada holds the administrator grant — granted by Grace, because 0023 lets nobody grant themselves one"
ok "and a pending four-eyes proposal is waiting, with two compliance officers to decide it"

# AND IT IS ALREADY LATE. 0064 stamps the deadline on INSERT and freezes it on UPDATE — a
# deadline the writer chooses is not a deadline — so simulating a week passing means turning
# both guarantees off explicitly, which is what a fixture undoing one should look like. The
# contract suite does it the honest way round, by injecting a clock into the sweep; the claim
# HERE is about the deployed binary, which reads the wall clock and cannot be told otherwise.
psql -d "$CRM_DB" -v ON_ERROR_STOP=1 -q -c "
  ALTER TABLE crm.config_proposal DISABLE TRIGGER USER;
  UPDATE crm.config_proposal SET decide_by = clock_timestamp() - interval '2 days'
   WHERE tenant_id = '$TENANT' AND decision IS NULL;
  ALTER TABLE crm.config_proposal ENABLE TRIGGER USER" \
  || fail "could not back-date the proposal's deadline"
ok "and its deadline is two days past, so the sweep has an escalation to raise as well"

# 0065. SOMEWHERE FOR THAT ESCALATION TO GO, which is the increment this section grew for.
# Until now the only email endpoint a tenant could have took its destination from its own
# frozen `mailto:` url, so every rep's signals landed in one mailbox — wrong for an urgent
# notice whose whole case is reaching the one person who has not opened the app in a week.
# This seeds the per-recipient channel and a mailbox for Grace, who is the officer the sweep
# above is about to tell twice.
#
# THE ADDRESS IS WRITTEN UNDER ATTRIBUTION, in so many words, because the table refuses it
# otherwise (0061): a destination for a person's notifications has an author and a sentence.
# A fixture that had to find a way around that would be a fixture proving the guard off.
psql -d "$CRM_DB" -v ON_ERROR_STOP=1 -q <<SQL || fail "could not seed the per-recipient mail route"
BEGIN;
INSERT INTO crm.notification_endpoint
  (tenant_id, channel, url, secret_env, min_severity, created_by, created_reason)
SELECT '$TENANT', 'email_recipient', 'mailto:*', 'CRM_SMTP_PASSWORD', 'urgent', a.id,
       'the live gate mailing each officer their own urgent signals'
  FROM crm.rep_profile a
 WHERE a.subject = 'rep-ada'
   AND NOT EXISTS (SELECT 1 FROM crm.notification_endpoint e
                    WHERE e.tenant_id = '$TENANT' AND e.channel = 'email_recipient');
-- A DO block rather than a bare SELECT, which printed its two return values as a table
-- into the gate's own output. PERFORM is how plpgsql calls a function for its effect.
-- (No backticks anywhere in these heredocs: they are UNQUOTED so $TENANT expands, which makes a
-- backtick command substitution. verify-client-live.sh was executing four identifiers that way.)
DO \$\$
BEGIN
  PERFORM set_config('app.change_actor',
                     (SELECT id::text FROM crm.rep_profile WHERE subject = 'rep-ada'), true);
  PERFORM set_config('app.change_reason',
                     'the live gate confirming the mailbox for this officer', true);
END
\$\$;
INSERT INTO crm.rep_notify_address (tenant_id, rep_profile_id, address)
SELECT '$TENANT', g.id, 'grace@live.example.test'
  FROM crm.rep_profile g WHERE g.subject = 'rep-grace'
ON CONFLICT (tenant_id, rep_profile_id) DO UPDATE SET address = EXCLUDED.address;
COMMIT;
SQL
ok "and an email_recipient endpoint exists, with grace@live.example.test as Grace's own mailbox"
# The proof that the attribution was not merely set but DEMANDED: the same INSERT with no
# block open has to be refused, or the line above says nothing.
UNSIGNED="$(psql -d "$CRM_DB" -At -c "
  INSERT INTO crm.rep_notify_address (tenant_id, rep_profile_id, address)
  SELECT '$TENANT', a.id, 'unsigned@live.example.test'
    FROM crm.rep_profile a WHERE a.subject = 'rep-ada'" 2>&1 || true)"
case "$UNSIGNED" in
  *config-change-unattributed:*) ok "and the same write with nobody named is refused by the database" ;;
  *) fail "an unattributed notification address was NOT refused: $UNSIGNED" ;;
esac

# PORT=0: the binary logs the port it actually bound, so no fourth fixed socket is
# reserved and a stale listener cannot be mistaken for this one.
export LIVE_KID="$KID"
export LIVE_IDP_PEM="$WORK/idp.pem"
export LIVE_OIDC_ISSUER="https://idp.test"
export LIVE_OIDC_AUDIENCE="https://crm.test/api"
export LIVE_ERP_ROLE="$ERP_ROLE"
export LIVE_ERP_SECONDARY_ROLES="$ERP_SECONDARY_ROLES"
export CRM_PGUSER="${CRM_PGUSER:-crm_app}"
export CRM_PGPASSWORD="${CRM_PGPASSWORD:-crm_app}"
( cd "$ROOT" \
  && PGHOST="$PGHOST" PGUSER="$CRM_PGUSER" PGPASSWORD="$CRM_PGPASSWORD" PGDATABASE="$CRM_DB" \
     PORT=0 \
     OIDC_ISSUER="$LIVE_OIDC_ISSUER" \
     OIDC_AUDIENCE="$LIVE_OIDC_AUDIENCE" \
     OIDC_JWKS_URL="http://127.0.0.1:$IDP_PORT/.well-known/jwks.json" \
     exec node "$API_BIN" ) > "$WORK/api.out" 2> "$WORK/api.err" &
API_PID=$!
wait_for_line "$WORK/api.out" '"type":"listening"' "$API_PID" 120 "the CRM's API binary"
API_PORT="$(sed -n 's/.*"port":\([0-9]*\).*/\1/p' "$WORK/api.out" | head -1)"
[ -n "$API_PORT" ] || fail "the API logged a listening line with no port in it"
export CRM_API_BASE_URL="http://127.0.0.1:$API_PORT"
ok "the API binary is listening on $API_PORT, verifying human tokens against the IdP's JWKS"

node "$ROOT/scripts/live-erp/drive-binaries.mjs" api-write "$WORK" \
  || fail "the API binary's checks reported failures (see the ok:/FAIL: lines above)"

# ---------------------------------------------------------------------------
echo
echo "--- 11. the scheduler binary, booted as production does, drains that row ---"
# The invocation is deploy/docker-compose.yml's `scheduler` service, variable for
# variable: NODE_ENV=production, the signing key read from the path
# CRM_SIGNING_KEY_FILE names, the issuer and audience that must match the ERP's
# --jwt-issuer/--jwt-audience, and NO ERP_TOKEN. Nothing here hands it a token, a
# role or a tenant list: it resolves all three itself.
#
# TICK_INTERVAL_MS is the knob the binary already reads, used rather than sleeping
# blindly: at 1s the loop comes round fast enough that a bounded wait on the
# process's OWN relay_drain line is the signal, instead of a guess about timing.
#
# 0065. A REAL SMTP SERVER, in a process of its own, so the mail crosses a socket between two
# processes rather than being an object the gate and the sender share. Plaintext on loopback
# is the one place `assertUsableRelay` permits it; AUTH is DEMANDED rather than offered, so
# this also proves the binary read the password the endpoint's `secret_env` names.
SINK_USER="crm@live.example"
SINK_PASS="a-live-gate-password"
( cd "$ROOT" && exec env SINK_AUTH_USER="$SINK_USER" SINK_AUTH_PASS="$SINK_PASS" \
    node "$ROOT/scripts/live-erp/smtp-sink.mjs" "$WORK/mail.json" ) \
  > "$WORK/sink.out" 2> "$WORK/sink.err" &
SINK_PID=$!
wait_for_line "$WORK/sink.out" '"type":"smtp_sink_listening"' "$SINK_PID" 40 "the SMTP sink"
SINK_PORT="$(sed -n 's/.*"port":\([0-9]*\).*/\1/p' "$WORK/sink.out" | head -1)"
[ -n "$SINK_PORT" ] || fail "the SMTP sink logged a listening line with no port in it"
ok "a real SMTP server is listening on 127.0.0.1:$SINK_PORT, demanding AUTH PLAIN"

SCHED_ENV=(
  PGHOST="$PGHOST" PGUSER="$CRM_PGUSER" PGPASSWORD="$CRM_PGPASSWORD" PGDATABASE="$CRM_DB"
  NODE_ENV=production
  ERP_BASE_URL="$ERP_BASE_URL"
  CRM_SIGNING_KEY_FILE="$WORK/key.pem"
  CRM_TOKEN_ISSUER="$ISSUER"
  ERP_TOKEN_AUDIENCE="$AUDIENCE"
  TICK_INTERVAL_MS=1000
  # deploy/docker-compose.yml's mail variables, name for name. `SMTP_USERNAME` is what makes
  # the sender read `CRM_SMTP_PASSWORD` at all — absent, it attempts no AUTH, which is the
  # only sane reading of "no username".
  SMTP_HOST=127.0.0.1
  SMTP_PORT="$SINK_PORT"
  SMTP_TRANSPORT=plaintext
  SMTP_FROM="$SINK_USER"
  SMTP_USERNAME="$SINK_USER"
  CRM_SMTP_PASSWORD="$SINK_PASS"
)
echo "    NODE_ENV=production CRM_SIGNING_KEY_FILE=… node packages/scheduler/dist/bin/scheduler.js"
( cd "$ROOT" && exec env "${SCHED_ENV[@]}" node "$SCHED_BIN" ) > "$WORK/sched.out" 2> "$WORK/sched.err" &
SCHED_PID=$!
# `ensureJobs` creates every job row due immediately on a tenant's first tick, so
# the first drain needs no nudging. 120s rather than 30: the same tick also runs
# three snapshot refreshes against the live ERP.
wait_for_line "$WORK/sched.out" '"type":"job_ok".*"job":"relay_drain"' "$SCHED_PID" 240 \
  "the scheduler's own relay_drain tick"
ok "the scheduler booted and reported a relay_drain tick of its own"

# 0063's sweep, in the deployed binary. The one job besides the relay and the snapshots whose
# WORK this file asserts rather than merely observing: the fixture above left a proposal
# pending with a second officer who was never told about it, which is the state the sweep
# exists for, and the line has to say it told somebody.
wait_for_line "$WORK/sched.out" '"type":"job_ok".*"job":"notify_approvals"' "$SCHED_PID" 120 \
  "the scheduler's notify_approvals tick"
# The job_ok line, not the job_start one that precedes it — `job_start` ends right after the
# job name, so matching the first occurrence found a line with no `detail` at all and reported
# a sweep that had notified nobody. Measured, not reasoned about: the run said so.
APPROVAL_LINE="$(grep '"type":"job_ok".*"job":"notify_approvals"' "$WORK/sched.out" | head -1)"
case "$APPROVAL_LINE" in
  *'notified=2'*) ok "notify_approvals told the officer who could decide it — $APPROVAL_LINE" ;;
  *) fail "notify_approvals ran and notified nobody: $APPROVAL_LINE" ;;
esac
# TWO notices for one proposal, because it is two facts: it is waiting for her, and it is
# already late. 0064's escalation is a second KIND rather than a louder first one, so an
# operator can route it somewhere the first does not go.
case "$APPROVAL_LINE" in
  *'ESCALATED=1'*'overdue=1'*) ok "and escalated it, once, because its deadline had passed" ;;
  *) fail "notify_approvals did not escalate an overdue proposal: $APPROVAL_LINE" ;;
esac
# And the notifications are rows, in the right inbox, raised by the scheduler rather than by
# anything this harness did — which is the half a log line cannot prove.
TOLD="$(psql -d "$CRM_DB" -At -c "
  SELECT string_agg(DISTINCT n.kind, ',' ORDER BY n.kind)
    FROM crm.notification n JOIN crm.rep_profile r ON r.id = n.recipient_rep_profile_id
   WHERE n.tenant_id = '$TENANT' AND r.subject = 'rep-grace'
     AND n.kind LIKE 'config_change_%'")"
[ "$TOLD" = "config_change_approval_overdue,config_change_awaiting_approval" ] \
  || fail "expected both approval kinds in rep-grace's inbox, found: $TOLD"
ok "and both notices are rows in Grace's inbox — the request, and that it is overdue"
URGENT="$(psql -d "$CRM_DB" -At -c "
  SELECT severity FROM crm.notification
   WHERE tenant_id = '$TENANT' AND kind = 'config_change_approval_overdue'")"
[ "$URGENT" = "urgent" ] || fail "an overdue approval should be urgent, found: $URGENT"
ok "and the escalation is urgent, where the first notice was a warning"

# 0065, AND THIS IS THE ONE THE INCREMENT IS FOR. The sweep above raised an urgent notice for
# Grace; the endpoint seeded in §10 is on the per-recipient channel, whose url is the marker
# `mailto:*`; so if the mail that lands below is addressed to her own mailbox, the destination
# came from the notification rather than from the endpoint. Before this it could only have
# come from the endpoint, and every officer in the tenant would have been mailed at one
# address.
#
# The `senders` line first, because it is the cheap half and it fails for a different reason:
# a binary that registered only `email` would retry every one of these until it dead-lettered,
# and the log would say so eight minutes later.
grep -q '"type":"senders".*"email_recipient"' "$WORK/sched.out" \
  || fail "the scheduler did not register a sender for the email_recipient channel"
ok "the scheduler registered both mail channels: $(grep '"type":"senders"' "$WORK/sched.out" | head -1)"

wait_for_line "$WORK/sched.out" '"type":"job_ok".*"job":"notify_dispatch".*delivered=1' "$SCHED_PID" 120 \
  "the scheduler's notify_dispatch tick delivering the escalation"
ok "notify_dispatch delivered it — $(grep '"type":"job_ok".*"job":"notify_dispatch".*delivered=1' "$WORK/sched.out" | head -1)"

# The row's own account of where it went. `to_address` is COPIED when the delivery is created
# (0049's rule for a destination that varies per row), so this is what the record says — and
# the sink below is what actually happened. Both, because either alone is half the claim.
DELIVERED="$(psql -d "$CRM_DB" -At -c "
  SELECT d.state || ' ' || d.endpoint_channel || ' ' || d.endpoint_url || ' ' || d.to_address
    FROM crm.notification_delivery d
    JOIN crm.notification n ON n.tenant_id = d.tenant_id AND n.id = d.notification_id
   WHERE d.tenant_id = '$TENANT' AND n.kind = 'config_change_approval_overdue'")"
[ "$DELIVERED" = "delivered email_recipient mailto:* grace@live.example.test" ] \
  || fail "the delivery row does not say it reached Grace's own mailbox: $DELIVERED"
ok "and the delivery row records the marker url AND the mailbox it was actually addressed to"

stop_gracefully "$SCHED_PID" "the scheduler"
SCHED_PID=""
[ "$(cat "$WORK/last-exit")" = "0" ] || fail "the scheduler did not stop cleanly on SIGTERM"
grep -q '"type":"shutdown"' "$WORK/sched.out" || fail "the scheduler exited without logging its shutdown"
ok "and stopped cleanly on SIGTERM, draining the tick in flight first"

# 0066. ADR-0001 Q1'S OTHER HALF, in the deployed binary.
#
# THE VERDICT HAS TO BE NON-VACUOUS, which is the point of asserting it HERE rather than only in
# the contract suite. `clean` over zero rows is not a claim about anything, and the first version
# of this section asserted it against `visit.erp_account_id` on the strength of a comment saying
# the gate had seeded a visit. It had not — this gate records a sample RECEIPT — so the assertion
# passed with `checked=0`, which is the fixture-kinder-than-reality failure in its purest form.
# What the gate really makes is `crm.sample_lot` of `itm-1`, and the scheduler filled
# `crm.product_snapshot` from the LIVE ERP on its own first tick, so that reference resolves
# against a mirror nothing in this repository wrote.
wait_for_line "$WORK/sched.out" '"type":"job_ok".*"job":"referential_check"' "$SCHED_PID" 120 \
  "the scheduler's referential_check tick"
REF_LINE="$(grep '"type":"job_ok".*"job":"referential_check"' "$WORK/sched.out" | head -1)"
case "$REF_LINE" in
  *ORPHANS=*) fail "the orphan check found orphans against the live ERP's own data: $REF_LINE" ;;
  *'references='*) ok "referential_check ran and found nothing wrong — $REF_LINE" ;;
  *) fail "referential_check reported no reference count at all: $REF_LINE" ;;
esac
# And the rows, which is the half a log line cannot prove: the table 0005 built has been empty in
# every deployment for sixty-one migrations, and this is the first run that writes it.
REF_ROWS="$(psql -d "$CRM_DB" -At -c "
  SELECT count(*) || ' ' || count(DISTINCT verdict) || ' ' ||
         coalesce(string_agg(DISTINCT verdict, ',' ORDER BY verdict), 'none')
    FROM crm.referential_check_run WHERE tenant_id = '$TENANT'")"
case "$REF_ROWS" in
  0\ *) fail "referential_check reported a sweep and wrote no rows: $REF_ROWS" ;;
  *) ok "and crm.referential_check_run holds its findings at last — $REF_ROWS" ;;
esac
# The lot's product reference specifically — the one with rows — with the mirror's age recorded
# beside it so an operator could tell an ERP deletion from a lag.
LOT_VERDICT="$(psql -d "$CRM_DB" -At -c "
  SELECT verdict || ' checked=' || checked_count || ' age=' || coalesce(snapshot_age_seconds::text, 'null')
    FROM crm.referential_check_run
   WHERE tenant_id = '$TENANT' AND source_table = 'sample_lot' AND source_column = 'erp_item_id'
   ORDER BY seq DESC LIMIT 1")"
case "$LOT_VERDICT" in
  clean\ checked=0*) fail "sample_lot.erp_item_id came back clean over NO rows, which claims nothing: $LOT_VERDICT" ;;
  clean*age=[0-9]*) ok "sample_lot.erp_item_id resolves against the mirror the live ERP filled — $LOT_VERDICT" ;;
  "") fail "no finding was recorded for sample_lot.erp_item_id at all" ;;
  *) fail "sample_lot.erp_item_id did not come back clean with an age: $LOT_VERDICT" ;;
esac
# And the sweep as a whole looked at something. A run of ten vacuous `clean` verdicts would
# satisfy every assertion above except this one.
TOTAL_CHECKED="$(psql -d "$CRM_DB" -At -c "
  SELECT coalesce(sum(checked_count), 0) FROM crm.referential_check_run WHERE tenant_id = '$TENANT'")"
[ "$TOTAL_CHECKED" -gt 0 ] \
  || fail "the whole sweep checked $TOTAL_CHECKED rows, so every clean verdict in it is vacuous"
ok "and the sweep examined $TOTAL_CHECKED row(s) in total, so its verdicts are about something"
# THE REGISTER'S COMPLETENESS, asserted against the database the gate actually built rather than
# against `crm_test`. 0051's guard for a different population: a column of the
# `crm.erp_record_id` domain that nobody declared is a reference the check does not know about.
UNREGISTERED="$(psql -d "$CRM_DB" -At -c "
  SELECT coalesce(string_agg(source_table || '.' || source_column, ','), 'none')
    FROM crm.unregistered_erp_references()")"
[ "$UNREGISTERED" = "none" ] \
  || fail "these crm.erp_record_id columns are in no register row: $UNREGISTERED"
ok "and every crm.erp_record_id column in the schema is declared in crm.erp_reference_register"

# 0067. PLATFORM WORK, in the deployed binary — the first job this process runs that belongs to
# nobody. An erasure receipt belongs to a tenant that has been ERASED, and `activeTenants` is
# `status = 'active'`, so no per-tenant job could ever reach one; this is the tick that can.
#
# The gate's own tenant has never been erased, so there are no receipts and `verdict=verified` is
# the honest vacuous answer. What is NOT vacuous and is the whole contribution: the known-answer
# self-test, which this process really ran against the committed digests before it looked at
# anything. That is the thing that lets a tampered receipt be told from our own hashing bug, and
# a deployed binary failing it would mean the CRM cannot verify its own deletion evidence.
wait_for_line "$WORK/sched.out" '"type":"platform_job_ok".*"job":"receipt_verify"' "$SCHED_PID" 120 \
  "the scheduler's receipt_verify platform tick"
RECEIPT_LINE="$(grep '"type":"platform_job_ok".*"job":"receipt_verify"' "$WORK/sched.out" | head -1)"
case "$RECEIPT_LINE" in
  *TAMPERED=*)         fail "the deployed binary says an erasure receipt has been rewritten: $RECEIPT_LINE" ;;
  *SELF_TEST_FAILED=*) fail "the deployed binary cannot reproduce its own manifest format: $RECEIPT_LINE" ;;
  *UNREPRODUCIBLE=*)   fail "stored receipts do not recompute under this build's canonicalisation: $RECEIPT_LINE" ;;
  *verdict=verified*)  ok "receipt_verify ran as platform work and its self-test passed — $RECEIPT_LINE" ;;
  *) fail "receipt_verify reached no verdict at all: $RECEIPT_LINE" ;;
esac
# The row, which is the half a log line cannot prove — and `last_detail` on the job itself, which
# the per-tenant table deliberately has no column for: one row for the whole deployment, and its
# most recent answer about the erasure evidence is worth reading without finding the log.
RECEIPT_ROW="$(psql -d "$CRM_DB" -At -c "
  SELECT verdict || ' selftest=' || (self_test->>'v1') || ',' || (self_test->>'v2')
    FROM crm.receipt_verification_run ORDER BY seq DESC LIMIT 1")"
[ "$RECEIPT_ROW" = "verified selftest=ok,ok" ] \
  || fail "the stored verification does not record a passing self-test: $RECEIPT_ROW"
ok "and the stored run records the self-test this build actually passed — $RECEIPT_ROW"
PLATFORM_ROW="$(psql -d "$CRM_DB" -At -c "
  SELECT last_status || ' failures=' || consecutive_failures || ' detail=' ||
         left(coalesce(last_detail, 'none'), 20)
    FROM crm.platform_job WHERE job = 'receipt_verify'")"
case "$PLATFORM_ROW" in
  "ok failures=0 detail=verdict=verified"*) ok "and crm.platform_job carries the answer on the row — $PLATFORM_ROW" ;;
  *) fail "crm.platform_job did not record a clean run with its detail: $PLATFORM_ROW" ;;
esac

# 0068. THE SECOND PLATFORM JOB, which exists for the same wall: a tenant the ERP deleted is out
# of `activeTenants`, so no per-tenant job can ever settle the rows it left queued. This gate's
# tenant is alive, so the backstop settles nothing — which is the line a healthy deployment shows
# and the one that proves the job runs at all.
wait_for_line "$WORK/sched.out" '"type":"platform_job_ok".*"job":"abandon_stopped_work"' "$SCHED_PID" 120 \
  "the scheduler's abandon_stopped_work platform tick"
ABANDON_LINE="$(grep '"type":"platform_job_ok".*"job":"abandon_stopped_work"' "$WORK/sched.out" | head -1)"
case "$ABANDON_LINE" in
  *SETTLED=*) fail "the backstop settled work for a tenant this gate never deleted: $ABANDON_LINE" ;;
  *'stopped=0 tenants=0 outbox=0 deliveries=0'*) ok "abandon_stopped_work ran and had nothing to settle — $ABANDON_LINE" ;;
  *) fail "abandon_stopped_work reported something unexpected: $ABANDON_LINE" ;;
esac
# AND THE REFUSAL, which is the guard that matters: this function makes queued work unsendable, so
# it must not be callable against a tenant that is still being served. Asserted against the live
# tenant the gate has spent the whole run writing to — a real queue, not a fixture's.
LIVE_REFUSAL="$(psql -d "$CRM_DB" -At -c "
  SELECT * FROM crm.abandon_stopped_tenant_work('$TENANT')" 2>&1 || true)"
case "$LIVE_REFUSAL" in
  *abandon-live-tenant*) ok "and refuses to abandon a tenant that is still active, by name" ;;
  *) fail "abandoning a LIVE tenant's queue was not refused: $LIVE_REFUSAL" ;;
esac

# The sink writes what it received on SIGTERM, so it is stopped after the scheduler and read
# afterwards — reading it while a tick was still in flight is how a gate reports a timing
# accident as a failure.
stop_gracefully "$SINK_PID" "the SMTP sink"
SINK_PID=""
[ -s "$WORK/mail.json" ] || fail "the SMTP sink exited without writing what it received"
node "$ROOT/scripts/live-erp/drive-binaries.mjs" mail "$WORK" \
  || fail "the mail the deployed binary sent is not what it should be (see the lines above)"

node "$ROOT/scripts/live-erp/drive-binaries.mjs" drain "$WORK" \
  || fail "the scheduler binary's checks reported failures (see the ok:/FAIL: lines above)"

# ---------------------------------------------------------------------------
echo
echo "--- 12. the ERP role is the tenant's row, not the process's environment ---"
# The control for §11b. The environment of the second run is byte-identical to the
# first; the only change is one column of one row. `next_run_at` is pulled back to
# now because the first run advanced it by the job's 30s cadence — the tick still
# happens on the scheduler's own loop through `claimDueJobs`, this only stops the
# gate spending half a minute waiting for a window.
PGPASSWORD="$CRM_PGPASSWORD" psql -h "$PGHOST" -U "$CRM_PGUSER" -d "$CRM_DB" \
  -v ON_ERROR_STOP=1 -q -o /dev/null <<SQL || fail "could not downgrade the tenant's ERP role"
BEGIN;
SELECT set_config('app.current_tenant_id', '$TENANT', true);
UPDATE crm.erp_service_principal SET erp_role = 'erp_viewer', erp_secondary_roles = '{}' WHERE tenant_id = '$TENANT';
-- A MINUTE IN THE PAST, not now(): claimDueJobs compares this against the instant the
-- SCHEDULER supplies (Node's clock, in another process), so a clock a hair behind the server's
-- leaves the job not-due and this gate waits out the full 30-second cadence for no reason. The
-- scheduler suite was corrected for the same thing after CI reported three lines for four ticks.
UPDATE crm.scheduled_job SET next_run_at = now() - interval '1 minute' WHERE tenant_id = '$TENANT' AND job = 'relay_drain';
COMMIT;
SQL
node "$ROOT/scripts/live-erp/drive-binaries.mjs" role-setup "$WORK" || fail "could not queue the erp_viewer row"
ok "crm.erp_service_principal now grants 'erp_viewer', which cannot create a StockMovement"

( cd "$ROOT" && exec env "${SCHED_ENV[@]}" node "$SCHED_BIN" ) > "$WORK/sched2.out" 2> "$WORK/sched2.err" &
SCHED_PID=$!
wait_for_line "$WORK/sched2.out" '"type":"job_ok".*"job":"relay_drain"' "$SCHED_PID" 120 \
  "the scheduler's relay_drain tick under erp_viewer"
stop_gracefully "$SCHED_PID" "the scheduler"
SCHED_PID=""

node "$ROOT/scripts/live-erp/drive-binaries.mjs" role "$WORK" \
  || fail "the role control reported failures (see the ok:/FAIL: lines above)"

PGPASSWORD="$CRM_PGPASSWORD" psql -h "$PGHOST" -U "$CRM_PGUSER" -d "$CRM_DB" -v ON_ERROR_STOP=1 -q -o /dev/null <<SQL
BEGIN;
SELECT set_config('app.current_tenant_id', '$TENANT', true);
UPDATE crm.erp_service_principal SET erp_role = '$ERP_ROLE', erp_secondary_roles = '$ERP_SECONDARY_ARRAY' WHERE tenant_id = '$TENANT';
COMMIT;
SQL
ok "the tenant's role is restored to '$ERP_ROLE'"

# ---------------------------------------------------------------------------
echo
echo "--- 13. the scheduler refuses a static ERP_TOKEN under NODE_ENV=production ---"
# A NEGATIVE CONTROL, and the kind that matters: a static bearer token shared
# across every tenant, carrying whatever role the ERP bound it to, is the weakest
# credential in the system. The refusal is a process-start decision, so it is
# asserted on the exit status and the sentence, not on a return value.
#
# NOTE WHAT IS ABSENT: no CRM_SIGNING_KEY_FILE. A signing key takes precedence over
# ERP_TOKEN by design, so leaving one set would make this pass for the wrong reason.
set +e
( cd "$ROOT" && env \
    PGHOST="$PGHOST" PGUSER="$CRM_PGUSER" PGPASSWORD="$CRM_PGPASSWORD" PGDATABASE="$CRM_DB" \
    NODE_ENV=production ERP_TOKEN=a-static-development-token ERP_BASE_URL="$ERP_BASE_URL" \
    TICK_INTERVAL_MS=1000 \
    timeout 60 node "$SCHED_BIN" ) > "$WORK/prod.out" 2> "$WORK/prod.err"
PROD_CODE=$?
set -e
[ "$PROD_CODE" -ne 0 ] || fail "the scheduler STARTED on a static ERP_TOKEN under NODE_ENV=production"
[ "$PROD_CODE" -ne 124 ] || fail "the scheduler neither started nor refused — it hung"
grep -q "ERP_TOKEN is a development-only static credential" "$WORK/prod.err" \
  || { cat "$WORK/prod.err" >&2; fail "it exited $PROD_CODE without saying why — an operator gets no cause"; }
grep -q "CRM_SIGNING_KEY_PEM" "$WORK/prod.err" \
  || fail "the refusal does not name the variable that fixes it"
ok "it exits $PROD_CODE and names both the cause and the remedy"

# THE COMPLEMENT, and it is the half that makes the check mean anything: without it
# this section passes just as well against a binary that cannot start at all.
( cd "$ROOT" && exec env \
    PGHOST="$PGHOST" PGUSER="$CRM_PGUSER" PGPASSWORD="$CRM_PGPASSWORD" PGDATABASE="$CRM_DB" \
    ERP_TOKEN=a-static-development-token ERP_BASE_URL="$ERP_BASE_URL" TICK_INTERVAL_MS=60000 \
    node "$SCHED_BIN" ) > "$WORK/dev.out" 2> "$WORK/dev.err" &
DEV_SCHED_PID=$!
wait_for_line "$WORK/dev.out" '"type":"started"' "$DEV_SCHED_PID" 120 "the same binary without NODE_ENV=production"
grep -q '"type":"credential","kind":"static"' "$WORK/dev.out" \
  || { tail -10 "$WORK/dev.out" >&2; fail "it started, but not on the static credential"; }
grep -q "static ERP_TOKEN credential" "$WORK/dev.err" \
  || fail "it took the static credential silently — development only is a thing to say out loud"
stop_gracefully "$DEV_SCHED_PID" "the development scheduler"
DEV_SCHED_PID=""
ok "the same binary and the same ERP_TOKEN start outside production, with the warning on stderr"

# ---------------------------------------------------------------------------
echo
echo "--- 14. both processes are gone ---"
# A leaked listener is the failure that disguises itself: the next run fails on
# "something is already listening", four steps from the cause. The trap covers the
# failing path; this covers the passing one, which the trap never exercises.
STARTED_PIDS="$API_PID $IDP_PID"
for pid in $STARTED_PIDS; do
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
done
API_PID=""
IDP_PID=""
# Only this run's own pids are examined. Another agent's scheduler on this host is
# not this gate's business, and a `pgrep` wide enough to see it would fail the run
# for somebody else's process.
LEFT=""
for pid in $STARTED_PIDS; do
  kill -0 "$pid" 2>/dev/null && LEFT="$LEFT $pid"
done
[ -z "$LEFT" ] || fail "a process this gate started is still running:$LEFT"
ok "every process this gate started — ERP, 2 key sets, API, 3 schedulers — is accounted for"

# ---------------------------------------------------------------------------
echo
echo "--- 15. records that outlive the rows that named them ---"
# 0069, AFTER EVERY PROCESS IS GONE, deliberately. The dispatcher calls this function on every
# tick, so a seeded orphan left in front of a running scheduler would be settled by the binary
# somewhere between two assertions — which is the right behaviour and an unreadable test. §14
# has just proved nothing is running, so what follows is this gate's own transaction against the
# live CRM database, on real rows beside a run's worth of real ones.
#
# WHAT IT HAS TO SHOW, which is two things and not one: that an unsendable push lands in a state
# retention can reach, AND that a push a destination really refused is left exactly as it was.
# The second is the control, and without it the first is satisfied by a function that abandons
# everything.
#
# The endpoints are seeded DISABLED. They exist only to be deleted, and an enabled one would
# have been a live destination for every signal this tenant raised while the gate was still
# running — a fan-out the gate never asked for, to a url nothing is listening on.
ORPHAN_SEED="$(psql -d "$CRM_DB" -qAt -v ON_ERROR_STOP=1 <<SQL 2>&1
BEGIN;
WITH author AS (SELECT id FROM crm.rep_profile WHERE tenant_id = '$TENANT' AND subject = 'rep-ada'),
     eps AS (
       INSERT INTO crm.notification_endpoint
         (tenant_id, channel, url, secret_env, enabled, created_by, created_reason)
       SELECT '$TENANT', 'webhook', u.url, 'CRM_WEBHOOK_SECRET', false, a.id,
              'the live gate proving an orphaned push is abandoned and a refused one is not'
         FROM author a, (VALUES ('https://sink.invalid/abandoned'),
                                ('https://sink.invalid/refused')) AS u(url)
       RETURNING id, url
     ),
     notes AS (
       INSERT INTO crm.notification
         (tenant_id, recipient_rep_profile_id, kind, severity, subject, body, dedup_key)
       SELECT '$TENANT', a.id, 'erp_write_failed', 'urgent', k.subject, 'the live gate', k.dedup
         FROM author a, (VALUES ('an orphaned push', 'live-gate-0069-orphan'),
                                ('a refused push',  'live-gate-0069-refused')) AS k(subject, dedup)
       RETURNING id, dedup_key
     )
INSERT INTO crm.notification_delivery
  (tenant_id, notification_id, endpoint_id, state, last_status, last_error)
SELECT '$TENANT', n.id, e.id,
       CASE WHEN n.dedup_key LIKE '%refused' THEN 'dead' ELSE 'pending' END,
       CASE WHEN n.dedup_key LIKE '%refused' THEN 410 END,
       CASE WHEN n.dedup_key LIKE '%refused' THEN '410 Gone' END
  FROM notes n
  JOIN eps e ON (e.url LIKE '%refused') = (n.dedup_key LIKE '%refused');
-- And now the destination is gone, which is the only way to reach either state: 0048 dropped
-- the cascade, so the rows survive their endpoint and nothing in the product can delete one.
DELETE FROM crm.notification_endpoint
 WHERE tenant_id = '$TENANT' AND url LIKE 'https://sink.invalid/%';
COMMIT;
SELECT 'seeded';
SQL
)"
case "$ORPHAN_SEED" in
  *seeded*) ok "two pushes seeded whose endpoint has been deleted — one pending, one refused 410" ;;
  *) fail "could not seed the orphaned pushes: $ORPHAN_SEED" ;;
esac

SETTLED="$(psql -d "$CRM_DB" -At -c "SELECT crm.abandon_orphaned_deliveries('$TENANT')")"
[ "$SETTLED" = "1" ]   || fail "the settle claimed $SETTLED rows; it must take the pending push and leave the refused one"
ok "crm.abandon_orphaned_deliveries settled exactly one of the two"

# THE TENANT GUC IS SET EVEN THOUGH THIS CONNECTION IS A SUPERUSER, and the reason is worth
# recording because it looks redundant: a superuser bypasses RLS on a TABLE, but these two
# prune-candidate views are plain views owned by `crm_app`, so they are evaluated as `crm_app` —
# which is subject to FORCE ROW LEVEL SECURITY like anybody else. Without the setting the policy
# yields nothing and every assertion below would pass by reading an empty result. Found by
# writing it the obvious way first and getting silence.
ORPHAN_STATE="$(psql -d "$CRM_DB" -qAt -F'|' -c "SET app.current_tenant_id = '$TENANT'" -c "
  SELECT d.state,
         left(coalesce(d.abandoned_reason, '-'), 24),
         coalesce(d.last_error, '-'),
         coalesce(d.last_status::text, '-'),
         c.unsettled
    FROM crm.notification_delivery d
    JOIN crm.notification_delivery_prune_candidates c ON c.id = d.id
    JOIN crm.notification n ON n.id = d.notification_id
   WHERE d.tenant_id = '$TENANT' AND n.dedup_key LIKE 'live-gate-0069-%'
   ORDER BY n.dedup_key")"
# dedup_key sorts `…-orphan` before `…-refused`, so the first line is the one that was settled.
EXPECTED_ORPHAN="abandoned|orphaned-endpoint: the e|-|-|f"
EXPECTED_REFUSED="dead|-|410 Gone|410|t"
case "$ORPHAN_STATE" in
  "$EXPECTED_ORPHAN
$EXPECTED_REFUSED") ok "the unsendable one is abandoned with its reason and is PRUNABLE; the refused one is untouched and still held" ;;
  *) printf '%s
' "$ORPHAN_STATE" >&2
     fail "the two pushes did not end as 0069 requires (wanted $EXPECTED_ORPHAN then $EXPECTED_REFUSED)" ;;
esac

# AND THE INBOX IS RELEASED, which is the clause of the open row that was about the other table:
# a dead delivery holds its notification back from the prune forever (0046), so an orphan settled
# `dead` pinned an inbox row nobody could ever act on. The two notifications differ only in the
# state of their one delivery.
HELD="$(psql -d "$CRM_DB" -qAt -F'|' -c "SET app.current_tenant_id = '$TENANT'" -c "
  SELECT n.dedup_key, c.delivery_unsettled
    FROM crm.notification_prune_candidates c
    JOIN crm.notification n ON n.id = c.id
   WHERE c.tenant_id = '$TENANT' AND n.dedup_key LIKE 'live-gate-0069-%'
   ORDER BY n.dedup_key")"
case "$HELD" in
  "live-gate-0069-orphan|f
live-gate-0069-refused|t") ok "and its notification is no longer held back, where the refused one's still is" ;;
  *) printf '%s
' "$HELD" >&2; fail "the inbox hold is not what 0069 requires" ;;
esac

# The terminality, on a row this run really abandoned rather than on a fixture's.
TERMINAL="$(psql -d "$CRM_DB" -At -c "
  UPDATE crm.notification_delivery d SET state = 'pending'
   WHERE d.tenant_id = '$TENANT' AND d.state = 'abandoned'" 2>&1 || true)"
case "$TERMINAL" in
  *abandoned-is-terminal*orphaned-endpoint*) ok "and it cannot be moved out of abandoned, in a refusal that quotes its own reason" ;;
  *) fail "an abandoned push was not frozen, or the refusal does not say why: $TERMINAL" ;;
esac

# 0070. THE THIRD CHILD OF THIS SUBSYSTEM TO OUTLIVE ITS PARENT, and the one that also carried a
# bypass: 0045's hourly budget counts probe rows, so a cascade that took them with the endpoint
# handed the tenant back its spend. Two claims here, and the second is the rule change — the
# cooldown keys on the DESTINATION now, because what it protects is a third party's server and
# "disable the old endpoint, create a new one" was already producing a fresh row with no cooldown.
PROBE_SEED="$(psql -d "$CRM_DB" -qAt -v ON_ERROR_STOP=1 <<SQL 2>&1
BEGIN;
INSERT INTO crm.notification_endpoint
  (tenant_id, channel, url, secret_env, enabled, created_by, created_reason)
SELECT '$TENANT', 'webhook', u.url, 'CRM_WEBHOOK_SECRET', false, a.id,
       'the live gate proving a probe outlives its endpoint and the cooldown follows the url'
  FROM crm.rep_profile a, (VALUES ('https://sink.invalid/probed'),
                                  ('https://sink.invalid/probed')) AS u(url)
 WHERE a.tenant_id = '$TENANT' AND a.subject = 'rep-ada';
-- Through the live guard, so the destination on the row is the one the trigger copied rather
-- than one this gate wrote: the first probe is accepted.
INSERT INTO crm.notification_endpoint_probe (tenant_id, endpoint_id, requested_by)
SELECT '$TENANT', e.id, a.id
  FROM crm.notification_endpoint e, crm.rep_profile a
 WHERE e.tenant_id = '$TENANT' AND e.url = 'https://sink.invalid/probed'
   AND a.tenant_id = '$TENANT' AND a.subject = 'rep-ada'
 ORDER BY e.id LIMIT 1;
COMMIT;
SELECT 'probed ' || (SELECT count(*) FROM crm.notification_endpoint_probe
                      WHERE tenant_id = '$TENANT'
                        AND endpoint_url = 'https://sink.invalid/probed');
SQL
)"
case "$PROBE_SEED" in
  *"probed 1"*) ok "one probe requested through the live guard, which copied the destination onto it" ;;
  *) fail "could not request the probe: $PROBE_SEED" ;;
esac

# THE SECOND ENDPOINT, same url, never probed — and refused by the cooldown of the OTHER row's
# probe. Before 0070 this INSERT succeeded, which is the exemption the open row did not name.
TWIN_REFUSAL="$(psql -d "$CRM_DB" -At -c "
  INSERT INTO crm.notification_endpoint_probe (tenant_id, endpoint_id, requested_by)
  SELECT '$TENANT', e.id, a.id
    FROM crm.notification_endpoint e, crm.rep_profile a
   WHERE e.tenant_id = '$TENANT' AND e.url = 'https://sink.invalid/probed'
     AND a.tenant_id = '$TENANT' AND a.subject = 'rep-ada'
     AND NOT EXISTS (SELECT 1 FROM crm.notification_endpoint_probe p WHERE p.endpoint_id = e.id)
   ORDER BY e.id LIMIT 1" 2>&1 || true)"
# THE ORDER OF THE CLAUSES IS THE MESSAGE'S, not the one that reads best here: the url is the
# refusal's first argument and the "per DESTINATION" explanation closes the sentence. A pattern
# written the other way round failed this gate against a refusal that was exactly right — which
# is what comes of rehearsing the SQL and not the assertion over it.
case "$TWIN_REFUSAL" in
  *probe-cooldown*sink.invalid/probed*per\ DESTINATION*)
    ok "and a second endpoint pointing at the same url is refused by that destination's cooldown" ;;
  *) fail "a twin endpoint was probed inside the destination's cooldown: $TWIN_REFUSAL" ;;
esac

# AND THE DELETION, which is what the whole file is for. The budget before and after, as a number.
PROBE_AFTER="$(psql -d "$CRM_DB" -qAt -F'|' -c "SET app.current_tenant_id = '$TENANT'" -c "
  WITH spent_before AS (SELECT (SELECT used FROM crm.notification_probe_budget('$TENANT')) AS n),
       gone AS (
         DELETE FROM crm.notification_endpoint e
          WHERE e.tenant_id = '$TENANT' AND e.url = 'https://sink.invalid/probed'
         RETURNING 1
       )
  SELECT (SELECT n FROM spent_before),
         (SELECT count(*) FROM gone),
         (SELECT count(*) FROM crm.notification_endpoint_probe p
           WHERE p.tenant_id = '$TENANT' AND p.endpoint_url = 'https://sink.invalid/probed'),
         (SELECT used FROM crm.notification_probe_budget('$TENANT'))" 2>&1 || true)"
case "$PROBE_AFTER" in
  *probe-cooldown*|*ERROR*) fail "deleting the probed endpoints was refused: $PROBE_AFTER" ;;
esac
SPENT_BEFORE="$(printf '%s' "$PROBE_AFTER" | cut -d'|' -f1)"
DELETED="$(printf '%s' "$PROBE_AFTER" | cut -d'|' -f2)"
KEPT="$(printf '%s' "$PROBE_AFTER" | cut -d'|' -f3)"
SPENT_AFTER="$(printf '%s' "$PROBE_AFTER" | cut -d'|' -f4)"
[ "$DELETED" = "2" ] || fail "expected to delete both twin endpoints, deleted $DELETED ($PROBE_AFTER)"
[ "$KEPT" = "1" ] || fail "the probe did not outlive its endpoint — $KEPT row(s) left ($PROBE_AFTER)"
[ "$SPENT_AFTER" = "$SPENT_BEFORE" ]   || fail "deleting the endpoint refunded the probe budget: $SPENT_BEFORE then $SPENT_AFTER"
ok "both endpoints deleted, the probe survived them, and the budget still counts it ($SPENT_BEFORE spent, unchanged)"

# 0071. THE BOUND, on the tenant this run has been writing to all along — which has real
# endpoints in it, created through the real API, so the count the refusal names is a count of
# rows this gate actually made. Set the cap TO that count and the next destination is refused;
# raise it by one and the same statement is accepted. The route's 409 is asserted by the API
# suite; what this proves is the TRIGGER, on live data, which is where the rule lives.
#
# THE CAP IS CONFIGURATION, so writing it needs an author and a reason (0061) — the same DO
# block §11c uses, and the proof that the guard is on rather than a workaround for it.
# -q, or psql's own BEGIN/DO/INSERT/COMMIT tags land inside the ok: line below and the
# evidence reads like a transcript instead of a verdict.
CAP_SET="$(psql -d "$CRM_DB" -qAt -v ON_ERROR_STOP=1 <<SQL 2>&1
BEGIN;
DO \$\$
BEGIN
  PERFORM set_config('app.change_actor',
                     (SELECT id::text FROM crm.rep_profile
                       WHERE tenant_id = '$TENANT' AND subject = 'rep-ada'), true);
  PERFORM set_config('app.change_reason',
                     'the live gate pinning this tenant to the destinations it already has', true);
END
\$\$;
INSERT INTO crm.notification_policy (tenant_id, max_endpoints)
VALUES ('$TENANT', (SELECT count(*) FROM crm.notification_endpoint WHERE tenant_id = '$TENANT'))
ON CONFLICT (tenant_id) DO UPDATE
  SET max_endpoints = (SELECT count(*) FROM crm.notification_endpoint WHERE tenant_id = '$TENANT'),
      updated_at = now();
COMMIT;
SELECT used || ' of ' || max_endpoints FROM crm.notification_endpoint_cap('$TENANT');
SQL
)"
case "$CAP_SET" in
  *"1 of 1"*|*"2 of 2"*|*"3 of 3"*)
    ok "the tenant's endpoint cap is set to what it already holds ($CAP_SET)" ;;
  *) fail "could not set the endpoint cap: $CAP_SET" ;;
esac

CAP_REFUSAL="$(psql -d "$CRM_DB" -At -c "
  INSERT INTO crm.notification_endpoint
    (tenant_id, channel, url, secret_env, created_by, created_reason)
  SELECT '$TENANT', 'webhook', 'https://sink.invalid/one-too-many', 'CRM_WEBHOOK_SECRET', a.id,
         'the destination this tenant is not allowed to add'
    FROM crm.rep_profile a WHERE a.tenant_id = '$TENANT' AND a.subject = 'rep-ada'" 2>&1 || true)"
case "$CAP_REFUSAL" in
  *endpoint-cap*permitted\ notification\ endpoints*re-enable\ a\ disabled\ endpoint*max_endpoints*)
    ok "and one more destination is refused by name, with both ways out in the sentence" ;;
  *) fail "an endpoint past the cap was accepted, or the refusal says too little: $CAP_REFUSAL" ;;
esac

# AND THE WAY OUT WORKS, which is what separates a bound from a wall. Raised by one, the same
# statement is accepted — so the refusal above was the cap and not something else.
CAP_RAISED="$(psql -d "$CRM_DB" -qAt -v ON_ERROR_STOP=1 <<SQL 2>&1
BEGIN;
DO \$\$
BEGIN
  PERFORM set_config('app.change_actor',
                     (SELECT id::text FROM crm.rep_profile
                       WHERE tenant_id = '$TENANT' AND subject = 'rep-ada'), true);
  PERFORM set_config('app.change_reason',
                     'the live gate raising the cap it had just set, to prove the way out', true);
END
\$\$;
UPDATE crm.notification_policy
   SET max_endpoints = max_endpoints + 1, updated_at = now()
 WHERE tenant_id = '$TENANT';
INSERT INTO crm.notification_endpoint
  (tenant_id, channel, url, secret_env, enabled, created_by, created_reason)
SELECT '$TENANT', 'webhook', 'https://sink.invalid/one-too-many', 'CRM_WEBHOOK_SECRET', false, a.id,
       'the destination this tenant is now allowed to add'
  FROM crm.rep_profile a WHERE a.tenant_id = '$TENANT' AND a.subject = 'rep-ada';
COMMIT;
SELECT used || ' of ' || max_endpoints FROM crm.notification_endpoint_cap('$TENANT');
SQL
)"
case "$CAP_RAISED" in
  *"2 of 2"*|*"3 of 3"*|*"4 of 4"*)
    ok "and raising the cap by one lets the same destination in ($CAP_RAISED)" ;;
  *) fail "raising the cap did not admit the endpoint: $CAP_RAISED" ;;
esac

# 0073. IS EVERY TENANT WITH DATA ACTUALLY REGISTERED, asked of the deployment this run built.
# Nothing in `crm.*` references `crm.tenant`, so a tenant can have rows everywhere and no registry
# row — and every per-tenant job walks the registry, so that tenant is served by the API and
# watched by nothing. This gate's database has exactly one tenant and it was provisioned with a
# registry row in §4, so the expected answer is clean; the script's own control (it plants an
# unregistered tenant in a transaction it rolls back) is what stops that clean verdict from being
# a query that found nothing.
#
# RUN AS THE ADMIN, which is this gate's own connection: enumeration across tenants is a
# privileged act, `crm.tenants_with_data()` REFUSES a role row-level security confines rather than
# answering zero, and that refusal is asserted separately below.
REGISTRY_OUT="$(PGDATABASE="$CRM_DB" "$ROOT/scripts/verify-tenant-registry.sh" 2>&1)" || {
  printf '%s\n' "$REGISTRY_OUT" >&2
  fail "the tenant registry does not account for every tenant with data in $CRM_DB"
}
# The control changed shape at 0075: a tenant with data and no registry row can no longer be
# planted at all (every tenant-scoped table references crm.tenant), so the script proves the plant
# is REFUSED and that its derivation still enumerates tenants, instead of detecting a plant. Both
# phrasings are the control; the old one alone made this case fail on a correct run (docs/ADR-0021 §9).
case "$REGISTRY_OUT" in
  *"detects a planted unregistered tenant"*"is registered"*|*"cannot be planted at all"*"still enumerates tenants with data"*"is registered"*)
    ok "every tenant with data in $CRM_DB is registered, and the check proved it can say otherwise" ;;
  *) printf '%s\n' "$REGISTRY_OUT" >&2
     fail "the registry check passed without its control, which makes the verdict meaningless" ;;
esac

# AND THE REFUSAL, on the identity the product actually runs as. A reconciliation that answered
# zero under `crm_app` would report every deployment clean forever.
CONFINED="$(PGPASSWORD="${CRM_PGPASSWORD:-crm_app}" psql -h "$PGHOST" -U "${CRM_PGUSER:-crm_app}" \
  -d "$CRM_DB" -At -c "SELECT count(*) FROM crm.tenants_with_data()" 2>&1 || true)"
case "$CONFINED" in
  *tenant-enumeration-confined*BYPASSRLS*)
    ok "and the application role is refused by name, not answered with zero" ;;
  *) fail "crm_app was not refused the tenant enumeration: $CONFINED" ;;
esac

# ---------------------------------------------------------------------------
echo
echo "--- 16. the retention vocabulary still matches the ERP's own source ---"
# Migration 0051 takes the obligation codes (five, eight since 0212) verbatim from the ERP's RETENTION_OBLIGATIONS so
# that a deletion recorded on both sides of the boundary reads as one record rather than two
# dialects. The whole value of that is lost the first time one side renames a code, and a
# vocabulary copied by hand is a vocabulary that drifts — so this reads the ERP's SOURCE rather
# than trusting the comment that says where the codes came from.
#
# A grep and not an import: the CRM deliberately depends on no @crossengin/* package (it reads
# over HTTP), so there is nothing to typecheck against. The ERP file is read-only here, as
# every other use of this checkout is.
ERP_OBLIGATIONS_FILE="$ERP_DIR/packages/tenant-lifecycle/src/gdpr-deletion.ts"
if [ ! -f "$ERP_OBLIGATIONS_FILE" ]; then
  fail "the ERP has no $ERP_OBLIGATIONS_FILE — 0051's shared obligation codes cannot be checked"
fi
erp_codes="$(awk '/^export const RETENTION_OBLIGATIONS = \[/{inside=1;next} inside&&/^\] as const;/{exit} inside' \
             "$ERP_OBLIGATIONS_FILE" | sed -n 's/.*"\([a-z0-9_]*\)".*/\1/p' | sort | tr '\n' ' ')"
[ -n "$erp_codes" ] || fail "could not read RETENTION_OBLIGATIONS out of $ERP_OBLIGATIONS_FILE"

# The CRM's half, from the CRM's own constant, through the same extraction.
crm_codes="$(awk '/^export const ERP_RETENTION_OBLIGATIONS = \[/{inside=1;next} inside&&/^\] as const;/{exit} inside' \
             "$ROOT/packages/erasure/src/obligations.ts" | sed -n 's/.*"\([a-z0-9_]*\)".*/\1/p' | sort | tr '\n' ' ')"
[ -n "$crm_codes" ] || fail "could not read ERP_RETENTION_OBLIGATIONS out of packages/erasure/src/obligations.ts"

if [ "$erp_codes" != "$crm_codes" ]; then
  fail "the shared retention vocabulary has drifted. ERP: [$erp_codes] CRM: [$crm_codes]"
fi
ok "0051's shared obligation codes are spelled exactly as the ERP spells them — $crm_codes"

# And the database agrees with the TypeScript, which the contract suite also asserts — repeated
# here because this gate runs against a database built by the real migration runner.
db_codes="$(PGPASSWORD="${CRM_PGPASSWORD:-crm_app}" psql -h "$PGHOST" -U "${CRM_PGUSER:-crm_app}" -d "$CRM_DB" \
            -tAc "SELECT string_agg(o, ' ' ORDER BY o) FROM unnest(crm.retention_obligations()) o" 2>/dev/null || true)"
[ -n "$db_codes" ] || fail "crm.retention_obligations() answered nothing"
for code in $crm_codes; do
  case " $db_codes " in
    *" $code "*) ;;
    *) fail "crm.retention_obligations() is missing the shared code $code" ;;
  esac
done
ok "and crm.retention_obligations() carries every one of them — $db_codes"

# ---------------------------------------------------------------------------
echo
echo "--- 17. the ERP checkout is exactly as it was found ---"
erp_manifest > "$WORK/erp-after.txt"
if diff -q "$WORK/erp-before.txt" "$WORK/erp-after.txt" >/dev/null; then
  ok "not one file under $ERP_DIR changed (CrossEngin $(echo "$ERP_HEAD" | cut -c1-12), dirty=$ERP_DIRTY)"
else
  diff -u "$WORK/erp-before.txt" "$WORK/erp-after.txt" | head -20 >&2
  fail "this run MODIFIED the ERP checkout — it is read-only; see the diff above"
fi

# ---------------------------------------------------------------------------
echo
BIN_CHECKS=0
BIN_FAILS=0
while read -r c f; do
  BIN_CHECKS=$((BIN_CHECKS + c))
  BIN_FAILS=$((BIN_FAILS + f))
done < "$WORK/counts"
[ "$BIN_FAILS" -eq 0 ] || fail "$BIN_FAILS binary check(s) failed"
ok "$LIB_CHECKS checks over the dist as a library + $BIN_CHECKS over the two binaries = $((LIB_CHECKS + BIN_CHECKS)), 0 failures"
ok "every live check passed"
