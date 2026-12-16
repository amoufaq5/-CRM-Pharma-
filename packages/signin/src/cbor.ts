/**
 * The slice of CBOR (RFC 8949) WebAuthn needs: an attestation object and a COSE key.
 *
 * Hand-written rather than a dependency, which is this repository's rule (`jwt.ts`, the SMTP
 * client), and small because the input is small and fixed in shape: maps, byte strings, text,
 * integers, arrays, and the three simple values. Floats, tags and indefinite lengths are
 * REFUSED rather than skipped — none occurs in a WebAuthn structure, and a decoder that guessed
 * at one would be a decoder an attacker can steer.
 */

export class CborError extends Error {
  constructor(message: string) {
    super(`cbor: ${message}`);
    this.name = "CborError";
  }
}

export type CborValue =
  | number
  | bigint
  | string
  | boolean
  | null
  | Uint8Array
  | readonly CborValue[]
  | ReadonlyMap<CborValue, CborValue>;

const MAX_DEPTH = 16;
const MAX_ITEMS = 4096;

/** Decodes one item from the start of `bytes`, returning it and the offset just past it. */
export function decodeCborItem(bytes: Uint8Array, start = 0): { readonly value: CborValue; readonly end: number } {
  let offset = start;

  const need = (n: number): void => {
    if (offset + n > bytes.length) throw new CborError("truncated input");
  };

  const readLength = (info: number): number => {
    if (info < 24) return info;
    const width = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
    if (width === 0) throw new CborError(`unsupported additional information ${info}`);
    need(width);
    let value = 0n;
    for (let i = 0; i < width; i += 1) value = (value << 8n) | BigInt(bytes[offset + i]!);
    offset += width;
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new CborError("length or integer too large");
    return Number(value);
  };

  const item = (depth: number): CborValue => {
    if (depth > MAX_DEPTH) throw new CborError("nesting too deep");
    need(1);
    const initial = bytes[offset]!;
    offset += 1;
    const major = initial >> 5;
    const info = initial & 0x1f;
    switch (major) {
      case 0:
        return readLength(info);
      case 1:
        return -1 - readLength(info);
      case 2: {
        const n = readLength(info);
        need(n);
        const out = bytes.slice(offset, offset + n);
        offset += n;
        return out;
      }
      case 3: {
        const n = readLength(info);
        need(n);
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(offset, offset + n));
        offset += n;
        return text;
      }
      case 4: {
        const n = readLength(info);
        if (n > MAX_ITEMS) throw new CborError("array too long");
        const out: CborValue[] = [];
        for (let i = 0; i < n; i += 1) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        const n = readLength(info);
        if (n > MAX_ITEMS) throw new CborError("map too long");
        const out = new Map<CborValue, CborValue>();
        for (let i = 0; i < n; i += 1) {
          const key = item(depth + 1);
          if (typeof key !== "number" && typeof key !== "string") throw new CborError("map key must be an integer or text");
          if (out.has(key)) throw new CborError("duplicate map key");
          out.set(key, item(depth + 1));
        }
        return out;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        throw new CborError(`unsupported simple value or float (${info})`);
      default:
        throw new CborError(`unsupported major type ${major}`);
    }
  };

  const value = item(0);
  return { value, end: offset };
}

/** Decodes exactly one item and refuses trailing bytes. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  const { value, end } = decodeCborItem(bytes);
  if (end !== bytes.length) throw new CborError("trailing bytes after the item");
  return value;
}

// ---- encoding: for the software authenticator in tests, and nothing on the server -----------

function head(major: number, n: number): Uint8Array {
  if (n < 24) return Uint8Array.of((major << 5) | n);
  if (n < 0x100) return Uint8Array.of((major << 5) | 24, n);
  if (n < 0x10000) return Uint8Array.of((major << 5) | 25, n >> 8, n & 0xff);
  return Uint8Array.of((major << 5) | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export type CborEncodable =
  | number
  | string
  | boolean
  | null
  | Uint8Array
  | readonly CborEncodable[]
  | ReadonlyMap<number | string, CborEncodable>;

export function encodeCbor(value: CborEncodable): Uint8Array {
  if (value === null) return Uint8Array.of(0xf6);
  if (value === true) return Uint8Array.of(0xf5);
  if (value === false) return Uint8Array.of(0xf4);
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new CborError("only integers are encoded");
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === "string") {
    const b = new TextEncoder().encode(value);
    return concat([head(3, b.length), b]);
  }
  if (value instanceof Uint8Array) return concat([head(2, value.length), value]);
  if (Array.isArray(value)) return concat([head(4, value.length), ...value.map((v: CborEncodable) => encodeCbor(v))]);
  const map = value as ReadonlyMap<number | string, CborEncodable>;
  const parts: Uint8Array[] = [head(5, map.size)];
  for (const [k, v] of map) parts.push(encodeCbor(k), encodeCbor(v));
  return concat(parts);
}
