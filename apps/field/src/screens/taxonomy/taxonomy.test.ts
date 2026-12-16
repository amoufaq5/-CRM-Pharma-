import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { loadTaxonomy, renderTaxonomy, resetTaxonomyForTest } from "./taxonomy.js";

/**
 * The taxonomy screen against a scripted server: what it asks for, and what it draws for a rep
 * and for an administrator, in both languages.
 */
const TREE = {
  areas: [
    {
      id: "a1",
      code: "CARDIO",
      nameEn: "Cardiovascular",
      nameAr: "أمراض القلب والأوعية الدموية",
      active: true,
      products: 2,
      classes: [
        { id: "c1", areaId: "a1", code: "C10-STATIN", nameEn: "Statins", nameAr: "الستاتينات", active: true, products: 2 },
      ],
    },
    { id: "a2", code: "DIAB", nameEn: "Diabetes", nameAr: "السكري", active: false, products: 0, classes: [] },
  ],
  unclassified: 1,
};
const UNFILED = { data: [{ erpItemId: "item_vitd", sku: "VTD-1000", name: "Vitamin D 1000IU" }] };

function transport(replies: Record<string, { kind: string; status?: number; body?: unknown; detail?: string }>) {
  const calls: string[] = [];
  runtime.transport = {
    request: (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      const key = Object.keys(replies).find((k) => path.startsWith(k));
      return Promise.resolve(key === undefined ? { kind: "status", status: 404 } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

describe("the taxonomy screen", () => {
  beforeEach(() => {
    resetTaxonomyForTest();
    setLocale("en");
    state.online = true;
    state.roles = [];
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("shows a loading state until it has asked the server", () => {
    expect(renderTaxonomy()).toContain("booting");
  });

  it("asks for the tree and the unfiled products, and shows a rep a read-only view", async () => {
    const calls = transport({
      "/v1/taxonomy/products": { kind: "ok", status: 200, body: UNFILED },
      "/v1/taxonomy": { kind: "ok", status: 200, body: TREE },
    });
    await loadTaxonomy();
    expect(calls).toEqual(["GET /v1/taxonomy", "GET /v1/taxonomy/products?unclassified=true&limit=100"]);
    const html = renderTaxonomy();
    expect(html).toContain("Cardiovascular");
    expect(html).toContain("C10-STATIN — Statins · 2 product(s)");
    expect(html).toContain("(retired)");
    expect(html).toContain("Products not yet filed (1)");
    expect(html).toContain("Vitamin D 1000IU");
    expect(html).toContain("Only an administrator can change the taxonomy");
    // Nothing to press for a rep.
    expect(html).not.toContain("data-taxonomy-file");
    expect(html).not.toContain("data-taxonomy-toggle");
    expect(html).not.toContain("taxonomy-add-area");
  });

  it("gives an administrator the forms, and offers only classes in use under areas in use", async () => {
    state.roles = ["administrator"];
    transport({
      "/v1/taxonomy/products": { kind: "ok", status: 200, body: UNFILED },
      "/v1/taxonomy": { kind: "ok", status: 200, body: TREE },
    });
    await loadTaxonomy();
    const html = renderTaxonomy();
    expect(html).toContain('data-taxonomy-file="item_vitd"');
    expect(html).toContain('data-taxonomy-toggle="area:a1:retire"');
    expect(html).toContain('data-taxonomy-toggle="area:a2:reinstate"');
    expect(html).toContain('id="taxonomy-add-area"');
    expect(html).toContain('<option value="c1">');
    // The retired area is not offered as a parent for a new class.
    expect(html).not.toContain('<option value="a2">');
  });

  it("speaks Arabic, with the area's Arabic name and an Arabic plural", async () => {
    setLocale("ar");
    transport({
      "/v1/taxonomy/products": { kind: "ok", status: 200, body: UNFILED },
      "/v1/taxonomy": { kind: "ok", status: 200, body: TREE },
    });
    await loadTaxonomy();
    const html = renderTaxonomy();
    expect(html).toContain("أمراض القلب والأوعية الدموية");
    expect(html).toContain("الستاتينات · منتجان");
    expect(html).toContain("منتجات لم تُصنَّف بعد");
    expect(html).not.toContain("Cardiovascular");
  });

  it("says what the server said when the read is refused, and offline when there is no network", async () => {
    transport({ "/v1/taxonomy": { kind: "status", status: 503, detail: "database unreachable" } });
    await loadTaxonomy();
    expect(renderTaxonomy()).toContain("The server said: database unreachable");
    state.online = false;
    expect(renderTaxonomy()).not.toContain("The server said");
  });
});
