import { describe, expect, it } from "vitest";

import {
  buildDisclosure,
  CSV_HEADER,
  disclosureCountries,
  disclosureCsv,
  disclosureXlsx,
  formulaSafe,
  parseCsv,
  sha256Hex,
  type DisclosureInput,
  type SourceLine,
} from "./disclosure.js";
import { readSheetCells } from "./xlsx-testing.js";

/**
 * The disclosure's rules, without a database (docs/ADR-0021). Every figure is worked by hand in
 * the comment beside it.
 */

const base = (over: Partial<DisclosureInput> = {}): DisclosureInput => ({
  year: 2026,
  country: "AE",
  currency: "AED",
  rd: { amount: "0.00", source: "R&D ledger 2026" },
  lines: [],
  details: new Map(),
  contactNames: new Map(),
  accounts: new Map([["acct_1", { name: "City Hospital", legalName: "City Hospital LLC", country: "AE" }]]),
  consent: new Map(),
  excludedSamples: { lines: 3, quantity: "12" },
  ...over,
});

const mkt = (id: string, over: Partial<SourceLine> = {}): SourceLine => ({
  source: "marketing",
  id,
  on: "2026-03-01",
  erpContactId: "ct_1",
  erpAccountId: "acct_1",
  hcpName: "Dr Hana Saleh",
  amount: "100.00",
  currency: "AED",
  converted: "100.00",
  tovCategory: "event_registration",
  paidTo: "third_party",
  hcpCountry: "AE",
  classification: null,
  ...over,
});

const exp = (id: string, over: Partial<SourceLine> = {}): SourceLine => ({
  source: "expense",
  id,
  on: "2026-04-01",
  erpContactId: "ct_1",
  erpAccountId: "acct_1",
  hcpName: "Dr Hana Saleh",
  amount: "50.00",
  currency: "AED",
  converted: "50.00",
  crmCategory: "travel",
  expenseTreatment: "event_travel_accommodation",
  classification: null,
  ...over,
});

const details = new Map([
  ["hcp:ct_1", { fullName: null, city: "Dubai", country: null, address: "1 Clinic Road", uniqueIdentifier: "DHA-1" }],
  ["hcp:ct_2", { fullName: null, city: "Dubai", country: null, address: "2 Clinic Road", uniqueIdentifier: null }],
  ["hco:acct_1", { fullName: null, city: "Dubai", country: null, address: "Hospital Street", uniqueIdentifier: null }],
]);

describe("buildDisclosure", () => {
  it("names a consenting doctor and sums the year's transfers per category", () => {
    const r = buildDisclosure(
      base({
        details,
        consent: new Map([["ct_1", "granted"]]),
        contactNames: new Map([["ct_1", { name: "Hana Saleh" }]]),
        lines: [mkt("m1"), mkt("m2", { tovCategory: "fee_for_service", amount: "300.00", converted: "300.00", paidTo: "hcp" }), exp("e1")],
      }),
    );
    expect(r.issues).toEqual([]);
    expect(r.individual.hcp).toHaveLength(1);
    const row = r.individual.hcp[0]!;
    expect(row.fullName).toBe("Hana Saleh");
    // Registration 100, travel 50 (the expense), fee 300; the HCO-only columns are not applicable.
    expect(row.amounts).toEqual({
      donation_grant: null,
      event_sponsorship: null,
      event_registration: "100.00",
      event_travel_accommodation: "50.00",
      fee_for_service: "300.00",
      fee_for_service_expenses: "0.00",
    });
    expect(row.total).toBe("450.00");
    expect(r.aggregate.hcp.totalRecipients).toBe(0);
  });

  it("puts a doctor without a granted consent in the aggregate, with recipient counts and shares", () => {
    const r = buildDisclosure(
      base({
        details,
        consent: new Map([["ct_1", "granted"], ["ct_2", "withdrawn"]]),
        lines: [
          mkt("m1"),
          mkt("m2", { erpContactId: "ct_2", hcpName: "Dr Omar", amount: "80.00", converted: "80.00" }),
          mkt("m3", { erpContactId: "ct_3", hcpName: "Dr Laila", amount: "20.00", converted: "20.00" }),
        ],
      }),
    );
    expect(r.individual.hcp.map((x) => x.erpId)).toEqual(["ct_1"]);
    // ct_2 (withdrawn) and ct_3 (no record) are aggregate: 80 + 20 = 100 registration, 2 of 3
    // registration recipients = 66.67%.
    expect(r.aggregate.hcp.amounts.event_registration).toBe("100.00");
    expect(r.aggregate.hcp.recipients.event_registration).toBe(2);
    expect(r.aggregate.hcp.percent.event_registration).toBe("66.67");
    expect(r.aggregate.hcp.totalPercent).toBe("66.67");
    expect(r.aggregate.hcp.amounts.donation_grant).toBeNull();
    // An aggregate doctor needs no city or address, so no issue for ct_3's missing details.
    expect(r.issues).toEqual([]);
  });

  it("discloses grants and sponsorship against the organisation, always by name", () => {
    const r = buildDisclosure(
      base({
        details,
        lines: [
          mkt("m1", { tovCategory: "donation_grant", paidTo: "hco", amount: "1000.00", converted: "1000.00" }),
          mkt("m2", { tovCategory: "event_sponsorship", paidTo: "third_party", amount: "500.00", converted: "500.00" }),
          mkt("m3", { tovCategory: "fee_for_service", paidTo: "hco", amount: "200.00", converted: "200.00" }),
        ],
      }),
    );
    expect(r.individual.hcp).toEqual([]);
    expect(r.individual.hco).toHaveLength(1);
    expect(r.individual.hco[0]!.fullName).toBe("City Hospital LLC");
    expect(r.individual.hco[0]!.amounts.donation_grant).toBe("1000.00");
    expect(r.individual.hco[0]!.amounts.event_sponsorship).toBe("500.00");
    expect(r.individual.hco[0]!.amounts.fee_for_service).toBe("200.00");
    expect(r.individual.hco[0]!.total).toBe("1700.00");
  });

  it("discloses a registration paid to the hospital against the doctor (Section 3.03)", () => {
    const r = buildDisclosure(base({ details, consent: new Map([["ct_1", "granted"]]), lines: [mkt("m1", { paidTo: "hco" })] }));
    expect(r.individual.hco).toEqual([]);
    expect(r.individual.hcp[0]!.amounts.event_registration).toBe("100.00");
  });

  it("names every line it cannot place, and each blocks the export", () => {
    const r = buildDisclosure(
      base({
        rd: null,
        lines: [
          mkt("m1", { tovCategory: "other" }),
          mkt("m2", { tovCategory: "donation_grant", paidTo: "hcp" }),
          exp("e1", { expenseTreatment: null, crmCategory: "gifts" }),
          mkt("m3", { converted: null, currency: "EUR" }),
          mkt("m4", { hcpCountry: null, erpAccountId: "acct_unknown" }),
        ],
      }),
    );
    expect(r.issues.map((i) => i.code).sort()).toEqual(
      ["category_other", "expense_category_unmapped", "hco_category_paid_to_hcp", "no_country", "no_rate", "rd_not_stated"].sort(),
    );
    expect(r.issues.find((i) => i.code === "no_rate")!.detail).toContain("EUR→AED");
  });

  it("asks for a named recipient's city and address", () => {
    const r = buildDisclosure(base({ consent: new Map([["ct_1", "granted"]]), lines: [mkt("m1")] }));
    expect(r.issues.map((i) => i.code)).toEqual(["recipient_details_missing"]);
  });

  it("follows a compliance classification over the record", () => {
    const r = buildDisclosure(
      base({
        details,
        consent: new Map([["ct_1", "granted"]]),
        lines: [
          mkt("m1", { tovCategory: "other", classification: { treatment: "fee_for_service_expenses", recipient: "hcp" } }),
          exp("e1", { expenseTreatment: null, classification: { treatment: "excluded", recipient: null } }),
        ],
      }),
    );
    expect(r.issues).toEqual([]);
    expect(r.individual.hcp[0]!.amounts.fee_for_service_expenses).toBe("100.00");
    expect(r.exclusions.classifiedExcluded).toEqual({ lines: 1, amount: "50.00" });
    expect(r.classifiedLines).toBe(2);
  });

  it("leaves meals out and counts them in the note", () => {
    const r = buildDisclosure(base({ details, lines: [exp("e1", { expenseTreatment: "excluded_meal", amount: "75.00", converted: "75.00" })] }));
    expect(r.linesIncluded).toBe(0);
    expect(r.exclusions.meals).toEqual({ lines: 1, amount: "75.00" });
    expect(r.methodology.join(" ")).toContain("meals and drinks (1 expense claim(s), 75.00 AED)");
    expect(r.methodology.join(" ")).toContain("medical samples (3 hand-over(s), 12 unit(s))");
  });

  it("counts another country's transfers without disclosing them", () => {
    const r = buildDisclosure(base({ details, lines: [mkt("m1", { hcpCountry: "SA" }), mkt("m2")] }));
    expect(r.linesIncluded).toBe(1);
    expect(r.linesOtherCountries).toBe(1);
  });

  it("keeps every transfer converted through other currencies with its rates, and says so in the note (docs/ADR-0026)", () => {
    const legs = [
      { from: "OMR", to: "EUR", rate: "2.4000000000", inverse: false, source: "company" as const, rateOn: "2026-02-01" },
      { from: "EUR", to: "USD", rate: "1.0800000000", inverse: false, source: "erp" as const, rateOn: "2026-02-01" },
      { from: "USD", to: "AED", rate: "3.6725000000", inverse: false, source: "company" as const, rateOn: "2026-02-01" },
    ];
    const triangulated = { rate: "9.5191200000", rateOn: "2026-02-01", via: "EUR,USD", legs };
    const plain = buildDisclosure(base({ details, lines: [mkt("m1")] }));
    expect(plain.conversions).toEqual([]);
    expect(plain.methodology.join(" ")).not.toContain("converted through");

    const r = buildDisclosure(
      base({
        details,
        lines: [
          // 10 OMR at 9.51912 = 95.19 AED, disclosed.
          mkt("m1", { amount: "10.00", currency: "OMR", converted: "95.19", triangulated }),
          // A meal converted the same way: excluded, and still kept.
          exp("e1", { expenseTreatment: "excluded_meal", amount: "5.00", currency: "OMR", converted: "47.60", triangulated }),
          // Another country's transfer is that country's disclosure's, not this one's.
          mkt("m2", { hcpCountry: "SA", amount: "1.00", currency: "OMR", converted: "9.52", triangulated }),
          // A direct conversion carries no basis to keep.
          mkt("m3", { amount: "10.00", currency: "USD", converted: "36.73" }),
        ],
      }),
    );
    expect(r.conversions).toEqual([
      { source: "marketing", id: "m1", on: "2026-03-01", use: "disclosed", amount: "10.00", currency: "OMR", converted: "95.19", rate: "9.5191200000", rateOn: "2026-02-01", via: "EUR,USD", legs },
      { source: "expense", id: "e1", on: "2026-04-01", use: "excluded", amount: "5.00", currency: "OMR", converted: "47.60", rate: "9.5191200000", rateOn: "2026-02-01", via: "EUR,USD", legs },
    ]);
    const note = r.methodology.join(" ");
    expect(note).toContain("converted through one or two other currencies");
    expect(note).toContain("1 disclosed transfer(s) and 1 excluded transfer(s)");
    expect(note).toContain("OMR via EUR and USD");
    // The note is part of the file, so the file says it too.
    expect(disclosureCsv(r)).toContain("OMR via EUR and USD");
  });
});

describe("disclosureCsv", () => {
  const r = buildDisclosure(
    base({
      details: new Map([["hcp:ct_1", { fullName: "=HYPERLINK(1)", city: "Dubai, Marina", country: null, address: 'A "quoted" road', uniqueIdentifier: null }]]),
      consent: new Map([["ct_1", "granted"]]),
      lines: [mkt("m1")],
    }),
  );
  const csv = disclosureCsv(r);
  const rows = csv.split("\r\n");

  it("is CRLF with the template's header", () => {
    expect(rows[0]).toBe(CSV_HEADER.join(","));
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(csv).not.toMatch(/[^\r]\n/);
  });

  it("quotes, escapes and defuses formulas", () => {
    expect(rows[1]).toContain(`'=HYPERLINK(1)`);
    expect(rows[1]).toContain(`"Dubai, Marina"`);
    expect(rows[1]).toContain(`"A ""quoted"" road"`);
    expect(rows[1]).toContain(",N/A,N/A,100.00,0.00,0.00,0.00,100.00,AED,ct_1,");
  });

  it("carries the aggregate rows, R&D and the note", () => {
    expect(rows.filter((x) => x.startsWith("aggregate,HCP,"))).toHaveLength(3);
    expect(rows.filter((x) => x.startsWith("aggregate,HCO,"))).toHaveLength(3);
    expect(rows.find((x) => x.startsWith("aggregate,R&D,amount"))).toContain("0.00,AED,,R&D ledger 2026");
    expect(rows.filter((x) => x.startsWith("note,")).length).toBe(r.methodology.length);
  });

  it("is deterministic, so a recomputation at approval has the same digest", () => {
    expect(sha256Hex(disclosureCsv(r))).toBe(sha256Hex(csv));
  });
});

describe("disclosureXlsx (docs/ADR-0024)", () => {
  const r = buildDisclosure(
    base({
      details: new Map([["hcp:ct_1", { fullName: "=HYPERLINK(1)", city: "Dubai, Marina", country: null, address: 'A "quoted" road', uniqueIdentifier: null }]]),
      consent: new Map([["ct_1", "granted"]]),
      lines: [mkt("m1"), mkt("m2", { erpContactId: "ct_2", hcpName: "Dr Omar Haddad", amount: "250.00", converted: "250.00" })],
    }),
  );
  const csv = disclosureCsv(r);
  const parsed = parseCsv(csv);
  const cells = readSheetCells(disclosureXlsx(csv, null));
  const at = (col: number, row: number): string | undefined => cells.get(`${String.fromCharCode(65 + col)}${String(row)}`)?.value;

  it("reads the CSV back exactly, field for field", () => {
    expect(parsed[0]).toEqual([...CSV_HEADER]);
    expect(parsed.every((row) => row.length === CSV_HEADER.length)).toBe(true);
    expect(parsed.map((row) => row.join("\u0000"))).toHaveLength(csv.split("\r\n").length - 1);
    expect(() => parseCsv('a,"b')).toThrow(/inside a quoted cell/);
  });

  it("has one bold header row and one row per CSV row, with every cell saying what the CSV says", () => {
    for (let c = 0; c < CSV_HEADER.length; c += 1) {
      expect(cells.get(`${String.fromCharCode(65 + c)}1`)).toMatchObject({ type: "s", value: CSV_HEADER[c], style: 1 });
    }
    parsed.slice(1).forEach((row, i) => {
      row.forEach((v, c) => {
        // An empty CSV field is an absent cell; every other one carries the CSV's text exactly.
        expect(at(c, i + 2)).toBe(v === "" ? undefined : v);
      });
    });
  });

  it("escapes a formula exactly as the CSV does, and keeps it text", () => {
    const named = [...cells.values()].find((c) => c.value.startsWith("'=HYPERLINK"));
    expect(named).toMatchObject({ type: "s", value: "'=HYPERLINK(1)" });
    expect(formulaSafe("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(formulaSafe("@cmd")).toBe("'@cmd");
    expect(formulaSafe("plain")).toBe("plain");
    // Idempotent on a cell the CSV already escaped, so the two files cannot diverge.
    expect(formulaSafe(formulaSafe("+1"))).toBe("'+1");
  });

  it("types amounts as two-decimal numbers, recipient counts as integers and shares as decimals", () => {
    const rowOf = (pred: (row: string[]) => boolean): number => parsed.findIndex(pred) + 1;
    const named = rowOf((row) => row[0] === "individual" && row[1] === "HCP");
    // The six categories and the total are numbers where the CSV has a figure, text where it says N/A.
    expect(cells.get(`I${String(named)}`)).toMatchObject({ type: "s", value: "N/A" });
    expect(cells.get(`K${String(named)}`)).toMatchObject({ type: "n", value: "100.00", style: 2 });
    expect(cells.get(`O${String(named)}`)).toMatchObject({ type: "n", value: "100.00", style: 2 });
    const count = rowOf((row) => row[0] === "aggregate" && row[1] === "HCP" && row[2] === "number_of_recipients");
    expect(cells.get(`O${String(count)}`)).toMatchObject({ type: "n", value: "1", style: 3 });
    const share = rowOf((row) => row[0] === "aggregate" && row[1] === "HCP" && row[2] === "percentage_of_recipients");
    expect(cells.get(`O${String(share)}`)).toMatchObject({ type: "n", value: "50.00", style: 2 });
    // The currency and the note stay text.
    expect(cells.get(`P${String(named)}`)).toMatchObject({ type: "s", value: "AED" });
  });

  it("puts a draft's warning above the header", () => {
    const d = readSheetCells(disclosureXlsx(csv, "DRAFT - not approved; do not publish"));
    expect(d.get("A1")).toMatchObject({ value: "DRAFT - not approved; do not publish", style: 1 });
    expect(d.get("A2")).toMatchObject({ value: "section", style: 1 });
  });

  it("is deterministic, and refuses a CSV that is not a disclosure", () => {
    expect(disclosureXlsx(csv, null).equals(disclosureXlsx(csv, null))).toBe(true);
    expect(() => disclosureXlsx("a,b\r\n1,2\r\n", null)).toThrow(/disclosure header/);
  });
});

describe("disclosureCountries (docs/ADR-0024)", () => {
  it("lists every country a disclosable line belongs to, and counts what cannot be placed", () => {
    const r = disclosureCountries(
      base({
        lines: [
          mkt("m1"),
          mkt("m2", { hcpCountry: "SA" }),
          // A grant to the hospital: placed by the account's country.
          mkt("m3", { tovCategory: "donation_grant", paidTo: "hco", hcpCountry: null }),
          // Filed as "other": compliance has not classified it yet.
          mkt("m4", { tovCategory: "other" }),
          // A meal is excluded, not disclosed and not unplaced.
          exp("e1", { expenseTreatment: "excluded_meal" }),
        ],
      }),
    );
    expect(r).toEqual({ countries: ["AE", "SA"], unplaced: 1 });
  });

  it("is empty for a year with nothing to disclose", () => {
    expect(disclosureCountries(base())).toEqual({ countries: [], unplaced: 0 });
  });
});
