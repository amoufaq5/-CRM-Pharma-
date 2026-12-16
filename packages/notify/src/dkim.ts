import { Buffer } from "node:buffer";
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, type KeyObject } from "node:crypto";

/**
 * DKIM signing for the CRM's outgoing mail (RFC 6376; ed25519 per RFC 8463) — docs/ADR-0004.
 *
 * WHY THE CRM SIGNS ITS OWN MAIL. A production relay (SES, Postmark, Microsoft 365) will sign
 * with ITS domain if the sender does not, which passes DKIM and fails DMARC alignment for the
 * tenant's own From domain — and DMARC `p=quarantine` is how an urgent escalation ends up in a
 * junk folder nobody reads. Signing here, with a key for the From domain, makes alignment a
 * property of this process's configuration rather than of whichever relay the deployment uses.
 *
 * WHAT IS SIGNED: relaxed/relaxed canonicalisation (it survives the header re-folding and
 * trailing-whitespace edits relays make, where `simple` breaks), the body hash over the body as
 * `buildMessage` composed it, and the headers that carry meaning to a reader — From first,
 * because RFC 6376 §5.4 requires it and because it is the header DMARC aligns on.
 *
 * WHERE THE KEY COMES FROM: the environment, by `loadDkimSigner`, and nowhere else — the rule
 * the SMTP password and every other secret here follows. Nothing secret is in the database.
 */

export class DkimConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DkimConfigError";
  }
}

export type DkimAlgorithm = "rsa-sha256" | "ed25519-sha256";

/** The headers signed, in this order, when the message carries them. `from` must be first. */
export const DKIM_SIGNED_HEADERS = [
  "from",
  "to",
  "subject",
  "date",
  "message-id",
  "mime-version",
  "content-type",
  "content-transfer-encoding",
  "auto-submitted",
] as const;

export interface DkimSignerOptions {
  readonly domain: string;
  readonly selector: string;
  readonly privateKey: KeyObject;
}

const LABEL = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/;

function isDomain(s: string): boolean {
  return s.length <= 253 && s.split(".").length >= 2 && s.split(".").every((l) => LABEL.test(l));
}
function isSelector(s: string): boolean {
  return s.length <= 253 && s.split(".").every((l) => LABEL.test(l));
}

/** RFC 6376 §3.4.4: relaxed body canonicalisation. Exported for the tests. */
export function canonicalizeBodyRelaxed(body: string): string {
  const lines = body.replace(/\r?\n/g, "\r\n").split("\r\n").map((l) => l.replace(/[ \t]+/g, " ").replace(/ $/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length === 0 ? "" : `${lines.join("\r\n")}\r\n`;
}

/** RFC 6376 §3.4.2: relaxed header canonicalisation of one `Name: value` field (unfolded or not). */
export function canonicalizeHeaderRelaxed(name: string, value: string): string {
  const v = value
    .replace(/\r\n(?=[ \t])/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
  return `${name.trim().toLowerCase()}:${v}`;
}

/** Splits a message into its header fields (folded continuations kept with their field) and its body. */
function splitMessage(message: string): { fields: Array<{ name: string; value: string }>; body: string } {
  const at = message.indexOf("\r\n\r\n");
  const head = at < 0 ? message : message.slice(0, at);
  const body = at < 0 ? "" : message.slice(at + 4);
  const fields: Array<{ name: string; value: string }> = [];
  for (const line of head.split("\r\n")) {
    if (/^[ \t]/.test(line) && fields.length > 0) {
      const last = fields[fields.length - 1]!;
      last.value += `\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    fields.push({ name: line.slice(0, colon), value: line.slice(colon + 1) });
  }
  return { fields, body };
}

function fromDomainOf(fields: ReadonlyArray<{ name: string; value: string }>): string | null {
  const from = fields.find((f) => f.name.toLowerCase() === "from");
  if (from === undefined) return null;
  const m = /@([^>\s]+)>?\s*$/.exec(from.value);
  return m?.[1]?.toLowerCase() ?? null;
}

/**
 * Signs one message: returns it with a `DKIM-Signature` header in front.
 *
 * Refuses (throws) a message whose From domain is not the signing domain or below it: a
 * signature for another organisation's domain passes DKIM and fails DMARC alignment, which is
 * the failure this exists to remove, and doing it quietly would hide a misconfiguration.
 */
export class DkimSigner {
  readonly domain: string;
  readonly selector: string;
  readonly algorithm: DkimAlgorithm;
  private readonly key: KeyObject;

  constructor(opts: DkimSignerOptions) {
    const domain = opts.domain.toLowerCase().replace(/\.$/, "");
    if (!isDomain(domain)) throw new DkimConfigError(`${JSON.stringify(opts.domain)} is not a domain DKIM can sign for`);
    if (!isSelector(opts.selector)) throw new DkimConfigError(`${JSON.stringify(opts.selector)} is not a DKIM selector`);
    if (opts.privateKey.type !== "private") throw new DkimConfigError("the DKIM key must be a private key");
    const kind = opts.privateKey.asymmetricKeyType;
    if (kind === "rsa") {
      const bits = opts.privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
      // RFC 8301 §3.2: verifiers MUST NOT consider a key under 1024 bits valid. 2048 is what to use.
      if (bits < 1024) throw new DkimConfigError(`an RSA DKIM key must be at least 1024 bits (2048 recommended), not ${String(bits)}`);
      this.algorithm = "rsa-sha256";
    } else if (kind === "ed25519") {
      this.algorithm = "ed25519-sha256";
    } else {
      throw new DkimConfigError(`a DKIM key must be RSA or Ed25519, not ${String(kind)}`);
    }
    this.domain = domain;
    this.selector = opts.selector;
    this.key = opts.privateKey;
  }

  /** Where a verifier looks the public key up: `<selector>._domainkey.<domain>` TXT. */
  get dnsName(): string {
    return `${this.selector}._domainkey.${this.domain}`;
  }

  /**
   * The TXT value to publish at `dnsName`, derived from the private key so the operator copies it
   * from the boot line rather than re-deriving it by hand. Public material only. RSA publishes the
   * SubjectPublicKeyInfo (RFC 6376 §3.6.1); Ed25519 publishes the bare 32-byte key, NOT the SPKI
   * (RFC 8463 §4.2) — the mistake that makes every ed25519 signature fail to verify.
   */
  get dnsRecord(): string {
    const spki = createPublicKey(this.key).export({ type: "spki", format: "der" });
    if (this.algorithm === "ed25519-sha256") {
      return `v=DKIM1; k=ed25519; p=${Buffer.from(spki.subarray(spki.length - 32)).toString("base64")}`;
    }
    return `v=DKIM1; k=rsa; p=${Buffer.from(spki).toString("base64")}`;
  }

  sign(message: string, nowMs: number): string {
    const { fields, body } = splitMessage(message);
    const fromDomain = fromDomainOf(fields);
    if (fromDomain === null) throw new DkimConfigError("a message without a From header cannot be signed");
    if (fromDomain !== this.domain && !fromDomain.endsWith(`.${this.domain}`)) {
      throw new DkimConfigError(
        `the From domain ${fromDomain} is not ${this.domain} or below it, so a signature for ${this.domain} ` +
          `would not align under DMARC; set DKIM_DOMAIN to the From domain`,
      );
    }

    const bh = createHash("sha256").update(Buffer.from(canonicalizeBodyRelaxed(body), "utf8")).digest("base64");

    // The LAST instance of each header is the one signed (RFC 6376 §5.4.2); this builder never
    // repeats one, so each name appears once.
    const signed: Array<{ name: string; value: string }> = [];
    for (const name of DKIM_SIGNED_HEADERS) {
      const field = [...fields].reverse().find((f) => f.name.toLowerCase() === name);
      if (field !== undefined) signed.push(field);
    }
    const h = signed.map((f) => f.name.toLowerCase()).join(":");
    const tags = [
      "v=1",
      `a=${this.algorithm}`,
      "c=relaxed/relaxed",
      `d=${this.domain}`,
      `s=${this.selector}`,
      `t=${String(Math.floor(nowMs / 1000))}`,
      `h=${h}`,
      `bh=${bh}`,
    ];
    const unsigned = `${tags.join("; ")}; b=`;

    const data = Buffer.from(
      `${signed.map((f) => canonicalizeHeaderRelaxed(f.name, f.value)).join("\r\n")}\r\n${canonicalizeHeaderRelaxed(
        "DKIM-Signature",
        ` ${unsigned}`,
      )}`,
      "utf8",
    );
    const signature =
      this.algorithm === "rsa-sha256"
        ? cryptoSign("sha256", data, this.key)
        : // RFC 8463 §3: ed25519-sha256 signs the SHA-256 hash of the canonicalised data.
          cryptoSign(null, createHash("sha256").update(data).digest(), this.key);
    const b = signature.toString("base64");

    // Folded at the tag separators and inside `b=`, so no line approaches SMTP's 998-octet limit.
    // Relaxed canonicalisation unfolds, and a verifier strips whitespace from `b=`, so the folds
    // change nothing that was signed.
    const folded = `${tags.join(";\r\n\t")};\r\n\tb=${b.replace(/(.{72})(?=.)/g, "$1\r\n\t")}`;
    return `DKIM-Signature: ${folded}\r\n${message}`;
  }
}

export interface DkimEnvironment {
  readonly [name: string]: string | undefined;
}

/**
 * The signer the environment configures, or null when DKIM is not configured at all.
 *
 *   DKIM_PRIVATE_KEY_PEM   the PEM itself (PKCS#8 or PKCS#1 RSA; PKCS#8 Ed25519), or
 *   DKIM_PRIVATE_KEY_FILE  a mounted file holding it — never both
 *   DKIM_SELECTOR          the selector published in DNS (`crm2026._domainkey.<domain>`)
 *   DKIM_DOMAIN            the signing domain; defaults to the domain of `fromAddress`
 *
 * A HALF configuration is refused rather than ignored: a key with no selector, or a selector
 * with no key, is somebody who meant to sign and would otherwise send unsigned mail that fails
 * DMARC without anything saying why.
 */
export function loadDkimSigner(
  env: DkimEnvironment,
  fromAddress: string,
  readFile: (path: string) => string,
): DkimSigner | null {
  const pem = env["DKIM_PRIVATE_KEY_PEM"];
  const file = env["DKIM_PRIVATE_KEY_FILE"];
  const selector = env["DKIM_SELECTOR"];
  const set = (v: string | undefined): v is string => v !== undefined && v.trim() !== "";
  if (!set(pem) && !set(file) && !set(selector) && !set(env["DKIM_DOMAIN"])) return null;
  if (set(pem) && set(file)) throw new DkimConfigError("DKIM_PRIVATE_KEY_PEM and DKIM_PRIVATE_KEY_FILE are both set; keep one");
  if (!set(pem) && !set(file)) throw new DkimConfigError("DKIM is partly configured: set DKIM_PRIVATE_KEY_PEM or DKIM_PRIVATE_KEY_FILE");
  if (!set(selector)) throw new DkimConfigError("DKIM is partly configured: set DKIM_SELECTOR to the selector published in DNS");
  const text = set(pem) ? pem.replace(/\\n/g, "\n") : readFile(file as string);
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: text, format: "pem" });
  } catch {
    // The parser's message is not quoted: it can carry a fragment of what it could not parse.
    throw new DkimConfigError(`the DKIM private key ${set(file) ? `in ${String(file)} ` : ""}is not a readable PEM private key`);
  }
  const domainEnv = env["DKIM_DOMAIN"];
  const domain = set(domainEnv) ? domainEnv.trim() : fromAddress.slice(fromAddress.lastIndexOf("@") + 1);
  const signer = new DkimSigner({ domain, selector: selector.trim(), privateKey: key });
  const fromDomain = fromAddress.slice(fromAddress.lastIndexOf("@") + 1).toLowerCase();
  if (fromDomain !== signer.domain && !fromDomain.endsWith(`.${signer.domain}`)) {
    throw new DkimConfigError(
      `SMTP_FROM's domain ${fromDomain} is not DKIM_DOMAIN ${signer.domain} or below it, so every signature would fail DMARC alignment`,
    );
  }
  return signer;
}
