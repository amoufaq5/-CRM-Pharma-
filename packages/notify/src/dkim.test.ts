import { createHash, createPublicKey, generateKeyPairSync, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  DkimConfigError,
  DkimSigner,
  canonicalizeBodyRelaxed,
  canonicalizeHeaderRelaxed,
  loadDkimSigner,
} from "./dkim.js";
import { buildMessage } from "./smtp.js";
import type { WebhookPayload } from "./sender.js";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ed = generateKeyPairSync("ed25519");
const NOW = Date.UTC(2026, 11, 16, 9, 30, 0);

const payload: WebhookPayload = {
  deliveryId: "dlv_1",
  notificationId: "ntf_1",
  tenantId: "11111111-1111-4111-8111-111111111111",
  kind: "erp_tenant_standing_changed",
  severity: "urgent",
  subject: "The ERP has queued this workspace for deletion",
  body: "Line one.\nخط عربي.\n\n",
  recipient: { repProfileId: "r1", displayName: "سارة المنصوري" },
  subjectRef: { table: null, id: null },
  createdAt: "2026-12-16T09:30:00.000Z",
  payload: {},
} as unknown as WebhookPayload;

const message = (encoding: "7bit" | "8bit" | "base64" = "8bit"): string =>
  buildMessage(payload, { from: "crm@notify.pharma.example", to: "rep@pharma.example", nowMs: NOW, encoding });

/**
 * An independent verifier, written from RFC 6376 §3.7 and §6.1.3 rather than from the signer:
 * it parses the header the signer wrote, recomputes the body hash, rebuilds the signed data
 * from the tags it finds, and checks the signature with the PUBLIC key. The live cross-check
 * (`scripts/crosscheck-dkim.sh`) runs a third-party verifier over the same bytes.
 */
function verify(signed: string, publicKey: KeyObject): { ok: boolean; tags: Record<string, string> } {
  const at = signed.indexOf("\r\n\r\n");
  const head = signed.slice(0, at);
  const body = signed.slice(at + 4);
  const fields: Array<[string, string]> = [];
  for (const line of head.split("\r\n")) {
    if (/^[ \t]/.test(line)) fields[fields.length - 1]![1] += `\r\n${line}`;
    else fields.push([line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1)]);
  }
  const [, sigValue] = fields.find(([n]) => n.toLowerCase() === "dkim-signature")!;
  const tags = Object.fromEntries(
    sigValue
      .replace(/\r\n[ \t]/g, "")
      .split(";")
      .map((t) => t.trim())
      .filter((t) => t !== "")
      .map((t) => [t.slice(0, t.indexOf("=")), t.slice(t.indexOf("=") + 1).replace(/\s+/g, "")]),
  );
  const bodyCanon = body
    .split("\r\n")
    .map((l) => l.replace(/[ \t]+/g, " ").replace(/ $/, ""));
  while (bodyCanon.length > 0 && bodyCanon[bodyCanon.length - 1] === "") bodyCanon.pop();
  const bh = createHash("sha256").update(bodyCanon.length === 0 ? "" : `${bodyCanon.join("\r\n")}\r\n`).digest("base64");
  if (bh !== tags["bh"]) return { ok: false, tags };
  const relaxed = (name: string, value: string): string =>
    `${name.toLowerCase()}:${value.replace(/\r\n(?=[ \t])/g, "").replace(/[ \t]+/g, " ").trim()}`;
  const lines = tags["h"]!.split(":").map((name) => {
    const f = [...fields].reverse().find(([n]) => n.toLowerCase() === name)!;
    return relaxed(f[0], f[1]);
  });
  const sigNoB = sigValue.replace(/b=[^;]*$/, "b=");
  const data = Buffer.from(`${lines.join("\r\n")}\r\n${relaxed("DKIM-Signature", sigNoB)}`, "utf8");
  const sig = Buffer.from(tags["b"]!, "base64");
  const ok =
    tags["a"] === "rsa-sha256"
      ? cryptoVerify("sha256", data, publicKey, sig)
      : cryptoVerify(null, createHash("sha256").update(data).digest(), publicKey, sig);
  return { ok, tags };
}

describe("relaxed canonicalisation (RFC 6376 §3.4)", () => {
  it("collapses whitespace, drops trailing whitespace and trailing empty lines, and ends with one CRLF", () => {
    expect(canonicalizeBodyRelaxed(" C \r\nD \t E\r\n\r\n\r\n")).toBe(" C\r\nD E\r\n");
    expect(canonicalizeBodyRelaxed("")).toBe("");
    expect(canonicalizeBodyRelaxed("\r\n\r\n")).toBe("");
    expect(canonicalizeBodyRelaxed("no newline")).toBe("no newline\r\n");
  });

  it("lower-cases the name, unfolds, and trims around the colon (the RFC's own example)", () => {
    expect(canonicalizeHeaderRelaxed("A", " X")).toBe("a:X");
    expect(canonicalizeHeaderRelaxed("B ", " Y\t\r\n\tZ  ")).toBe("b:Y Z");
  });
});

describe("DkimSigner", () => {
  it("signs with rsa-sha256 in a way an independent verifier accepts, for each body encoding", () => {
    const signer = new DkimSigner({ domain: "notify.pharma.example", selector: "crm2026", privateKey: rsa.privateKey });
    for (const encoding of ["7bit", "8bit", "base64"] as const) {
      const signed = signer.sign(message(encoding), NOW);
      const { ok, tags } = verify(signed, rsa.publicKey);
      expect(ok, encoding).toBe(true);
      expect(tags).toMatchObject({ v: "1", a: "rsa-sha256", c: "relaxed/relaxed", d: "notify.pharma.example", s: "crm2026", t: "1797413400" });
      expect(tags["h"]!.split(":")[0]).toBe("from");
      expect(tags["h"]).toContain("subject");
    }
  });

  it("signs with ed25519-sha256 (RFC 8463)", () => {
    const signer = new DkimSigner({ domain: "pharma.example", selector: "ed", privateKey: ed.privateKey });
    expect(signer.algorithm).toBe("ed25519-sha256");
    expect(verify(signer.sign(message(), NOW), ed.publicKey).ok).toBe(true);
  });

  it("is broken by any change to a signed header or the body, and not by refolding", () => {
    const signer = new DkimSigner({ domain: "pharma.example", selector: "s1", privateKey: rsa.privateKey });
    const signed = signer.sign(message(), NOW);
    expect(verify(signed.replace("Subject: The ERP", "Subject: An ERP"), rsa.publicKey).ok).toBe(false);
    expect(verify(signed.replace("Line one.", "Line two."), rsa.publicKey).ok).toBe(false);
    // A relay re-folding a header or adding trailing whitespace is what relaxed survives.
    expect(verify(signed.replace("Subject: The ERP has", "Subject:   The ERP\r\n has"), rsa.publicKey).ok).toBe(true);
    expect(verify(signed.replace("Line one.", "Line one.   "), rsa.publicKey).ok).toBe(true);
  });

  it("keeps every header line under SMTP's 998-octet limit", () => {
    const signed = new DkimSigner({ domain: "pharma.example", selector: "s1", privateKey: rsa.privateKey }).sign(message(), NOW);
    for (const line of signed.split("\r\n")) expect(Buffer.byteLength(line)).toBeLessThan(998);
    expect(signed.startsWith("DKIM-Signature: v=1;")).toBe(true);
  });

  it("refuses to sign for a domain the From address is not in — it would fail DMARC alignment", () => {
    const signer = new DkimSigner({ domain: "other.example", selector: "s1", privateKey: rsa.privateKey });
    expect(() => signer.sign(message(), NOW)).toThrow(/would not align under DMARC/);
  });

  it("refuses a weak RSA key, a non-signing key type, and a malformed domain or selector", () => {
    const weak = generateKeyPairSync("rsa", { modulusLength: 512 });
    expect(() => new DkimSigner({ domain: "pharma.example", selector: "s", privateKey: weak.privateKey })).toThrow(/at least 1024/);
    const x = generateKeyPairSync("x25519");
    expect(() => new DkimSigner({ domain: "pharma.example", selector: "s", privateKey: x.privateKey })).toThrow(/RSA or Ed25519/);
    expect(() => new DkimSigner({ domain: "localhost", selector: "s", privateKey: rsa.privateKey })).toThrow(/not a domain/);
    expect(() => new DkimSigner({ domain: "pharma.example", selector: "bad selector", privateKey: rsa.privateKey })).toThrow(/selector/);
    expect(() => new DkimSigner({ domain: "pharma.example", selector: "s", privateKey: createPublicKey(rsa.privateKey) })).toThrow(DkimConfigError);
  });

  it("names the DNS record a verifier reads", () => {
    expect(new DkimSigner({ domain: "pharma.example", selector: "crm2026", privateKey: rsa.privateKey }).dnsName).toBe(
      "crm2026._domainkey.pharma.example",
    );
  });
});

describe("DkimSigner.dnsRecord — the TXT value to publish", () => {
  it("publishes the RSA key's SubjectPublicKeyInfo, which a verifier can rebuild the key from", () => {
    const record = new DkimSigner({ domain: "pharma.example", selector: "s", privateKey: rsa.privateKey }).dnsRecord;
    expect(record).toMatch(/^v=DKIM1; k=rsa; p=[A-Za-z0-9+/=]+$/);
    const p = record.split("p=")[1]!;
    const rebuilt = createPublicKey({ key: Buffer.from(p, "base64"), format: "der", type: "spki" });
    expect(rebuilt.export({ type: "spki", format: "pem" })).toBe(rsa.publicKey.export({ type: "spki", format: "pem" }));
  });

  it("publishes the bare 32-byte Ed25519 key, not its SPKI (RFC 8463 §4.2)", () => {
    const record = new DkimSigner({ domain: "pharma.example", selector: "s", privateKey: ed.privateKey }).dnsRecord;
    const p = Buffer.from(record.split("p=")[1]!, "base64");
    expect(record).toMatch(/^v=DKIM1; k=ed25519; p=/);
    expect(p.length).toBe(32);
    const spki = ed.publicKey.export({ type: "spki", format: "der" });
    expect(p.equals(spki.subarray(spki.length - 32))).toBe(true);
  });

  it("carries no private material", () => {
    const signer = new DkimSigner({ domain: "pharma.example", selector: "s", privateKey: rsa.privateKey });
    const pkcs8 = rsa.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    expect(pkcs8.includes(signer.dnsRecord.split("p=")[1]!)).toBe(false);
  });
});

describe("loadDkimSigner — configuration from the environment", () => {
  const pem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const noFile = (): string => {
    throw new Error("no file");
  };

  it("is null when nothing is configured", () => {
    expect(loadDkimSigner({}, "crm@pharma.example", noFile)).toBeNull();
  });

  it("reads the key from the variable (with literal \\n, as a .env file carries it) or a file", () => {
    const fromVar = loadDkimSigner({ DKIM_PRIVATE_KEY_PEM: pem.replace(/\n/g, "\\n"), DKIM_SELECTOR: "s1" }, "crm@pharma.example", noFile);
    expect(fromVar).toMatchObject({ domain: "pharma.example", selector: "s1", algorithm: "rsa-sha256" });
    const fromFile = loadDkimSigner(
      { DKIM_PRIVATE_KEY_FILE: "/run/secrets/dkim", DKIM_SELECTOR: "s1", DKIM_DOMAIN: "pharma.example" },
      "crm@notify.pharma.example",
      (p) => (p === "/run/secrets/dkim" ? pem : ""),
    );
    expect(fromFile?.domain).toBe("pharma.example");
  });

  it("refuses half a configuration, both sources, an unreadable key and a misaligned domain — without quoting the key", () => {
    expect(() => loadDkimSigner({ DKIM_SELECTOR: "s1" }, "crm@pharma.example", noFile)).toThrow(/partly configured/);
    expect(() => loadDkimSigner({ DKIM_PRIVATE_KEY_PEM: pem }, "crm@pharma.example", noFile)).toThrow(/DKIM_SELECTOR/);
    expect(() =>
      loadDkimSigner({ DKIM_PRIVATE_KEY_PEM: pem, DKIM_PRIVATE_KEY_FILE: "/k", DKIM_SELECTOR: "s1" }, "crm@pharma.example", noFile),
    ).toThrow(/both set/);
    let message = "";
    try {
      loadDkimSigner({ DKIM_PRIVATE_KEY_PEM: "-----BEGIN PRIVATE KEY-----\nSECRETISH\n-----END PRIVATE KEY-----", DKIM_SELECTOR: "s1" }, "crm@pharma.example", noFile);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/not a readable PEM/);
    expect(message).not.toContain("SECRETISH");
    expect(() =>
      loadDkimSigner({ DKIM_PRIVATE_KEY_PEM: pem, DKIM_SELECTOR: "s1", DKIM_DOMAIN: "other.example" }, "crm@pharma.example", noFile),
    ).toThrow(/DMARC alignment/);
  });
});

describe("SmtpSender with a DkimSigner, through a real SMTP conversation", () => {
  it("delivers a signed message whose signature survives dot-stuffing on the wire", async () => {
    const { startSmtpSink } = await import("./testing-smtp.js");
    const { SmtpSender } = await import("./smtp.js");
    const sink = await startSmtpSink();
    try {
      const sender = new SmtpSender({
        relay: { host: "127.0.0.1", port: sink.port, from: "crm@pharma.example", transport: "plaintext" },
        env: {},
        // The real clock: the sender's connect deadline is computed from it.
        dkim: new DkimSigner({ domain: "pharma.example", selector: "s1", privateKey: rsa.privateKey }),
      });
      const out = await sender.send(
        { ...payload, body: ".leading dot\nand the rest\n" },
        { id: "ep", url: "mailto:ops@pharma.example", secretEnv: "UNUSED" },
      );
      expect(out, out.error).toMatchObject({ kind: "delivered" });
      const received = sink.messages[0]!;
      // Stuffed on the wire, un-stuffed by the receiver: the signature is over the un-stuffed text.
      expect(received.rawData).toContain("\r\n..leading dot");
      expect(received.data.startsWith("DKIM-Signature:")).toBe(true);
      expect(verify(received.data, rsa.publicKey).ok).toBe(true);
    } finally {
      await sink.close();
    }
  });
});
