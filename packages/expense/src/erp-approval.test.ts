import { describe, expect, it } from "vitest";

import {
  ERP_APPROVAL_STEPS,
  decideErpApproval,
  requiresSecondPerson,
  summariseErpApprovalPass,
  type ApprovalStepRow,
} from "./erp-approval.js";

/**
 * The progression's decision, without a database: which step to ask for next, from the claim's
 * ERP write rows alone (docs/ADR-0003). `erp-approval.contract.test.ts` runs the same thing
 * against Postgres and the relay's own row transitions.
 */
const row = (
  operation: string,
  state: string,
  extra: Partial<ApprovalStepRow> = {},
): ApprovalStepRow => ({
  id: `row-${operation}`,
  operation,
  state,
  dead_reason: null,
  revive_count: 0,
  payload_state: operation === "create" ? "draft" : null,
  ...extra,
});

describe("decideErpApproval", () => {
  it("walks the ERP lifecycle in its own order: create, submit, approve", () => {
    expect(ERP_APPROVAL_STEPS).toEqual(["create", "transition:submit", "transition:approve"]);
  });

  it("waits while the create is still in front of a person", () => {
    expect(decideErpApproval([row("create", "pending")])).toEqual({
      kind: "waiting",
      step: "create",
      rowState: "pending",
    });
  });

  it("asks for submit only once the create has executed", () => {
    expect(decideErpApproval([row("create", "delivered")])).toEqual({
      kind: "enqueue",
      step: "transition:submit",
    });
  });

  it("does not ask for approve while submit is still waiting — one step at a time", () => {
    const decision = decideErpApproval([row("create", "delivered"), row("transition:submit", "in_flight")]);
    expect(decision).toEqual({ kind: "waiting", step: "transition:submit", rowState: "in_flight" });
  });

  it("asks for approve once submit has executed", () => {
    expect(
      decideErpApproval([row("create", "delivered"), row("transition:submit", "delivered")]),
    ).toEqual({ kind: "enqueue", step: "transition:approve" });
  });

  it("reads the record as approved once approve has executed", () => {
    expect(
      decideErpApproval([
        row("create", "delivered"),
        row("transition:submit", "delivered"),
        row("transition:approve", "delivered"),
      ]),
    ).toEqual({ kind: "approved", legacy: false });
  });

  it("ignores row order: the step, not the position, decides", () => {
    expect(
      decideErpApproval([
        row("transition:approve", "pending"),
        row("transition:submit", "delivered"),
        row("create", "delivered"),
      ]),
    ).toEqual({ kind: "waiting", step: "transition:approve", rowState: "pending" });
  });

  it("stops at a refused step and names its reason", () => {
    const decision = decideErpApproval([
      row("create", "delivered"),
      row("transition:submit", "dead", {
        id: "dead-1",
        dead_reason: "agent proposal p1 was rejected in the ERP: wrong cost centre",
        revive_count: 2,
      }),
    ]);
    expect(decision).toEqual({
      kind: "refused",
      step: "transition:submit",
      outboxId: "dead-1",
      reason: "agent proposal p1 was rejected in the ERP: wrong cost centre",
      reviveCount: 2,
      secondPersonRequired: false,
      movedInErpTo: null,
    });
  });

  it("reads the state the relay found the record moved to (docs/ADR-0016)", () => {
    const decision = decideErpApproval([
      row("create", "delivered"),
      row("transition:submit", "delivered"),
      row("transition:approve", "dead", {
        id: "dead-2",
        dead_reason: 'refused: 409 invalid_transition — the ERP record is now "rejected" [erp-state:rejected]',
      }),
    ]);
    expect(decision).toMatchObject({ kind: "refused", movedInErpTo: "rejected", secondPersonRequired: false });
  });

  it("names the ERP's segregation of duties as needing a second person", () => {
    const decision = decideErpApproval([
      row("create", "delivered"),
      row("transition:submit", "delivered"),
      row("transition:approve", "dead", {
        dead_reason:
          "agent proposal p3 was approved by a person and then refused in the ERP: 422 maker_cannot_approve — …",
      }),
    ]);
    expect(decision.kind).toBe("refused");
    expect(decision.kind === "refused" && decision.secondPersonRequired).toBe(true);
  });

  it("treats a delivered create in `approved` as the approval — a claim posted before 0078", () => {
    // Against an ERP that still accepted it, the CRM created the Expense already approved.
    // Filing submit for it would put a request in front of a person the ERP can only refuse.
    expect(decideErpApproval([row("create", "delivered", { payload_state: "approved" })])).toEqual({
      kind: "approved",
      legacy: true,
    });
  });

  it("does not treat an UNDELIVERED approved create as approved", () => {
    expect(
      decideErpApproval([row("create", "dead", { payload_state: "approved", dead_reason: "lifecycle_state_not_initial" })]).kind,
    ).toBe("refused");
  });

  it("refuses to guess about a posted claim with no create row", () => {
    expect(decideErpApproval([])).toEqual({ kind: "no_create" });
  });
});

describe("requiresSecondPerson", () => {
  it("is the ERP's maker_cannot_approve and nothing else", () => {
    expect(requiresSecondPerson("422 maker_cannot_approve")).toBe(true);
    expect(requiresSecondPerson("422 invalid_transition")).toBe(false);
    expect(requiresSecondPerson(null)).toBe(false);
  });
});

describe("summariseErpApprovalPass", () => {
  it("names the claims that are refused, and whether a second person is needed", () => {
    const line = summariseErpApprovalPass({
      considered: 3,
      approved: 1,
      requested: 0,
      waiting: 1,
      refused: 1,
      failed: 0,
      notified: 2,
      moreRemaining: false,
      outcomes: [
        { claimId: "c1", status: "approved", legacy: false },
        { claimId: "c2", status: "waiting", step: "transition:submit" },
        {
          claimId: "c3",
          status: "refused",
          step: "transition:approve",
          outboxId: "o3",
          secondPersonRequired: true,
          movedInErpTo: null,
          notified: 2,
        },
      ],
    });
    expect(line).toBe(
      "erp_approval considered=3 approved=1 requested=0 waiting=1 refused=1 failed=0 notified=2 " +
        "| c3:refused(transition:approve,second_person)",
    );
  });
});
