#!/usr/bin/env bash
# The approved-material library (docs/ADR-0014), in a real browser, against the real API binary
# and a real Postgres — the content half of what scripts/verify-client-live.sh does for visits
# and samples.
#
# WHAT IT PROVES: marketing uploads through the app (the browser hashes, the API stores chunks
# and re-hashes them); the author is offered no decision on her own version and the API refuses
# her approval; compliance approves; the rep's tablet downloads the material, goes OFFLINE,
# presents it at a visit, and the detailing record lands against that visit when the network
# comes back; a withdrawal deletes the bytes from the tablet at the next refresh.
#
# WHAT IT DOES NOT PROVE: a real identity provider (the harness's IdP stand-in mints tokens, as
# verify-client-live.sh does), Safari or an Android WebView (Chromium only — and the PDF viewer
# differs most there), or a device whose storage is genuinely full.
set -euo pipefail
set -E
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok()   { echo "ok: $*"; }
trap 'code=$?; echo "FAIL: ${BASH_SOURCE[0]}:$LINENO exited $code" >&2' ERR

WORK="$(mktemp -d)"
API_PID=""; IDP_PID=""; WEB_PID=""
DB="${CRM_CONTENT_DB:-crm_content_live_$$}"
cleanup() {
  for pid in "$WEB_PID" "$API_PID" "$IDP_PID"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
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
ok "app bundle $(du -k "$ROOT/apps/field/dist/app.js" | cut -f1) KB, and the API binary, both built"

echo "--- 2. a throwaway database ---"
psql -d postgres -q -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>&1 || true
psql -d postgres -q -c "CREATE DATABASE $DB" >/dev/null
PGDATABASE="$DB" "$ROOT/scripts/setup-test-db.sh" > "$WORK/setup.log" 2>&1 || { tail -15 "$WORK/setup.log" >&2; fail "schema"; }
export PGDATABASE="$DB"
TENANT="$(psql -At -c "SELECT gen_random_uuid()")"
VISIT="$(psql -At -c "SELECT gen_random_uuid()")"
ok "$DB has every migration"

echo "--- 3. an IdP stand-in ---"
node "$ROOT/scripts/live-erp/genkey.mjs" "$WORK" idp >/dev/null
node "$ROOT/scripts/live-erp/jwks-server.mjs" 0 "$WORK/idp.jwk.json" > "$WORK/idp.log" 2>&1 &
IDP_PID=$!
wait_for_line "$WORK/idp.log" 'jwks listening on [0-9]+' "$IDP_PID" 40 "the IdP"
IDP_PORT="$(sed -n 's/^jwks listening on \([0-9]*\).*/\1/p' "$WORK/idp.log" | head -1)"

echo "--- 4. three people, a territory, a call plan naming one product, and a visit ---"
psql -v ON_ERROR_STOP=1 -q -o /dev/null <<SQL
BEGIN;
SET ROLE crm_app;
SELECT set_config('app.current_tenant_id', '$TENANT', true);
INSERT INTO crm.tenant (tenant_id, display_name, status) VALUES ('$TENANT', 'the content gate', 'active');
INSERT INTO crm.rep_profile (tenant_id, subject, employee_number, display_name, status)
VALUES ('$TENANT', 'rep-ada', 'E-1', 'Ada Lovelace', 'active'),
       ('$TENANT', 'rep-mia', 'E-2', 'Mia Marketing', 'active'),
       ('$TENANT', 'rep-grace', 'E-3', 'Grace Compliance', 'active');
-- Mia writes material AND holds compliance, so the four-eyes rule is proved by the database and
-- not merely by her lacking the role. Nobody grants themselves a role (0023): they grant each other.
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$TENANT', m.id, r.role, g.id, CURRENT_DATE - 1, 'the content gate needs an author who also reviews'
  FROM crm.rep_profile m, crm.rep_profile g, (VALUES ('marketing'), ('compliance')) AS r(role)
 WHERE m.subject = 'rep-mia' AND g.subject = 'rep-grace';
INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, grant_reason)
SELECT '$TENANT', g.id, 'compliance', m.id, CURRENT_DATE - 1, 'the content gate needs a second reviewer'
  FROM crm.rep_profile m, crm.rep_profile g WHERE m.subject = 'rep-mia' AND g.subject = 'rep-grace';
INSERT INTO crm.territory (tenant_id, code, name) VALUES ('$TENANT', 'T-LIVE', 'Live territory');
INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
SELECT '$TENANT', t.id, r.id, 'primary', CURRENT_DATE - 1 FROM crm.territory t, crm.rep_profile r WHERE r.subject = 'rep-ada';
INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
SELECT '$TENANT', 'acc-live-1', t.id, CURRENT_DATE - 1 FROM crm.territory t;
INSERT INTO crm.account_snapshot (tenant_id, erp_account_id, name, status, country, erp_updated_at, synced_at)
VALUES ('$TENANT', 'acc-live-1', 'St Mary''s Hospital', 'active', 'GB', now(), now());
INSERT INTO crm.product_snapshot (tenant_id, erp_item_id, sku, name) VALUES ('$TENANT', 'item_cardio', 'CRD-1', 'Cardiomax 5mg');
INSERT INTO crm.cycle (tenant_id, code, name, starts_on, ends_on, status)
VALUES ('$TENANT', 'C-LIVE', 'Live cycle', CURRENT_DATE - 10, CURRENT_DATE + 80, 'active');
INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id)
SELECT '$TENANT', c.id, r.id FROM crm.cycle c, crm.rep_profile r WHERE r.subject = 'rep-ada';
INSERT INTO crm.call_plan_product (tenant_id, call_plan_id, erp_item_id, position)
SELECT '$TENANT', p.id, 'item_cardio', 1 FROM crm.call_plan p;
INSERT INTO crm.visit (id, tenant_id, rep_profile_id, erp_account_id, status, occurred_at)
SELECT '$VISIT', '$TENANT', r.id, 'acc-live-1', 'in_progress', now() FROM crm.rep_profile r WHERE r.subject = 'rep-ada';
COMMIT;
SQL
ok "Ada details Cardiomax at St Mary's; Mia writes and reviews; Grace reviews"

echo "--- 5. tiny test media: two page images and a PDF just over one chunk ---"
python3 - "$WORK" <<'PY'
import struct, sys, zlib
work = sys.argv[1]
def png(path, rgb):
    w = h = 16
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
png(f"{work}/slide-1.png", (200, 30, 30))
png(f"{work}/slide-2.png", (30, 30, 200))
objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"]
text = b"BT /F1 18 Tf 20 100 Td (Cardiomax prescribing information) Tj ET"
objs.append(b"<< /Length %d >>\nstream\n" % len(text) + text + b"\nendstream")
objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
out = bytearray(b"%PDF-1.4\n")
offsets = []
for i, o in enumerate(objs, 1):
    offsets.append(len(out)); out += b"%d 0 obj\n" % i + o + b"\nendobj\n"
# Padding as PDF comments, so the file is a valid PDF that needs TWO 512 KiB chunks.
out += (b"%" + b"x" * 99 + b"\n") * 5400
xref = len(out)
out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offsets)
out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
open(f"{work}/pi.pdf", "wb").write(out)
PY
ok "two 16x16 PNGs and a $(du -k "$WORK/pi.pdf" | cut -f1) KB PDF"

echo "--- 6. the API, and one origin for the app and /v1 ---"
export LIVE_IDP_PEM="$WORK/idp.pem" LIVE_OIDC_ISSUER="https://idp.test" LIVE_OIDC_AUDIENCE="https://crm.test/api" LIVE_TENANT_ID="$TENANT"
( PGUSER="${PGAPPUSER:-crm_app}" PGPASSWORD="${PGAPPPASSWORD:-crm_app}" PORT="${CONTENT_API_PORT:-0}" \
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

echo "--- 7. three people in a real browser ---"
CONTENT_TOKEN_ADA="$(node scripts/live-erp/human-token.mjs rep-ada)"
CONTENT_TOKEN_MIA="$(node scripts/live-erp/human-token.mjs rep-mia)"
CONTENT_TOKEN_GRACE="$(node scripts/live-erp/human-token.mjs rep-grace)"
export CONTENT_TOKEN_ADA CONTENT_TOKEN_MIA CONTENT_TOKEN_GRACE
export CRM_FIELD_TENANT="$TENANT" CRM_PGDATABASE="$DB" CONTENT_VISIT="$VISIT"
export CONTENT_SLIDE_1="$WORK/slide-1.png" CONTENT_SLIDE_2="$WORK/slide-2.png" CONTENT_PDF="$WORK/pi.pdf"
node scripts/client/drive-content.mjs "http://127.0.0.1:$WEB_PORT/" "$WORK" "http://127.0.0.1:$API_PORT" | tee "$WORK/drive.log" \
  || fail "the browser run reported failures"
echo
echo "ok: $(sed -n 's/^\([0-9]*\) checks, .*/\1/p' "$WORK/drive.log" | tail -1) checks in a real browser, against the real API binary and a real Postgres"
