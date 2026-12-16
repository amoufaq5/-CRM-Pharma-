import { createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";

/**
 * Password hashing for the CRM's own sign-in (docs/ADR-0007).
 *
 * PORTED FROM CROSSENGIN'S `packages/crypto/src/password.ts`, deliberately and with its lessons
 * rather than re-derived, because three of them were found the hard way there and each would
 * be found the hard way again here:
 *
 *   * `maxmem` is `256·r·(N+p+2)`, not the documented `128·N·r`. The real requirement is
 *     `128·r·(N+p+2)`, and the two cross at `N = p + 2`, so the documented form is BELOW the
 *     requirement for small N and scrypt throws "memory limit exceeded" for exactly the
 *     parameters a weak stored hash carries (CrossEngin ADR-0398).
 *   * Two ceilings, not one, before a stored parameter set is honoured: `p` buys CPU for free
 *     (memory flat) and `r` buys memory, so a CPU ceiling alone admits a 4 GB derivation and a
 *     memory ceiling alone a minute of CPU. And RFC 7914 §6's `N < 2^(16·r)`, which OpenSSL
 *     enforces under the memory error code. A row in the database is input, and an input that
 *     can make one sign-in cost a minute of a four-thread pool is a denial of service.
 *   * The async form, always. `scryptSync` blocks the event loop, so on a single-process API
 *     one sign-in would stall every rep's sync behind it.
 *
 * The pepper is an HMAC key applied before scrypt: a copy of `crm.rep_login` without the API's
 * environment cannot be attacked offline, because every guess needs a secret the database does
 * not hold. It is versioned (`k<V>$` in the encoding), so a pepper can be rotated without
 * invalidating every password at once: the old one is kept as `retired` until the hashes under
 * it have been re-derived at the next sign-in.
 */

export const PASSWORD_KDF = "scrypt" as const;

/** CrossEngin's defaults: about a hundred milliseconds on a server core. */
export const PASSWORD_SCRYPT_DEFAULTS = Object.freeze({ n: 32768, r: 8, p: 3 });

export interface PasswordScryptParams {
  readonly n: number;
  readonly r: number;
  readonly p: number;
}

export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_HASH_BYTES = 64;
export const PASSWORD_WORK_CEILING = 4_194_304;
export const PASSWORD_MEMORY_CEILING_BYTES = 268_435_456;

/** What node's scrypt needs as `maxmem`, with the headroom CrossEngin measured. */
export function scryptMaxmem(params: PasswordScryptParams): number {
  return 256 * params.r * (params.n + params.p + 2);
}

/** Whether a parameter set is one this process will spend work on. See the header. */
export function passwordParamsAreDerivable(params: PasswordScryptParams): boolean {
  const { n, r, p } = params;
  if (!Number.isInteger(n) || n < 2 || (n & (n - 1)) !== 0) return false;
  if (!Number.isInteger(r) || r < 1 || !Number.isInteger(p) || p < 1) return false;
  if (n >= 2 ** (16 * r)) return false;
  if (n * r * p > PASSWORD_WORK_CEILING) return false;
  return 128 * r * (n + p + 2) <= PASSWORD_MEMORY_CEILING_BYTES;
}

export type PasswordVerifyOutcome = "matched" | "mismatched" | "unreadable_hash";

export interface ParsedPasswordHash {
  readonly params: PasswordScryptParams;
  readonly pepperVersion: number;
  readonly saltHex: string;
  readonly hashHex: string;
}

const ENCODED_RE =
  /^scrypt\$([0-9]{1,8})\$([0-9]{1,8})\$([0-9]{1,8})\$(?:k([1-9][0-9]{0,3})\$)?([0-9a-f]{32})\$([0-9a-f]{128})$/;

export function parsePasswordHash(encoded: string): ParsedPasswordHash | null {
  const m = ENCODED_RE.exec(encoded);
  if (m === null) return null;
  const params = { n: Number(m[1]), r: Number(m[2]), p: Number(m[3]) };
  if (!passwordParamsAreDerivable(params)) return null;
  return {
    params,
    pepperVersion: m[4] === undefined ? 1 : Number(m[4]),
    saltHex: m[5]!,
    hashHex: m[6]!,
  };
}

export function encodePasswordHash(parsed: ParsedPasswordHash): string {
  const { n, r, p } = parsed.params;
  const version = parsed.pepperVersion === 1 ? "" : `k${parsed.pepperVersion}$`;
  return `${PASSWORD_KDF}$${n}$${r}$${p}$${version}${parsed.saltHex}$${parsed.hashHex}`;
}

/**
 * The pepper, versioned. `retired` holds earlier versions so a hash keyed with one still
 * verifies — and `passwordHashIsStale` reports it, so the sign-in that verified it re-derives.
 */
export interface PepperRing {
  readonly version: number;
  readonly pepper: Buffer;
  readonly retired: ReadonlyMap<number, Buffer>;
}

function pepperFor(ring: PepperRing, version: number): Buffer | null {
  if (version === ring.version) return ring.pepper;
  return ring.retired.get(version) ?? null;
}

async function derive(
  password: string,
  pepper: Buffer,
  salt: Buffer,
  params: PasswordScryptParams,
): Promise<Buffer> {
  // HMAC first, so the scrypt input is a fixed 32 bytes whatever the password's length — a
  // megabyte "password" costs the same as an eight-character one.
  const input = createHmac("sha256", pepper).update(password, "utf8").digest();
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      input,
      salt,
      PASSWORD_HASH_BYTES,
      { N: params.n, r: params.r, p: params.p, maxmem: scryptMaxmem(params) },
      (err, derived) => (err ? reject(err) : resolve(derived)),
    );
  });
}

export async function hashPassword(
  password: string,
  ring: PepperRing,
  params: PasswordScryptParams = PASSWORD_SCRYPT_DEFAULTS,
): Promise<string> {
  if (!passwordParamsAreDerivable(params)) {
    throw new Error(`scrypt parameters outside this build's bounds: n=${params.n} r=${params.r} p=${params.p}`);
  }
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const derived = await derive(password, ring.pepper, salt, params);
  return encodePasswordHash({
    params,
    pepperVersion: ring.version,
    saltHex: salt.toString("hex"),
    hashHex: derived.toString("hex"),
  });
}

export async function verifyPassword(
  password: string,
  encoded: string,
  ring: PepperRing,
): Promise<PasswordVerifyOutcome> {
  const parsed = parsePasswordHash(encoded);
  if (parsed === null) return "unreadable_hash";
  const pepper = pepperFor(ring, parsed.pepperVersion);
  if (pepper === null) return "unreadable_hash";
  const derived = await derive(password, pepper, Buffer.from(parsed.saltHex, "hex"), parsed.params);
  const expected = Buffer.from(parsed.hashHex, "hex");
  return expected.length === derived.length && timingSafeEqual(expected, derived) ? "matched" : "mismatched";
}

/**
 * The cost of a verification with nothing to verify against.
 *
 * Spent for an unknown email, a locked account and an unreadable hash, so none of them answers
 * faster than a wrong password — which is what keeps the sign-in from being an oracle for which
 * emails exist. Derived under the deployment's CURRENT parameters, so the equaliser tracks the
 * deployment rather than going stale when the defaults move (CrossEngin ADR-0358).
 */
export async function spendPasswordWork(
  password: string,
  ring: PepperRing,
  params: PasswordScryptParams = PASSWORD_SCRYPT_DEFAULTS,
): Promise<void> {
  await derive(password, ring.pepper, randomBytes(PASSWORD_SALT_BYTES), params);
}

/** A hash under weaker parameters or an older pepper: re-derive it at the next good sign-in. */
export function passwordHashIsStale(encoded: string, ring: PepperRing, params: PasswordScryptParams): boolean {
  const parsed = parsePasswordHash(encoded);
  if (parsed === null) return false;
  if (parsed.pepperVersion !== ring.version) return true;
  return parsed.params.n < params.n || parsed.params.r < params.r || parsed.params.p < params.p;
}

// ---- the rep's choice --------------------------------------------------------------------

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

export type PasswordProblem = "too_short" | "too_long" | "same_as_email" | "same_as_current";

/**
 * The rule a chosen password must meet. Length, and not composition: NIST SP 800-63B §5.1.1
 * asks for a minimum length and explicitly NOT for character-class rules, which produce
 * `Password1!` and nothing stronger. Counted in code points, so an Arabic passphrase is not
 * penalised for its UTF-8 width.
 */
export function passwordProblem(
  candidate: string,
  context: { readonly email?: string | null; readonly current?: string | null } = {},
): PasswordProblem | null {
  const length = [...candidate].length;
  if (length < PASSWORD_MIN_LENGTH) return "too_short";
  if (length > PASSWORD_MAX_LENGTH) return "too_long";
  if (context.email !== undefined && context.email !== null && candidate.trim().toLowerCase() === context.email.toLowerCase()) {
    return "same_as_email";
  }
  if (context.current !== undefined && context.current !== null && candidate === context.current) {
    return "same_as_current";
  }
  return null;
}

/** No 0/O, 1/l/I: an administrator reads it aloud or a rep types it off a screen. */
const TEMPORARY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/**
 * A first password an administrator hands over. Fifteen characters from 31, about 74 bits —
 * plenty for something that must be changed before it buys a session — in three groups of
 * five so it can be read out.
 */
export function generateTemporaryPassword(): string {
  const groups: string[] = [];
  for (let g = 0; g < 3; g += 1) {
    let group = "";
    for (let i = 0; i < 5; i += 1) group += TEMPORARY_ALPHABET[randomInt(TEMPORARY_ALPHABET.length)]!;
    groups.push(group);
  }
  return groups.join("-");
}
