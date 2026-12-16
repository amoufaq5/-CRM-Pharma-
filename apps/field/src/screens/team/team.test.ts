import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: () => undefined }));

import { installFakeServer, removeFakeServer } from "../../app/fake-server.test-support.js";
import { resetThrottleForTest } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { renderRepPage, renderTeamErpPage, renderTeamHome, renderTeamPage, TEAM_LINKS } from "./screens.js";
import { ensureRoster, isManager, loadRoster, loadTeamFailed, resetTeamForTest, team } from "./state.js";

const REP = "55555555-5555-4555-8555-555555555555";
const WRITE = "66666666-6666-4666-8666-666666666666";

const member = { rep_profile_id: REP, display_name: "Bilal Rep", employee_number: "E-7", status: "active", territory_codes: ["T-NORTH"] };
const failed = {
  id: WRITE,
  entity: "visit",
  operation: "create",
  source_table: "visit",
  attempts: 3,
  revive_count: 1,
  dead_at: "2026-11-01T00:00:00.000Z",
  dead_reason: "account not found in ERP",
  rep_profile_id: REP,
  display_name: "Bilal Rep",
};

beforeEach(() => {
  setLocale("en");
  resetTeamForTest();
  resetThrottleForTest();
  state.online = true;
});
afterEach(() => {
  removeFakeServer();
  state.phase = "booting";
  state.session = null;
});

describe("who is a manager", () => {
  it("is nobody until the roster answers, and nobody when it answers empty", async () => {
    expect(isManager()).toBe(false);
    expect(renderTeamHome()).toBe("");
    const server = installFakeServer();
    server.answer("GET", "/v1/team", { status: 200, body: { data: [] } });
    await loadRoster();
    expect(isManager()).toBe(false);
    expect(renderTeamHome()).toBe("");
  });

  it("is somebody the roster lists reps under, and the home section then shows them", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/team", { status: 200, body: { data: [member] } });
    await loadRoster();
    expect(isManager()).toBe(true);
    const home = renderTeamHome();
    expect(home).toContain("Bilal Rep");
    expect(home).toContain(`#/team/reps/${REP}`);
  });

  it("keeps the roster it had when a refresh finds no network", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/team", { status: 200, body: { data: [member] } });
    await loadRoster();
    removeFakeServer();
    await loadRoster();
    expect(team.roster.status).toBe("failed");
    expect(renderTeamPage(Date.now())).toContain("Bilal Rep");
  });

  it("asks the roster at most once per interval in the background, and never before sign-in", () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/team", { status: 200, body: { data: [] } });
    ensureRoster(500);
    expect(server.calls).toHaveLength(0);
    state.phase = "ready";
    state.session = {} as unknown as typeof state.session;
    ensureRoster(1_000);
    ensureRoster(2_000);
    expect(server.calls.filter((c) => c.path === "/v1/team")).toHaveLength(1);
  });
});

describe("a rep's page and the team's failures", () => {
  it("links to the rep's visits and stock, and shows their failed writes with why and retry", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/team", { status: 200, body: { data: [member] } });
    server.answer("GET", "/v1/team/erp-writes/failed", { status: 200, body: { data: [failed] } });
    await loadRoster();
    await loadTeamFailed();
    const html = renderRepPage(REP);
    expect(html).toContain(TEAM_LINKS.visits.replace(":id", REP));
    expect(html).toContain(TEAM_LINKS.samples.replace(":repId", REP));
    expect(html).toContain("account not found in ERP");
    expect(html).toContain(`#/erp/writes/${WRITE}`);
    expect(html).toContain(`data-team-retry="${WRITE}"`);
    expect(renderTeamErpPage()).toContain("Bilal Rep");
  });

  it("says a rep who is not on the roster is not on it", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/team", { status: 200, body: { data: [member] } });
    await loadRoster();
    expect(renderRepPage("77777777-7777-4777-8777-777777777777")).not.toContain("Bilal Rep");
  });
});

describe("in Arabic", () => {
  it("draws the team page in Arabic", async () => {
    setLocale("ar");
    const server = installFakeServer();
    server.answer("GET", "/v1/team", { status: 200, body: { data: [member] } });
    await loadRoster();
    expect(renderTeamPage(Date.now())).toMatch(/[\u0600-\u06FF]/);
  });
});
