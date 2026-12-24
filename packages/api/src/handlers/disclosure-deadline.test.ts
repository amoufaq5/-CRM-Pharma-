import { describe, expect, it } from "vitest";
import type { PoolClient } from "pg";

import {
  daysUntil,
  DISCLOSURE_WARNING_DAYS,
  disclosureDeadline,
  remindDisclosureDeadline,
  summariseDisclosureDeadline,
} from "./disclosure-deadline.js";

/** The deadline arithmetic (docs/ADR-0024); the reminders themselves are in disclosure.contract.test.ts. */

describe("the disclosure deadline", () => {
  it("is 30 June of the year after the reporting year (EFPIA Code, Section 2.02)", () => {
    expect(disclosureDeadline(2026)).toBe("2027-06-30");
  });

  it("counts whole days, negative once passed, across a leap day", () => {
    expect(daysUntil("2027-06-30", "2027-06-30")).toBe(0);
    expect(daysUntil("2027-05-01", "2027-06-30")).toBe(60);
    expect(daysUntil("2027-07-01", "2027-06-30")).toBe(-1);
    expect(daysUntil("2028-02-28", "2028-03-01")).toBe(2);
  });

  it("warns from sixty days before", () => {
    expect(DISCLOSURE_WARNING_DAYS).toBe(60);
    expect(daysUntil("2027-04-30", disclosureDeadline(2026))).toBe(61);
  });

  it("reads nothing before the warning window", async () => {
    // A client that throws on any query: proving the pass is free on most nights of the year.
    const tx = {
      query: () => {
        throw new Error("no query expected");
      },
    } as unknown as PoolClient;
    const r = await remindDisclosureDeadline(tx, "t", "2027-04-30");
    expect(r).toMatchObject({ year: 2026, deadline: "2027-06-30", daysLeft: 61, stage: "not_yet", notified: 0 });
    expect(summariseDisclosureDeadline(r)).toBe("disclosure2026=not_yet due=2027-06-30");
  });

  it("refuses a value that is not a date", async () => {
    const tx = { query: () => Promise.resolve({ rows: [] }) } as unknown as PoolClient;
    await expect(remindDisclosureDeadline(tx, "t", "2027-6-1")).rejects.toThrow(/not a date/);
  });

  it("summarises an active pass for the scheduler's log line", () => {
    expect(
      summariseDisclosureDeadline({
        year: 2026,
        deadline: "2027-06-30",
        daysLeft: -3,
        stage: "passed",
        countries: ["AE", "SA"],
        finalCountries: ["AE"],
        outstanding: ["SA"],
        unplaced: 2,
        notified: 3,
      }),
    ).toBe("disclosure2026=passed due=2027-06-30 outstanding=SA unplaced=2 disclosureNotices=3");
  });
});
