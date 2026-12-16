#!/usr/bin/env bash
# Verify the CRM's DKIM signatures with dkimpy — a third-party verifier, not our own (ADR-0008).
#
# Like crosscheck-smtp.sh, a cross-check an operator or reviewer runs rather than a CI gate:
# it needs Python packages this repo does not declare (aiosmtpd, dkimpy, dnspython, PyNaCl for
# Ed25519). Skips loudly with a zero exit when they cannot be had; the committed vitest suite
# still checks the signer against an RFC-written verifier.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV="${DKIM_CROSSCHECK_VENV:-$ROOT/.dkim-crosscheck-venv}"

skip() { echo "SKIP: $*"; echo "(the committed suite still checks the signer against an RFC-written verifier)"; exit 0; }

command -v python3 >/dev/null || skip "python3 not found"
[ -f "$ROOT/packages/notify/dist/dkim.js" ] || { echo "building @crm/notify first" >&2; (cd "$ROOT" && pnpm --filter @crm/notify build >/dev/null); }

if [ ! -x "$VENV/bin/python" ]; then
  python3 -m venv "$VENV" >/dev/null 2>&1 || skip "python3 -m venv failed (python3-venv not installed?)"
fi
"$VENV/bin/python" -c "import aiosmtpd, dkim, dns, nacl" 2>/dev/null || \
  "$VENV/bin/pip" install --quiet aiosmtpd dkimpy dnspython pynacl >/dev/null 2>&1 || skip "could not install aiosmtpd/dkimpy (no network?)"
"$VENV/bin/python" -c "import aiosmtpd, dkim, nacl" 2>/dev/null || skip "aiosmtpd/dkimpy/pynacl not importable in $VENV"

echo "cross-checking DKIM against $("$VENV/bin/python" -c 'import importlib.metadata as m; print("dkimpy", m.version("dkimpy"))')"
DKIM_CROSSCHECK_PYTHON="$VENV/bin/python" node "$ROOT/scripts/dkim-crosscheck/crosscheck.mjs"
