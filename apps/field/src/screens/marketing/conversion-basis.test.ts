import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { RouteContext } from "../../router.js";
import type { ApiTransport } from "../../transport.js";
import { resetMarketingApiForTest, type TriangulatedShare } from "./api.js";
import { loadDoctor, renderDoctor, resetDoctorsForTest } from "./doctors.js";
import { loadReport, renderReport, resetReportForTest } from "./report.js";
import { loadCap, loadOne, renderOne, resetRequestsForTest, triangulatedShareHtml } from "./requests.js";

/**
 * Totals with triangulated amounts in them show how those amounts were converted (docs/ADR-0026):
 * the cost card, the acquisition report and the request's annual cap standing. The breakdown is
 * the server's; these tests check it is shown, on demand, in both languages, and only when there
 * is one.
 */

const ME = {
  repProfileId: "rep-2",
  isMarketingApprover: true,
  tenantScope: false,
  administrator: false,
  policy: {
    reportingCurrency: "USD",
    requireManagerApproval: false,
    requireMarketingApproval: true,
    marketingApprovalThreshold: null,
    requireBudget: false,
    hcpAnnualCap: "5000.00",
    configured: true,
  },
  defaultTovCategory: {},
  stages: { custom: false, stages: [] },
};

const SHARE: TriangulatedShare = {
  lines: 2,
  converted: "648.00",
  conversions: [
    {
      currency: "KWD",
      rate: "3.2400000000",
      rateOn: "2026-11-01",
      via: "EUR",
      legs: [
        { from: "KWD", to: "EUR", rate: "3.0000000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
        { from: "EUR", to: "USD", rate: "0.9259259259", inverse: true, source: "company", rateOn: "2026-11-01" },
      ],
      lines: 2,
      amount: "200.00",
      converted: "648.00",
    },
  ],
};

const TWO_HOP: TriangulatedShare = {
  lines: 1,
  converted: "27.00",
  conversions: [
    {
      currency: "QAR",
      rate: "0.2700000000",
      rateOn: "2026-11-01",
      via: "AED,EUR",
      legs: [
        { from: "QAR", to: "AED", rate: "1.0000000000", inverse: false, source: "company", rateOn: "2026-11-01" },
        { from: "AED", to: "EUR", rate: "0.2500000000", inverse: false, source: "company", rateOn: "2026-11-01" },
        { from: "EUR", to: "USD", rate: "1.0800000000", inverse: false, source: "erp", rateOn: "2026-11-01" },
      ],
      lines: 1,
      amount: "100.00",
      converted: "27.00",
    },
  ],
};

const REQUEST = {
  id: "22222222-2222-4222-8222-222222222222",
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
  estimatedCost: "200.00",
  currency: "KWD",
  justification: "the regional cardiology congress",
  tovCategory: "event_registration",
  paidTo: "third_party",
  requiredSteps: ["marketing"],
  state: "submitted",
  pendingStep: "marketing",
  manager: null,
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

const ctx = (params: Record<string, string>, query = ""): RouteContext => ({ params, query: new URLSearchParams(query), path: "/", now: Date.now() });

describe("conversion basis in totals (docs/ADR-0026)", () => {
  beforeEach(() => {
    resetMarketingApiForTest();
    resetRequestsForTest();
    resetDoctorsForTest();
    resetReportForTest();
    setLocale("en");
    state.online = true;
    state.roles = [];
    state.accounts = [];
    state.message = null;
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("draws nothing when no part of a total was triangulated", () => {
    expect(triangulatedShareHtml(null, "USD")).toBe("");
    expect(triangulatedShareHtml(undefined, "USD")).toBe("");
    expect(triangulatedShareHtml({ lines: 0, converted: "0.00", conversions: [] }, "USD")).toBe("");
  });

  it("names the triangulated part and, on demand, every rate it was built from", () => {
    const html = triangulatedShareHtml(SHARE, "USD");
    expect(html).toContain('<details class="disclose">');
    expect(html).toContain("648.00 USD of this, from 2 line(s), was converted through other currencies");
    expect(html).toContain("200.00 KWD from 2 line(s) came to 648.00 USD at 3.2400000000 of 2026-11-01.");
    expect(html).toContain("<bdi>KWD</bdi>→<bdi>EUR</bdi> 3.0000000000");
    expect(html).toContain("the inverse of the company&#39;s rate");
    // A two-hop conversion shows all three legs.
    const two = triangulatedShareHtml(TWO_HOP, "USD");
    expect(two.match(/<bdi>/g)?.length).toBe(6);
    expect(two).toContain("<bdi>AED</bdi>→<bdi>EUR</bdi> 0.2500000000");
    setLocale("ar");
    const ar = triangulatedShareHtml(SHARE, "USD");
    expect(ar).toContain("حُوِّل عبر عملات أخرى");
    expect(ar).toContain("مقلوب سعر الشركة");
  });

  it("shows the triangulated part of the cost card's totals and of the pending estimate", async () => {
    transport({
      "/v1/hcps/c1": { kind: "ok", status: 200, body: { current: [], history: [], requests: [] } },
      "/v1/hcps/c1/cost": {
        kind: "ok",
        status: 200,
        body: {
          from: "2026-01-01",
          to: "2026-12-31",
          currency: "USD",
          scope: "team",
          totals: { samples: "0.00", expenses: "648.00", marketing: "0.00", total: "648.00" },
          committed: { requests: 1, estimate: "27.00", triangulated: TWO_HOP },
          unconverted: [],
          uncosted: { lines: 0, quantity: 0 },
          triangulated: SHARE,
        },
      },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
      "/v1/taxonomy/products": { kind: "ok", status: 200, body: { data: [] } },
    });
    const c = ctx({ accountId: "acct_1", contactId: "c1" }, "name=Dr%20One");
    await loadDoctor(c);
    const html = renderDoctor(c);
    expect(html).toContain("648.00 USD of this, from 2 line(s), was converted through other currencies");
    expect(html).toContain("27.00 USD of this, from 1 line(s), was converted through other currencies");
    expect(html).toContain("<bdi>QAR</bdi>→<bdi>AED</bdi>");
  });

  it("shows the triangulated part of the acquisition report's spend", async () => {
    const row = {
      key: "total",
      label: "Total",
      targetedPairs: 1,
      convertedPairs: 0,
      conversionRate: null,
      productSpend: "648.00",
      otherSpend: "0.00",
      totalSpend: "648.00",
      cac: null,
      cacTotal: null,
      avgDaysToConversion: null,
      conversionsWithoutStart: 0,
    };
    transport({
      "/v1/reports/acquisition/definitions": { kind: "ok", status: 200, body: {} },
      "/v1/reports/acquisition": {
        kind: "ok",
        status: 200,
        body: {
          from: "2026-10-01",
          to: "2026-12-31",
          currency: "USD",
          scope: "team",
          totals: row,
          byRep: [],
          byTerritory: [],
          byProduct: [],
          convertedNotTargeted: 0,
          unconverted: [],
          uncosted: { lines: 0, quantity: 0 },
          triangulated: SHARE,
        },
      },
      "/v1/marketing/team/stages": { kind: "ok", status: 200, body: { data: [] } },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
      "/v1/taxonomy/products": { kind: "ok", status: 200, body: { data: [] } },
    });
    const c = ctx({}, "from=2026-10-01&to=2026-12-31");
    await loadReport(c);
    expect(renderReport(c)).toContain("648.00 USD of this, from 2 line(s), was converted through other currencies");
  });

  it("offers the annual cap standing on demand, and draws the total, the breakdown and an over-cap warning", async () => {
    const calls = transport({
      "/v1/marketing/requests/22222222-2222-4222-8222-222222222222/cap": {
        kind: "ok",
        status: 200,
        body: {
          standing: {
            year: 2026,
            cap: "500.00",
            currency: "USD",
            total: "648.00",
            over: true,
            unconvertible: [],
            lines: 2,
            includesThisRequest: true,
            triangulated: SHARE,
          },
        },
      },
      "/v1/marketing/requests/": { kind: "ok", status: 200, body: REQUEST },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
    });
    await loadOne(ctx({ id: REQUEST.id }));
    const before = renderOne();
    expect(before).toContain("Annual cap");
    expect(before).toContain('id="mkt-cap"');
    expect(calls.some((c) => c.endsWith("/cap"))).toBe(false);

    await loadCap(REQUEST.id);
    expect(calls).toContain(`GET /v1/marketing/requests/${REQUEST.id}/cap`);
    const html = renderOne();
    expect(html).not.toContain('id="mkt-cap"');
    expect(html).toContain("In 2026 the value transferred to this doctor comes to 648.00 USD, against the company's cap of 500.00 USD.");
    expect(html).toContain("That is above the cap");
    expect(html).toContain("2 line(s) counted, this request among them.");
    expect(html).toContain("648.00 USD of this, from 2 line(s), was converted through other currencies");

    setLocale("ar");
    expect(renderOne()).toContain("الحدّ السنوي");
    expect(renderOne()).toContain("فوق الحدّ");
  });

  it("says when the company keeps no cap, and when the total cannot be worked out", async () => {
    const replies: Record<string, { kind: string; status?: number; body?: unknown; detail?: string }> = {
      "/v1/marketing/requests/22222222-2222-4222-8222-222222222222/cap": { kind: "ok", status: 200, body: { standing: null } },
      "/v1/marketing/requests/": { kind: "ok", status: 200, body: REQUEST },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
    };
    transport(replies);
    await loadOne(ctx({ id: REQUEST.id }));
    await loadCap(REQUEST.id);
    expect(renderOne()).toContain("The company keeps no annual cap");

    replies["/v1/marketing/requests/22222222-2222-4222-8222-222222222222/cap"] = {
      kind: "ok",
      status: 200,
      body: { standing: { year: 2026, cap: "500.00", currency: "USD", total: null, over: false, unconvertible: ["KWD"], lines: 1, includesThisRequest: false, triangulated: null } },
    };
    await loadOne(ctx({ id: REQUEST.id }));
    await loadCap(REQUEST.id);
    const html = renderOne();
    expect(html).toContain("there is no exchange rate from KWD");
    expect(html).toContain("this request does not count while it is in its present state");
    expect(html).not.toContain("converted through other currencies");
  });

  it("offers no cap standing where the company keeps no cap", async () => {
    transport({
      "/v1/marketing/requests/": { kind: "ok", status: 200, body: REQUEST },
      "/v1/marketing/me": { kind: "ok", status: 200, body: { ...ME, policy: { ...ME.policy, hcpAnnualCap: null } } },
    });
    await loadOne(ctx({ id: REQUEST.id }));
    expect(renderOne()).not.toContain("Annual cap");
  });

  it("keeps nothing when the server refuses the cap, and says why", async () => {
    transport({
      "/v1/marketing/requests/22222222-2222-4222-8222-222222222222/cap": { kind: "status", status: 404, detail: "no marketing request" },
      "/v1/marketing/requests/": { kind: "ok", status: 200, body: REQUEST },
      "/v1/marketing/me": { kind: "ok", status: 200, body: ME },
    });
    await loadOne(ctx({ id: REQUEST.id }));
    await loadCap(REQUEST.id);
    expect(renderOne()).toContain('id="mkt-cap"');
    expect(state.message?.kind).toBe("error");
  });
});
