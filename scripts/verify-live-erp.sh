#!/usr/bin/env bash
# Run the CRM's ERP-facing code against a RUNNING CrossEngin operate-server BOOTED THE WAY THE
# ERP SHIPS IT, with the CRM reaching it as an ERP AGENT (docs/ADR-0002).
#
# WHY THIS REPLACED THE OLDER GATE. The gate that used to live at this path booted the ERP with
# `--jwks-url` pointing at the CRM's own key set and minted Ed25519 service tokens carrying
# `erp_admin`. The ERP's shipped compose runs `--credential-login`, which the ERP's CLI refuses
# to combine with `--jwks-url`, so that arrangement cannot be configured against a shipped ERP
# at all — and an `erp_admin` service identity in a process that also serves reps is the
# opposite of the isolation rule. That gate is kept, unchanged in substance, as
# `scripts/verify-live-erp-service-token.sh`, for an ERP deliberately run the older way.
#
# WHAT THIS ONE DOES.
#   1-3  builds the CRM, fingerprints the ERP checkout and records which commit it is, and
#        migrates a throwaway ERP database with the ERP's own applier
#   4    proves the old arrangement is refused by the shipped ERP (--credential-login with
#        --jwks-url), then boots the ERP with the shipped compose's flags
#   5    provisions a tenant, an ERP administrator, a password and a session through the ERP's
#        OWN routes, and creates two agents through `/v1/admin/agents`: the CRM's, with
#        narrow roles and no automatic writes, and a control holding `erp_admin`
#   6    rebuilds the CRM database and points the tenant's `crm.erp_service_principal` row at
#        the agent (credential = 'agent_key', agent_id pinned)
#   7    checks the committed schema baseline against what this ERP serves to the agent
#   8    drives the shipped CRM dist at it (scripts/live-erp/drive-agent.mjs): the credential
#        built from ERP_AGENT_KEYS_FILE, the identity check, every read, the isolation rule on
#        the wire, the proposal flow for creates and transitions, a grant, an expense claim
#        taken from draft to approved in the ERP by person approvals and then reimbursed
#        (docs/ADR-0003; with LIVE_SEGREGATION_OF_DUTIES=1, by a second person), sample custody
#        against ADR-0522's stock fields (docs/ADR-0009: lot- and serial-tracked items, a rep's
#        field_custody location found by employee, issues paired by link and polled
#        incrementally across pages, issued serials confirmed, a return as a linked transfer
#        pair with expiry, a disbursement and a witnessed destruction mirrored, a structured
#        stock shortfall, the reconciliation comparing disbursements), a suspension
#   9    starts the scheduler BINARY with only ERP_AGENT_KEYS_FILE and checks what it logs
#   9b   rotates the CRM's agent with no window (docs/ADR-0008): a second agent is created in the
#        ERP and staged in the CRM, verification refuses it until its key is loaded, the
#        scheduler is restarted with both keys and verifies it on GET /v1/agent/self, the CRM
#        switches, the scheduler confirms a write-path request as the new agent, and only then
#        is the old agent revoked in the ERP — with the scheduler serving throughout
#   9c   what an agent sees of its tenant (docs/ADR-0008): the ERP suspends the tenant, the
#        scheduler records `writes_blocked`, holds the relay and tells both CRM administrators;
#        the ERP reactivates it and the CRM is told again; the new agent is suspended and the
#        CRM records `key_refused`, then it is reactivated
#   10-11 the retention vocabulary against the ERP's source, and the checkout untouched
#
# THE ERP RUNS AS THE SHIPPED COMPOSE RUNS IT. `migrate` and `document-indexes` run as the
# database owner (PGUSER); the role the API connects as is then created by the ERP's OWN
# `deploy/postgres/roles/app-role.sql`, exactly as the compose's `app-role` step runs it, and
# the API is booted as that role — LOGIN, NOSUPERUSER, NOBYPASSRLS, owning nothing — so every
# row-level-security policy of the ERP is in force for every request the CRM makes. The boot
# line `[pg] row-level security: … is confined` is checked, and the role's attributes are read
# back from pg_roles rather than assumed.
#
# WHAT IT DOES NOT PROVE:
#   * The deletion-request flow: the shipped compose mounts no deletion-request route, so a
#     tenant cannot be put in `pending_deletion` or `deleted` here. What the CRM does then is
#     proved in packages/relay/src/standing.contract.test.ts against the ERP's documented answer.
#   * The shipped compose's AI, FX-rate, record-import, unusual-entries and agent-runs flags are
#     omitted (they need a model provider or the network and touch nothing the CRM calls).
#   * Only one tenant and one scheduler instance.
#   * The tenant-deletion watch: the shipped compose mounts no `/v1/platform/.../tombstones`
#     route, and an agent may not read a platform route anyway (agent_person_only).
#   * It is not a CI gate: it needs a Postgres cluster and a built CrossEngin checkout.
#
# Usage:
#   ./scripts/verify-live-erp.sh
#   CROSSENGIN_DIR=/path/to/CrossEngin PGHOST=/path/to/socket ./scripts/verify-live-erp.sh
#
# The ERP checkout is READ-ONLY throughout: read, run, pointed at a throwaway database, and
# fingerprinted before and after.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ERP_DIR="${CROSSENGIN_DIR:-/home/user/CrossEngin}"
ERP_PORT="${ERP_PORT:-8788}"
ERP_DB="${ERP_PGDATABASE:-erp_agent_verify}"
CRM_DB="${CRM_PGDATABASE:-crm_agent_verify}"
# The issuer and audience the shipped compose passes (`https://${DOMAIN:-localhost}/`).
ERP_JWT_ISSUER="https://localhost/"
ERP_JWT_AUDIENCE="crossengin-operate"
# The CRM's OWN identity provider, which signs reps' login tokens. A different issuer, a
# different key: the point of §8's isolation check is that the ERP trusts none of it.
CRM_OIDC_ISSUER="https://idp.crm.test"
CRM_OIDC_AUDIENCE="crm-api"
# The CRM agent's ERP roles. Read-only by default, plus the roles whose writes the CRM asks for:
# warehouse_clerk (StockMovement.create), erp_accountant (Expense create, submit, reimburse) and
# controller (Expense approve — the agent may only ASK for what its own roles permit, and a
# person approves it; docs/ADR-0003). Never an administrator: the fence in
# packages/db/src/erp-isolation.contract.test.ts refuses a script that defaults to one.
AGENT_PRIMARY_ROLE="${LIVE_AGENT_PRIMARY_ROLE:-erp_viewer}"
AGENT_SECONDARY_ROLES="${LIVE_AGENT_SECONDARY_ROLES:-warehouse_clerk erp_accountant controller}"
# LIVE_SEGREGATION_OF_DUTIES=1 boots the ERP with --segregation-of-duties, under which the person
# who created an ERP record may not approve it, so a second person must (docs/ADR-0003). The
# shipped compose does not pass it; run the gate both ways.
SOD="${LIVE_SEGREGATION_OF_DUTIES:-0}"
CRM_PGUSER="${CRM_PGUSER:-crm_app}"
CRM_PGPASSWORD="${CRM_PGPASSWORD:-crm_app}"

export PGHOST="${PGHOST:-/var/run/postgresql}"
export PGUSER="${PGUSER:-postgres}"

WORK="$(mktemp -d)"
chmod 700 "$WORK"
ERP_PID=""
SCHED_PID=""

fail() { echo "FAIL: $*" >&2; exit 1; }
ok()   { echo "ok: $*"; }

cleanup() {
  local code=$?
  [ -n "$ERP_PID" ] && kill "$ERP_PID" 2>/dev/null || true
  [ -n "$SCHED_PID" ] && kill "$SCHED_PID" 2>/dev/null || true
  if [ "$code" -ne 0 ]; then
    for log in erp.log sched.out sched.err; do
      if [ -s "$WORK/$log" ]; then
        echo; echo "--- last 20 lines of $log ---" >&2
        tail -20 "$WORK/$log" >&2
      fi
    done
  fi
  rm -rf "$WORK"
  exit "$code"
}
trap cleanup EXIT

# Reads one JSON field from a file without echoing the file. `jq -er` exits non-zero on null.
field() { jq -er "$2" "$1"; }

command -v node >/dev/null || fail "node not found"
command -v psql >/dev/null || fail "psql not found"
command -v jq >/dev/null || fail "jq not found"
[ -d "$ERP_DIR" ] || fail "no CrossEngin checkout at $ERP_DIR (set CROSSENGIN_DIR)"
curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$ERP_PORT/" \
  && fail "something is already listening on 127.0.0.1:$ERP_PORT — stop it, or set ERP_PORT"
ok "port $ERP_PORT is free"

# ---------------------------------------------------------------------------
echo "--- 1. the CRM's own dist is current ---"
(cd "$ROOT" && npx tsc --build) || fail "the CRM workspace does not build"
SCHED_BIN="$ROOT/packages/scheduler/dist/bin/scheduler.js"
for p in acl credential relay db sample expense; do
  [ -f "$ROOT/packages/$p/dist/index.js" ] || fail "packages/$p/dist/index.js is missing after a build"
done
[ -f "$SCHED_BIN" ] || fail "no built scheduler binary at $SCHED_BIN"
ok "the CRM workspace is built, including the scheduler binary"

# ---------------------------------------------------------------------------
echo "--- 2. the ERP checkout is built, and a manifest of it is taken ---"
ERP_BIN="$ERP_DIR/apps/operate-server/dist/bin/operate-server.js"
MIGRATE_BIN="$ERP_DIR/packages/kernel-pg/dist/bin/crossengin-pg.js"
[ -f "$ERP_BIN" ] || fail "no built operate-server at $ERP_BIN — build the ERP checkout first"
[ -f "$MIGRATE_BIN" ] || fail "no built crossengin-pg at $MIGRATE_BIN"
erp_manifest() {
  find "$ERP_DIR/apps" "$ERP_DIR/packages" "$ERP_DIR/deploy" \
    -type f \( -name '*.ts' -o -name '*.json' -o -name '*.sql' -o -name '*.md' \) \
    -printf '%p %T@ %s\n' 2>/dev/null | sort
}
erp_manifest > "$WORK/erp-before.txt"
ERP_HEAD="unknown"
if command -v git >/dev/null && git -C "$ERP_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  ERP_HEAD="$(git -C "$ERP_DIR" rev-parse HEAD)"
  if [ -n "$(git -C "$ERP_DIR" status --porcelain)" ]; then
    git -C "$ERP_DIR" status --porcelain | head -10 >&2
    fail "the ERP checkout has uncommitted changes, so this run could not say which ERP it verified against"
  fi
  # A dist older than the newest commit touching non-test source is evidence about an older
  # ERP than the one the commit names. Warned, not refused: rebuilding is the ERP's business.
  LAST_SRC="$(git -C "$ERP_DIR" log -1 --format=%ct -- apps packages ':(exclude)*.test.ts' ':(exclude)*.md' 2>/dev/null || echo 0)"
  DIST_AT="$(stat -c %Y "$ERP_BIN")"
  if [ "$DIST_AT" -lt "$LAST_SRC" ]; then
    echo "    WARNING: operate-server's dist is older than the last commit to non-test source under apps/ or packages/." >&2
  fi
  ok "verifying against CrossEngin $(echo "$ERP_HEAD" | cut -c1-12) — $(git -C "$ERP_DIR" log -1 --format=%s | cut -c1-60)"
else
  echo "    note: $ERP_DIR is not a git checkout, so this run cannot record which ERP it verified." >&2
fi

# ---------------------------------------------------------------------------
echo "--- 3. a throwaway ERP database, migrated by the ERP's own applier ---"
dropdb --if-exists "$ERP_DB" || fail "could not drop $ERP_DB"
createdb "$ERP_DB" || fail "createdb $ERP_DB failed"
if ! psql -d "$ERP_DB" -At -c "SELECT 1 FROM pg_available_extensions WHERE name='pg_uuidv7'" | grep -q 1; then
  psql -d "$ERP_DB" -v ON_ERROR_STOP=1 -q -f "$ERP_DIR/deploy/supabase/00-uuidv7.sql" \
    || fail "could not define uuid_generate_v7() in $ERP_DB"
fi
PGDATABASE="$ERP_DB" node "$MIGRATE_BIN" apply > "$WORK/migrate.log" 2>&1 \
  || { tail -20 "$WORK/migrate.log" >&2; fail "the ERP migration applier failed against $ERP_DB"; }
grep -q "failed:  *0" "$WORK/migrate.log" || { tail -20 "$WORK/migrate.log" >&2; fail "the ERP migration left failures"; }
ok "$ERP_DB migrated by crossengin-pg"

# The compose's `app-role` step, run the way the compose runs it: the ERP's own script, as the
# owner, with the name and password in the environment (never on argv). A fresh password per
# run; the role is cluster-wide, and the script re-asserts it idempotently.
APP_ROLE="${ERP_APP_ROLE:-crossengin_app}"
APP_PASSWORD="$(openssl rand -hex 24)"
CROSSENGIN_APP_DB_USER="$APP_ROLE" CROSSENGIN_APP_DB_PASSWORD="$APP_PASSWORD" PGDATABASE="$ERP_DB" \
  psql -v ON_ERROR_STOP=1 -q -f "$ERP_DIR/deploy/postgres/roles/app-role.sql" > "$WORK/app-role.log" 2>&1 \
  || { tail -20 "$WORK/app-role.log" >&2; fail "the ERP's app-role.sql failed"; }
ROLE_ATTRS="$(psql -d "$ERP_DB" -At -c "SELECT rolcanlogin::text || ' ' || rolsuper::text || ' ' || rolbypassrls::text FROM pg_roles WHERE rolname = '$APP_ROLE'")"
[ "$ROLE_ATTRS" = "true false false" ] || fail "$APP_ROLE has login/superuser/bypassrls = '$ROLE_ATTRS', not 'true false false'"
OWNED="$(psql -d "$ERP_DB" -At -c "SELECT count(*) FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname = '$APP_ROLE'")"
[ "$OWNED" = "0" ] || fail "$APP_ROLE owns $OWNED relations in $ERP_DB"
ok "$APP_ROLE created by the ERP's own app-role.sql: LOGIN, NOSUPERUSER, NOBYPASSRLS, owning nothing"

# The compose's `document-indexes` step: the owner builds the unique indexes `--store pg`
# enforces, because the app role cannot CREATE INDEX on a table it does not own.
PGDATABASE="$ERP_DB" node "$ERP_BIN" document-indexes --pack erp-core > "$WORK/document-indexes.log" 2>&1 \
  || { tail -20 "$WORK/document-indexes.log" >&2; fail "the ERP's document-indexes step failed"; }
ok "the document store's unique indexes built by the owner, as the compose's document-indexes step does"

# ---------------------------------------------------------------------------
echo "--- 4. the ERP, booted with the shipped compose's flags ---"
# Secrets the shipped compose takes from the environment, generated per run and never echoed.
BOOT_TOKEN="$(openssl rand -hex 24)"
ERP_ENV=(
  PGHOST="$PGHOST" PGUSER="$APP_ROLE" PGPASSWORD="$APP_PASSWORD" PGDATABASE="$ERP_DB"
  OPERATE_API_KEY_SPECS="$BOOT_TOKEN:platform_admin:00000000-0000-4000-8000-000000000000"
  CREDENTIAL_PEPPER="$(openssl rand -base64 32)"
  OPERATE_TOKEN_SIGNING_KEY="$(openssl rand -base64 32)"
  CURSOR_ENCRYPTION_SECRET="$(openssl rand -base64 32)"
  AUDIT_CHAIN_SIGNING_KEY="$(openssl rand -base64 32)"
)
SHIPPED_FLAGS=(
  --pack erp-core --store pg --port "$ERP_PORT" --scheme https
  --platform-admin --platform-user-routes --platform-user-role platform_admin
  --idempotency-store pg
  --credential-login --credential-admin-role platform_admin
  --access-request-routes --incident-role platform_admin
  --admin-role erp_admin --admin-role platform_admin
  --jwt-issuer "$ERP_JWT_ISSUER" --jwt-audience "$ERP_JWT_AUDIENCE"
  --workflow-workers --schedule-ms 60000 --schedule-all-tenants --emit-entity-events
  --job-actor-role erp_admin
  --agent-admin-role erp_admin
  --notification-drain-ms 15000
  --read-state-routes --read-state-role erp_admin --read-state-role platform_admin --read-state-role controller
  --tenant-status-gate --checkpoints --integrity-proof
)
if [ "$SOD" = "1" ]; then
  SHIPPED_FLAGS+=(--segregation-of-duties)
  echo "    note: --segregation-of-duties is ON for this run (not in the shipped compose)"
fi

# The arrangement the older gate depended on, refused by the ERP that ships.
set +e
( cd "$ERP_DIR" && exec env "${ERP_ENV[@]}" timeout 30 node "$ERP_BIN" "${SHIPPED_FLAGS[@]}" \
    --jwks-url "http://127.0.0.1:1/.well-known/jwks.json" ) > "$WORK/jwks-refused.log" 2>&1
JWKS_CODE=$?
set -e
[ "$JWKS_CODE" -ne 0 ] || fail "the ERP STARTED with --credential-login and --jwks-url together"
grep -qi "mutually exclusive" "$WORK/jwks-refused.log" \
  || { tail -5 "$WORK/jwks-refused.log" >&2; fail "the ERP refused --jwks-url for a reason other than the one this gate is about"; }
ok "the shipped ERP refuses --jwks-url beside --credential-login, so a CRM JWKS cannot be trusted by it"

( cd "$ERP_DIR" && exec env "${ERP_ENV[@]}" node "$ERP_BIN" "${SHIPPED_FLAGS[@]}" ) > "$WORK/erp.log" 2>&1 &
ERP_PID=$!
ERP_BASE_URL="http://127.0.0.1:$ERP_PORT"
for _ in $(seq 1 240); do
  curl -fs -o /dev/null "$ERP_BASE_URL/readyz" && break
  kill -0 "$ERP_PID" 2>/dev/null || fail "operate-server exited during boot"
  sleep 0.5
done
curl -fs -o /dev/null "$ERP_BASE_URL/readyz" || fail "operate-server never became ready on $ERP_PORT"
ok "operate-server is ready on $ERP_PORT with the shipped flags"
RLS_LINE="$(grep -m1 '\[pg\] row-level security:' "$WORK/erp.log" || true)"
case "$RLS_LINE" in
  *"$APP_ROLE is confined"*) ok "the ERP says so itself — ${RLS_LINE:0:110}" ;;
  *) fail "the ERP's row-level-security boot line does not say $APP_ROLE is confined: ${RLS_LINE:-<absent>}" ;;
esac
ANON="$(curl -s -o /dev/null -w '%{http_code}' "$ERP_BASE_URL/v1/items")"
[ "$ANON" = "401" ] || fail "an unauthenticated GET /v1/items returned $ANON, not 401"
ok "an unauthenticated request is refused 401, so acceptance below means something"

# ---------------------------------------------------------------------------
echo "--- 5. a tenant, an ERP administrator and two agents, through the ERP's own routes ---"
boot() { curl -fsS -H "x-api-key: $BOOT_TOKEN" -H 'content-type: application/json' "$@"; }
boot -X POST "$ERP_BASE_URL/v1/platform/tenants" -d '{"slug":"crm-live","name":"CRM Live"}' > "$WORK/tenant.json" \
  || fail "could not create the tenant"
TENANT="$(field "$WORK/tenant.json" '.tenant.id // .id')"
ok "tenant $TENANT created by the ERP"
boot -X POST "$ERP_BASE_URL/v1/platform/tenants/$TENANT/starter-chart" -d '{}' > "$WORK/chart.json" \
  || fail "could not give the tenant its starter chart"
ok "and given the ERP's starter chart of accounts"

ADMIN_EMAIL="erp-admin@crm-live.test"
ADMIN_PASSWORD="$(openssl rand -base64 24)"
boot -X POST "$ERP_BASE_URL/v1/platform/users" \
  -d "{\"user\":{\"email\":\"$ADMIN_EMAIL\",\"displayName\":\"ERP Admin\"}}" > "$WORK/user.json" \
  || fail "could not create the ERP administrator"
ADMIN_ID="$(field "$WORK/user.json" '.user.id // .id')"
# The administrator holds every role it will give the agent: an agent may hold only roles its
# creator holds (`agent_role_escalation`).
SECONDARY_JSON="$(printf '%s\n' $AGENT_PRIMARY_ROLE $AGENT_SECONDARY_ROLES | jq -R . | jq -cs .)"
boot -X POST "$ERP_BASE_URL/v1/platform/tenants/$TENANT/members" \
  -d "{\"userId\":\"$ADMIN_ID\",\"primaryRole\":\"erp_admin\",\"secondaryRoles\":$SECONDARY_JSON,\"status\":\"active\"}" \
  > /dev/null || fail "could not grant the administrator a membership"
jq -n --arg id "$ADMIN_ID" --arg pw "$ADMIN_PASSWORD" '{confirmUserId:$id, password:$pw}' \
  | boot -X POST "$ERP_BASE_URL/v1/platform/users/$ADMIN_ID/credential" -d @- > /dev/null \
  || fail "could not set the administrator's password"
jq -n --arg t "$TENANT" --arg e "$ADMIN_EMAIL" --arg pw "$ADMIN_PASSWORD" '{tenant:$t, email:$e, password:$pw}' \
  | curl -fsS -H 'content-type: application/json' -X POST "$ERP_BASE_URL/v1/auth/token" -d @- > "$WORK/login.json" \
  || fail "the administrator could not log in"
( umask 077; field "$WORK/login.json" '.token' > "$WORK/admin.session" )
ok "an erp_admin person exists, with a password, and logged in through /v1/auth/token"

# A SECOND person, for the ERP's segregation of duties: `controller` may approve an Expense and
# `ap_clerk` may reimburse one, so this person can do both where the record's creator may not.
APPROVER_EMAIL="erp-approver@crm-live.test"
APPROVER_PASSWORD="$(openssl rand -base64 24)"
boot -X POST "$ERP_BASE_URL/v1/platform/users" \
  -d "{\"user\":{\"email\":\"$APPROVER_EMAIL\",\"displayName\":\"ERP Approver\"}}" > "$WORK/approver.json" \
  || fail "could not create the second ERP person"
APPROVER_ID="$(field "$WORK/approver.json" '.user.id // .id')"
boot -X POST "$ERP_BASE_URL/v1/platform/tenants/$TENANT/members" \
  -d "{\"userId\":\"$APPROVER_ID\",\"primaryRole\":\"controller\",\"secondaryRoles\":[\"ap_clerk\"],\"status\":\"active\"}" \
  > /dev/null || fail "could not grant the second person a membership"
jq -n --arg id "$APPROVER_ID" --arg pw "$APPROVER_PASSWORD" '{confirmUserId:$id, password:$pw}' \
  | boot -X POST "$ERP_BASE_URL/v1/platform/users/$APPROVER_ID/credential" -d @- > /dev/null \
  || fail "could not set the second person's password"
jq -n --arg t "$TENANT" --arg e "$APPROVER_EMAIL" --arg pw "$APPROVER_PASSWORD" '{tenant:$t, email:$e, password:$pw}' \
  | curl -fsS -H 'content-type: application/json' -X POST "$ERP_BASE_URL/v1/auth/token" -d @- > "$WORK/approver-login.json" \
  || fail "the second person could not log in"
( umask 077; field "$WORK/approver-login.json" '.token' > "$WORK/approver.session" )
rm -f "$WORK/approver-login.json"
ok "and a second person (controller + ap_clerk), who can approve and reimburse an Expense"

admin() { curl -sS -H "authorization: Bearer $(cat "$WORK/admin.session")" -H "x-tenant-id: $TENANT" \
            -H 'content-type: application/json' "$@"; }
SECONDARY_ONLY_JSON="$(printf '%s\n' $AGENT_SECONDARY_ROLES | jq -R . | jq -cs .)"
admin -o "$WORK/agent.json" -w '%{http_code}' -X POST "$ERP_BASE_URL/v1/admin/agents" \
  -d "{\"name\":\"CRM\",\"description\":\"The pharma CRM's integration\",\"primaryRole\":\"$AGENT_PRIMARY_ROLE\",\"secondaryRoles\":$SECONDARY_ONLY_JSON,\"automaticWrites\":[]}" \
  > "$WORK/agent.code"
[ "$(cat "$WORK/agent.code")" = "201" ] || { jq . "$WORK/agent.json" >&2; fail "could not create the CRM's agent"; }
AGENT_ID="$(field "$WORK/agent.json" '.agent.id')"
( umask 077; field "$WORK/agent.json" '.token' > "$WORK/agent.key" )
ok "the CRM's agent $AGENT_ID created by the administrator ($AGENT_PRIMARY_ROLE + $AGENT_SECONDARY_ROLES, no automatic writes)"
admin -o "$WORK/admin-agent.json" -w '%{http_code}' -X POST "$ERP_BASE_URL/v1/admin/agents" \
  -d '{"name":"Too powerful","primaryRole":"erp_admin","secondaryRoles":[],"automaticWrites":[]}' > "$WORK/admin-agent.code"
[ "$(cat "$WORK/admin-agent.code")" = "201" ] || fail "could not create the erp_admin control agent"
( umask 077; field "$WORK/admin-agent.json" '.token' > "$WORK/admin-agent.key" )
ok "and a control agent holding erp_admin, which the ERP permits and the CRM must refuse"
rm -f "$WORK/agent.json" "$WORK/admin-agent.json" "$WORK/login.json"

# ---------------------------------------------------------------------------
echo "--- 6. the CRM's side: the tenant's ERP principal is the agent ---"
dropdb --if-exists "$CRM_DB" || fail "could not drop $CRM_DB"
createdb "$CRM_DB" || fail "createdb $CRM_DB failed"
PGDATABASE="$CRM_DB" "$ROOT/scripts/setup-test-db.sh" > "$WORK/crm-migrate.log" 2>&1 \
  || { tail -30 "$WORK/crm-migrate.log" >&2; fail "the CRM migrations failed against $CRM_DB"; }
PGPASSWORD="$CRM_PGPASSWORD" psql -h "$PGHOST" -U "$CRM_PGUSER" -d "$CRM_DB" \
  -v ON_ERROR_STOP=1 -q -o /dev/null <<SQL || fail "could not seed crm.erp_service_principal"
BEGIN;
SELECT set_config('app.current_tenant_id', '$TENANT', true);
INSERT INTO crm.tenant (tenant_id, display_name) VALUES ('$TENANT', 'CRM Live')
ON CONFLICT (tenant_id) DO NOTHING;
INSERT INTO crm.erp_service_principal (tenant_id, credential, agent_id, enabled)
VALUES ('$TENANT', 'agent_key', '$AGENT_ID', true);
-- Two CRM administrators, each granted by the other (a grant may not be one's own): the
-- people §9c expects to be told when the ERP changes the tenant's standing.
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
VALUES ('$TENANT', 'idp|crm-admin-1', 'ADM-1', 'CRM Admin One', 'active'),
       ('$TENANT', 'idp|crm-admin-2', 'ADM-2', 'CRM Admin Two', 'active');
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$TENANT', a.id, 'administrator', b.id, CURRENT_DATE - 1, 'the live gate needs two administrators to notify'
  FROM crm.rep_profile a JOIN crm.rep_profile b
    ON b.tenant_id = a.tenant_id AND b.subject <> a.subject AND b.subject LIKE 'idp|crm-admin-%'
 WHERE a.tenant_id = '$TENANT' AND a.subject LIKE 'idp|crm-admin-%';
COMMIT;
SQL
DEFAULT_MODE="$(psql -d "$CRM_DB" -At -c "SELECT credential FROM crm.erp_service_principal WHERE tenant_id = '$TENANT'")"
[ "$DEFAULT_MODE" = "agent_key" ] || fail "the principal row reads credential=$DEFAULT_MODE"
set +e
PGPASSWORD="$CRM_PGPASSWORD" psql -h "$PGHOST" -U "$CRM_PGUSER" -d "$CRM_DB" -v ON_ERROR_STOP=1 -q -o /dev/null \
  -c "BEGIN; SELECT set_config('app.current_tenant_id', '$TENANT', true);
      UPDATE crm.erp_service_principal SET erp_role = 'erp_admin' WHERE tenant_id = '$TENANT'; COMMIT;" 2> "$WORK/shape.err"
SHAPE_CODE=$?
set -e
[ "$SHAPE_CODE" -ne 0 ] && grep -q "erp_service_principal_credential_shape" "$WORK/shape.err" \
  || fail "an agent-key row accepted an erp_role"
ok "$CRM_DB rebuilt; the tenant's row is an agent_key row pinned to $AGENT_ID, and cannot also carry a role"

# ---------------------------------------------------------------------------
echo "--- 7. the schema the CRM's committed baseline claims to be a capture of ---"
curl -fsS -H "x-api-key: $(cat "$WORK/agent.key")" -H "x-tenant-id: $TENANT" \
  "$ERP_BASE_URL/v1/meta/schema" > "$WORK/live-schema.json" || fail "the agent could not read /v1/meta/schema"
LIVE_ENTITIES="$(jq '.entities | length' "$WORK/live-schema.json")"
# LIVE_RECAPTURE_BASELINE=1 is packages/acl/schema/README.md's refresh, done against THIS ERP as
# the agent: capture, then regenerate the types from the capture so the committed bytes are the
# ones CI's `erp:codegen:check` compares. Review the diff before committing it.
if [ "${LIVE_RECAPTURE_BASELINE:-0}" = "1" ]; then
  jq -S . "$WORK/live-schema.json" > "$ROOT/packages/acl/schema/baseline.json"
  (cd "$ROOT/packages/acl" && node dist/bin/codegen.js --from schema/baseline.json) \
    || fail "could not regenerate the types from the recaptured baseline"
  ok "recaptured packages/acl/schema/baseline.json ($LIVE_ENTITIES entities) and regenerated src/generated/erp.ts from it"
fi
BASE_ENTITIES="$(jq '.entities | length' "$ROOT/packages/acl/schema/baseline.json")"
jq -S 'del(.generatedAt)' "$WORK/live-schema.json" > "$WORK/live.norm.json"
jq -S 'del(.generatedAt)' "$ROOT/packages/acl/schema/baseline.json" > "$WORK/base.norm.json"
if diff -q "$WORK/live.norm.json" "$WORK/base.norm.json" >/dev/null; then
  ok "packages/acl/schema/baseline.json is byte-identical to what this ERP serves the agent ($LIVE_ENTITIES entities)"
else
  diff -u "$WORK/base.norm.json" "$WORK/live.norm.json" | head -30 >&2
  fail "the committed baseline ($BASE_ENTITIES entities) DRIFTS from the live ERP ($LIVE_ENTITIES) — recapture it with ERP_AGENT_KEY=… pnpm erp:codegen"
fi

# ---------------------------------------------------------------------------
echo "--- 8. the shipped CRM dist, as the agent ---"
node "$ROOT/scripts/live-erp/genkey.mjs" "$WORK" idp > /dev/null || fail "could not generate the CRM IdP's key"
REP_TOKEN="$(LIVE_IDP_PEM="$WORK/idp.pem" LIVE_OIDC_ISSUER="$CRM_OIDC_ISSUER" LIVE_OIDC_AUDIENCE="$CRM_OIDC_AUDIENCE" \
  LIVE_TENANT_ID="$TENANT" node "$ROOT/scripts/live-erp/human-token.mjs" rep-ada)"
[ -n "$REP_TOKEN" ] || fail "could not mint a rep's login token"
( cd "$ROOT" && exec env \
    ERP_BASE_URL="$ERP_BASE_URL" LIVE_TENANT_ID="$TENANT" LIVE_AGENT_ID="$AGENT_ID" \
    ERP_AGENT_KEYS_FILE="$WORK/agent.key" LIVE_ADMIN_SESSION_FILE="$WORK/admin.session" \
    LIVE_ADMIN_AGENT_KEY_FILE="$WORK/admin-agent.key" LIVE_REP_TOKEN="$REP_TOKEN" \
    LIVE_AGENT_PRIMARY_ROLE="$AGENT_PRIMARY_ROLE" LIVE_APPROVER_SESSION_FILE="$WORK/approver.session" \
    LIVE_SEGREGATION_OF_DUTIES="$SOD" \
    PGHOST="$PGHOST" PGDATABASE="$CRM_DB" CRM_PGUSER="$CRM_PGUSER" CRM_PGPASSWORD="$CRM_PGPASSWORD" \
    node "$ROOT/scripts/live-erp/drive-agent.mjs" ) | tee "$WORK/drive.out" \
  || fail "the agent driver reported failures"
LIB_CHECKS="$(sed -n 's/^\([0-9]*\) checks, 0 failure(s)$/\1/p' "$WORK/drive.out")"
[ -n "$LIB_CHECKS" ] || fail "the driver did not report a clean summary"

# ---------------------------------------------------------------------------
echo "--- 9. the scheduler binary, with nothing but the agent key file ---"
# The ERP-connection probe's production cadence is minutes; the gate shortens it so a change is
# seen on the next relay pass (30 s). The relay pass itself keeps its shipped interval.
SCHED_ENV=(
  PGHOST="$PGHOST" PGPORT="${PGPORT:-5432}" PGUSER="$CRM_PGUSER" PGPASSWORD="$CRM_PGPASSWORD" PGDATABASE="$CRM_DB"
  NODE_ENV=production
  ERP_BASE_URL="$ERP_BASE_URL"
  TICK_INTERVAL_MS=1000
  ERP_STANDING_OPEN_PROBE_MS=2000 ERP_STANDING_HELD_PROBE_MS=2000 ERP_ROTATION_VERIFY_MS=1000
)
start_scheduler() { # $1: the agent-key file
  : > "$WORK/sched.out"; : > "$WORK/sched.err"
  ( cd "$ROOT" && exec env -i PATH="$PATH" HOME="$HOME" "${SCHED_ENV[@]}" ERP_AGENT_KEYS_FILE="$1" node "$SCHED_BIN" ) \
    > "$WORK/sched.out" 2> "$WORK/sched.err" &
  SCHED_PID=$!
}
stop_scheduler() {
  kill -TERM "$SCHED_PID" 2>/dev/null || true
  wait "$SCHED_PID" 2>/dev/null || true
  SCHED_PID=""
}
# Waits for a line matching $1 AFTER line $2 of the log, for at most $3 half-seconds.
wait_after() {
  local i=0
  while [ "$i" -lt "${3:-240}" ]; do
    tail -n "+$(( ${2:-0} + 1 ))" "$WORK/sched.out" 2>/dev/null | grep -Eq "$1" && return 0
    kill -0 "$SCHED_PID" 2>/dev/null || fail "the scheduler exited before logging /$1/"
    sleep 0.5; i=$((i + 1))
  done
  fail "the scheduler never logged /$1/"
}
wait_line() { wait_after "$1" 0 "${2:-240}"; }
mark() { wc -l < "$WORK/sched.out"; }
crm_sql() { # runs SQL as the CRM's app role, in the tenant's context
  PGPASSWORD="$CRM_PGPASSWORD" psql -h "$PGHOST" -U "$CRM_PGUSER" -d "$CRM_DB" -v ON_ERROR_STOP=1 -qAt \
    -c "BEGIN; SELECT set_config('app.current_tenant_id', '$TENANT', true); $1; COMMIT;"
}
self_status() { # GET /v1/agent/self with the key in file $1
  curl -s -o /dev/null -w '%{http_code}' -H "x-api-key: $(cat "$1")" -H "x-tenant-id: $TENANT" "$ERP_BASE_URL/v1/agent/self"
}
notices() {
  psql -d "$CRM_DB" -At -c "SELECT count(*) FROM crm.notification WHERE tenant_id = '$TENANT' AND kind = 'erp_tenant_standing_changed'"
}

start_scheduler "$WORK/agent.key"
wait_line '"type":"credential".*"kind":"per_tenant"'
grep '"type":"credential"' "$WORK/sched.out" | grep -q "\"agentId\":\"$AGENT_ID\"" \
  || fail "the scheduler's credential line does not name the agent"
ok "the scheduler booted under NODE_ENV=production with no signing key and no ERP_TOKEN"
wait_line '"type":"erp_agent"'
ERP_AGENT_LINE="$(grep '"type":"erp_agent"' "$WORK/sched.out" | head -1)"
case "$ERP_AGENT_LINE" in
  *erp_admin*|*platform_admin*) fail "the scheduler confirmed an administrator identity: $ERP_AGENT_LINE" ;;
esac
ok "it confirmed its ERP identity — $ERP_AGENT_LINE"
wait_line '"type":"job_ok".*"job":"snapshot_full"'
ok "and refreshed a snapshot from the live ERP as the agent"
wait_line '"job":"relay_drain".*erp standing=open'
STANDING="$(psql -d "$CRM_DB" -At -c "SELECT state FROM crm.erp_tenant_standing WHERE tenant_id = '$TENANT'")"
[ "$STANDING" = "open" ] || fail "crm.erp_tenant_standing reads '$STANDING' after the first probe"
ok "and probed the write path: the ERP's gate let it through, so the tenant's standing is 'open'"

# ---------------------------------------------------------------------------
echo "--- 9b. rotating the agent with no window in which writes fail (docs/ADR-0008) ---"
SECONDARY_ONLY_JSON="$(printf '%s\n' $AGENT_SECONDARY_ROLES | jq -R . | jq -cs .)"
admin -o "$WORK/next-agent.json" -w '%{http_code}' -X POST "$ERP_BASE_URL/v1/admin/agents" \
  -d "{\"name\":\"CRM (next)\",\"description\":\"The pharma CRM's integration, rotated\",\"primaryRole\":\"$AGENT_PRIMARY_ROLE\",\"secondaryRoles\":$SECONDARY_ONLY_JSON,\"automaticWrites\":[]}" \
  > "$WORK/next-agent.code"
[ "$(cat "$WORK/next-agent.code")" = "201" ] || { jq . "$WORK/next-agent.json" >&2; fail "could not create the next agent"; }
NEXT_ID="$(field "$WORK/next-agent.json" '.agent.id')"
( umask 077; field "$WORK/next-agent.json" '.token' > "$WORK/next-agent.key" )
rm -f "$WORK/next-agent.json"
[ "$(self_status "$WORK/agent.key")" = "200" ] && [ "$(self_status "$WORK/next-agent.key")" = "200" ] \
  || fail "the ERP does not accept both agents' keys at once"
ok "the ERP administrator created a second agent $NEXT_ID; both agents' keys are accepted at once"

# Staged BEFORE its key is loaded: the scheduler must refuse to verify, and the switch must be refused.
crm_sql "SELECT crm.stage_next_erp_agent('$TENANT', '$NEXT_ID', 'rep:live-gate', 'quarterly rotation of the CRM agent')" > /dev/null \
  || fail "could not stage the next agent"
M="$(mark)"
wait_after "ROTATION_REFUSED:$NEXT_ID" "$M"
set +e
crm_sql "SELECT crm.switch_to_next_erp_agent('$TENANT', '$NEXT_ID', 'rep:live-gate', 'switching before the key is loaded')" > /dev/null 2> "$WORK/switch-early.err"
EARLY=$?
set -e
[ "$EARLY" -ne 0 ] && grep -q "erp-agent-rotation-" "$WORK/switch-early.err" \
  || fail "the switch was not refused while the next agent's key was not loaded"
ok "staged with its key not loaded: the scheduler refuses to verify it, and the switch is refused ($(grep -o 'erp-agent-rotation-[a-z-]*' "$WORK/switch-early.err" | head -1))"

# The operator's procedure: both keys in the file, the scheduler restarted.
stop_scheduler
( umask 077; { cat "$WORK/agent.key"; echo; cat "$WORK/next-agent.key"; echo; } > "$WORK/both.keys" )
start_scheduler "$WORK/both.keys"
wait_line "rotation=verified:$NEXT_ID"
ROLES="$(crm_sql "SELECT array_to_string(next_verified_roles, ',') FROM crm.erp_service_principal WHERE tenant_id = '$TENANT'" | tail -1)"
ok "restarted with both keys: the scheduler verified the next agent on GET /v1/agent/self (roles: $ROLES)"
CURRENT_BEFORE="$(crm_sql "SELECT agent_id FROM crm.erp_service_principal WHERE tenant_id = '$TENANT'" | tail -1)"
[ "$CURRENT_BEFORE" = "$AGENT_ID" ] || fail "verification moved the current agent ($CURRENT_BEFORE)"
crm_sql "SELECT crm.switch_to_next_erp_agent('$TENANT', '$NEXT_ID', 'rep:live-gate', 'switch after a verified check')" > /dev/null \
  || fail "the switch to the verified next agent was refused"
M="$(mark)"
wait_after '"job":"relay_drain".*erp standing=open.* confirmed' "$M"
CONFIRMED="$(crm_sql "SELECT agent_id::text || ' ' || (current_confirmed_at IS NOT NULL)::text || ' ' || previous_agent_id::text FROM crm.erp_service_principal WHERE tenant_id = '$TENANT'" | tail -1)"
[ "$CONFIRMED" = "$NEXT_ID true $AGENT_ID" ] || fail "after the switch the principal reads '$CONFIRMED'"
ok "switched: the scheduler's next pass probed the write path as $NEXT_ID and recorded the confirmation"

admin -o /dev/null -w '%{http_code}' -X POST "$ERP_BASE_URL/v1/admin/agents/$AGENT_ID/status" -d '{"status":"revoked"}' > "$WORK/revoke.code"
[ "$(cat "$WORK/revoke.code")" = "200" ] || fail "could not revoke the old agent ($(cat "$WORK/revoke.code"))"
[ "$(self_status "$WORK/agent.key")" = "401" ] || fail "the revoked agent's key is still accepted"
[ "$(self_status "$WORK/next-agent.key")" = "200" ] || fail "the new agent's key is refused after the old one was revoked"
M="$(mark)"
wait_after '"job":"relay_drain".*erp standing=open' "$M"
if tail -n "+$((M + 1))" "$WORK/sched.out" | grep -Eq '"type":"job_error"|HELD=|key_refused'; then
  tail -n "+$((M + 1))" "$WORK/sched.out" | grep -E '"type":"job_error"|HELD=|key_refused' | head -3 >&2
  fail "the scheduler reported a failure after the old agent was revoked"
fi
EVENTS="$(crm_sql "SELECT string_agg(event, ',' ORDER BY at, id) FROM crm.erp_agent_rotation_event WHERE tenant_id = '$TENANT'" | tail -1)"
ok "the old agent revoked in the ERP; its key is refused, the new one served, the scheduler unaffected (events: $EVENTS)"
stop_scheduler
( umask 077; cp "$WORK/next-agent.key" "$WORK/agent.key" )
SECRET_PART="$(cut -d_ -f4- "$WORK/agent.key")"

# ---------------------------------------------------------------------------
echo "--- 9c. what an agent sees of its tenant, and who is told (docs/ADR-0008) ---"
start_scheduler "$WORK/agent.key"
wait_line '"job":"relay_drain".*erp standing=open'
N0="$(notices)"
boot -X POST "$ERP_BASE_URL/v1/platform/tenants/$TENANT/suspend" -d '{"reason":"the live gate suspends the tenant"}' > /dev/null \
  || fail "the ERP refused to suspend the tenant"
M="$(mark)"
# The ERP's tenant-status directory caches for 30 s, and a relay pass is every 30 s.
wait_after '"job":"relay_drain".*HELD=writes_blocked' "$M" 300
WB="$(psql -d "$CRM_DB" -At -c "SELECT state || ' ' || coalesce(erp_status, '-') FROM crm.erp_tenant_standing WHERE tenant_id = '$TENANT'")"
[ "$WB" = "writes_blocked suspended" ] || fail "after the ERP suspended the tenant the standing reads '$WB'"
N1="$(notices)"
[ "$((N1 - N0))" = "2" ] || fail "suspension notified $((N1 - N0)) people, not the two administrators"
ok "the ERP suspended the tenant: the CRM recorded writes_blocked (suspended), holds the relay, and told both administrators"
boot -X POST "$ERP_BASE_URL/v1/platform/tenants/$TENANT/reactivate" -d '{"reason":"the live gate reactivates the tenant"}' > /dev/null \
  || fail "the ERP refused to reactivate the tenant"
M="$(mark)"
wait_after '"job":"relay_drain".*erp standing=open changed' "$M" 300
N2="$(notices)"
[ "$((N2 - N1))" = "2" ] || fail "reactivation notified $((N2 - N1)) people, not two"
ok "the ERP reactivated it: the CRM released the hold and told both administrators again"

admin -o /dev/null -w '%{http_code}' -X POST "$ERP_BASE_URL/v1/admin/agents/$NEXT_ID/status" -d '{"status":"suspended"}' > "$WORK/susp.code"
[ "$(cat "$WORK/susp.code")" = "200" ] || fail "could not suspend the CRM's agent"
M="$(mark)"
wait_after '"job":"relay_drain".*HELD=key_refused' "$M" 300
ok "the ERP suspended the CRM's agent: the CRM records key_refused and holds — a 401 says no more than that"
admin -o /dev/null -w '%{http_code}' -X POST "$ERP_BASE_URL/v1/admin/agents/$NEXT_ID/status" -d '{"status":"active"}' > "$WORK/react.code"
[ "$(cat "$WORK/react.code")" = "200" ] || fail "could not reactivate the CRM's agent"
M="$(mark)"
wait_after '"job":"relay_drain".*erp standing=open changed' "$M" 300
CHANGES="$(psql -d "$CRM_DB" -At -c "SELECT string_agg(coalesce(from_state, '-') || '>' || to_state, ' ' ORDER BY at, id) FROM crm.erp_tenant_standing_change WHERE tenant_id = '$TENANT'")"
ok "and reactivated: open again (changes: $CHANGES)"

if grep -qF -- "$SECRET_PART" "$WORK/sched.out" "$WORK/sched.err"; then
  fail "the agent key's secret appears in the scheduler's output"
fi
ok "and no agent key's secret appears anywhere in the scheduler's stdout or stderr"
stop_scheduler

# ---------------------------------------------------------------------------
echo "--- 10. the retention vocabulary still matches the ERP's own source ---"
ERP_OBLIGATIONS_FILE="$ERP_DIR/packages/tenant-lifecycle/src/gdpr-deletion.ts"
[ -f "$ERP_OBLIGATIONS_FILE" ] || fail "the ERP has no $ERP_OBLIGATIONS_FILE"
codes_of() {
  awk "/^export const $2 = \\[/{inside=1;next} inside&&/^\\] as const;/{exit} inside" "$1" \
    | sed -n 's/.*"\([a-z0-9_]*\)".*/\1/p' | sort | tr '\n' ' '
}
erp_codes="$(codes_of "$ERP_OBLIGATIONS_FILE" RETENTION_OBLIGATIONS)"
crm_codes="$(codes_of "$ROOT/packages/erasure/src/obligations.ts" ERP_RETENTION_OBLIGATIONS)"
[ -n "$erp_codes" ] && [ -n "$crm_codes" ] || fail "could not read one of the two obligation lists"
[ "$erp_codes" = "$crm_codes" ] || fail "the shared retention vocabulary has drifted. ERP: [$erp_codes] CRM: [$crm_codes]"
ok "0051's shared obligation codes are spelled exactly as the ERP spells them — $crm_codes"

# ---------------------------------------------------------------------------
echo "--- 11. the ERP checkout is exactly as it was found ---"
kill "$ERP_PID" 2>/dev/null || true
wait "$ERP_PID" 2>/dev/null || true
ERP_PID=""
erp_manifest > "$WORK/erp-after.txt"
diff -q "$WORK/erp-before.txt" "$WORK/erp-after.txt" >/dev/null \
  || { diff -u "$WORK/erp-before.txt" "$WORK/erp-after.txt" | head -20 >&2; fail "this run MODIFIED the ERP checkout"; }
ok "not one file under $ERP_DIR changed (CrossEngin $(echo "$ERP_HEAD" | cut -c1-12))"

echo
ok "$LIB_CHECKS driver checks and every shell check passed against the shipped ERP, as an agent$([ "$SOD" = "1" ] && echo " (with --segregation-of-duties)")"
