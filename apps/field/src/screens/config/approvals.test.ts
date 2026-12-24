import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));
vi.mock("../../app/draft.js", () => ({ captureFormDraft: vi.fn(), clearFormDraft: vi.fn() }));

import type { ConfigProposal } from "@crm/client";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { renderPendingApprovals } from "./approvals.js";

/** Changes waiting for a second signature, with what moved since they were made (docs/ADR-0025). */

const PROPOSAL = {
  id: "44444444-4444-4444-8444-444444444444",
  table_name: "count_approval_policy",
  row_key: { tenant_id: "t" },
  changes: { auto_approve_units: 3, controlled_always: true, escalate_after_hours: 12 },
  four_eyes_columns: ["auto_approve_units"],
  role: "administrator",
  proposed_by: "55555555-5555-4555-8555-555555555555",
  proposed_by_name: "Pat Proposer",
  proposed_at: "2026-11-01T09:00:00Z",
  proposed_reason: "three units is a miscount",
  decision: null,
  eligible_deciders: 1,
  decide_by: "2026-11-08T09:00:00Z",
  overdue: false,
  drift: { escalate_after_hours: { atProposal: 12, now: 6, proposed: 12 } },
  deciders_away: true,
} as unknown as ConfigProposal;

describe("changes waiting for a second signature", () => {
  afterEach(() => {
    state.proposals = [];
    state.me = null;
    setLocale("en");
  });

  it("shows what moved since the proposal, with a box to confirm, and says when every decider is away", () => {
    state.proposals = [PROPOSAL];
    const html = renderPendingApprovals();
    expect(html).toContain("Changed since it was proposed");
    expect(html).toContain("escalate_after_hours: 12 when proposed, 6 now, 12 if you approve");
    expect(html).toContain(`name="confirm-drift-${PROPOSAL.id}"`);
    expect(html).toContain("recorded as away right now");
    setLocale("ar");
    const ar = renderPendingApprovals();
    expect(ar).toContain("تغيّر منذ تقديم الطلب");
    expect(ar).toContain("escalate_after_hours: 12 عند تقديم الطلب، و6 الآن، و12 إن وافقت");
  });

  it("shows no confirmation when nothing moved, nor to the proposer", () => {
    state.proposals = [{ ...PROPOSAL, drift: {}, deciders_away: false } as ConfigProposal];
    expect(renderPendingApprovals()).not.toContain("confirm-drift-");
    state.proposals = [PROPOSAL];
    state.me = { repProfileId: PROPOSAL.proposed_by } as typeof state.me;
    expect(renderPendingApprovals()).not.toContain("confirm-drift-");
  });
});
