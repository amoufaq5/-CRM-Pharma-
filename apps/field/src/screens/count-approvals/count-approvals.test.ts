import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));
vi.mock("../../app/draft.js", () => ({ captureFormDraft: vi.fn(), clearFormDraft: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { absenceBody, loadAbsences, renderAbsences, resetAbsencesForTest } from "./absences.js";
import { decide, loadQueue, policyBody, renderQueue, resetCountApprovalsForTest } from "./screens.js";

/** The count approval screens against a scripted server (docs/ADR-0018), in both languages. */

const QUEUED = {
  id: "22222222-2222-4222-8222-222222222222",
  count_id: "33333333-3333-4333-8333-333333333333",
  rep_profile_id: "rep-1",
  requested_at: "2026-11-01T09:00:00Z",
  reasons: ["over_threshold"],
  lines: [
    { lotId: "lot-1", lotNumber: "LOT-A", controlled: false, counted: "7.000", expected: "10.000", variance: "-3.000", missingSerials: [] },
  ],
  standing: "supervisor",
};

function transport(replies: Record<string, { kind: string; status?: number; body?: unknown; detail?: string }>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  runtime.transport = {
    request: (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      const key = Object.keys(replies)
        .sort((a, b) => b.length - a.length)
        .find((k) => path.startsWith(k));
      return Promise.resolve(key === undefined ? { kind: "status", status: 404, detail: "no route" } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

describe("the count approval screens", () => {
  beforeEach(() => {
    resetCountApprovalsForTest();
    setLocale("en");
    state.online = true;
    state.roles = [];
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("shows each waiting count with its difference and why it waits, in English and Arabic", async () => {
    transport({ "/v1/team/samples/count-adjustments": { kind: "ok", status: 200, body: { data: [QUEUED] } } });
    await loadQueue();
    const html = renderQueue(Date.parse("2026-11-01T10:00:00Z"));
    expect(html).toContain("Lot LOT-A: counted 7.000, expected 10.000, difference -3.000");
    expect(html).toContain("you are the rep&#39;s manager");
    expect(html).toContain("the difference is more than the company lets through");
    setLocale("ar");
    const ar = renderQueue(Date.parse("2026-11-01T10:00:00Z"));
    expect(ar).toContain("أنت مدير المندوب");
    expect(ar).toContain("الفرق أكبر مما تسمح به الشركة");
  });

  it("approves through the route and refuses to send a rejection without a reason", async () => {
    const calls = transport({
      "/v1/team/samples/count-adjustments": { kind: "ok", status: 200, body: { data: [] } },
      [`/v1/team/samples/count-adjustments/${QUEUED.id}/approve`]: { kind: "ok", status: 200, body: { adjustments: 1 } },
    });
    await decide(QUEUED.id, "approve", "matches the van check");
    expect(calls[0]).toEqual({
      method: "POST",
      path: `/v1/team/samples/count-adjustments/${QUEUED.id}/approve`,
      body: { note: "matches the van check" },
    });
    calls.length = 0;
    await decide(QUEUED.id, "reject", "no");
    expect(calls).toEqual([]);
  });

  it("builds the policy body, and names a bad number", () => {
    expect(policyBody("2", true, "24", "small differences are noise")).toEqual({
      body: { autoApproveUnits: 2, controlledAlways: true, escalateAfterHours: 24, reason: "small differences are noise" },
    });
    expect(policyBody("2", true, "0", "small differences are noise")).toEqual({ error: expect.stringContaining("between 1 and 720") });
    expect(policyBody("2", true, "24", "short")).toEqual({ error: expect.stringContaining("ten characters") });
  });

  it("says when the caller decides as somebody's delegate", async () => {
    transport({ "/v1/team/samples/count-adjustments": { kind: "ok", status: 200, body: { data: [{ ...QUEUED, standing: "delegate" }] } } });
    await loadQueue();
    expect(renderQueue(Date.parse("2026-11-01T10:00:00Z"))).toContain("named to decide while the approver is away");
  });
});

describe("the absence calendar (docs/ADR-0023)", () => {
  const ME = "11111111-1111-4111-8111-111111111111";
  const REP = "44444444-4444-4444-8444-444444444444";
  const KEEPER = "55555555-5555-4555-8555-555555555555";
  beforeEach(() => {
    resetAbsencesForTest();
    setLocale("en");
    state.online = true;
    state.me = { repProfileId: ME } as unknown as typeof state.me;
  });
  afterEach(() => {
    runtime.transport = null;
    state.me = null;
  });

  it("builds the body, leaving the subject out for one's own absence, and refuses what the server would", () => {
    const f = (o: Partial<Parameters<typeof absenceBody>[0]>) =>
      absenceBody({ subject: ME, from: "2026-12-01", to: "2026-12-05", delegate: "", reason: "annual leave", self: ME, ...o });
    expect(f({ delegate: KEEPER })).toEqual({
      body: { startsOn: "2026-12-01", endsOn: "2026-12-05", delegateRepProfileId: KEEPER, reason: "annual leave" },
    });
    expect(f({ subject: REP, to: "2026-12-01", reason: "sick" })).toEqual({
      body: { repProfileId: REP, startsOn: "2026-12-01", endsOn: "2026-12-01", reason: "sick" },
    });
    expect(f({ from: "2026-12-05", to: "2026-12-01" })).toEqual({ error: expect.stringContaining("before the first") });
    expect(f({ from: "" })).toEqual({ error: expect.stringContaining("first and the last") });
    expect(f({ delegate: ME })).toEqual({ error: expect.stringContaining("their own approvals") });
    expect(f({ marketingDelegate: ME })).toEqual({ error: expect.stringContaining("their own approvals") });
    expect(f({ reason: "no" })).toEqual({ error: expect.stringContaining("three characters") });
  });

  it("sends part of a day as local times, and a delegate per kind (docs/ADR-0025)", () => {
    const f = (o: Partial<Parameters<typeof absenceBody>[0]>) =>
      absenceBody({ subject: ME, from: "2026-12-01", to: "2026-12-01", delegate: "", reason: "dentist", self: ME, ...o });
    expect(f({ fromTime: "13:00", toTime: "18:00", marketingDelegate: KEEPER })).toEqual({
      body: { startsAt: "2026-12-01T13:00", endsAt: "2026-12-01T18:00", marketingDelegateRepProfileId: KEEPER, reason: "dentist" },
    });
    expect(f({ fromTime: "13:00" })).toEqual({ error: expect.stringContaining("both times") });
    expect(f({ fromTime: "18:00", toTime: "13:00" })).toEqual({ error: expect.stringContaining("after the start") });
    // Across midnight is fine: the end is a later instant.
    expect(f({ to: "2026-12-02", fromTime: "22:00", toTime: "06:00" })).toEqual({
      body: { startsAt: "2026-12-01T22:00", endsAt: "2026-12-02T06:00", reason: "dentist" },
    });
  });

  it("lists the caller's absences with who decides meanwhile, in English and Arabic", async () => {
    const calls = transport({
      "/v1/absences/people": {
        kind: "ok",
        status: 200,
        body: { data: [{ rep_profile_id: ME, display_name: "Me", may_record: true }, { rep_profile_id: KEEPER, display_name: "Kim Keeper", may_record: false }] },
      },
      "/v1/absences": {
        kind: "ok",
        status: 200,
        body: {
          data: [
            {
              id: "66666666-6666-4666-8666-666666666666", rep_profile_id: ME, rep_name: "Me", starts_on: "2026-12-01", ends_on: "2026-12-05",
              delegate_rep_profile_id: KEEPER, delegate_name: "Kim Keeper", reason: "annual leave", recorded_by_name: "Me",
              recorded_at: "2026-11-20T09:00:00Z", cancelled_at: null, cancel_reason: null, current: true,
            },
          ],
        },
      },
    });
    await loadAbsences();
    // The zone history is asked beside the list (docs/ADR-0030).
    expect(calls.map((c) => c.path)).toEqual(["/v1/absences/people", "/v1/absences", "/v1/absences/time-zone"]);
    const html = renderAbsences();
    expect(html).toContain("Kim Keeper decides meanwhile");
    expect(html).toContain("away now");
    setLocale("ar");
    expect(renderAbsences()).toContain("يقرّر Kim Keeper في تلك الأثناء");
  });
  it("shows a part-day absence with its hours and zone, and who decides each kind", async () => {
    transport({
      "/v1/absences/people": { kind: "ok", status: 200, body: { data: [{ rep_profile_id: ME, display_name: "Me", may_record: true }], timeZone: "Asia/Riyadh" } },
      "/v1/absences": {
        kind: "ok",
        status: 200,
        body: {
          data: [
            {
              id: "77777777-7777-4777-8777-777777777777", rep_profile_id: ME, rep_name: "Me", starts_on: "2026-12-01", ends_on: "2026-12-01",
              starts_local: "2026-12-01T13:00", ends_local: "2026-12-01T18:00", all_day: false, time_zone: "Asia/Riyadh",
              delegate_rep_profile_id: null, delegate_name: null, delegate_stock_count_name: null,
              delegate_marketing_name: "Kim Keeper", delegate_four_eyes_name: null, reason: "dentist", recorded_by_name: "Me",
              recorded_at: "2026-11-20T09:00:00Z", cancelled_at: null, cancel_reason: null, current: false,
            },
          ],
        },
      },
    });
    await loadAbsences();
    const html = renderAbsences();
    expect(html).toContain("13:00 to 18:00 (Asia/Riyadh)");
    expect(html).toContain("Kim Keeper decides marketing requests");
    expect(html).toContain("time zone (Asia/Riyadh)");
    setLocale("ar");
    const ar = renderAbsences();
    expect(ar).toContain("من 13:00 إلى 18:00 (Asia/Riyadh)");
    expect(ar).toContain("يقرّر Kim Keeper في طلبات التسويق");
  });

  it("sends a kind left with nobody, an expense delegate, and refuses neither (docs/ADR-0028)", () => {
    const f = (o: Partial<Parameters<typeof absenceBody>[0]>) =>
      absenceBody({ subject: ME, from: "2026-12-01", to: "2026-12-02", delegate: KEEPER, reason: "annual leave", self: ME, ...o });
    expect(f({ fourEyesDelegate: "none", expenseDelegate: "none" })).toEqual({
      body: { startsOn: "2026-12-01", endsOn: "2026-12-02", delegateRepProfileId: KEEPER, noDelegateFor: ["four_eyes", "expense"], reason: "annual leave" },
    });
    expect(f({ expenseDelegate: REP })).toEqual({
      body: { startsOn: "2026-12-01", endsOn: "2026-12-02", delegateRepProfileId: KEEPER, expenseDelegateRepProfileId: REP, reason: "annual leave" },
    });
    expect(f({ expenseDelegate: ME })).toEqual({ error: expect.stringContaining("their own approvals") });
  });

  it("names the subject's own time zone, lists nobody-for and expense delegates, in English and Arabic (docs/ADR-0028)", async () => {
    transport({
      "/v1/absences/people": {
        kind: "ok",
        status: 200,
        body: {
          data: [{ rep_profile_id: ME, display_name: "Me", may_record: true, time_zone: "Asia/Dubai", own_time_zone: true }],
          timeZone: "Asia/Riyadh",
        },
      },
      "/v1/absences": {
        kind: "ok",
        status: 200,
        body: {
          data: [
            {
              id: "88888888-8888-4888-8888-888888888888", rep_profile_id: ME, rep_name: "Me", starts_on: "2026-12-01", ends_on: "2026-12-02",
              delegate_rep_profile_id: KEEPER, delegate_name: "Kim Keeper", delegate_expense_name: "Ezra Expense",
              no_delegate_kinds: ["four_eyes"], reason: "annual leave", recorded_by_name: "Me",
              recorded_at: "2026-11-20T09:00:00Z", cancelled_at: null, cancel_reason: null, current: false,
            },
          ],
        },
      },
    });
    await loadAbsences();
    const html = renderAbsences();
    expect(html).toContain("time zone (Asia/Dubai)");
    expect(html).toContain("read in Asia/Dubai, their own time zone");
    expect(html).toContain('id="ab-zone-clear"');
    expect(html).toContain("Ezra Expense decides expense claims");
    expect(html).toContain("Nobody stands in for changes that take two people");
    expect(html).toContain('<option value="none">');
    expect(html).toContain('name="ab-delegate-expense"');
    setLocale("ar");
    const ar = renderAbsences();
    expect(ar).toContain("يقرّر Ezra Expense في مطالبات المصروفات");
    expect(ar).toContain("لا ينوب أحد في التغييرات التي تتطلب شخصين");
    expect(ar).toContain("وهو توقيته الخاص");
  });
  it("shows who changed the subject's time zone, when, and from what, in English and Arabic (docs/ADR-0030)", async () => {
    const calls = transport({
      "/v1/absences/people": {
        kind: "ok",
        status: 200,
        body: { data: [{ rep_profile_id: ME, display_name: "Me", may_record: true, time_zone: "Asia/Riyadh", own_time_zone: false }], timeZone: "Asia/Riyadh" },
      },
      "/v1/absences/time-zone": {
        kind: "ok",
        status: 200,
        body: {
          rep_profile_id: ME, time_zone: "Asia/Riyadh", own: false, company_time_zone: "Asia/Riyadh",
          history: [
            { id: "h2", previous_time_zone: "Asia/Dubai", new_time_zone: null, previous_known: true, changed_by_name: "Maya Manager", changed_at: "2026-12-20T10:00:00Z" },
            { id: "h1", previous_time_zone: null, new_time_zone: "Asia/Dubai", previous_known: false, changed_by_name: "Me", changed_at: "2026-12-01T08:00:00Z" },
          ],
        },
      },
      "/v1/absences": { kind: "ok", status: 200, body: { data: [] } },
    });
    await loadAbsences();
    expect(calls.map((c) => c.path)).toContain("/v1/absences/time-zone");
    const html = renderAbsences();
    expect(html).toContain('id="ab-zone-history"');
    expect(html).toContain("Earlier changes to their time zone (2)");
    expect(html).toMatch(/from Asia\/Dubai to the company&#39;s time zone, by Maya Manager/);
    expect(html).toMatch(/: Asia\/Dubai, by Me \(the zone before it was not recorded\)/);
    setLocale("ar");
    const ar = renderAbsences();
    expect(ar).toContain("التغييرات السابقة على منطقته الزمنية (2)");
    expect(ar).toMatch(/من Asia\/Dubai إلى توقيت الشركة، بواسطة Maya Manager/);
    expect(ar).toContain("لم تُسجَّل المنطقة التي سبقتها");
  });

  it("says a zone was never changed, and shows nothing when the server keeps no history (docs/ADR-0030)", async () => {
    transport({
      "/v1/absences/people": { kind: "ok", status: 200, body: { data: [{ rep_profile_id: ME, display_name: "Me", may_record: true }], timeZone: "UTC" } },
      "/v1/absences/time-zone": { kind: "ok", status: 200, body: { rep_profile_id: ME, time_zone: "UTC", own: false, company_time_zone: "UTC", history: [] } },
      "/v1/absences": { kind: "ok", status: 200, body: { data: [] } },
    });
    await loadAbsences();
    expect(renderAbsences()).toContain("Their time zone has not been changed.");
    resetAbsencesForTest();
    transport({
      "/v1/absences/people": { kind: "ok", status: 200, body: { data: [{ rep_profile_id: ME, display_name: "Me", may_record: true }], timeZone: "UTC" } },
      "/v1/absences/time-zone": { kind: "status", status: 404, detail: "no route" },
      "/v1/absences": { kind: "ok", status: 200, body: { data: [] } },
    });
    await loadAbsences();
    const html = renderAbsences();
    expect(html).not.toContain("ab-zone-history");
    expect(html).toContain('name="ab-zone"');
  });
});
