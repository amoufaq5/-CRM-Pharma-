import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { RouteContext } from "../../router.js";
import type { ApiTransport } from "../../transport.js";
import { resetMarketingApiForTest } from "./api.js";
import { loadDoctor, renderDoctor, resetDoctorsForTest } from "./doctors.js";
import { loadReport, renderReport, reportQuery, resetReportForTest } from "./report.js";
import { loadMine, loadOne, renderMine, renderOne, requestBody, resetRequestsForTest, thresholdLine } from "./requests.js";
import { budgetInReportingCurrency, stagesToText, textToStages, type Budget } from "./settings.js";

/**
 * The marketing screens against a scripted server (docs/ADR-0015): what each asks for, and what it
 * draws, in both languages. The figures are the server's; these tests check they are shown as sent.
 */

const ME = {
  repProfileId: "rep-1",
  isMarketingApprover: false,
  tenantScope: false,
  administrator: false,
  policy: {
    reportingCurrency: "USD",
    requireManagerApproval: true,
    requireMarketingApproval: true,
    marketingApprovalThreshold: "1000.00",
    requireBudget: false,
    hcpAnnualCap: null,
    configured: true,
  },
  defaultTovCategory: {},
  stages: {
    custom: false,
    stages: [
      { code: "aware", sortOrder: 20, nameEn: "Aware", nameAr: "مدرك", converted: false, lost: false },
      { code: "regular", sortOrder: 50, nameEn: "Regular prescriber", nameAr: "واصف منتظم", converted: true, lost: false },
    ],
  },
};

const REQUEST = {
  id: "11111111-1111-4111-8111-111111111111",
  repProfileId: "rep-1",
  repName: "Rania Rep",
  erpAccountId: "acct_1",
  accountName: "City Hospital",
  erpContactId: "c1",
  hcpName: "Dr One",
  erpItemId: "item_a",
  productName: "Product A",
  visitId: null,
  requestType: "congress_sponsorship",
  plannedOn: "2026-11-15",
  estimatedCost: "2000.00",
  currency: "USD",
  justification: "the regional cardiology congress",
  tovCategory: "event_registration",
  paidTo: "third_party",
  requiredSteps: ["manager", "marketing"],
  state: "submitted",
  pendingStep: "marketing",
  manager: { by: "m1", byName: "Maha Manager", at: "2026-11-01T09:00:00Z", note: "worth it" },
  marketing: null,
  refusal: null,
  cancellation: null,
  actual: null,
};

function transport(replies: Record<string, { kind: string; status?: number; body?: unknown; detail?: string }>) {
  const calls: string[] = [];
  runtime.transport = {
    request: (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      const key = Object.keys(replies)
        .sort((a, b) => b.length - a.length)
        .find((k) => path.startsWith(k));
      return Promise.resolve(key === undefined ? { kind: "status", status: 404, detail: "no route" } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

const ctx = (params: Record<string, string>, query = ""): RouteContext => ({
  params,
  query: new URLSearchParams(query),
  path: "/",
  now: Date.now(),
});

describe("the marketing screens", () => {
  beforeEach(() => {
    resetMarketingApiForTest();
    resetRequestsForTest();
    resetDoctorsForTest();
    resetReportForTest();
    setLocale("en");
    state.online = true;
    state.roles = [];
    state.accounts = [];
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("lists my requests with where each one is waiting", async () => {
    const calls = transport({
      "/v1/marketing/requests": { kind: "ok", status: 200, body: { data: [REQUEST] } },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
    });
    await loadMine();
    expect(calls).toContain("GET /v1/marketing/requests");
    const html = renderMine();
    expect(html).toContain("Congress or conference sponsorship · Dr One");
    expect(html).toContain("2000.00 USD · planned 2026-11-15 · Product A");
    expect(html).toContain("Waiting for marketing");
  });

  it("offers the requester no approval on their own request, and the server's refusal in words", async () => {
    transport({
      "/v1/marketing/requests/": { kind: "ok", status: 200, body: REQUEST },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
    });
    await loadOne(ctx({ id: REQUEST.id }));
    const own = renderOne();
    expect(own).toContain("Asked by Rania Rep");
    expect(own).toContain("the rep&#39;s manager: approved by Maha Manager");
    expect(own).not.toContain("mkt-approve");
    expect(own).toContain("mkt-cancel");

    transport({
      "/v1/marketing/requests/": { kind: "ok", status: 200, body: REQUEST },
      "/v1/marketing/me": { kind: "ok", status: 200, body: { ...ME, repProfileId: "someone-else", isMarketingApprover: true } },
    });
    await loadOne(ctx({ id: REQUEST.id }));
    expect(renderOne()).toContain("mkt-approve");

    transport({ "/v1/marketing/requests/": { kind: "status", status: 404, detail: "no marketing request" } });
    await loadOne(ctx({ id: REQUEST.id }));
    expect(renderOne()).toContain("The server said: no marketing request");
  });

  it("builds the request body from the form, and refuses an incomplete one", () => {
    const form: Record<string, string> = {
      "mkt-account": "acct_1",
      "mkt-contact": "c1",
      "mkt-name": "Dr One",
      "mkt-item": "item_a",
      "mkt-type": "speaker_programme",
      "mkt-planned": "2026-12-01",
      "mkt-cost": "1500,50",
      "mkt-currency": "eur",
      "mkt-justification": "a talk at the hospital's grand round",
      "mkt-paid": "hcp",
      "mkt-tov": "",
      "mkt-country": "ae",
      "mkt-visit": "",
    };
    const body = requestBody((n) => form[n] ?? "", "id-1");
    expect(body).toMatchObject({ id: "id-1", estimatedCost: "1500.50", currency: "EUR", paidTo: "hcp", hcpCountry: "AE" });
    expect(body).not.toHaveProperty("tovCategory");
    expect(requestBody((n) => ({ ...form, "mkt-justification": "short" })[n] ?? "", "id-2")).toBeNull();
  });

  it("draws the doctor's stages, history and cost card, in Arabic too", async () => {
    transport({
      "/v1/hcps/c1/cost": {
        kind: "ok",
        status: 200,
        body: {
          from: "2026-01-01",
          to: "2026-12-31",
          currency: "USD",
          scope: "team",
          totals: { samples: "10.00", expenses: "110.00", marketing: "1800.00", total: "1920.00" },
          committed: { requests: 1, estimate: "300.00" },
          unconverted: [],
          uncosted: { lines: 1, quantity: 2 },
          costedAtCurrentCost: { lines: 3, amount: "7.50" },
        },
      },
      "/v1/hcps/c1": {
        kind: "ok",
        status: 200,
        body: {
          current: [
            { id: "e2", erpAccountId: "acct_1", erpContactId: "c1", hcpName: "Dr One", erpItemId: "item_a", productName: "Product A", stageCode: "regular", converted: true, lost: false, effectiveOn: "2026-11-10", reason: "writes it weekly", setByName: "Rania Rep" },
          ],
          history: [
            { id: "e1", erpAccountId: "acct_1", erpContactId: "c1", hcpName: "Dr One", erpItemId: "item_a", productName: "Product A", stageCode: "aware", converted: false, lost: false, effectiveOn: "2026-10-01", reason: "first visit", setByName: "Rania Rep" },
            { id: "e2", erpAccountId: "acct_1", erpContactId: "c1", hcpName: "Dr One", erpItemId: "item_a", productName: "Product A", stageCode: "regular", converted: true, lost: false, effectiveOn: "2026-11-10", reason: "writes it weekly", setByName: "Rania Rep" },
          ],
          requests: [REQUEST],
        },
      },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
      "/v1/taxonomy/products": { kind: "ok", status: 200, body: { data: [{ erpItemId: "item_a", sku: "A", name: "Product A" }] } },
    });
    const c = ctx({ accountId: "acct_1", contactId: "c1" }, "name=Dr%20One");
    await loadDoctor(c);
    const html = renderDoctor(c);
    expect(html).toContain("Product A: Regular prescriber since 2026-11-10 (converted)");
    expect(html).toContain("2026-10-01 · Product A → Aware");
    expect(html).toContain("1920.00 USD");
    expect(html).toContain("Approved but not yet spent: 1 request(s), estimated 300.00 USD — not in the total.");
    expect(html).toContain("1 sample line(s), 2 unit(s), have no cost recorded and none in the ERP");
    // ADR-0019: the share of the figure priced at today's cost is named, not mixed in silently.
    expect(html).toContain("3 sample line(s), 7.50 USD of the total, were recorded before the CRM kept a sample's cost");
    expect(html).toContain("#/marketing/new?account=acct_1&amp;contact=c1&amp;name=Dr+One");

    setLocale("ar");
    const ar = renderDoctor(c);
    expect(ar).toContain("واصف منتظم");
    expect(ar).toContain("ما أنفقته الشركة على هذا الطبيب");
    expect(ar).toContain("سُجّلت قبل أن يحفظ النظام تكلفة العينة");
  });

  it("says which rate the threshold was judged at, and that a future date used the latest (ADR-0019)", async () => {
    transport({ "/v1/marketing/me": { kind: "ok", status: 200, body: ME } });
    await (await import("./api.js")).loadMe();
    const future = { ...REQUEST, threshold: { estimate: "2164.00", rate: "1.0820000000", rateOn: "2026-12-22", source: "erp", plannedInFuture: true, nearestEarlier: true } };
    expect(thresholdLine(future as never)).toContain("Judged against the marketing threshold as 2164.00 USD, at 1.0820000000 (the ERP&#39;s exchange rate)");
    expect(thresholdLine(future as never)).toContain("the planned date is in the future, so the latest rate, of 2026-12-22, was used");
    const earlier = { ...future, threshold: { ...future.threshold, plannedInFuture: false, source: "company" } };
    expect(thresholdLine(earlier as never)).toContain("the nearest earlier rate, of 2026-12-22");
    expect(thresholdLine(earlier as never)).toContain("the company&#39;s own rate");
    expect(thresholdLine({ ...REQUEST, threshold: null } as never)).toBe("");
    setLocale("ar");
    expect(thresholdLine(future as never)).toContain("فاستُخدم أحدث سعر");
  });

  it("shows a budget in its own currency and converted, naming the rate (ADR-0019)", () => {
    const base: Budget = {
      id: "b1", erpItemId: "item_a", productName: "Product A", territoryId: null, territoryName: null,
      periodStart: "2026-10-01", periodEnd: "2026-12-31", amount: "1000.00", currency: "EUR", active: true,
      committed: "400.00", remaining: "600.00", unconvertible: [],
      reporting: { currency: "USD", rate: "1.1000000000", rateOn: "2026-12-01", source: "erp", amount: "1100.00", committed: "440.00", remaining: "660.00" },
    };
    expect(budgetInReportingCurrency(base).join(" ")).toContain("In 1100.00 USD · committed 440.00 USD · left 660.00 USD — at 1.1000000000 of 2026-12-01 (the ERP&#39;s exchange rate)");
    const noRate: Budget = { ...base, reporting: { currency: "AED", rate: null, rateOn: null, source: null, amount: null, committed: null, remaining: null } };
    expect(budgetInReportingCurrency(noRate).join(" ")).toContain("No exchange rate from EUR into AED");
    expect(budgetInReportingCurrency({ ...base, currency: "USD" })).toEqual([]);
  });

  it("names both legs of a rate converted through a third currency (docs/ADR-0023)", async () => {
    transport({ "/v1/marketing/me": { kind: "ok", status: 200, body: ME } });
    await (await import("./api.js")).loadMe();
    const legs = [
      { from: "KWD", to: "EUR", rate: "3.0000000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
      { from: "EUR", to: "USD", rate: "0.9259259259", inverse: true, source: "company", rateOn: "2026-11-01" },
    ];
    const r = { ...REQUEST, threshold: { estimate: "162.00", rate: "3.2400000000", rateOn: "2026-11-01", source: "triangulated", plannedInFuture: false, nearestEarlier: true, basis: legs } };
    const line = thresholdLine(r as never);
    expect(line).toContain("converted through a third currency");
    expect(line).toContain("<bdi>KWD</bdi>→<bdi>EUR</bdi> 3.0000000000");
    expect(line).toContain("the inverse of the company&#39;s rate");
    const budget = budgetInReportingCurrency({
      id: "b2", erpItemId: "item_a", productName: "Product A", territoryId: null, territoryName: null,
      periodStart: "2026-10-01", periodEnd: "2026-11-30", amount: "1000.00", currency: "KWD", active: true,
      committed: "0.00", remaining: "1000.00", unconvertible: [],
      reporting: { currency: "USD", rate: "3.2400000000", rateOn: "2026-11-01", source: "triangulated", amount: "3240.00", committed: "0.00", remaining: "3240.00", legs } as never,
    }).join(" ");
    expect(budget).toContain("Through");
    setLocale("ar");
    expect(thresholdLine(r as never)).toContain("محوَّل عبر عملة ثالثة");
  });

  it("defaults the report to this quarter, and draws rows and definitions", async () => {
    const q = reportQuery(new URLSearchParams(), new Date(Date.UTC(2026, 10, 20)));
    expect(q.toString()).toBe("from=2026-10-01&to=2026-12-31");
    const row = {
      key: "total",
      label: "Total",
      targetedPairs: 2,
      convertedPairs: 1,
      conversionRate: "0.5000",
      productSpend: "1810.00",
      otherSpend: "110.00",
      totalSpend: "1920.00",
      cac: "1810.00",
      cacTotal: "1920.00",
      avgDaysToConversion: "40.0",
      conversionsWithoutStart: 0,
    };
    transport({
      "/v1/reports/acquisition/definitions": { kind: "ok", status: 200, body: { cac: "Product spend ÷ converted pairs." } },
      "/v1/reports/acquisition": {
        kind: "ok",
        status: 200,
        body: {
          from: "2026-10-01",
          to: "2026-12-31",
          currency: "USD",
          scope: "team",
          totals: row,
          byRep: [{ ...row, key: "r1", label: "Rania Rep" }],
          byTerritory: [],
          byProduct: [],
          convertedNotTargeted: 1,
          unconverted: [],
          uncosted: { lines: 0, quantity: 0 },
        },
      },
      "/v1/marketing/team/stages": { kind: "ok", status: 200, body: { data: [] } },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
      "/v1/taxonomy/products": { kind: "ok", status: 200, body: { data: [] } },
    });
    const c = ctx({}, "from=2026-10-01&to=2026-12-31");
    await loadReport(c);
    const html = renderReport(c);
    expect(html).toContain("2 targeted · 1 converted · rate 50.0%");
    expect(html).toContain("Cost per conversion 1810.00 USD · incl. other spend 1920.00 USD · avg 40.0 days");
    expect(html).toContain("Rania Rep");
    expect(html).toContain("Product spend ÷ converted pairs.");
    expect(html).toContain("1 doctor–product pair(s) converted in the period without being targeted");
  });

  it("round-trips the stage editor's text", () => {
    const text = stagesToText(ME.stages.stages);
    expect(text).toBe("aware | Aware | مدرك\nregular | Regular prescriber | واصف منتظم | converted");
    expect(textToStages(text)?.map((s) => [s.code, s.converted])).toEqual([
      ["aware", false],
      ["regular", true],
    ]);
    expect(textToStages("aware | Aware")).toBeNull();
    expect(textToStages("aware | Aware | مدرك | maybe")).toBeNull();
  });
});
