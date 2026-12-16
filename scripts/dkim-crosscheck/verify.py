"""Verify a DKIM signature with dkimpy — an INDEPENDENT implementation, not ours.

Reads one JSON object on stdin: {"message": <raw RFC 5322 text>, "dns": {<name>: <TXT value>}}
and prints {"ok": bool, "error": str|null}. The public key is served from that map instead of
DNS, which is how a verifier is exercised without publishing a record anywhere.
"""
import json, sys
import dkim

req = json.loads(sys.stdin.read())
records = req["dns"]

def dnsfunc(name, timeout=5):
    key = name.decode() if isinstance(name, bytes) else name
    value = records.get(key.rstrip("."))
    return value.encode() if value is not None else None

msg = req["message"].encode("utf8")
try:
    ok = dkim.verify(msg, dnsfunc=dnsfunc)
    print(json.dumps({"ok": bool(ok), "error": None}))
except Exception as e:  # report, do not crash: a failure is the answer being checked
    print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}))
