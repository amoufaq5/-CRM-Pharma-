import { describe, expect, it } from "vitest";

import {
  PASSWORD_SCRYPT_DEFAULTS,
  generateTemporaryPassword,
  hashPassword,
  parsePasswordHash,
  passwordHashIsStale,
  passwordParamsAreDerivable,
  passwordProblem,
  scryptMaxmem,
  verifyPassword,
  type PepperRing,
} from "./password.js";

const FAST = { n: 1024, r: 8, p: 1 };
const ring = (version = 1, retired: [number, string][] = []): PepperRing => ({
  version,
  pepper: Buffer.from(`pepper-v${version}-`.padEnd(40, "x")),
  retired: new Map(retired.map(([v, s]) => [v, Buffer.from(s)])),
});

describe("password hashing", () => {
  it("round-trips, and refuses a wrong password", async () => {
    const hash = await hashPassword("correct horse battery", ring(), FAST);
    expect(hash).toMatch(/^scrypt\$1024\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(await verifyPassword("correct horse battery", hash, ring())).toBe("matched");
    expect(await verifyPassword("correct horse batterY", hash, ring())).toBe("mismatched");
  });

  it("is keyed by the pepper: the same password under another pepper does not verify", async () => {
    const hash = await hashPassword("correct horse battery", ring(), FAST);
    const other: PepperRing = { version: 1, pepper: Buffer.from("a different pepper of plenty of length"), retired: new Map() };
    expect(await verifyPassword("correct horse battery", hash, other)).toBe("mismatched");
  });

  it("records a pepper version and verifies under a retired one, which reads as stale", async () => {
    const old = ring(1);
    const hash = await hashPassword("correct horse battery", old, FAST);
    const rotated = ring(2, [[1, old.pepper.toString()]]);
    expect(await verifyPassword("correct horse battery", hash, rotated)).toBe("matched");
    expect(passwordHashIsStale(hash, rotated, FAST)).toBe(true);
    const fresh = await hashPassword("correct horse battery", rotated, FAST);
    expect(fresh).toContain("$k2$");
    expect(passwordHashIsStale(fresh, rotated, FAST)).toBe(false);
  });

  it("answers unreadable for a hash it cannot parse, or whose pepper is gone", async () => {
    expect(await verifyPassword("x", "not-a-hash", ring())).toBe("unreadable_hash");
    const hash = await hashPassword("correct horse battery", ring(3), FAST);
    expect(await verifyPassword("correct horse battery", hash, ring(4))).toBe("unreadable_hash");
  });

  it("refuses parameter sets that would cost a minute of CPU or gigabytes of memory", () => {
    expect(passwordParamsAreDerivable(PASSWORD_SCRYPT_DEFAULTS)).toBe(true);
    expect(passwordParamsAreDerivable({ n: 32768, r: 8, p: 512 })).toBe(false);
    expect(passwordParamsAreDerivable({ n: 4096, r: 1024, p: 1 })).toBe(false);
    // RFC 7914: N < 2^(16r), which OpenSSL reports as a memory error.
    expect(passwordParamsAreDerivable({ n: 65536, r: 1, p: 1 })).toBe(false);
    expect(passwordParamsAreDerivable({ n: 1000, r: 8, p: 1 })).toBe(false);
    const hostile = `scrypt$32768$8$512$${"0".repeat(32)}$${"0".repeat(128)}`;
    expect(parsePasswordHash(hostile)).toBeNull();
  });

  it("gives scrypt enough memory where the documented formula would not (n < p + 2)", async () => {
    // 128·N·r for N=2, r=1, p=1 is 256 bytes, below the 640 scrypt needs.
    expect(scryptMaxmem({ n: 2, r: 1, p: 1 })).toBeGreaterThan(128 * 1 * (2 + 1 + 2));
    await expect(hashPassword("tiny parameters", ring(), { n: 2, r: 1, p: 1 })).resolves.toMatch(/^scrypt\$2\$1\$1\$/);
  });

  it("checks length, not composition, and counts code points", () => {
    expect(passwordProblem("short")).toBe("too_short");
    expect(passwordProblem("eleven chars")).toBeNull();
    expect(passwordProblem("كلمة مرور طويلة")).toBeNull();
    expect(passwordProblem("a".repeat(257))).toBe("too_long");
    expect(passwordProblem("Rep@Example.COM ", { email: "rep@example.com" })).toBe("same_as_email");
    expect(passwordProblem("the same as before", { current: "the same as before" })).toBe("same_as_current");
  });

  it("generates readable temporary passwords that meet the rule", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const p = generateTemporaryPassword();
      expect(p).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
      expect(passwordProblem(p)).toBeNull();
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });
});
