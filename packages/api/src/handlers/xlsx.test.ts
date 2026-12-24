import { describe, expect, it } from "vitest";

import { columnName, writeXlsx, XLSX_CONTENT_TYPE } from "./xlsx.js";
import { readSheetCells, readZip } from "./xlsx-testing.js";

/** The minimal OOXML writer (docs/ADR-0024), read back through the ZIP and SpreadsheetML formats. */

const sheet = writeXlsx({
  name: "Transfers of value",
  rows: [
    [{ kind: "text", value: "section", bold: true }, { kind: "text", value: "amount", bold: true }],
    [{ kind: "text", value: "a <b> & \"c\"" }, { kind: "number", value: "1234.50", format: "money" }],
    [null, { kind: "number", value: "-7", format: "integer" }, { kind: "text", value: "  padded " }],
    [{ kind: "text", value: "ليلى منصور" }, { kind: "number", value: "66.67", format: "decimal" }],
  ],
  widths: [12, 14],
});

describe("writeXlsx", () => {
  it("is a ZIP holding exactly the six parts a workbook needs, deflated, with a fixed timestamp", () => {
    expect([...sheet.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const entries = readZip(sheet);
    expect(entries.map((e) => e.name)).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/worksheets/sheet1.xml",
    ]);
    for (const e of entries) {
      expect(e.method).toBe(8);
      // 1 January 1980, 00:00.
      expect(e.dosDate).toBe(33);
      expect(e.dosTime).toBe(0);
    }
  });

  it("types numbers as numbers with their format, and text as inline strings", () => {
    const c = readSheetCells(sheet);
    expect(c.get("A1")).toEqual({ ref: "A1", type: "s", value: "section", style: 1 });
    expect(c.get("B2")).toEqual({ ref: "B2", type: "n", value: "1234.50", style: 2 });
    expect(c.get("B3")).toEqual({ ref: "B3", type: "n", value: "-7", style: 3 });
    expect(c.get("B4")).toEqual({ ref: "B4", type: "n", value: "66.67", style: 2 });
    expect(c.get("A2")?.value).toBe('a <b> & "c"');
    expect(c.get("A4")?.value).toBe("ليلى منصور");
    // An empty cell is not written at all.
    expect(c.has("A3")).toBe(false);
    // Leading and trailing spaces survive.
    expect(c.get("C3")?.value).toBe("  padded ");
    const xml = readZip(sheet).find((e) => e.name === "xl/worksheets/sheet1.xml")!.data.toString("utf8");
    expect(xml).toContain('<t xml:space="preserve">  padded </t>');
    expect(xml).toContain('<col min="1" max="1" width="12" customWidth="1"/>');
    // No formula is ever written.
    expect(xml).not.toContain("<f>");
  });

  it("names the sheet without the characters a sheet name may not hold", () => {
    const wb = readZip(writeXlsx({ name: "a/b:c*d?e[f]g\\h", rows: [] })).find((e) => e.name === "xl/workbook.xml")!;
    expect(wb.data.toString("utf8")).toContain('<sheet name="a b c d e f g h"');
  });

  it("drops characters XML cannot carry rather than writing a file no reader opens", () => {
    const c = readSheetCells(writeXlsx({ name: "s", rows: [[{ kind: "text", value: "a\u0001b\u000bc" }]] }));
    expect(c.get("A1")?.value).toBe("abc");
  });

  it("refuses a number cell that is not a plain decimal", () => {
    expect(() => writeXlsx({ name: "s", rows: [[{ kind: "number", value: "1e3", format: "money" }]] })).toThrow(/not a plain decimal/);
    expect(() => writeXlsx({ name: "s", rows: [[{ kind: "number", value: "=1+1", format: "money" }]] })).toThrow(/not a plain decimal/);
  });

  it("is deterministic: the same rows give the same bytes", () => {
    const again = writeXlsx({
      name: "Transfers of value",
      rows: [
        [{ kind: "text", value: "section", bold: true }, { kind: "text", value: "amount", bold: true }],
        [{ kind: "text", value: "a <b> & \"c\"" }, { kind: "number", value: "1234.50", format: "money" }],
        [null, { kind: "number", value: "-7", format: "integer" }, { kind: "text", value: "  padded " }],
        [{ kind: "text", value: "ليلى منصور" }, { kind: "number", value: "66.67", format: "decimal" }],
      ],
      widths: [12, 14],
    });
    expect(again.equals(sheet)).toBe(true);
  });

  it("names columns past Z", () => {
    expect([0, 25, 26, 27, 51, 52, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA"]);
    expect(XLSX_CONTENT_TYPE).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  });
});
