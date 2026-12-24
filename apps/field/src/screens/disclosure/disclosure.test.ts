import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import {
  consentBody,
  deadlineRequest,
  formRequest,
  loadExport,
  loadHome,
  loadRecipients,
  previewDisclosure,
  renderExport,
  renderHome,
  renderRecipients,
  resetDisclosureForTest,
  selectRecipient,
  type RecipientSummary,
} from "./screens.js";

/** The transfers-of-value disclosure screens against a scripted server (docs/ADR-0021), in both languages. */

function transport(replies: Record<string, { kind: string; status?: number; body?: unknown }>) {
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

const EXPORT = {
  id: "11111111-1111-4111-8111-111111111111",
  reportingYear: 2026,
  country: "AE",
  currency: "AED",
  status: "draft",
  preparedByName: "Mona Compliance",
  preparedAt: "2027-02-01T09:00:00.000Z",
  contentSha256: "ab".repeat(32),
  blockingIssues: 0,
  approvedByName: null,
  approvedAt: null,
  discardedAt: null,
  discardReason: null,
  supersedesId: null,
  supersedeReason: null,
  current: false,
};
const AGG = { total: "2136.25", totalRecipients: 2, totalPercent: "66.67" };
const CONTENT = {
  year: 2026,
  country: "AE",
  currency: "AED",
  individual: {
    hcp: [{ recipientKind: "hcp", erpId: "c1", fullName: "Hana Saleh", city: "Dubai", country: "AE", address: "Clinic 4", uniqueIdentifier: null, total: "3400.00" }],
    hco: [{ recipientKind: "hco", erpId: "a1", fullName: "City Hospital LLC", city: "Dubai", country: "AE", address: "Road 1", uniqueIdentifier: null, total: "5000.00" }],
  },
  aggregate: { hcp: AGG, hco: { total: "0.00", totalRecipients: 0, totalPercent: null }, rd: { amount: "0.00", source: "R&D ledger 2026" } },
  exclusions: { samples: { lines: 3 }, meals: { lines: 1 }, other: { lines: 0 } },
  linesIncluded: 6,
  linesOtherCountries: 0,
  issues: [],
  methodology: ["Prepared under the EFPIA HCP/HCO Disclosure Code, Section 3.05."],
};

describe("the disclosure screens", () => {
  beforeEach(() => {
    resetDisclosureForTest();
    setLocale("en");
    state.online = true;
    state.roles = [];
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("are only for compliance officers and administrators", async () => {
    const calls = transport({});
    await loadHome();
    expect(calls).toEqual([]);
    expect(renderHome()).toContain("Only a compliance officer or an administrator");
    expect(renderRecipients()).toContain("Only a compliance officer or an administrator");
  });

  it("lists exports and expense treatments, and previews with the issues to settle", async () => {
    state.roles = ["compliance"];
    const calls = transport({
      "/v1/disclosure/exports": { kind: "ok", status: 200, body: { data: [EXPORT] } },
      "/v1/disclosure/expense-treatments": { kind: "ok", status: 200, body: { data: [{ category: "tov_meals", treatment: null, claimsNamingDoctors: 2 }] } },
      "/v1/disclosure/preview": {
        kind: "ok",
        status: 200,
        body: { ...CONTENT, issues: [{ code: "category_other", source: "marketing", sourceId: "s1", name: "Omar", detail: "a request filed as other" }] },
      },
    });
    await loadHome();
    let html = renderHome();
    expect(html).toContain("2026 · AE · AED");
    expect(html).toContain("Draft — not approved");
    expect(html).toContain("tov_meals · 2 claim(s) naming a doctor");
    expect(html).toContain("Not mapped");
    await previewDisclosure({ year: "2026", country: "ae", currency: "", rdAmount: "", rdSource: "", supersedeReason: "" });
    expect(calls).toContain("GET /v1/disclosure/preview?year=2026&country=AE");
    html = renderHome();
    expect(html).toContain("Doctors not named (no consent): 2136.25 across 2 recipient(s)");
    expect(html).toContain("Category is ‘other’ · Omar");
    expect(html).toContain('name="dsc-cls-s1"');
    setLocale("ar");
    expect(renderHome()).toContain("الفئة «أخرى»");
  });

  it("builds the request from the form, refusing an incomplete one", () => {
    expect(formRequest({ year: "2026", country: "AE", currency: "aed", rdAmount: "10.00", rdSource: "ledger", supersedeReason: "" })).toEqual({
      query: "year=2026&country=AE&currency=AED&rdAmount=10.00&rdSource=ledger",
      body: { year: 2026, country: "AE", currency: "AED", rdAmount: "10.00", rdSource: "ledger" },
    });
    expect(formRequest({ year: "2026", country: "A", currency: "", rdAmount: "", rdSource: "", supersedeReason: "" })).toEqual({
      error: expect.stringContaining("two-letter"),
    });
    expect(formRequest({ year: "2026", country: "AE", currency: "", rdAmount: "1", rdSource: "", supersedeReason: "" })).toEqual({
      error: expect.stringContaining("together"),
    });
  });

  it("shows one export with its rows, aggregate, files and approval", async () => {
    state.roles = ["administrator"];
    transport({
      [`/v1/disclosure/exports/${EXPORT.id}`]: {
        kind: "ok",
        status: 200,
        body: { ...EXPORT, content: CONTENT, events: [{ kind: "prepared", actorName: "Mona Compliance", detail: null, at: EXPORT.preparedAt }] },
      },
    });
    await loadExport(EXPORT.id);
    const html = renderExport();
    expect(html).toContain("Hana Saleh · doctor · 3400.00");
    expect(html).toContain("City Hospital LLC · institution · 5000.00");
    expect(html).toContain("2136.25 across 2 recipient(s), 66.67% of the doctors with a transfer");
    expect(html).toContain("Research and development: 0.00 (R&amp;D ledger 2026)");
    expect(html).toContain("A draft is not approved");
    expect(html).toContain('id="dsc-approve"');
    expect(html).toContain("Prepared · Mona Compliance");
    setLocale("ar");
    expect(renderExport()).toContain("اعتماد وجعله نهائيًا");
  });

  it("says a final export never changes, and offers no approval", async () => {
    state.roles = ["compliance"];
    transport({
      [`/v1/disclosure/exports/${EXPORT.id}`]: {
        kind: "ok",
        status: 200,
        body: { ...EXPORT, status: "final", current: true, approvedByName: "Sami Approver", approvedAt: "2027-02-02T09:00:00.000Z", content: CONTENT, events: [] },
      },
    });
    await loadExport(EXPORT.id);
    const html = renderExport();
    expect(html).toContain("Final, current");
    expect(html).toContain("Approved by Sami Approver");
    expect(html).toContain("A final export never changes");
    expect(html).not.toContain('id="dsc-approve"');
  });

  it("shows the transfers converted through other currencies, with every rate kept (docs/ADR-0026)", async () => {
    state.roles = ["compliance"];
    const conversions = [
      {
        source: "expense",
        id: "c-1",
        on: "2026-06-10",
        use: "disclosed",
        amount: "100.00",
        currency: "QAR",
        converted: "27.00",
        rate: "0.2700000000",
        rateOn: "2026-06-01",
        via: "AED,EUR",
        legs: [
          { from: "QAR", to: "AED", rate: "1.0000000000", inverse: false, source: "company", rateOn: "2026-06-01" },
          { from: "AED", to: "EUR", rate: "0.2500000000", inverse: false, source: "company", rateOn: "2026-06-01" },
          { from: "EUR", to: "USD", rate: "1.0800000000", inverse: true, source: "erp", rateOn: "2026-06-01" },
        ],
      },
    ];
    transport({
      [`/v1/disclosure/exports/${EXPORT.id}`]: { kind: "ok", status: 200, body: { ...EXPORT, content: { ...CONTENT, conversions }, events: [] } },
    });
    await loadExport(EXPORT.id);
    const html = renderExport();
    expect(html).toContain("Converted through other currencies (1)");
    expect(html).toContain("Expense claim of");
    expect(html).toContain("100.00 QAR came to 27.00");
    expect(html).toContain("(disclosed)");
    expect(html).toContain("through AED, EUR");
    expect(html).toContain("<bdi>AED</bdi>→<bdi>EUR</bdi> 0.2500000000");
    expect(html).toContain("the inverse of the ERP&#39;s rate");
    setLocale("ar");
    expect(renderExport()).toContain("محوَّل عبر عملات أخرى");

    // An export with no conversion, or one prepared before the CRM kept them, shows no such section.
    setLocale("en");
    transport({ [`/v1/disclosure/exports/${EXPORT.id}`]: { kind: "ok", status: 200, body: { ...EXPORT, content: CONTENT, events: [] } } });
    await loadExport(EXPORT.id);
    expect(renderExport()).not.toContain("Converted through other currencies");
  });

  it("lists recipients with consent and builds a consent record", async () => {
    state.roles = ["compliance"];
    const hana: RecipientSummary = {
      recipientKind: "hcp",
      erpId: "c1",
      fullName: "Hana Saleh",
      country: "AE",
      consent: null,
      disclosedAs: "aggregate",
      lines: 2,
      total: "3400.00",
      detail: null,
    };
    transport({
      "/v1/disclosure/recipients": { kind: "ok", status: 200, body: { recipients: [hana] } },
      "/v1/disclosure/consents": { kind: "ok", status: 200, body: { data: [] } },
    });
    await loadRecipients();
    expect(renderRecipients()).toContain("AE · no consent recorded · disclosed in the aggregate");
    selectRecipient("hcp:c1");
    expect(renderRecipients()).toContain("Consent for Hana Saleh, 2025");
    const values: Record<string, string> = { "dsc-c-reason": "signed form on file", "dsc-c-decision": "granted", "dsc-c-evidence": "" };
    expect(consentBody(hana, 2025, (n) => values[n] ?? "")).toEqual({ error: expect.stringContaining("evidence") });
    values["dsc-c-evidence"] = "form 2025/14";
    expect(consentBody(hana, 2025, (n) => values[n] ?? "")).toEqual({
      body: { erpContactId: "c1", hcpName: "Hana Saleh", year: 2025, decision: "granted", evidenceReference: "form 2025/14", reason: "signed form on file" },
    });
    setLocale("ar");
    expect(renderRecipients()).toContain("لا توجد موافقة مسجلة");
  });

  it("shows each country's deadline, the company's own dates, and the year's standing", async () => {
    state.roles = ["compliance"];
    const calls = transport({
      "/v1/disclosure/exports": { kind: "ok", status: 200, body: { data: [] } },
      "/v1/disclosure/expense-treatments": { kind: "ok", status: 200, body: { data: [] } },
      "/v1/disclosure/deadlines": {
        kind: "ok",
        status: 200,
        body: {
          code: { month: 6, day: 30, template: "efpia" },
          warningDays: 60,
          countries: [{ country: "FR", month: 3, day: 31, template: "efpia", updatedAt: "2026-01-10T08:00:00.000Z" }],
          year: {
            year: 2025,
            stage: "passed",
            unplaced: 2,
            countries: [
              { country: "AE", deadline: "2026-06-30", template: "efpia", national: false, final: true },
              { country: "FR", deadline: "2026-03-31", template: "efpia", national: true, final: false },
            ],
            groups: [],
          },
        },
      },
    });
    await loadHome();
    expect(calls).toContain("GET /v1/disclosure/deadlines?year=2025");
    const html = renderHome();
    expect(html).toContain("Deadlines by country");
    expect(html).toContain("2025: overdue");
    expect(html).toContain("FR · due");
    expect(html).toContain("your company&#39;s date");
    expect(html).toContain("no final export yet");
    expect(html).toContain("2 transfer(s) cannot be placed");
    expect(html).toContain("FR · March 31 of the year after");
    expect(html).toContain('data-dsc-clear-deadline="FR"');
    setLocale("ar");
    const ar = renderHome();
    expect(ar).toContain("المواعيد النهائية حسب البلد");
    expect(ar).toContain("فات الموعد");
    expect(ar).toContain("مارس");
  });

  it("keeps the exports when the deadlines cannot be read", async () => {
    state.roles = ["compliance"];
    transport({
      "/v1/disclosure/exports": { kind: "ok", status: 200, body: { data: [EXPORT] } },
      "/v1/disclosure/expense-treatments": { kind: "ok", status: 200, body: { data: [] } },
    });
    await loadHome();
    const html = renderHome();
    expect(html).toContain("2026 · AE · AED");
    expect(html).toContain("The deadlines could not be read");
  });

  it("refuses a date some year does not have before sending it", () => {
    expect(deadlineRequest("fr", "3", "31", "national code art. 12")).toEqual({ country: "FR", body: { month: 3, day: 31, reason: "national code art. 12" } });
    expect(deadlineRequest("fr", "2", "29", "national code art. 12")).toEqual({ error: expect.stringContaining("29 February") });
    expect(deadlineRequest("fr", "4", "31", "national code art. 12")).toEqual({ error: expect.stringContaining("29 February") });
    expect(deadlineRequest("france", "3", "31", "national code art. 12")).toEqual({ error: expect.stringContaining("two-letter") });
    expect(deadlineRequest("fr", "3", "31", "short")).toEqual({ error: expect.stringContaining("ten characters") });
  });
});
