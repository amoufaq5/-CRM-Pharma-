#!/usr/bin/env bash
# The CRM's billing of its own module (0120, docs/ADR-0010), live: the REAL API and scheduler
# binaries, the REAL field app in Chromium, a real Postgres as crm_app, and Stripe replaced by a
# local stand-in (scripts/live-billing/stripe-stand-in.mjs) that the CRM's own HttpStripeClient
# reaches through STRIPE_API_BASE_URL.
#
# What it proves, each against what the database and the stand-in hold afterwards:
#   1. a company whose ERP subscription already carries a crm_pharma line is ADOPTED by the
#      trial step, and a signed webhook carrying erp_core u25 + crm_pharma u10 is recorded as the
#      CRM's u10 line only;
#   2. a new company gets a 30-day trial at the 10-user band on one customer and one subscription;
#   3. a company provisioned while Stripe is unreachable is provisioned anyway, and its trial is
#      created by the retry once Stripe answers — exactly one customer, one subscription;
#   4. an 11th enabled login moves the line to u25 at once with always_invoice, and the
#      company's one administrator is told exactly once; a 12th moves nothing and tells nobody;
#   5. past_due makes the company read-only: reads 200, writes 402 subscription-read-only, the
#      app shows the banner and HOLDS a visit recorded on the phone; 14 days later (the lapse
#      moved back in the row) it is blocked; paid again, the held visit is sent;
#   6. screenshots at 390px, English and Arabic, of the billing screen and the lapsed banner;
#   7. a company already paying for the ERP ANNUALLY gets the CRM's first month free (0121,
#      docs/ADR-0011): its first CRM invoice is a $0 receipt, a band move inside the month charges
#      nothing, and when the month ends the rest of the year is invoiced at the band reached —
#      with screenshots of the billing screen showing the free month, English and Arabic;
#   8. a company paying MONTHLY gets the same thirty days: the renewal inside them bills the CRM
#      $0, and the rest of that month is invoiced when they end.
#
# Usage: scripts/verify-billing-live.sh [screenshot-dir]
# Needs: psql + a Postgres it can create a database in (PGHOST/PGUSER), Node >= 22, Chromium.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
OUT="$(cd "${1:-$(mktemp -d)}" && pwd)"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok()   { echo "ok: $*"; }

WORK="$(mktemp -d)"
DB="${CRM_BILLING_DB:-crm_billing_live_$$}"
PIDS=()
cleanup() {
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  if [ -n "${CRM_BILLING_KEEP:-}" ]; then echo "artifacts kept in $WORK" >&2; else
    psql -d postgres -q -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>&1 || true
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT INT TERM

wait_for_line() {
  local log="$1" pattern="$2" pid="$3" tries="$4" what="$5" i=0
  while [ "$i" -lt "$tries" ]; do
    if [ -f "$log" ] && grep -Eq "$pattern" "$log"; then return 0; fi
    kill -0 "$pid" 2>/dev/null || { tail -20 "$log" >&2 2>/dev/null || true; fail "$what: the process exited first"; }
    sleep 0.5
    i=$((i + 1))
  done
  tail -20 "$log" >&2 2>/dev/null || true
  fail "$what: nothing matching /$pattern/ within $((tries / 2))s"
}

export PGUSER="${PGUSER:-postgres}"
export PGHOST="${PGHOST:-/var/run/postgresql}"

echo "--- 1. build ---"
pnpm -s build >/dev/null 2>&1 || fail "pnpm build failed"
(cd "$ROOT/apps/field" && node build.mjs >/dev/null) || fail "the app bundle failed to build"
ok "the packages, the API and scheduler binaries and the app bundle are built"

echo "--- 2. a throwaway database ---"
psql -d postgres -q -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>&1 || true
psql -d postgres -q -c "CREATE DATABASE $DB" >/dev/null || fail "could not create $DB"
PGDATABASE="$DB" "$ROOT/scripts/setup-test-db.sh" > "$WORK/setup.log" 2>&1 || { tail -15 "$WORK/setup.log" >&2; fail "schema"; }
export PGDATABASE="$DB"
ACME="$(psql -At -c "SELECT gen_random_uuid()")"   # buys the ERP and the CRM already
BETA="$(psql -At -c "SELECT gen_random_uuid()")"   # new: gets the trial
GAMMA="$(psql -At -c "SELECT gen_random_uuid()")"  # provisioned while Stripe is down
DELTA="$(psql -At -c "SELECT gen_random_uuid()")"  # pays for the ERP annually, then adds the CRM
EPSILON="$(psql -At -c "SELECT gen_random_uuid()")" # pays for the ERP monthly, then adds the CRM
ok "$DB built; Acme $ACME, Beta $BETA, Gamma $GAMMA, Delta $DELTA, Epsilon $EPSILON"

echo "--- 3. the Stripe stand-in and an identity provider ---"
SECRET="whsec_livebilling$(openssl rand -hex 8)"
node "$ROOT/scripts/live-billing/stripe-stand-in.mjs" "$SECRET" 0 > "$WORK/stripe.log" 2>&1 &
PIDS+=($!)
wait_for_line "$WORK/stripe.log" 'listening on [0-9]+' "${PIDS[-1]}" 40 "the Stripe stand-in"
STRIPE_PORT="$(sed -n 's/.*listening on \([0-9]*\).*/\1/p' "$WORK/stripe.log" | head -1)"
STRIPE="http://127.0.0.1:$STRIPE_PORT"
node "$ROOT/scripts/live-erp/genkey.mjs" "$WORK" idp >/dev/null || fail "IdP key"
node "$ROOT/scripts/live-erp/jwks-server.mjs" 0 "$WORK/idp.jwk.json" > "$WORK/idp.log" 2>&1 &
PIDS+=($!)
wait_for_line "$WORK/idp.log" 'jwks listening on [0-9]+' "${PIDS[-1]}" 40 "the IdP's JWKS"
IDP_PORT="$(sed -n 's/^jwks listening on \([0-9]*\).*/\1/p' "$WORK/idp.log" | head -1)"
ok "Stripe stand-in on $STRIPE_PORT, IdP JWKS on $IDP_PORT"

# The ERP sold Acme ERP Core u25 and the Pharma CRM u10 BEFORE the CRM ever heard of Acme: the
# ERP's subscription, with the ERP's metadata, and no crm_tenant_id yet.
ACME_SUB="$(curl -s -X POST "$STRIPE/__control/subscribe" -H 'content-type: application/json' \
  -d "{\"tenant\":\"$ACME\",\"name\":\"Acme Pharma\",\"lookupKeys\":[\"crossengin_erp_core_u25_month\",\"crossengin_crm_pharma_u10_month\"]}" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).subscription))')"
[ -n "$ACME_SUB" ] || fail "the stand-in made no subscription for Acme"
ok "Acme's ERP subscription $ACME_SUB carries erp_core u25 and crm_pharma u10"

# Delta and Epsilon have paid for ERP Core for a while — Delta annually, 200 days into its year;
# Epsilon monthly, 21 days into its month — and have not bought the CRM.
sub_for() {
  curl -s -X POST "$STRIPE/__control/subscribe" -H 'content-type: application/json' -d "$1" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).subscription))'
}
DELTA_SUB="$(sub_for "{\"tenant\":\"$DELTA\",\"name\":\"Delta Pharma\",\"lookupKeys\":[\"crossengin_erp_core_u25_year\"],\"periodStartedDaysAgo\":200}")"
EPSILON_SUB="$(sub_for "{\"tenant\":\"$EPSILON\",\"name\":\"Epsilon Pharma\",\"lookupKeys\":[\"crossengin_erp_core_u10_month\"],\"periodStartedDaysAgo\":21}")"
[ -n "$DELTA_SUB" ] && [ -n "$EPSILON_SUB" ] || fail "the stand-in made no subscription for Delta or Epsilon"
ok "Delta pays annually ($DELTA_SUB), Epsilon monthly ($EPSILON_SUB); neither has the CRM"

echo "--- 4. Acme and Beta are provisioned (Gamma comes later) ---"
psql -v ON_ERROR_STOP=1 -q -o /dev/null <<SQL || fail "seed"
INSERT INTO crm.tenant (tenant_id, display_name, status) VALUES ('$ACME', 'Acme Pharma', 'active'), ('$BETA', 'Beta Pharma', 'active'),
  ('$DELTA', 'Delta Pharma', 'active'), ('$EPSILON', 'Epsilon Pharma', 'active');
BEGIN;
SET ROLE crm_app;
SELECT set_config('app.current_tenant_id', '$ACME', true);
-- Ten people who can sign in (an identity-provider subject counts while the profile is active),
-- and two suspended ones an administrator will enable.
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
SELECT '$ACME', s, upper(s), initcap(replace(s, '-', ' ')), 'active'
  FROM unnest(ARRAY['rep-ada','rep-grace','rep-u03','rep-u04','rep-u05','rep-u06','rep-u07','rep-u08','rep-u09','rep-u10']) s;
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
VALUES ('$ACME', 'rep-u11', 'REP-U11', 'Rep Eleven', 'suspended'), ('$ACME', 'rep-u12', 'REP-U12', 'Rep Twelve', 'suspended');
UPDATE crm.rep_profile SET display_name = 'Ada Lovelace' WHERE subject = 'rep-ada';
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$ACME', a.id, 'administrator', g.id, CURRENT_DATE - 1, 'the live billing run needs an administrator'
  FROM crm.rep_profile a, crm.rep_profile g WHERE a.subject = 'rep-ada' AND g.subject = 'rep-grace';
INSERT INTO crm.territory (tenant_id, code, name) VALUES ('$ACME', 'T-ACME', 'Acme territory');
INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
SELECT '$ACME', t.id, r.id, 'primary', CURRENT_DATE - 1 FROM crm.territory t, crm.rep_profile r WHERE r.subject = 'rep-ada';
INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
SELECT '$ACME', 'acc-acme-1', t.id, CURRENT_DATE - 1 FROM crm.territory t;
INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name, status, country, erp_updated_at, synced_at)
VALUES ('$ACME', 'acc-acme-1', 'St Mary''s Hospital', 'active', 'GB', now(), now());
COMMIT;
BEGIN;
SET ROLE crm_app;
SELECT set_config('app.current_tenant_id', '$DELTA', true);
-- Delta: ten people who can sign in (Dara administers) and one suspended she will enable.
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
SELECT '$DELTA', s, upper(s), initcap(replace(s, '-', ' ')), 'active'
  FROM unnest(ARRAY['delta-dara','delta-u02','delta-u03','delta-u04','delta-u05','delta-u06','delta-u07','delta-u08','delta-u09','delta-u10']) s;
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
VALUES ('$DELTA', 'delta-u11', 'DELTA-U11', 'Delta Eleven', 'suspended');
UPDATE crm.rep_profile SET display_name = 'Dara Haddad' WHERE subject = 'delta-dara';
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$DELTA', a.id, 'administrator', g.id, CURRENT_DATE - 1, 'the live billing run needs an administrator'
  FROM crm.rep_profile a, crm.rep_profile g WHERE a.subject = 'delta-dara' AND g.subject = 'delta-u02';
COMMIT;
SQL
ok "Acme has 10 people who can sign in (Ada administers) and 2 suspended; Delta 10 (Dara administers) and 1 suspended; Beta and Epsilon nobody yet"

echo "--- 5. the API and the scheduler, billing ON ---"
COMMON_ENV=(
  "PGUSER=${CRM_PGUSER:-${PGAPPUSER:-crm_app}}" "PGPASSWORD=${CRM_PGPASSWORD:-${PGAPPPASSWORD:-crm_app}}" "PGDATABASE=$DB"
  "CRM_BILLING=on" "CRM_STRIPE_WEBHOOK_SECRET=$SECRET" "CRM_STRIPE_API_KEY=rk_test_livebilling0001"
  "STRIPE_API_BASE_URL=$STRIPE" "CRM_BILLING_PORTAL_RETURN_URL=http://127.0.0.1/#/admin/billing"
)
env "${COMMON_ENV[@]}" PORT=0 \
  OIDC_ISSUER="https://idp.test" OIDC_AUDIENCE="https://crm.test/api" OIDC_JWKS_URL="http://127.0.0.1:$IDP_PORT/.well-known/jwks.json" \
  CRM_SESSION_KEY="$(openssl rand -base64 32)" CRM_PASSWORD_PEPPER="$(openssl rand -base64 32)" \
  node "$ROOT/packages/api/dist/bin/api.js" > "$WORK/api.out" 2> "$WORK/api.err" &
PIDS+=($!)
wait_for_line "$WORK/api.out" '"type":"listening"' "${PIDS[-1]}" 120 "the API"
API_PORT="$(sed -n 's/.*"type":"listening","port":\([0-9]*\).*/\1/p' "$WORK/api.out" | head -1)"
grep -q '"type":"billing".*ON' "$WORK/api.out" || fail "the API did not say billing is on"
ok "the API on $API_PORT says: $(grep -o '"detail":"\[billing\][^"]*' "$WORK/api.out" | head -1 | cut -c11-90)…"

env "${COMMON_ENV[@]}" ERP_BASE_URL="http://127.0.0.1:9" ERP_TOKEN="dev-not-an-erp" TICK_INTERVAL_MS=2000 \
  node "$ROOT/packages/scheduler/dist/bin/scheduler.js" > "$WORK/scheduler.out" 2> "$WORK/scheduler.err" &
SCHED_PID=$!
PIDS+=($SCHED_PID)
wait_for_line "$WORK/scheduler.out" '"type":"started"' "$SCHED_PID" 120 "the scheduler"
ok "the scheduler is ticking every 2s (its ERP is unreachable on purpose: only billing is under test here)"

node "$ROOT/scripts/client/serve.mjs" "$ROOT/apps/field/dist" "http://127.0.0.1:$API_PORT" 0 > "$WORK/web.log" 2>&1 &
PIDS+=($!)
wait_for_line "$WORK/web.log" 'serving on [0-9]+' "${PIDS[-1]}" 40 "the static server"
WEB_PORT="$(sed -n 's/^serving on \([0-9]*\)$/\1/p' "$WORK/web.log" | head -1)"

export LIVE_IDP_PEM="$WORK/idp.pem" LIVE_OIDC_ISSUER="https://idp.test" LIVE_OIDC_AUDIENCE="https://crm.test/api" LIVE_TENANT_ID="$ACME"
export BILLING_API="http://127.0.0.1:$API_PORT" BILLING_APP="http://127.0.0.1:$WEB_PORT/" BILLING_STRIPE="$STRIPE"
export BILLING_ACME="$ACME" BILLING_BETA="$BETA" BILLING_GAMMA="$GAMMA" BILLING_ACME_SUB="$ACME_SUB"
export BILLING_DELTA="$DELTA" BILLING_DELTA_SUB="$DELTA_SUB" BILLING_EPSILON="$EPSILON" BILLING_EPSILON_SUB="$EPSILON_SUB"
export BILLING_SCHED_LOG="$WORK/scheduler.out" BILLING_API_LOG="$WORK/api.out" BILLING_OUT="$OUT"
export BILLING_TOKEN_ADA="$(node "$ROOT/scripts/live-erp/human-token.mjs" rep-ada)"
export BILLING_TOKEN_REP="$(node "$ROOT/scripts/live-erp/human-token.mjs" rep-u03)"
export BILLING_TOKEN_DARA="$(LIVE_TENANT_ID="$DELTA" node "$ROOT/scripts/live-erp/human-token.mjs" delta-dara)"

echo "--- 6. the scenarios ---"
node "$ROOT/scripts/live-billing/drive.mjs" | tee "$WORK/drive.log" || fail "the live run reported failures"
echo
echo "screenshots: $OUT"
