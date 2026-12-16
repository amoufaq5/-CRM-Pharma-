// Cross-check the CRM's DKIM signer against dkimpy, an INDEPENDENT verifier (docs/ADR-0008).
//
// The vitest suite checks the signer with a verifier written in the same file from the RFC —
// which cannot see a mistake the two share. This sends a signed message through the real
// `SmtpSender` to aiosmtpd (the third-party server `crosscheck-smtp.sh` uses), takes the bytes
// the server RECEIVED — after dot-stuffing and un-stuffing — and asks dkimpy to verify them,
// with the public key served from a map rather than DNS.
import { spawn, execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { SmtpSender } from "../../packages/notify/dist/smtp.js";
import { DkimSigner } from "../../packages/notify/dist/dkim.js";

const PY = process.env.DKIM_CROSSCHECK_PYTHON ?? "python3";
const SRV = new URL("../smtp-crosscheck/server.py", import.meta.url).pathname;
const VERIFY = new URL("verify.py", import.meta.url).pathname;

function startServer() {
  const p = spawn(PY, [SRV], { stdio: ["ignore", "pipe", "pipe"] });
  const messages = [];
  let buf = "";
  const ready = new Promise((res, rej) => {
    p.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const o = JSON.parse(line);
        if (o.port !== undefined) res(o.port);
        if (o.message !== undefined) messages.push(o.message);
      }
    });
    setTimeout(() => rej(new Error("server did not report a port")), 10000);
  });
  return { proc: p, ready, messages };
}

/** The TXT value a DKIM record carries for this public key (RFC 6376 §3.6.1, RFC 8463 §4). */
// An independent derivation of the TXT value, compared with the signer's own `dnsRecord` below,
// so the verifier is handed the record an operator would actually publish from the boot line.
function txtFor(publicKey) {
  if (publicKey.asymmetricKeyType === "ed25519") {
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    return `v=DKIM1; k=ed25519; p=${raw.toString("base64")}`;
  }
  return `v=DKIM1; k=rsa; p=${publicKey.export({ format: "der", type: "spki" }).toString("base64")}`;
}

const payload = (body) => ({
  deliveryId: randomUUID(), notificationId: randomUUID(), tenantId: randomUUID(),
  kind: "erp_tenant_standing_changed", severity: "urgent",
  subject: "تم إدراج مساحة العمل للحذف — The ERP has queued this workspace for deletion",
  body,
  recipient: { repProfileId: randomUUID(), displayName: "سارة المنصوري" },
  subjectRef: { table: null, id: null }, payload: {}, createdAt: new Date().toISOString(),
});
const endpoint = { id: randomUUID(), url: "mailto:ops@pharma.example", secretEnv: "CRM_SMTP_PASSWORD" };

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

const cases = [
  ["rsa-sha256 (2048), ASCII body", generateKeyPairSync("rsa", { modulusLength: 2048 }), "Line one.\nLine two.\n"],
  ["rsa-sha256, Arabic body and a line that starts with a dot", generateKeyPairSync("rsa", { modulusLength: 2048 }),
    "سطر أول.\n.a line that is dot-stuffed on the wire\n\n\n"],
  ["ed25519-sha256", generateKeyPairSync("ed25519"), "Ed25519 body.\n"],
  ["rsa-sha256, a body long enough to go base64", generateKeyPairSync("rsa", { modulusLength: 2048 }), `${"x".repeat(1200)}\n`],
];

for (const [name, keys, body] of cases) {
  const s = startServer();
  const port = await s.ready;
  const dkim = new DkimSigner({ domain: "pharma.example", selector: "crm2026", privateKey: keys.privateKey });
  const sender = new SmtpSender({
    relay: { host: "127.0.0.1", port, transport: "plaintext", from: "crm@notify.pharma.example" },
    env: {},
    dkim,
  });
  const out = await sender.send(payload(body), endpoint);
  await new Promise((r) => setTimeout(r, 300));
  s.proc.kill();
  const raw = s.messages[0]?.raw ?? "";
  check(`${name}: delivered`, out.kind === "delivered", `${out.kind} ${out.error ?? ""}`);
  check(`${name}: the received message carries the signature`, raw.startsWith("DKIM-Signature:"));
  check(`${name}: the record the boot line prints is the one derived from the key`, dkim.dnsRecord === txtFor(createPublicKey(keys.privateKey)));
  const verdict = JSON.parse(
    execFileSync(PY, [VERIFY], {
      input: JSON.stringify({ message: raw, dns: { [dkim.dnsName]: dkim.dnsRecord } }),
    }).toString(),
  );
  check(`${name}: dkimpy verifies it`, verdict.ok === true, verdict.error ?? "");
  // And the negative control: the same bytes with one word changed must NOT verify, or the
  // check above proves nothing.
  // The subject is RFC 2047-encoded, so the edit is to a header that travels as plain text.
  const tampered = raw.replace("To: <ops@", "To: <opz@");
  check(`${name}: the tamper changed something`, tampered !== raw);
  const bad = JSON.parse(
    execFileSync(PY, [VERIFY], {
      input: JSON.stringify({ message: tampered, dns: { [dkim.dnsName]: dkim.dnsRecord } }),
    }).toString(),
  );
  check(`${name}: dkimpy refuses it once tampered`, bad.ok === false);
}

console.log(failed === 0 ? "\nall DKIM cross-checks passed" : `\n${failed} DKIM cross-check(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
