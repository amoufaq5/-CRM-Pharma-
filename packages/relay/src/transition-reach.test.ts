import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ERP_LIFECYCLES, movedMarker, movedStateOf, transitionReach } from "./transition-reach.js";

describe("transitionReach (docs/ADR-0016)", () => {
  it("reads a record at the transition's target as reached", () => {
    expect(transitionReach("Expense", "submit", { state: "submitted" })).toEqual({ kind: "reached", state: "submitted" });
  });

  it("reads a record PAST the target on the ordinary path as reached", () => {
    expect(transitionReach("Expense", "submit", { state: "approved" })).toEqual({ kind: "reached", state: "approved" });
    expect(transitionReach("Expense", "approve", { state: "reimbursed" })).toEqual({ kind: "reached", state: "reimbursed" });
  });

  it("reads a rejected record as moved, never as reached", () => {
    expect(transitionReach("Expense", "approve", { state: "rejected" })).toEqual({ kind: "moved", state: "rejected" });
    expect(transitionReach("Expense", "submit", { state: "rejected" })).toEqual({ kind: "moved", state: "rejected" });
  });

  it("reads a record still where the transition starts as expected", () => {
    expect(transitionReach("Expense", "approve", { state: "submitted" })).toEqual({ kind: "expected", state: "submitted" });
  });

  it("reads a record BEHIND the transition's start as moved", () => {
    expect(transitionReach("Expense", "approve", { state: "draft" })).toEqual({ kind: "moved", state: "draft" });
  });

  it("knows nothing of another entity, an unknown transition, or a record with no state", () => {
    expect(transitionReach("Invoice", "send", { state: "sent" })).toEqual({ kind: "unknown" });
    expect(transitionReach("Expense", "fly", { state: "draft" })).toEqual({ kind: "unknown" });
    expect(transitionReach("Expense", "approve", { id: "x" })).toEqual({ kind: "unknown" });
    expect(transitionReach("Expense", "approve", { state: "" })).toEqual({ kind: "unknown" });
  });

  it("round-trips the marker, and refuses anything that is not a state name", () => {
    expect(movedStateOf(`refused ${movedMarker("rejected")}`)).toBe("rejected");
    expect(movedStateOf(null)).toBeNull();
    expect(movedStateOf("nothing here")).toBeNull();
    expect(movedStateOf("[erp-state:Rejected; DROP]")).toBeNull();
  });

  /**
   * The table is a copy of what the ERP says, so it is checked against what the ERP said: the
   * captured `/v1/meta/schema`. A renamed state or a new `from` would otherwise read as `moved`
   * and dead-letter a row whose step in fact landed.
   */
  it("matches the captured ERP schema's lifecycle for every entity it names", () => {
    const schema = JSON.parse(
      readFileSync(new URL("../../acl/schema/baseline.json", import.meta.url), "utf8"),
    ) as { entities: Array<{ name: string; stateField: string | null; transitions: Array<{ name: string; from: string[]; to: string }> }> };
    for (const [entity, lifecycle] of Object.entries(ERP_LIFECYCLES)) {
      const e = schema.entities.find((x) => x.name === entity);
      expect(e, entity).toBeDefined();
      expect(e!.stateField).toBe(lifecycle.stateField);
      const declared = Object.fromEntries(e!.transitions.map((t) => [t.name, { from: [...t.from].sort(), to: t.to }]));
      const ours = Object.fromEntries(
        Object.entries(lifecycle.transitions).map(([n, s]) => [n, { from: [...s.from].sort(), to: s.to }]),
      );
      expect(ours).toEqual(declared);
      // Every state on the path is a state some transition reaches or starts from.
      const states = new Set(e!.transitions.flatMap((t) => [...t.from, t.to]));
      for (const s of lifecycle.path) expect(states.has(s), `${entity}.${s}`).toBe(true);
    }
  });
});
