import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import {
  loadApprovals,
  loadNode,
  loadTree,
  renderApprovals,
  renderImport,
  renderNode,
  renderTree,
  resetOrganisationForTest,
} from "./organisation.js";

/** The sales organisation screens against a scripted server (docs/ADR-0012). */
const TREE = {
  on: "2026-03-01",
  bootstrapping: false,
  levels: { en: ["Region", "District", "Territory"], ar: ["الإقليم", "القطاع", "المنطقة البيعية"], named: false },
  lines: [{ id: "l1", code: "CARDIO", nameEn: "Cardiology", nameAr: "القلب", rootIds: ["g"], products: [] }],
  nodes: [
    {
      id: "a",
      code: "AUH",
      name: "Abu Dhabi",
      parentId: "g",
      depth: 1,
      salesLineId: "l1",
      closedOn: null,
      managers: [],
      headcount: 1,
      accounts: 2,
      scheduledMoves: [{ toParentId: null, effectiveFrom: "2026-07-01" }],
    },
    {
      id: "g",
      code: "GULF",
      name: "Gulf",
      parentId: null,
      depth: 0,
      salesLineId: "l1",
      closedOn: null,
      managers: [{ assignmentId: "m1", repProfileId: "r3", displayName: "Area Manager", employeeNumber: "E-3", role: "manager", validFrom: "2026-01-01", validTo: null }],
      headcount: 2,
      accounts: 0,
      scheduledMoves: [],
    },
  ],
};
const NODE = {
  id: "a",
  code: "AUH",
  name: "Abu Dhabi",
  parentId: "g",
  closedOn: null,
  assignments: [{ assignmentId: "x1", repProfileId: "r1", displayName: "Rep One", employeeNumber: "E-1", role: "primary", validFrom: "2026-01-01", validTo: null }],
  accounts: [{ id: "aa", erpAccountId: "acct_1", name: "City Clinic", validFrom: "2026-01-01" }],
  history: [{ tableName: "territory_move", action: "created", changedByName: "Ops B", changedAt: "2026-03-01T10:00:00Z", reason: "reorganising the gulf", proposalId: "p1" }],
};
const APPROVALS = {
  me: "me",
  data: [
    {
      id: "p1",
      table_name: "organisation_move",
      row_key: { territory_id: "a" },
      changes: { to_parent_id: "g", effective_from: "2026-07-01" },
      proposed_by: "someone",
      proposed_by_name: "Ops A",
      proposed_at: "2026-03-01T09:00:00Z",
      proposed_reason: "the gulf is being split",
      decision: null,
      decided_by_name: null,
      overdue: false,
      eligible_deciders: 1,
    },
    {
      id: "p2",
      table_name: "organisation_manager",
      row_key: { territory_id: "g", rep_profile_id: "r1" },
      changes: { valid_from: "2026-04-01", valid_to: null },
      proposed_by: "me",
      proposed_by_name: "Me",
      proposed_at: "2026-03-01T09:30:00Z",
      proposed_reason: "a new manager for the gulf",
      decision: null,
      decided_by_name: null,
      overdue: true,
      eligible_deciders: 0,
    },
  ],
};

function transport(replies: Record<string, { kind: string; status?: number; body?: unknown; detail?: string }>): string[] {
  const calls: string[] = [];
  runtime.transport = {
    request: (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      const key = Object.keys(replies)
        .sort((x, y) => y.length - x.length)
        .find((k) => path.startsWith(k));
      return Promise.resolve(key === undefined ? { kind: "status", status: 404 } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

describe("the sales organisation screens", () => {
  beforeEach(() => {
    resetOrganisationForTest();
    setLocale("en");
    state.online = true;
    state.roles = ["sales_operations"];
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("tells a rep the screen is not theirs without asking the server", () => {
    state.roles = [];
    expect(renderTree()).toContain("This screen is for sales operations");
    expect(renderImport()).toContain("This screen is for sales operations");
  });

  it("draws the tree in order, with levels, managers, headcount and a dated move, and the forms", async () => {
    const calls = transport({ "/v1/admin/organisation": { kind: "ok", status: 200, body: TREE } });
    await loadTree("2026-03-01");
    expect(calls).toEqual(["GET /v1/admin/organisation?on=2026-03-01"]);
    const html = renderTree();
    expect(html.indexOf("GULF")).toBeLessThan(html.indexOf("AUH"));
    expect(html).toContain("Region · 2 reps · 0 accounts");
    expect(html).toContain("District · 1 rep · 2 accounts");
    expect(html).toContain("Managed by Area Manager");
    expect(html).toContain("Sales line: Cardiology");
    expect(html).toContain("Moves under the top level on");
    expect(html).toContain('id="org-add-node"');
    expect(html).toContain('id="org-save-levels"');
    expect(html).toContain("need a second person");
  });

  it("gives an administrator the tree to read and nothing to press", async () => {
    state.roles = ["administrator"];
    transport({ "/v1/admin/organisation": { kind: "ok", status: 200, body: TREE } });
    await loadTree();
    const html = renderTree();
    expect(html).toContain("Changing it needs the sales operations role");
    expect(html).not.toContain('id="org-add-node"');
  });

  it("speaks Arabic with Arabic level names and plurals", async () => {
    setLocale("ar");
    transport({ "/v1/admin/organisation": { kind: "ok", status: 200, body: TREE } });
    await loadTree();
    const html = renderTree();
    expect(html).toContain("الإقليم · مندوبان");
    expect(html).toContain("خط المبيعات: القلب");
    expect(html).not.toContain("Region ·");
  });

  it("shows a territory's people, accounts and history, with the editing forms", async () => {
    transport({
      "/v1/admin/organisation/nodes/a": { kind: "ok", status: 200, body: NODE },
      "/v1/admin/organisation": { kind: "ok", status: 200, body: TREE },
    });
    await loadNode("a");
    const html = renderNode();
    expect(html).toContain("Rep One");
    expect(html).toContain("Primary rep");
    expect(html).toContain("City Clinic");
    expect(html).toContain("Ops B");
    expect(html).toContain('data-org-end="x1"');
    expect(html).toContain('id="org-move"');
    expect(html).toContain('id="org-close"');
  });

  it("offers approve to somebody else's proposal and withdraw to one's own", async () => {
    transport({
      "/v1/admin/organisation/approvals": { kind: "ok", status: 200, body: APPROVALS },
      "/v1/admin/organisation": { kind: "ok", status: 200, body: TREE },
    });
    await Promise.all([loadApprovals(), loadTree()]);
    const html = renderApprovals();
    expect(html).toContain("Move a staffed territory");
    expect(html).toContain('data-org-decide="p1:approve"');
    expect(html).toContain('data-org-decide="p2:withdraw"');
    expect(html).not.toContain('data-org-decide="p2:approve"');
    expect(html).toContain("Nobody else holds the sales operations role");
    expect(html).toContain("Overdue");
    expect(html).toContain("to_parent_id: GULF Gulf");
  });

  it("says what the server said when a read is refused", async () => {
    transport({ "/v1/admin/organisation": { kind: "status", status: 403, detail: "this action requires one of these roles" } });
    await loadTree();
    expect(renderTree()).toContain("The server said: this action requires one of these roles");
  });
});
