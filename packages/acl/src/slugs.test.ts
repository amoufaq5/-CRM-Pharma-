import { readdirSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ERP_SCHEMA_FULL } from "./fixtures.js";
import { entityCamel, operationId, resourceSlug } from "./slugs.js";

describe("resourceSlug", () => {
  it.each([
    ["Item", "items"],
    ["Account", "accounts"],
    ["SalesOrder", "sales-orders"],
    ["InvoiceLine", "invoice-lines"],
    ["LedgerAccount", "ledger-accounts"],
    ["StockMovement", "stock-movements"],
  ])("%s -> /v1/%s", (entity, slug) => {
    expect(resourceSlug(entity)).toBe(slug);
  });

  // The five the ERP's ADR-0546 respelled. The old spelling of each is still served as a
  // deprecated alias, and this function used to produce it (docs/ADR-0024).
  it.each([
    ["Opportunity", "opportunities", "opportunitys"],
    ["Currency", "currencies", "currencys"],
    ["JournalEntry", "journal-entries", "journal-entrys"],
    ["BillOfMaterials", "bills-of-materials", "bill-of-materialss"],
    ["Activity", "activities", "activitys"],
  ])("%s -> /v1/%s, never the deprecated /v1/%s", (entity, slug, legacy) => {
    expect(resourceSlug(entity)).toBe(slug);
    expect(resourceSlug(entity)).not.toBe(legacy);
  });

  it("is the captured schema's slug for every entity — it is a lookup, not a second pluraliser", () => {
    for (const e of ERP_SCHEMA_FULL.entities) expect(resourceSlug(e.name)).toBe(e.slug);
  });

  it("refuses an entity the captured schema does not hold, rather than guessing a plural", () => {
    // A tenant on a custom manifest is served entities the boot pack has not got; the only
    // honest slug for one of them is the one that tenant's own schema names.
    expect(() => resourceSlug("PerishableLot")).toThrow(/not in the captured ERP schema/);
    expect(() => resourceSlug("toString")).toThrow(/not in the captured ERP schema/);
  });
});

describe("no ERP path in this repository names a deprecated slug (docs/ADR-0024)", () => {
  // Every literal `/v1/<legacy>` a source file could send. The ERP serves each old spelling only
  // as a deprecated alias (its ADR-0546), so a hard-coded one is a request that works until the
  // ERP retires the alias. The legacy set is read from the captured schema, so a sixth respelling
  // is covered the moment it is captured.
  const legacy = ERP_SCHEMA_FULL.entities.flatMap((e) => (e.legacySlug === undefined ? [] : [e.legacySlug]));
  const files = [
    "../../relay/src",
    "../../expense/src",
    "../../sample/src",
    "../../scheduler/src",
    "../../credential/src",
    "./",
    "../../../scripts/live-erp",
  ];

  it("has a legacy set to check against", () => {
    expect(legacy.length).toBeGreaterThanOrEqual(5);
  });

  it.each(files)("%s", (dir) => {
    const root = new URL(dir.endsWith("/") ? dir : `${dir}/`, import.meta.url);
    const offenders: string[] = [];
    for (const name of listFiles(root)) {
      if (name.endsWith("slugs.test.ts")) continue;
      // Code only: a comment may tell the history ("was /v1/opportunitys"), and an assertion that
      // a path is NOT requested names the path it refuses.
      const code = readFileSync(name, "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && !l.includes("not.toContain(") && !l.includes("not.toBe("))
        .join("\n");
      for (const slug of legacy) {
        if (new RegExp(`/v1/${slug.replace(/[-]/g, "\\-")}(?![a-z-])`).test(code)) offenders.push(`${name}: /v1/${slug}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("operationId", () => {
  it("builds gateway operation ids", () => {
    expect(operationId("SalesOrder", "list")).toBe("salesOrder.list");
    expect(operationId("Invoice", "mark_paid")).toBe("invoice.mark_paid");
    expect(entityCamel("Item")).toBe("item");
  });
});

function listFiles(root: URL): string[] {
  const out: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path)) {
      if (entry === "node_modules" || entry === "dist" || entry === "generated") continue;
      const full = `${path}/${entry}`;
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|mjs|js)$/.test(entry)) out.push(full);
    }
  };
  walk(root.pathname.replace(/\/$/, ""));
  return out;
}
