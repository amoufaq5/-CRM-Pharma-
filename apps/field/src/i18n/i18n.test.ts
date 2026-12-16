import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { ago, formatDate, formatDecimal } from "./format.js";
import { defineMessages, initialLocale, placeholdersOf, setLocale, type Catalog, type Message } from "./index.js";

const src = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Every `i18n.en.ts` under src/, found on disk so a new area is checked without registering. */
function catalogFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...catalogFiles(path));
    else if (entry.name === "i18n.en.ts") out.push(path);
  }
  return out;
}

const files = catalogFiles(src);

const forms = (m: Message): string[] => (typeof m === "string" ? [m] : Object.values(m).filter((v): v is string => typeof v === "string"));
const withoutPlaceholders = (s: string): string => s.replace(/\{[a-zA-Z0-9_]+\}/g, "").replace(/<[^>]+>/g, "");

describe("every catalog exists in both languages", () => {
  it("finds the catalogs (a vacuity floor: a broken walk must not pass by finding none)", () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  for (const enPath of files) {
    const name = relative(src, dirname(enPath)) || ".";
    describe(name, async () => {
      const en = (await import(pathToFileURL(enPath).href)) as { en: Catalog };
      const ar = (await import(pathToFileURL(join(dirname(enPath), "i18n.ar.ts")).href)) as { ar: Catalog };

      it("has the same keys in English and Arabic", () => {
        expect(Object.keys(ar.ar).sort()).toEqual(Object.keys(en.en).sort());
      });

      it("uses the same placeholders in both languages, and every form is non-empty", () => {
        for (const key of Object.keys(en.en)) {
          const e = en.en[key];
          const a = ar.ar[key];
          expect(a, key).toBeDefined();
          if (e === undefined || a === undefined) continue;
          expect([...placeholdersOf(a)].sort(), key).toEqual([...placeholdersOf(e)].sort());
          for (const text of [...forms(e), ...forms(a)]) expect(text.trim().length, key).toBeGreaterThan(0);
          if (typeof a !== "string") expect(a.other, key).toBeTruthy();
        }
      });

      it("is actually translated: Arabic where English has words", () => {
        for (const key of Object.keys(en.en)) {
          const e = en.en[key];
          const a = ar.ar[key];
          if (e === undefined || a === undefined) continue;
          const englishHasWords = forms(e).some((s) => /[A-Za-z]{2,}/.test(withoutPlaceholders(s)));
          if (!englishHasWords) continue;
          for (const text of forms(a)) expect(/[\u0600-\u06FF]/.test(withoutPlaceholders(text)), `${key}: ${text}`).toBe(true);
        }
      });
    });
  }
});

describe("the translator", () => {
  const msg = defineMessages(
    "test.translator",
    { hello: "Hello {name}", items: { one: "{count} item", other: "{count} items" }, bold: "<strong>{x}</strong>" },
    {
      hello: "مرحبًا {name}",
      items: { zero: "لا عناصر", one: "عنصر واحد", two: "عنصران", few: "{count} عناصر", many: "{count} عنصرًا", other: "{count} عنصر" },
      bold: "<strong>{x}</strong>",
    },
  );

  it("interpolates, and leaves a missing parameter visible", () => {
    expect(msg.in("en", "hello", { name: "Ada" })).toBe("Hello Ada");
    expect(msg.in("en", "hello")).toBe("Hello {name}");
  });

  it("selects plural forms by the locale's rules", () => {
    expect(msg.in("en", "items", { count: 1 })).toBe("1 item");
    expect(msg.in("en", "items", { count: 1200 })).toBe("1,200 items");
    expect(msg.in("ar", "items", { count: 0 })).toBe("لا عناصر");
    expect(msg.in("ar", "items", { count: 2 })).toBe("عنصران");
    expect(msg.in("ar", "items", { count: 5 })).toBe("5 عناصر");
    expect(msg.in("ar", "items", { count: 11 })).toBe("11 عنصرًا");
    expect(msg.in("ar", "items", { count: 100 })).toBe("100 عنصر");
  });

  it("escapes parameters in HTML and not the catalog's own markup", () => {
    setLocale("en");
    expect(msg.th("bold", { x: "<script>" })).toBe("<strong>&lt;script&gt;</strong>");
    expect(msg.t("bold", { x: "<b>" })).toBe("<strong><b></strong>");
  });

  it("refuses a scope defined twice", () => {
    expect(() => defineMessages("test.translator", {}, {})).toThrow(/twice/);
  });
});

describe("formatting", () => {
  it("keeps the server's decimal scale in both languages, with Latin digits in Arabic", () => {
    expect(formatDecimal("10.000", "en")).toBe("10.000");
    expect(formatDecimal("10.000", "ar")).toMatch(/^10[.٫]000$/);
    expect(formatDecimal("not a number", "ar")).toBe("not a number");
  });

  it("writes dates as YYYY-MM-DD in English, in UTC", () => {
    expect(formatDate("2026-03-04", "en")).toBe("2026-03-04");
    expect(formatDate("2026-03-04T23:30:00Z", "en")).toBe("2026-03-04");
    expect(formatDate("2026-03-04", "ar")).toMatch(/2026/);
  });

  it("says how long ago in either language", () => {
    expect(ago(0, 60_000, "en")).toBe("1m ago");
    expect(ago(0, 5_000, "en")).toBe("5s ago");
    expect(ago(null, 0, "en")).toBe("never");
    expect(ago(0, 3 * 3_600_000, "ar")).toContain("3");
  });
});

describe("initialLocale", () => {
  it("prefers what the rep chose, then the device's language, then English", () => {
    expect(initialLocale("ar", "en-US")).toBe("ar");
    expect(initialLocale(null, "ar-SA")).toBe("ar");
    expect(initialLocale(null, "fr-FR")).toBe("en");
    expect(initialLocale("xx", undefined)).toBe("en");
  });
});

describe("formatDecimal precision", () => {
  it("keeps every digit of a numeric(16,3), which a double would round", () => {
    expect(formatDecimal("9999999999999.999", "en")).toBe("9999999999999.999");
    expect(formatDecimal("-0.500", "en")).toBe("-0.500");
  });
});
