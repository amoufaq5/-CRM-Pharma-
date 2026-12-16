import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: () => undefined }));

import { installFakeServer, removeFakeServer } from "../../app/fake-server.test-support.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { erpHistory, loadDeaths, loadHistory, renderDeathsPage, renderHistoryPage, resetErpHistoryForTest, verdictOf, type AttemptSummary } from "./history.js";

const W = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const OUTBOX = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";

const summary = (over: Partial<AttemptSummary> = {}): AttemptSummary => ({
  deaths: 0,
  deathsEverRecorded: 0,
  episodesMissing: 0,
  revives: 0,
  unexplained: 0,
  alwaysTheSameReason: false,
  neverTheSameReason: false,
  unaccountedRevivals: 0,
  latestReason: null,
  ...over,
});

const attempt = (n: number, reason: string) => ({
  id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab${String(n).padStart(2, "0")}`,
  outbox_id: OUTBOX,
  attempt: n,
  dispatch_attempts: 5,
  died_at: "2026-11-01T00:00:00.000Z",
  reason,
  entity: "visit",
  operation: "create",
  source_table: "visit",
  revived_at: n === 1 ? "2026-11-01T01:00:00.000Z" : null,
  revived_by_name: n === 1 ? "Amal Admin" : null,
  is_repeat_of_previous: n > 1,
});

beforeEach(() => {
  setLocale("en");
  resetErpHistoryForTest();
  state.online = true;
  state.roles = ["administrator"];
});
afterEach(() => {
  removeFakeServer();
  state.roles = [];
});

describe("the one sentence before a retry", () => {
  it("never died, died once, same reason every time, never the same, and mixed", () => {
    expect(verdictOf(summary()).tone).toBe("good");
    expect(verdictOf(summary({ deathsEverRecorded: 1, alwaysTheSameReason: true })).tone).toBe("note");
    expect(verdictOf(summary({ deathsEverRecorded: 3, alwaysTheSameReason: true }))).toMatchObject({ tone: "warn" });
    expect(verdictOf(summary({ deathsEverRecorded: 3, alwaysTheSameReason: true })).html).toContain("3");
    expect(verdictOf(summary({ deathsEverRecorded: 2, neverTheSameReason: true })).tone).toBe("good");
    expect(verdictOf(summary({ deathsEverRecorded: 4 })).tone).toBe("warn");
  });
});

describe("a write's history", () => {
  it("lists every death with who revived it, and offers a retry while dead", async () => {
    const server = installFakeServer();
    server.answer("GET", `/v1/erp-writes/${W}/history`, {
      status: 200,
      body: {
        id: W,
        state: "dead",
        summary: summary({ deaths: 2, deathsEverRecorded: 2, revives: 1, alwaysTheSameReason: true, latestReason: "account not found" }),
        data: [attempt(1, "account not found"), attempt(2, "account not found")],
      },
    });
    await loadHistory(W);
    const html = renderHistoryPage(W);
    expect(html).toContain("account not found");
    expect(html).toContain("Amal Admin");
    expect(html).toContain(`data-history-retry="${W}"`);
  });

  it("says a write that is not this person's is not found, without a retry", async () => {
    const server = installFakeServer();
    server.answer("GET", `/v1/erp-writes/${W}/history`, {
      status: 404,
      body: { type: "https://crm.example/problems/not-found", title: "Not found", status: 404, detail: "no such write" },
    });
    await loadHistory(W);
    expect(erpHistory.byId.get(W)?.status).toBe("failed");
    expect(renderHistoryPage(W)).not.toContain("data-history-retry");
  });
});

describe("recent failures across the tenant", () => {
  it("asks for the limit chosen and lists each death", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/erp-writes/deaths?limit=100", { status: 200, body: { data: [attempt(1, "ERP timeout")] } });
    await loadDeaths();
    expect(server.calls.map((c) => c.path)).toEqual(["/v1/admin/erp-writes/deaths?limit=100"]);
    const html = renderDeathsPage();
    expect(html).toContain("ERP timeout");
    expect(html).toContain('data-death-limit="500"');
  });
});
