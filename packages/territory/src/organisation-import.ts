import { createHash } from "node:crypto";

import { OrganisationImportError } from "./organisation-errors.js";

/**
 * The organisation import file: a headed CSV that builds a tree and staffs it (docs/ADR-0012).
 *
 * ONE FILE, THREE KINDS OF ROW, because an initial structure arrives as one spreadsheet from
 * whoever ran the sales force on paper, and splitting it into three uploads would mean three
 * chances to load half of it. The `record` column says which kind a row is:
 *
 *   record,territory,name,parent,line,employee,account,role,valid_from,valid_to
 *   node,GULF,Gulf region,,CARDIO,,,,,
 *   node,AUH,Abu Dhabi,GULF,,,,,,
 *   rep,AUH,,,,E-1042,,primary,2026-01-01,
 *   rep,GULF,,,,E-0007,,manager,2026-01-01,
 *   account,AUH,,,,,acct_771,,2026-01-01,
 *
 * Rows are applied nodes first (parents before children, wherever they appear in the file),
 * then reps, then accounts, so a file need not be sorted. A node that exists is left alone when
 * it says the same thing, renamed when only the name differs, and refused when it names a
 * different parent: a parent changes by a dated MOVE, and an import is not the place to hide one.
 *
 * Pure: no database, no clock. `applyOrganisationImport` in `structure.ts` does the writing.
 */

export const IMPORT_COLUMNS = [
  "record",
  "territory",
  "name",
  "parent",
  "line",
  "employee",
  "account",
  "role",
  "valid_from",
  "valid_to",
] as const;
type Column = (typeof IMPORT_COLUMNS)[number];

/** A file larger than this is refused before it is parsed: an import is a structure, not a data load. */
export const IMPORT_MAX_BYTES = 512 * 1024;
export const IMPORT_MAX_ROWS = 5000;

export type ImportRow =
  | { readonly line: number; readonly record: "node"; readonly code: string; readonly name: string; readonly parentCode: string | null; readonly lineCode: string | null }
  | {
      readonly line: number;
      readonly record: "rep";
      readonly code: string;
      readonly employee: string;
      readonly role: "primary" | "secondary" | "manager";
      readonly validFrom: string;
      readonly validTo: string | null;
    }
  | {
      readonly line: number;
      readonly record: "account";
      readonly code: string;
      readonly account: string;
      readonly validFrom: string;
      readonly validTo: string | null;
    };

export interface ImportProblem {
  readonly line: number;
  readonly message: string;
}

export interface ParsedImport {
  readonly rows: readonly ImportRow[];
  readonly problems: readonly ImportProblem[];
  /** Data rows in the file, header and blank lines excluded. */
  readonly rowCount: number;
  /** The file's digest — what a second person approves when the import is four-eyed (0133). */
  readonly sha256: string;
}

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ERP_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

function realDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

/**
 * Splits CSV text into records, honouring double quotes (a name may contain a comma, and a quote
 * is doubled inside quotes). CR LF and LF both end a record; a newline inside quotes does not.
 */
export function splitCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += c;
      }
      continue;
    }
    if (c === '"' && cell === "") {
      quoted = true;
    } else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      out.push(row);
      row = [];
      cell = "";
    } else {
      cell += c;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    out.push(row);
  }
  return out;
}

/** Parses and validates the whole file, reporting every problem rather than stopping at the first. */
export function parseOrganisationCsv(text: string): ParsedImport {
  if (Buffer.byteLength(text, "utf8") > IMPORT_MAX_BYTES) {
    throw new OrganisationImportError(`the file is larger than ${String(IMPORT_MAX_BYTES / 1024)} KB`);
  }
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  // A spreadsheet's UTF-8 export often starts with a byte-order mark, which is not part of the
  // first header's name.
  const records = splitCsv(text.replace(/^\uFEFF/, "")).filter((r) => r.some((c) => c.trim() !== ""));
  if (records.length === 0) throw new OrganisationImportError("the file is empty");
  const header = records[0]!.map((h) => h.trim().toLowerCase());
  const index = new Map<Column, number>();
  for (const col of IMPORT_COLUMNS) {
    const at = header.indexOf(col);
    if (at >= 0) index.set(col, at);
  }
  const missing = (["record", "territory"] as const).filter((c) => !index.has(c));
  if (missing.length > 0) {
    throw new OrganisationImportError(
      `the header must name ${missing.join(" and ")}; the columns are ${IMPORT_COLUMNS.join(",")}`,
    );
  }
  const unknown = header.filter((h) => h !== "" && !(IMPORT_COLUMNS as readonly string[]).includes(h));
  if (unknown.length > 0) {
    throw new OrganisationImportError(`unknown column(s): ${unknown.join(", ")}; the columns are ${IMPORT_COLUMNS.join(",")}`);
  }
  if (records.length - 1 > IMPORT_MAX_ROWS) {
    throw new OrganisationImportError(`the file has more than ${String(IMPORT_MAX_ROWS)} rows`);
  }

  const rows: ImportRow[] = [];
  const problems: ImportProblem[] = [];
  for (let r = 1; r < records.length; r += 1) {
    const line = r + 1;
    const raw = records[r]!;
    const get = (c: Column): string => {
      const at = index.get(c);
      return at === undefined ? "" : (raw[at] ?? "").trim();
    };
    const fail = (message: string): void => {
      problems.push({ line, message });
    };
    const record = get("record").toLowerCase();
    const code = get("territory");
    if (!CODE_RE.test(code)) {
      fail(`territory code "${code}" is not 1–64 letters, digits, '-', '_' or '.'`);
      continue;
    }
    const dates = (): { validFrom: string; validTo: string | null } | null => {
      const from = get("valid_from");
      const to = get("valid_to");
      if (!realDate(from)) {
        fail(`valid_from "${from}" is not a YYYY-MM-DD date`);
        return null;
      }
      if (to !== "" && !realDate(to)) {
        fail(`valid_to "${to}" is not a YYYY-MM-DD date`);
        return null;
      }
      if (to !== "" && to <= from) {
        fail(`valid_to (${to}) must be after valid_from (${from}) — the range is half-open`);
        return null;
      }
      return { validFrom: from, validTo: to === "" ? null : to };
    };
    if (record === "node") {
      const name = get("name");
      const parent = get("parent");
      const lineCode = get("line");
      if (name === "" || name.length > 200) {
        fail("a node needs a name of 1–200 characters");
        continue;
      }
      if (parent !== "" && !CODE_RE.test(parent)) {
        fail(`parent code "${parent}" is not a valid territory code`);
        continue;
      }
      if (parent === code) {
        fail("a territory cannot be its own parent");
        continue;
      }
      rows.push({ line, record: "node", code, name, parentCode: parent === "" ? null : parent, lineCode: lineCode === "" ? null : lineCode });
    } else if (record === "rep") {
      const employee = get("employee");
      const role = get("role").toLowerCase() || "primary";
      if (employee === "") {
        fail("a rep row needs the employee number");
        continue;
      }
      if (role !== "primary" && role !== "secondary" && role !== "manager") {
        fail(`role "${role}" is not primary, secondary or manager`);
        continue;
      }
      const d = dates();
      if (d === null) continue;
      rows.push({ line, record: "rep", code, employee, role, ...d });
    } else if (record === "account") {
      const account = get("account");
      if (!ERP_ID_RE.test(account)) {
        fail(`account "${account}" is not an ERP record id`);
        continue;
      }
      const d = dates();
      if (d === null) continue;
      rows.push({ line, record: "account", code, account, ...d });
    } else {
      fail(`record "${record}" is not node, rep or account`);
    }
  }

  const seen = new Map<string, number>();
  for (const row of rows) {
    if (row.record !== "node") continue;
    const prior = seen.get(row.code);
    if (prior !== undefined) problems.push({ line: row.line, message: `territory ${row.code} is also defined on line ${String(prior)}` });
    else seen.set(row.code, row.line);
  }
  return { rows, problems, rowCount: records.length - 1, sha256 };
}

/**
 * The node rows in an order where every parent defined in the file comes before its children.
 * A parent that is not in the file is assumed to exist already — the database answers if not.
 * A cycle within the file is reported rather than looped on.
 */
export function orderNodes(rows: readonly ImportRow[]): { ordered: ImportRow[]; cyclic: number[] } {
  const nodes = rows.filter((r): r is Extract<ImportRow, { record: "node" }> => r.record === "node");
  const byCode = new Map(nodes.map((n) => [n.code, n]));
  const ordered: ImportRow[] = [];
  const placed = new Set<string>();
  const visiting = new Set<string>();
  const cyclic: number[] = [];
  const visit = (n: Extract<ImportRow, { record: "node" }>): void => {
    if (placed.has(n.code)) return;
    if (visiting.has(n.code)) {
      cyclic.push(n.line);
      return;
    }
    visiting.add(n.code);
    const parent = n.parentCode === null ? undefined : byCode.get(n.parentCode);
    if (parent !== undefined) visit(parent);
    visiting.delete(n.code);
    if (!placed.has(n.code)) {
      placed.add(n.code);
      ordered.push(n);
    }
  };
  for (const n of nodes) visit(n);
  return { ordered, cyclic };
}
