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
    expect(absenceBody(ME, "2026-12-01", "2026-12-05", KEEPER, "annual leave", ME)).toEqual({
      body: { startsOn: "2026-12-01", endsOn: "2026-12-05", delegateRepProfileId: KEEPER, reason: "annual leave" },
    });
    expect(absenceBody(REP, "2026-12-01", "2026-12-01", "", "sick", ME)).toEqual({
      body: { repProfileId: REP, startsOn: "2026-12-01", endsOn: "2026-12-01", reason: "sick" },
    });
    expect(absenceBody(ME, "2026-12-05", "2026-12-01", "", "annual leave", ME)).toEqual({ error: expect.stringContaining("before the first") });
    expect(absenceBody(ME, "", "2026-12-01", "", "annual leave", ME)).toEqual({ error: expect.stringContaining("first and the last") });
    expect(absenceBody(ME, "2026-12-01", "2026-12-02", ME, "annual leave", ME)).toEqual({ error: expect.stringContaining("their own approvals") });
    expect(absenceBody(ME, "2026-12-01", "2026-12-02", "", "no", ME)).toEqual({ error: expect.stringContaining("three characters") });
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
    expect(calls.map((c) => c.path)).toEqual(["/v1/absences/people", "/v1/absences"]);
    const html = renderAbsences();
    expect(html).toContain("Kim Keeper decides meanwhile");
    expect(html).toContain("away now");
    setLocale("ar");
    expect(renderAbsences()).toContain("يقرّر Kim Keeper في تلك الأثناء");
  });
});
