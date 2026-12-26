#!/usr/bin/env bash
# The absence screens (docs/ADR-0025, docs/ADR-0028), in a real browser, against the real API
# binary, the real scheduler and a real Postgres.
#
# WHAT IT PROVES: a manager keeps her own time zone through the app and records a part-day absence
# in it — a delegate for expense claims and NOBODY for changes that take two people — and reads it
# back in English and Arabic; the delegate is told at once, finds the claim waiting for her decision
# on the team screen, opens it and its receipt although it is not her team's, and approves it in the
# manager's name; the away manager is refused with when she is back, in her own zone; the scheduler's
# approvals pass counts the expense claim; the absence is cancelled and the zone cleared.
# docs/ADR-0031: Ada's marketing request waits for Maya, away, and Omar (her default delegate) finds it
# in his marketing queue, in English and Arabic, and approves it in her place through the request
# screen. A change that takes two people: the proposer sees no approve button and is refused by the
# server; an administrator recorded away is refused, and the screen shows the server's sentence; a
# figure moved since the proposal is shown with its three values, an approval without the box ticked
# is refused at the keyboard, and with it ticked the change is made.
#
# WHAT IT DOES NOT PROVE: a real identity provider (the harness's IdP stand-in mints tokens, as the
# other browser harnesses do), Safari or an Android WebView (Chromium only), or a notice reaching a
# phone (push and email are not configured here).
set -euo pipefail
set -E
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok()   { echo "ok: $*"; }
trap 'code=$?; echo "FAIL: ${BASH_SOURCE[0]}:$LINENO exited $code" >&2' ERR

WORK="$(mktemp -d)"
API_PID=""; IDP_PID=""; WEB_PID=""; SCHED_PID=""
DB="${CRM_ABSENCES_DB:-crm_absences_live_$$}"
cleanup() {
  for pid in "$WEB_PID" "$SCHED_PID" "$API_PID" "$IDP_PID"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
  if [ -n "${CRM_CLIENT_KEEP:-}" ]; then echo "artifacts kept in $WORK" >&2; else
    psql -d postgres -q -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>&1 || true
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT INT TERM

wait_for_line() {
  local log="$1" pattern="$2" pid="$3" tries="$4" what="$5" i=0
  while [ "$i" -lt "$tries" ]; do
    if [ -f "$log" ] && grep -Eq "$pattern" "$log"; then return 0; fi
    kill -0 "$pid" 2>/dev/null || { tail -20 "$log" >&2 || true; fail "$what: the process exited first"; }
    sleep 0.5; i=$((i + 1))
  done
  tail -20 "$log" >&2 || true
  fail "$what: nothing matching /$pattern/"
}

export PGUSER="${PGUSER:-postgres}"
export PGHOST="${PGHOST:-/var/run/postgresql}"

echo "--- 1. build what is under test ---"
pnpm -s build >/dev/null 2>&1 || fail "pnpm build failed"
(cd "$ROOT/apps/field" && node build.mjs >/dev/null) || fail "the app bundle failed to build"
ok "app bundle $(du -k "$ROOT/apps/field/dist/app.js" | cut -f1) KB, the API and the scheduler, all built"

echo "--- 2. a throwaway database ---"
psql -d postgres -q -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>&1 || true
psql -d postgres -q -c "CREATE DATABASE $DB" >/dev/null
PGDATABASE="$DB" "$ROOT/scripts/setup-test-db.sh" > "$WORK/setup.log" 2>&1 || { tail -15 "$WORK/setup.log" >&2; fail "schema"; }
export PGDATABASE="$DB"
TENANT="$(psql -At -c "SELECT gen_random_uuid()")"
ok "$DB has every migration"

echo "--- 3. an IdP stand-in ---"
node "$ROOT/scripts/live-erp/genkey.mjs" "$WORK" idp >/dev/null
node "$ROOT/scripts/live-erp/jwks-server.mjs" 0 "$WORK/idp.jwk.json" > "$WORK/idp.log" 2>&1 &
IDP_PID=$!
wait_for_line "$WORK/idp.log" 'jwks listening on [0-9]+' "$IDP_PID" 40 "the IdP"
IDP_PORT="$(sed -n 's/^jwks listening on \([0-9]*\).*/\1/p' "$WORK/idp.log" | head -1)"

echo "--- 4. four people, a manager over a rep, a company in Riyadh, a mapped expense category ---"
psql -v ON_ERROR_STOP=1 -q -o /dev/null <<SQL
BEGIN;
SET ROLE crm_app;
SELECT set_config('app.current_tenant_id', '$TENANT', true);
INSERT INTO crm.tenant (tenant_id, display_name, status) VALUES ('$TENANT', 'the absence screens', 'active');
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
VALUES ('$TENANT', 'rep-ada', 'E-1', 'Ada Rep', 'active'),
       ('$TENANT', 'rep-maya', 'E-2', 'Maya Manager', 'active'),
       ('$TENANT', 'rep-dina', 'E-3', 'Dina Delegate', 'active'),
       ('$TENANT', 'rep-omar', 'E-4', 'Omar Other', 'active'),
       ('$TENANT', 'rep-faisal', 'E-5', 'Faisal Proposer', 'active'),
       ('$TENANT', 'rep-hana', 'E-6', 'Hana Holder', 'active'),
       ('$TENANT', 'rep-hadi', 'E-7', 'Hadi Holder', 'active');
INSERT INTO crm.territory (tenant_id, code, name) VALUES ('$TENANT', 'R-LIVE', 'Live region');
INSERT INTO crm.territory (tenant_id, code, name, parent_id)
SELECT '$TENANT', 'P-LIVE', 'Live patch', id FROM crm.territory WHERE code = 'R-LIVE';
INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
SELECT '$TENANT', t.id, r.id, 'manager', CURRENT_DATE - 1 FROM crm.territory t, crm.rep_profile r WHERE t.code = 'R-LIVE' AND r.subject = 'rep-maya';
INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
SELECT '$TENANT', t.id, r.id, 'primary', CURRENT_DATE - 1 FROM crm.territory t, crm.rep_profile r WHERE t.code = 'P-LIVE' AND r.subject = 'rep-ada';
SELECT set_config('app.change_actor', (SELECT id::text FROM crm.rep_profile WHERE subject = 'rep-maya'), true),
       set_config('app.change_reason', 'the absence harness sets the company calendar and the expense map', true);
INSERT INTO crm.company_calendar (tenant_id, time_zone) VALUES ('$TENANT', 'Asia/Riyadh');
INSERT INTO crm.expense_account_map (tenant_id, crm_category, erp_ledger_account_code, is_active)
VALUES ('$TENANT', 'hcp_meal', '6220', true);
-- docs/ADR-0031: a doctor's account in Ada's patch and a product, so she can file a marketing request.
INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
SELECT '$TENANT', 'acct_live', t.id, CURRENT_DATE - 1 FROM crm.territory t WHERE t.code = 'P-LIVE';
INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name, standard_cost, currency)
VALUES ('$TENANT', 'item_live', 'LIVE-1', 'Live product', 2.5000, 'AED');
-- Small requests need the manager's step alone; the marketing step starts at 1,000 AED.
INSERT INTO crm.marketing_policy (tenant_id, reporting_currency, require_manager_approval, require_marketing_approval, marketing_approval_threshold)
VALUES ('$TENANT', 'AED', true, true, 1000.00);
-- Three administrators for a change that takes two people (the count policy, 0230).
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$TENANT', r.id, 'administrator', g.id, CURRENT_DATE - 1, 'administrators for the absence harness'
  FROM crm.rep_profile r, crm.rep_profile g
 WHERE r.subject IN ('rep-faisal', 'rep-hana', 'rep-hadi') AND g.subject = 'rep-maya';
COMMIT;
SQL
ok "Maya manages Ada; Dina and Omar manage nobody; Faisal, Hana and Hadi administer; the company keeps Asia/Riyadh time"

echo "--- 5. the API, the scheduler, and one origin for the app and /v1 ---"
export LIVE_IDP_PEM="$WORK/idp.pem" LIVE_OIDC_ISSUER="https://idp.test" LIVE_OIDC_AUDIENCE="https://crm.test/api" LIVE_TENANT_ID="$TENANT"
( PGUSER="${PGAPPUSER:-crm_app}" PGPASSWORD="${PGAPPPASSWORD:-crm_app}" PORT="${ABSENCES_API_PORT:-0}" \
  OIDC_ISSUER="$LIVE_OIDC_ISSUER" OIDC_AUDIENCE="$LIVE_OIDC_AUDIENCE" OIDC_JWKS_URL="http://127.0.0.1:$IDP_PORT/.well-known/jwks.json" \
  exec node "$ROOT/packages/api/dist/bin/api.js" ) > "$WORK/api.out" 2> "$WORK/api.err" &
API_PID=$!
wait_for_line "$WORK/api.out" '"type":"listening"' "$API_PID" 120 "the API"
API_PORT="$(sed -n 's/.*"port":\([0-9]*\).*/\1/p' "$WORK/api.out" | head -1)"
node "$ROOT/scripts/client/serve.mjs" "$ROOT/apps/field/dist" "http://127.0.0.1:$API_PORT" 0 > "$WORK/web.log" 2>&1 &
WEB_PID=$!
wait_for_line "$WORK/web.log" 'serving on [0-9]+' "$WEB_PID" 40 "the static server"
WEB_PORT="$(sed -n 's/^serving on \([0-9]*\)$/\1/p' "$WORK/web.log" | head -1)"
ok "API on $API_PORT, app on $WEB_PORT"

echo "--- 6. seven people in a real browser ---"
ABS_TOKEN_ADA="$(node scripts/live-erp/human-token.mjs rep-ada)"
ABS_TOKEN_MAYA="$(node scripts/live-erp/human-token.mjs rep-maya)"
ABS_TOKEN_DINA="$(node scripts/live-erp/human-token.mjs rep-dina)"
ABS_TOKEN_OMAR="$(node scripts/live-erp/human-token.mjs rep-omar)"
ABS_TOKEN_FAISAL="$(node scripts/live-erp/human-token.mjs rep-faisal)"
ABS_TOKEN_HANA="$(node scripts/live-erp/human-token.mjs rep-hana)"
ABS_TOKEN_HADI="$(node scripts/live-erp/human-token.mjs rep-hadi)"
export ABS_TOKEN_ADA ABS_TOKEN_MAYA ABS_TOKEN_DINA ABS_TOKEN_OMAR ABS_TOKEN_FAISAL ABS_TOKEN_HANA ABS_TOKEN_HADI
export CRM_FIELD_TENANT="$TENANT" CRM_PGDATABASE="$DB"
node scripts/client/drive-absences.mjs "http://127.0.0.1:$WEB_PORT/" "$WORK" "http://127.0.0.1:$API_PORT" | tee "$WORK/drive.log" \
  || fail "the browser run reported failures"

echo "--- 7. the scheduler's approvals pass counts the claim still waiting ---"
( PGUSER="${PGAPPUSER:-crm_app}" PGPASSWORD="${PGAPPPASSWORD:-crm_app}" ERP_BASE_URL="http://127.0.0.1:9" ERP_TOKEN="dev-not-an-erp" \
  TICK_INTERVAL_MS=2000 exec node "$ROOT/packages/scheduler/dist/bin/scheduler.js" ) > "$WORK/scheduler.out" 2> "$WORK/scheduler.err" &
SCHED_PID=$!
wait_for_line "$WORK/scheduler.out" 'expensesPending=1' "$SCHED_PID" 120 "the scheduler's notify_approvals line"
ok "the scheduler says: $(grep -o 'expensesPending=[0-9]* expenseApprovers=[0-9]*' "$WORK/scheduler.out" | head -1)"

echo
echo "ok: $(sed -n 's/^\([0-9]*\) checks, .*/\1/p' "$WORK/drive.log" | tail -1) checks in a real browser, against the real API binary and a real Postgres"
