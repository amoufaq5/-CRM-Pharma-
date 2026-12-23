import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));
vi.mock("../../app/draft.js", () => ({ captureFormDraft: vi.fn(), clearFormDraft: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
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
});
