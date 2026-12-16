import { describe, expect, it } from "vitest";

import {
  DEFAULT_ERP_ACCOUNTS,
  STANDARD_EXPENSE_CATEGORIES,
  mappingSuggestions,
  suggestedAccount,
} from "./defaults.js";

describe("the default category → ERP account proposal (docs/ADR-0004)", () => {
  it("carries exactly the owner's five accounts", () => {
    expect(Object.values(DEFAULT_ERP_ACCOUNTS).map((a) => a.code)).toEqual(["6210", "6220", "6230", "6240", "6250"]);
  });

  it("maps every standard category to one of them, and lists each category once", () => {
    const codes = new Set(Object.values(DEFAULT_ERP_ACCOUNTS).map((a) => a.code));
    const names = STANDARD_EXPENSE_CATEGORIES.map((c) => c.category);
    expect(new Set(names).size).toBe(names.length);
    for (const c of STANDARD_EXPENSE_CATEGORIES) expect(codes.has(c.account.code), c.category).toBe(true);
  });

  it("proposes the closest account, and 6250 for a category it does not know", () => {
    expect(suggestedAccount("accommodation").code).toBe("6210");
    expect(suggestedAccount("hcp_meal").code).toBe("6220");
    expect(suggestedAccount("congress").code).toBe("6230");
    expect(suggestedAccount("promotional_material").code).toBe("6240");
    expect(suggestedAccount("telephone").code).toBe("6250");
  });

  it("proposes nothing for a category that already has a row, active or not", () => {
    const out = mappingSuggestions(
      STANDARD_EXPENSE_CATEGORIES.map((c) => c.category),
      ["travel"],
    );
    expect(out).toEqual([]);
  });

  it("puts categories reps have claimed in first, once each, then the remaining standard ones", () => {
    const out = mappingSuggestions(["travel"], ["telephone", "congress", "telephone", "travel"]);
    expect(out.slice(0, 2)).toEqual([
      { crm_category: "telephone", erp_ledger_account_code: "6250", erp_account_name: DEFAULT_ERP_ACCOUNTS.other.name, because: "claimed" },
      { crm_category: "congress", erp_ledger_account_code: "6230", erp_account_name: DEFAULT_ERP_ACCOUNTS.events.name, because: "claimed" },
    ]);
    const rest = out.slice(2);
    expect(rest.every((s) => s.because === "standard")).toBe(true);
    expect(rest.map((s) => s.crm_category)).not.toContain("travel");
    expect(rest.map((s) => s.crm_category)).not.toContain("congress");
    expect(rest).toHaveLength(STANDARD_EXPENSE_CATEGORIES.length - 2);
  });
});
