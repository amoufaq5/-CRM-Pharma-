import { describe, expect, it } from "vitest";
import { ErpError, type AgentProposal, type AgentProposalRequest } from "@crm/acl";

import { findRowProposal, proposalMarker, proposalRequestFor } from "./approval.js";
import { dispatch, parseOperation, type ErpWriteTarget } from "./dispatch.js";
import { classify } from "./outcome.js";
import type { OutboxRow } from "./store.js";

/**
 * The relay's answer to `agent_approval_required` (docs/ADR-0002): file the exact request for a
 * person in the ERP, wait while it waits, settle when it is approved, and dead-letter it — with
 * the ERP's own reason — when nobody will run it.
 */

const TENANT = "11111111-1111-4111-8111-111111111111";

const row = (over: Partial<OutboxRow> = {}): OutboxRow => ({
  id: "0d1c1e2f-0000-4000-8000-000000000001",
  tenant_id: TENANT,
  entity: "Expense",
  operation: "transition:reimburse",
  payload: {},
  target_record_id: "crm-exp-1",
  source_table: "crm.expense_claim",
  source_id: "0d1c1e2f-0000-4000-8000-000000000002",
  attempts: 1,
  revive_count: 0,
  ...over,
});

const refusal = (operationId: string): ErpError =>
  new ErpError("forbidden", 403, "agent_approval_required", "the 'reimburse' transition on Expense needs a person", {
    error: "agent_approval_required",
    detail: "the 'reimburse' transition on Expense needs a person",
    operationId,
    propose: "POST /v1/agent/proposals",
  });

let seq = 0;
const proposal = (over: Partial<AgentProposal> = {}): AgentProposal => ({
  id: `55555555-5555-4555-8555-${String(++seq).padStart(12, "0")}`,
  operationId: "expense.reimburse",
  params: { id: "crm-exp-1" },
  body: {},
  rationale: `x ${proposalMarker(row())}`,
  status: "pending",
  expiresAt: "2026-12-20T00:00:00.000Z",
  decidedAt: null,
  decisionNote: null,
  resultStatus: null,
  resultError: null,
  resultRecordId: null,
  createdAt: "2026-12-13T00:00:00.000Z",
  ...over,
});

/** A write target whose writes are always refused for approval, and whose proposal list is scripted. */
function target(opts: {
  operationId?: string;
  listed?: { pending: AgentProposal[]; decided: AgentProposal[] };
  fileAnswer?: { proposal: AgentProposal; existing: boolean } | Error;
  listError?: Error;
  present?: boolean;
}): ErpWriteTarget & { filed: AgentProposalRequest[] } {
  const filed: AgentProposalRequest[] = [];
  const opId = opts.operationId ?? "expense.reimburse";
  return {
    filed,
    get: () => Promise.resolve(opts.present === true ? { id: "x" } : null),
    create: () => Promise.reject(refusal(opId)),
    update: () => Promise.reject(refusal(opId)),
    transition: () => Promise.reject(refusal(opId)),
    agentProposals: () =>
      opts.listError !== undefined ? Promise.reject(opts.listError) : Promise.resolve(opts.listed ?? { pending: [], decided: [] }),
    fileAgentProposal: (_t, req) => {
      filed.push(req);
      const a = opts.fileAnswer ?? { proposal: proposal(), existing: false };
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    },
  };
}

async function outcomeOf(t: ErpWriteTarget, r: OutboxRow = row()) {
  try {
    await dispatch(t, r);
    throw new Error("dispatch should have thrown");
  } catch (err) {
    return classify({ error: err, isTransition: parseOperation(r.operation).kind === "transition" });
  }
}

describe("a write the ERP says a person must do", () => {
  it("files the exact request, with the row's marker, and waits", async () => {
    const t = target({});
    const outcome = await outcomeOf(t);
    expect(outcome.kind).toBe("retry_approval");
    expect(outcome.reason).toMatch(/waiting for a person in the ERP .* filed by this attempt/);
    expect(t.filed).toHaveLength(1);
    expect(t.filed[0]).toMatchObject({ operationId: "expense.reimburse", params: { id: "crm-exp-1" }, body: {} });
    expect(t.filed[0]!.rationale).toContain(proposalMarker(row()));
  });

  it("files a create with the CRM-minted id in the body, as dispatch sends it", () => {
    const r = row({ entity: "StockMovement", operation: "create", payload: { quantity: 2 }, target_record_id: "crm-sm-1" });
    const req = proposalRequestFor(r, parseOperation("create"), "stockMovement.create");
    expect(req.params).toEqual({});
    expect(req.body).toEqual({ quantity: 2, id: "crm-sm-1" });
  });

  it("does not file twice: a waiting proposal carrying the marker is the answer", async () => {
    const t = target({ listed: { pending: [proposal()], decided: [] } });
    expect((await outcomeOf(t)).kind).toBe("retry_approval");
    expect(t.filed).toHaveLength(0);
  });

  it("settles as delivered by a person when the proposal was approved", async () => {
    const t = target({ listed: { pending: [], decided: [proposal({ status: "approved", resultRecordId: "crm-exp-1" })] } });
    const outcome = await outcomeOf(t);
    expect(outcome).toMatchObject({ kind: "already_delivered", settledBy: "person_approved" });
    expect(t.filed).toHaveLength(0);
  });

  it.each([
    ["rejected", /was rejected in the ERP: not this month/],
    ["withdrawn", /was withdrawn/],
    ["expired", /nobody decided it before it expired/],
  ] as const)("dead-letters a %s proposal with the ERP's own reason", async (status, reason) => {
    const t = target({
      listed: {
        pending: [],
        decided: [proposal({ status, decisionNote: status === "rejected" ? "not this month" : null })],
      },
    });
    const outcome = await outcomeOf(t);
    expect(outcome.kind).toBe("dead");
    expect(outcome.reason).toMatch(reason);
  });

  it("dead-letters an approval the ERP then refused, naming its refusal", async () => {
    const t = target({
      listed: {
        pending: [],
        decided: [proposal({ status: "failed", resultStatus: 409, resultError: "invalid_transition" })],
      },
    });
    const outcome = await outcomeOf(t);
    expect(outcome).toMatchObject({ kind: "dead" });
    expect(outcome.reason).toMatch(/409 invalid_transition/);
  });

  /**
   * The ERP's segregation of duties (CrossEngin ADR-0421/0433): the person who created the
   * record approved its `approve`, and the ERP refused. Nothing about the write is wrong, so
   * the reason has to say what to do — a different person approves the request a retry files
   * (docs/ADR-0003) — or the reader goes looking for an error in the claim.
   */
  it("names a segregation-of-duties refusal as needing a second person", async () => {
    const t = target({
      operationId: "expense.approve",
      listed: {
        pending: [],
        decided: [
          proposal({
            operationId: "expense.approve",
            status: "failed",
            resultStatus: 422,
            resultError: "maker_cannot_approve",
          }),
        ],
      },
    });
    const outcome = await outcomeOf(t, row({ entity: "Expense", operation: "transition:approve" }));
    expect(outcome).toMatchObject({ kind: "dead" });
    expect(outcome.reason).toMatch(/422 maker_cannot_approve/);
    expect(outcome.reason).toMatch(/segregation of duties/);
    expect(outcome.reason).toMatch(/second person/);
  });

  it("adds nothing to a refusal it has no hint for", async () => {
    const t = target({
      listed: {
        pending: [],
        decided: [proposal({ status: "failed", resultStatus: 422, resultError: "some_new_code" })],
      },
    });
    const outcome = await outcomeOf(t);
    expect(outcome.reason).toMatch(/422 some_new_code$/);
  });

  it("files again after a REVIVE instead of re-reading the old episode's no", async () => {
    const old = proposal({ status: "rejected", decisionNote: "wrong amount" });
    const t = target({ listed: { pending: [], decided: [old] } });
    const outcome = await outcomeOf(t, row({ revive_count: 1 }));
    expect(outcome.kind).toBe("retry_approval");
    expect(t.filed).toHaveLength(1);
    expect(t.filed[0]!.rationale).toContain("r1]");
  });

  it("settles a create the ERP already holds as a read-back, before looking at proposals", async () => {
    const t = target({ operationId: "stockMovement.create", present: true });
    const outcome = await outcomeOf(t, row({ entity: "StockMovement", operation: "create" }));
    expect(outcome).toMatchObject({ kind: "already_delivered", settledBy: "read_back" });
    expect(t.filed).toHaveLength(0);
  });

  it("dead-letters when the agent's own roles may not even ask, naming the fix", async () => {
    const t = target({
      fileAnswer: new ErpError("validation_failed", 422, "proposal_not_permitted", "roles do not permit", null),
    });
    const outcome = await outcomeOf(t);
    expect(outcome.kind).toBe("dead");
    expect(outcome.reason).toMatch(/ERP administrator must give the agent a role/);
  });

  it("waits (transiently) when 50 requests are already queued", async () => {
    const t = target({ fileAnswer: new ErpError("rate_limited", 429, "proposal_queue_full", "full", null) });
    expect((await outcomeOf(t)).kind).toBe("retry_transient");
  });

  it("retries, never dead-letters, when the proposal routes could not be reached", async () => {
    const t = target({ listError: new ErpError("unavailable", 503, "service_unavailable", "down", null) });
    const outcome = await outcomeOf(t);
    expect(outcome.kind).toBe("retry_transient");
    expect(outcome.reason).toMatch(/could not reach the agent proposal routes/);
  });

  it("names the ERP's refusal, not a missing role, when no proposal can be filed", () => {
    const outcome = classify({ error: refusal("expense.reimburse"), isTransition: true });
    expect(outcome.kind).toBe("dead");
    expect(outcome.reason).toMatch(/will not let the CRM's agent do this alone/);
    const personOnly = classify({
      error: new ErpError("forbidden", 403, "agent_person_only", "not an entity route", null),
      isTransition: false,
    });
    expect(personOnly.reason).toMatch(/only a person may do this/);
  });
});

describe("findRowProposal", () => {
  const op = parseOperation("transition:reimburse");

  it("prefers the waiting proposal over a decided one under the same marker", () => {
    const waiting = proposal({ createdAt: "2026-12-12T00:00:00.000Z" });
    const decided = proposal({ status: "rejected", createdAt: "2026-12-13T00:00:00.000Z" });
    expect(findRowProposal({ pending: [waiting], decided: [decided] }, row(), op, "expense.reimburse")).toBe(waiting);
  });

  it("matches an identical WAITING request filed under an earlier marker, and never an earlier decision", () => {
    const earlierWaiting = proposal({ rationale: "[crm-outbox other r0]" });
    expect(findRowProposal({ pending: [earlierWaiting], decided: [] }, row(), op, "expense.reimburse")).toBe(earlierWaiting);
    const earlierDecided = proposal({ rationale: "[crm-outbox other r0]", status: "approved" });
    expect(findRowProposal({ pending: [], decided: [earlierDecided] }, row(), op, "expense.reimburse")).toBeNull();
  });

  it("ignores a proposal for another record or another operation", () => {
    const other = proposal({ params: { id: "crm-exp-2" } });
    const otherOp = proposal({ operationId: "expense.approve" });
    expect(findRowProposal({ pending: [other, otherOp], decided: [] }, row(), op, "expense.reimburse")).toBeNull();
  });
});

/**
 * docs/ADR-0016: a person moved the ERP record by hand between the CRM asking and the ERP running
 * the CRM's request. The relay reads the record back on a terminal answer and says which.
 */
describe("a record somebody moved in the ERP outside the CRM", () => {
  const moved = (state: string | null, answer: Partial<AgentProposal>): ErpWriteTarget & { filed: AgentProposalRequest[] } => {
    const t = target({ operationId: "expense.approve", listed: { pending: [], decided: [proposal({ operationId: "expense.approve", ...answer })] } });
    return { ...t, get: () => Promise.resolve(state === null ? null : { id: "crm-exp-1", state }) };
  };
  const approveRow = row({ operation: "transition:approve" });

  it("settles as a read-back when the record is already past the step (approved by hand)", async () => {
    const outcome = await outcomeOf(moved("approved", { status: "failed", resultStatus: 409, resultError: "invalid_transition" }), approveRow);
    expect(outcome).toMatchObject({ kind: "already_delivered", settledBy: "read_back" });
    expect(outcome.reason).toMatch(/already "approved"/);
  });

  it("settles a REJECTED request too when somebody did the step by hand anyway", async () => {
    const outcome = await outcomeOf(moved("reimbursed", { status: "rejected", decisionNote: "done it myself" }), approveRow);
    expect(outcome).toMatchObject({ kind: "already_delivered", settledBy: "read_back" });
  });

  it("dead-letters with the state and the marker when the record was rejected by hand", async () => {
    const outcome = await outcomeOf(moved("rejected", { status: "failed", resultStatus: 409, resultError: "invalid_transition" }), approveRow);
    expect(outcome).toMatchObject({ kind: "dead" });
    expect(outcome.reason).toMatch(/now "rejected"/);
    expect(outcome.reason).toContain("[erp-state:rejected]");
    // The generic invalid_transition hint is replaced by the specific sentence, not added to it.
    expect(outcome.reason).not.toMatch(/check the record in the ERP/);
  });

  it("keeps a person's plain no as it was when the record is where the step starts", async () => {
    const outcome = await outcomeOf(moved("submitted", { status: "rejected", decisionNote: "wrong amount" }), approveRow);
    expect(outcome).toMatchObject({ kind: "dead" });
    expect(outcome.reason).toMatch(/wrong amount$/);
  });

  it("falls back to the old hint when the record cannot be read", async () => {
    const outcome = await outcomeOf(moved(null, { status: "failed", resultStatus: 409, resultError: "invalid_transition" }), approveRow);
    expect(outcome).toMatchObject({ kind: "dead" });
    expect(outcome.reason).toMatch(/check the record in the ERP/);
  });
});
