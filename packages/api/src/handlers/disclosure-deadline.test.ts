import { describe, expect, it } from "vitest";
import type { PoolClient } from "pg";

import {
  CODE_DEADLINE,
  countryDeadlineFor,
  daysUntil,
  DISCLOSURE_WARNING_DAYS,
  disclosureDeadline,
  disclosureDedupKey,
  isRealDeadline,
  remindDisclosureDeadline,
  summariseDisclosureDeadline,
  type CountryDeadline,
  type DisclosureYearResult,
} from "./disclosure-deadline.js";

/** The deadline arithmetic (docs/ADR-0024, docs/ADR-0027); the reminders themselves are in disclosure.contract.test.ts. */

const FR: CountryDeadline = { country: "FR", month: 3, day: 31, template: "efpia", updatedAt: "2026-01-10T08:00:00.000Z" };

describe("the disclosure deadline", () => {
  it("is 30 June of the year after the reporting year (EFPIA Code, Section 2.02), unless the company set a country's own", () => {
    expect(CODE_DEADLINE).toEqual({ month: 6, day: 30 });
    expect(disclosureDeadline(2026)).toBe("2027-06-30");
    expect(countryDeadlineFor(2026, "AE", [FR])).toBe("2027-06-30");
    expect(countryDeadlineFor(2026, "FR", [FR])).toBe("2027-03-31");
  });

  it("is a date every year has: never 29 February, the 31st only in a long month", () => {
    expect(isRealDeadline(2, 28)).toBe(true);
    expect(isRealDeadline(2, 29)).toBe(false);
    expect(isRealDeadline(4, 30)).toBe(true);
    expect(isRealDeadline(4, 31)).toBe(false);
    expect(isRealDeadline(12, 31)).toBe(true);
    expect(isRealDeadline(13, 1)).toBe(false);
    expect(isRealDeadline(1, 0)).toBe(false);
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

  it("keeps ADR-0024's notice key for the code's date, so an upgraded deployment is not told twice", () => {
    expect(disclosureDedupKey(2026, { deadline: "2027-06-30", nationalFor: [] }, "approaching")).toBe("disclosure_deadline:2026:approaching");
    expect(disclosureDedupKey(2026, { deadline: "2027-03-31", nationalFor: ["FR"] }, "passed")).toBe("disclosure_deadline:2026:2027-03-31:passed");
  });

  it("reads only the settings and which years hold transfers before every warning window", async () => {
    // A client that answers the two cheap reads and throws on any other: proving the pass is
    // nearly free on most nights of the year, whatever years it watches.
    const asked: string[] = [];
    const tx = {
      query: (text: string) => {
        if (text.includes("tov_country_deadline")) {
          asked.push("settings");
          return Promise.resolve({ rows: [] });
        }
        if (text.includes("marketing_request") && text.includes("expense_claim")) {
          asked.push("years");
          return Promise.resolve({ rows: [{ y: 2026 }] });
        }
        throw new Error(`no query expected: ${text.slice(0, 60)}`);
      },
    } as unknown as PoolClient;
    const r = await remindDisclosureDeadline(tx, "t", "2027-04-30");
    expect(asked).toEqual(["settings", "years"]);
    expect(r.notified).toBe(0);
    expect(r.years.map((y) => [y.year, y.stage])).toEqual([
      [2026, "not_yet"],
      [2027, "not_yet"],
    ]);
    expect(r.years[0]).toMatchObject({ deadline: "2027-06-30", daysLeft: 61 });
    expect(summariseDisclosureDeadline(r)).toBe("disclosure2026=not_yet due=2027-06-30");
  });

  it("refuses a value that is not a date", async () => {
    const tx = { query: () => Promise.resolve({ rows: [] }) } as unknown as PoolClient;
    await expect(remindDisclosureDeadline(tx, "t", "2027-6-1")).rejects.toThrow(/not a date/);
  });

  it("summarises the previous year always, and an older or later year only when it needs attention", () => {
    const year = (y: number, stage: DisclosureYearResult["stage"], extra: Partial<DisclosureYearResult> = {}): DisclosureYearResult => ({
      year: y,
      deadline: `${String(y + 1)}-06-30`,
      daysLeft: 0,
      stage,
      countries: [],
      finalCountries: [],
      outstanding: [],
      unplaced: 0,
      groups: [],
      notified: 0,
      ...extra,
    });
    expect(
      summariseDisclosureDeadline({
        on: "2027-07-03",
        years: [
          year(2024, "finished"),
          year(2025, "passed", { outstanding: ["SA"], notified: 2 }),
          year(2026, "passed", { daysLeft: -3, countries: ["AE", "SA"], finalCountries: ["AE"], outstanding: ["SA"], unplaced: 2, notified: 3 }),
          year(2027, "not_yet"),
        ],
        notified: 5,
        remembered: 0,
      }),
    ).toBe(
      "disclosure2025=passed due=2026-06-30 outstanding=SA unplaced=0 disclosureNotices=2 disclosure2026=passed due=2027-06-30 outstanding=SA unplaced=2 disclosureNotices=3",
    );
    // Years answered from their settled marker are counted, when there are any (docs/ADR-0029).
    expect(
      summariseDisclosureDeadline({ on: "2027-07-03", years: [year(2026, "finished", { remembered: true })], notified: 0, remembered: 3 }),
    ).toBe("disclosure2026=finished due=2027-06-30 outstanding=none unplaced=0 disclosureNotices=0 disclosureRemembered=3");
  });
});
