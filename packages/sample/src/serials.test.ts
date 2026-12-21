import { describe, expect, it } from "vitest";

import { caseOnlyCollisions, caseOnlyMatch, describeUnknownSerials, normaliseSerial, serialSpaceProblem } from "./serials.js";

describe("reading a typed serial (docs/ADR-0016)", () => {
  it("removes what a paste adds at the ends and keeps the case", () => {
    expect(normaliseSerial("  a-1001\\n".replace("\\n", "\n"))).toBe("a-1001");
    expect(normaliseSerial("\u200BA-1001\u00A0")).toBe("A-1001");
    expect(normaliseSerial("Ab-1")).toBe("Ab-1");
  });

  it("finds whitespace inside a serial rather than joining it", () => {
    expect(serialSpaceProblem(["A-1", "A 2"])).toBe("A 2");
    expect(serialSpaceProblem(["A-1"])).toBeNull();
  });

  it("names a case-only difference without treating it as the same serial", () => {
    expect(caseOnlyCollisions(["A-1", "B-2", "a-1", "A-1"])).toEqual([["A-1", "a-1"]]);
    expect(caseOnlyMatch("a-1", ["A-1", "B-2"])).toBe("A-1");
    expect(caseOnlyMatch("A-1", ["A-1"])).toBeNull();
    expect(describeUnknownSerials(["a-1", "Z-9"], ["A-1"])).toBe(
      "a-1 (the lot has A-1, which differs only in case; serials are case-sensitive), Z-9",
    );
  });
});
