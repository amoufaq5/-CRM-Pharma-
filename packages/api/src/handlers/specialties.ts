import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";

import { requireAnyRole, requireRole, type Principal } from "../principal.js";
import { ApiError, notFound, validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";

/**
 * A doctor's specialty, kept by the CRM (0226, docs/ADR-0022).
 *
 * The ERP's `Contact` has no specialty field, so the CRM owns one the way it owns the therapeutic
 * taxonomy (0094, ADR-0008): a company-wide list in English and Arabic that an administrator keeps,
 * and which entry each doctor is filed under. Both are attributed (0061) — every write runs inside
 * the attribution block the route opens and lands in `crm.config_change` with who and why.
 *
 * WHO FILES A DOCTOR. The people who keep the CRM's register of doctors: compliance and
 * administrators, the same two roles that keep the prescriber licence register (ADR-0018). A rep
 * reads the specialty and filters by it but does not set it — a specialty decides which doctors a
 * marketing plan and a disclosure count, which is not a call a rep makes about their own targets.
 */

type Ctx = RequestContext<Principal>;

const conflict = (detail: string): ApiError => new ApiError("conflict", detail);

export interface SpecialtyRouteHelpers {
  inTenant<T>(p: Principal, fn: (tx: PoolClient) => Promise<T>): Promise<T>;
  asChange<T>(p: Principal, reason: string, fn: (tx: PoolClient) => Promise<T>): Promise<T>;
  parse<T>(schema: z.ZodType<T>, value: unknown): T;
}

/** Who may file a doctor under a specialty: the keepers of the doctor register (ADR-0018). */
export const SPECIALTY_KEEPERS = ["compliance", "administrator"] as const;

/** The code rule the database's CHECK applies, stated once for the routes' schema. */
export const SPECIALTY_CODE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;

export interface Specialty {
  readonly id: string;
  readonly code: string;
  readonly nameEn: string;
  readonly nameAr: string;
  readonly active: boolean;
}

/** A doctor's filing, with who made it and why (0061's record of the change). */
export interface DoctorSpecialty extends Specialty {
  readonly setAt: string | null;
  readonly setBy: string | null;
  readonly reason: string | null;
}

interface SpecialtyRow {
  id: string;
  code: string;
  name_en: string;
  name_ar: string;
  active: boolean;
}

const specialtyOf = (r: SpecialtyRow): Specialty => ({
  id: r.id,
  code: r.code,
  nameEn: r.name_en,
  nameAr: r.name_ar,
  active: r.active,
});

/**
 * A starting list an administrator can load in one step, in both languages. Loaded only on request
 * and only for codes the company does not have; every entry can be renamed or retired afterwards.
 */
export const STARTER_SPECIALTIES: ReadonlyArray<{ readonly code: string; readonly nameEn: string; readonly nameAr: string }> = [
  { code: "GP", nameEn: "General practice", nameAr: "الطب العام" },
  { code: "INTERNAL", nameEn: "Internal medicine", nameAr: "الطب الباطني" },
  { code: "CARDIO", nameEn: "Cardiology", nameAr: "أمراض القلب" },
  { code: "ENDO", nameEn: "Endocrinology", nameAr: "الغدد الصماء" },
  { code: "PAEDS", nameEn: "Paediatrics", nameAr: "طب الأطفال" },
  { code: "OBGYN", nameEn: "Obstetrics and gynaecology", nameAr: "أمراض النساء والتوليد" },
  { code: "DERM", nameEn: "Dermatology", nameAr: "الأمراض الجلدية" },
  { code: "NEURO", nameEn: "Neurology", nameAr: "الأمراض العصبية" },
  { code: "PSYCH", nameEn: "Psychiatry", nameAr: "الطب النفسي" },
  { code: "PULM", nameEn: "Pulmonology", nameAr: "الأمراض الصدرية" },
  { code: "GASTRO", nameEn: "Gastroenterology", nameAr: "أمراض الجهاز الهضمي" },
  { code: "ORTHO", nameEn: "Orthopaedics", nameAr: "جراحة العظام" },
  { code: "ONC", nameEn: "Oncology", nameAr: "الأورام" },
  { code: "OPHTH", nameEn: "Ophthalmology", nameAr: "طب العيون" },
  { code: "URO", nameEn: "Urology", nameAr: "المسالك البولية" },
  { code: "ENT", nameEn: "Ear, nose and throat", nameAr: "الأنف والأذن والحنجرة" },
  { code: "NEPHRO", nameEn: "Nephrology", nameAr: "أمراض الكلى" },
  { code: "RHEUM", nameEn: "Rheumatology", nameAr: "أمراض الروماتيزم" },
];

/** The company's list, active entries first then by English name. */
export async function listSpecialties(tx: PoolClient, includeRetired: boolean): Promise<readonly Specialty[]> {
  const { rows } = await tx.query<SpecialtyRow>(
    `SELECT id, code, name_en, name_ar, active FROM crm.doctor_specialty
      WHERE $1::boolean OR active
      ORDER BY active DESC, name_en, code`,
    [includeRetired],
  );
  return rows.map(specialtyOf);
}

async function translatedSpecialty<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const e = err as { code?: string; message?: string; constraint?: string };
    const message = typeof e.message === "string" ? e.message : "";
    if (e.code === "23505" && e.constraint === "doctor_specialty_code_key") throw conflict("a specialty with that code is already in the list");
    if (e.code === "23503") throw notFound("that specialty is not in this company's list");
    const rule = /^(contact-specialty-[a-z-]+|doctor-specialty-[a-z-]+): /.exec(message)?.[1];
    if (rule !== undefined) throw conflict(message.slice(rule.length + 2));
    throw err;
  }
}

export async function createSpecialty(
  tx: PoolClient,
  tenantId: string,
  input: { readonly code: string; readonly nameEn: string; readonly nameAr: string },
): Promise<Specialty> {
  const { rows } = await translatedSpecialty(() =>
    tx.query<SpecialtyRow>(
      `INSERT INTO crm.doctor_specialty (tenant_id, code, name_en, name_ar) VALUES ($1, $2, $3, $4)
       RETURNING id, code, name_en, name_ar, active`,
      [tenantId, input.code, input.nameEn, input.nameAr],
    ),
  );
  return specialtyOf(rows[0]!);
}

export async function updateSpecialty(
  tx: PoolClient,
  id: string,
  changes: { readonly nameEn?: string | undefined; readonly nameAr?: string | undefined; readonly active?: boolean | undefined },
): Promise<Specialty> {
  const { rows } = await translatedSpecialty(() =>
    tx.query<SpecialtyRow>(
      `UPDATE crm.doctor_specialty
          SET name_en = COALESCE($2, name_en), name_ar = COALESCE($3, name_ar), active = COALESCE($4, active)
        WHERE id = $1
        RETURNING id, code, name_en, name_ar, active`,
      [id, changes.nameEn ?? null, changes.nameAr ?? null, changes.active ?? null],
    ),
  );
  if (rows[0] === undefined) throw notFound("that specialty is not in this company's list");
  return specialtyOf(rows[0]);
}

/** Adds the starter entries whose codes the company does not have; answers what it added. */
export async function loadStarterSpecialties(tx: PoolClient, tenantId: string): Promise<readonly Specialty[]> {
  const added: Specialty[] = [];
  for (const s of STARTER_SPECIALTIES) {
    const { rows } = await tx.query<SpecialtyRow>(
      `INSERT INTO crm.doctor_specialty (tenant_id, code, name_en, name_ar) VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, code) DO NOTHING
       RETURNING id, code, name_en, name_ar, active`,
      [tenantId, s.code, s.nameEn, s.nameAr],
    );
    if (rows[0] !== undefined) added.push(specialtyOf(rows[0]));
  }
  return added;
}

/** A doctor's filing with 0061's record of the last change to it, or null when never filed. */
export async function doctorSpecialty(tx: PoolClient, contactId: string): Promise<DoctorSpecialty | null> {
  const { rows } = await tx.query<SpecialtyRow & { set_at: Date | null; set_by: string | null; reason: string | null }>(
    `SELECT s.id, s.code, s.name_en, s.name_ar, s.active, cc.changed_at AS set_at, rp.display_name AS set_by, cc.reason
       FROM crm.contact_specialty cs
       JOIN crm.doctor_specialty s ON s.tenant_id = cs.tenant_id AND s.id = cs.specialty_id
       LEFT JOIN LATERAL (
         SELECT c.changed_at, c.changed_by, c.reason FROM crm.config_change c
          WHERE c.tenant_id = cs.tenant_id AND c.table_name = 'contact_specialty'
            AND c.row_key ->> 'erp_contact_id' = cs.erp_contact_id::text
          ORDER BY c.changed_at DESC LIMIT 1) cc ON true
       LEFT JOIN crm.rep_profile rp ON rp.tenant_id = cs.tenant_id AND rp.id = cc.changed_by
      WHERE cs.erp_contact_id = $1`,
    [contactId],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return { ...specialtyOf(r), setAt: r.set_at === null ? null : r.set_at.toISOString(), setBy: r.set_by, reason: r.reason };
}

/**
 * Files a doctor under a specialty, or clears it (`specialtyId: null`).
 *
 * The doctor must be one the contact mirror holds — read here so the refusal is a 404 with the
 * mirror's words rather than a trigger's; the trigger (0226) refuses the same at the psql prompt.
 * Clearing a doctor who was never filed writes nothing: there is nothing to record.
 */
export async function setDoctorSpecialty(
  tx: PoolClient,
  p: Principal,
  contactId: string,
  specialtyId: string | null,
): Promise<DoctorSpecialty | null> {
  const known = await tx.query("SELECT 1 FROM crm.contact_snapshot WHERE erp_contact_id = $1", [contactId]);
  if (known.rows.length === 0) throw notFound("no doctor with that id in the CRM's copy of the ERP's contacts");
  if (specialtyId === null) {
    await translatedSpecialty(() =>
      tx.query("UPDATE crm.contact_specialty SET specialty_id = NULL WHERE erp_contact_id = $1", [contactId]),
    );
    return null;
  }
  await translatedSpecialty(() =>
    tx.query(
      `INSERT INTO crm.contact_specialty (tenant_id, erp_contact_id, specialty_id) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, erp_contact_id) DO UPDATE SET specialty_id = EXCLUDED.specialty_id`,
      [p.tenantId, contactId, specialtyId],
    ),
  );
  return doctorSpecialty(tx, contactId);
}

// ---------------------------------------------------------------------------------------------
// Specialties from a file (0260, docs/ADR-0026)
// ---------------------------------------------------------------------------------------------

/** The columns an import file carries, in any order. Both are required. */
export const SPECIALTY_CSV_COLUMNS = ["erp_contact_id", "specialty_code"] as const;
export const SPECIALTY_IMPORT_MAX_ROWS = 5000;
const ERP_ID_RULE = /^[A-Za-z0-9_-]{1,200}$/;

/** What one line of the file did, or would do on a dry run. */
export type SpecialtyImportOutcome = "filed" | "changed" | "unchanged" | "refused";

export interface SpecialtyImportLine {
  /** The line of the file, counting the header as line 1. */
  readonly line: number;
  readonly erpContactId: string;
  readonly specialtyCode: string;
  readonly outcome: SpecialtyImportOutcome;
  /** The code the doctor was filed under before, for `changed`; null when they had none. */
  readonly previousCode: string | null;
  /** Why the line was refused; null otherwise. */
  readonly refusal: string | null;
}

export interface SpecialtyImportResult {
  /** The import's record; null on a dry run, which writes nothing. */
  readonly importId: string | null;
  readonly sha256: string;
  readonly dryRun: boolean;
  readonly rows: number;
  readonly filed: number;
  readonly changed: number;
  readonly unchanged: number;
  readonly refused: number;
  /**
   * True when no doctor was filed or moved: every line was unchanged or refused (docs/ADR-0029).
   * An apply that changed nothing is still recorded, marked so, and writes nothing else.
   */
  readonly changedNothing: boolean;
  readonly lines: readonly SpecialtyImportLine[];
}

interface FileRow {
  readonly line: number;
  readonly erpContactId: string;
  readonly specialtyCode: string;
}

/**
 * Reads an import file into rows, each with the line it started on. RFC 4180 quoting; CRLF or LF;
 * a byte-order mark is dropped. Blank lines are skipped but still counted, so a refusal names the
 * line a person sees in their editor. What is wrong with the FILE — no header, a missing column,
 * a column the import does not read, an unclosed quote, too many rows — refuses it whole (422);
 * what is wrong with a LINE is that line's refusal, answered with the rest.
 */
export function parseSpecialtyCsv(text: string): readonly FileRow[] {
  const src = text.replace(/^\uFEFF/, "");
  const records: { line: number; fields: string[] }[] = [];
  let field = "";
  let fields: string[] = [];
  let quoted = false;
  let line = 1;
  let startedOn = 1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field !== "") throw validationFailed(`line ${String(line)}: a quote in the middle of a field`);
      quoted = true;
    } else if (ch === ",") {
      fields.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      fields.push(field);
      if (fields.some((f) => f.trim() !== "")) records.push({ line: startedOn, fields });
      fields = [];
      field = "";
      line++;
      startedOn = line;
    } else field += ch;
  }
  if (quoted) throw validationFailed(`line ${String(startedOn)}: a quoted field is never closed`);
  fields.push(field);
  if (fields.some((f) => f.trim() !== "")) records.push({ line: startedOn, fields });

  const [head, ...body] = records;
  if (head === undefined) throw validationFailed("the file is empty");
  const header = head.fields.map((h) => h.trim().toLowerCase());
  const missing = SPECIALTY_CSV_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length > 0) throw validationFailed(`the file has no ${missing.join(", ")} column — the header names the columns`);
  const unknown = header.filter((h) => h !== "" && !(SPECIALTY_CSV_COLUMNS as readonly string[]).includes(h));
  if (unknown.length > 0) throw validationFailed(`the file has columns this import does not read: ${unknown.join(", ")}`);
  if (body.length === 0) throw validationFailed("the file has a header and no rows");
  if (body.length > SPECIALTY_IMPORT_MAX_ROWS) {
    throw validationFailed(`${String(body.length)} rows is more than one import takes (${String(SPECIALTY_IMPORT_MAX_ROWS)}); split the file`);
  }
  const at = (name: string): number => header.indexOf(name);
  return body.map((r) => ({
    line: r.line,
    erpContactId: (r.fields[at("erp_contact_id")] ?? "").trim(),
    specialtyCode: (r.fields[at("specialty_code")] ?? "").trim().toUpperCase(),
  }));
}

interface Plan {
  readonly row: FileRow;
  readonly outcome: SpecialtyImportOutcome;
  readonly specialtyId: string | null;
  readonly previousCode: string | null;
  readonly refusal: string | null;
}

/**
 * Decides every line against the register as it is now. A doctor on two lines is refused on both,
 * naming the other, because which line was meant is not something an import should guess.
 */
async function planSpecialtyImport(tx: PoolClient, rows: readonly FileRow[]): Promise<readonly Plan[]> {
  const { rows: list } = await tx.query<{ id: string; code: string; active: boolean }>(
    "SELECT id, code, active FROM crm.doctor_specialty",
  );
  const byCode = new Map(list.map((s) => [s.code, s]));
  const codeOf = new Map(list.map((s) => [s.id, s.code]));
  const ids = [...new Set(rows.map((r) => r.erpContactId).filter((id) => ERP_ID_RULE.test(id)))];
  const known = new Set<string>();
  const current = new Map<string, string | null>();
  if (ids.length > 0) {
    for (const r of (
      await tx.query<{ id: string }>("SELECT erp_contact_id::text AS id FROM crm.contact_snapshot WHERE erp_contact_id::text = ANY ($1::text[])", [ids])
    ).rows) {
      known.add(r.id);
    }
    for (const r of (
      await tx.query<{ id: string; specialty_id: string | null }>(
        "SELECT erp_contact_id::text AS id, specialty_id FROM crm.contact_specialty WHERE erp_contact_id::text = ANY ($1::text[])",
        [ids],
      )
    ).rows) {
      current.set(r.id, r.specialty_id);
    }
  }
  const linesOf = new Map<string, number[]>();
  for (const r of rows) linesOf.set(r.erpContactId, [...(linesOf.get(r.erpContactId) ?? []), r.line]);

  return rows.map((row): Plan => {
    const refuse = (refusal: string): Plan => ({ row, outcome: "refused", specialtyId: null, previousCode: null, refusal });
    if (row.erpContactId === "") return refuse("erp_contact_id is empty");
    if (!ERP_ID_RULE.test(row.erpContactId)) return refuse(`"${row.erpContactId}" is not a valid ERP record id`);
    if (row.specialtyCode === "") return refuse("specialty_code is empty (to clear a doctor's specialty, use the doctor's page)");
    if (!SPECIALTY_CODE.test(row.specialtyCode)) return refuse(`"${row.specialtyCode}" is not a specialty code`);
    const others = (linesOf.get(row.erpContactId) ?? []).filter((l) => l !== row.line);
    if (others.length > 0) return refuse(`the same doctor is on line ${others.join(", ")} too; keep one line per doctor`);
    const specialty = byCode.get(row.specialtyCode);
    if (specialty === undefined) return refuse(`${row.specialtyCode} is not on this company's specialty list`);
    if (!specialty.active) return refuse(`${row.specialtyCode} is retired; a doctor cannot be filed under a retired specialty`);
    if (!known.has(row.erpContactId)) return refuse(`no doctor ${row.erpContactId} in the CRM's copy of the ERP's contacts`);
    const before = current.get(row.erpContactId);
    if (before === specialty.id) return { row, outcome: "unchanged", specialtyId: specialty.id, previousCode: row.specialtyCode, refusal: null };
    const previousCode = before === undefined || before === null ? null : (codeOf.get(before) ?? null);
    return { row, outcome: before === undefined || before === null ? "filed" : "changed", specialtyId: specialty.id, previousCode, refusal: null };
  });
}

/**
 * Files doctors under specialties from a CSV (`erp_contact_id`, `specialty_code`).
 *
 * A dry run answers what every line would do and writes nothing. An apply files the lines it can,
 * each in its own savepoint so a line the database refuses at that moment (an entry retired, a
 * doctor gone from the mirror since the dry run) is refused alone, and records the import with its
 * counts. It runs inside the caller's attribution block (0061), so every filing it makes is in
 * `crm.config_change` with the importer and the reason, exactly as one made from the doctor's page.
 */
export async function importSpecialties(
  tx: PoolClient,
  tenantId: string,
  csv: string,
  actor: string,
  reason: string,
  opts: { readonly dryRun: boolean },
): Promise<SpecialtyImportResult> {
  const rows = parseSpecialtyCsv(csv);
  const sha256 = createHash("sha256").update(csv, "utf8").digest("hex");
  const plan = await planSpecialtyImport(tx, rows);
  const lines: SpecialtyImportLine[] = [];
  for (const p of plan) {
    let outcome = p.outcome;
    let refusal = p.refusal;
    if (!opts.dryRun && (outcome === "filed" || outcome === "changed")) {
      await tx.query("SAVEPOINT specialty_import_line");
      try {
        await tx.query(
          `INSERT INTO crm.contact_specialty (tenant_id, erp_contact_id, specialty_id) VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, erp_contact_id) DO UPDATE SET specialty_id = EXCLUDED.specialty_id`,
          [tenantId, p.row.erpContactId, p.specialtyId],
        );
        await tx.query("RELEASE SAVEPOINT specialty_import_line");
      } catch (err) {
        await tx.query("ROLLBACK TO SAVEPOINT specialty_import_line");
        const message = (err as { message?: unknown }).message;
        const text = typeof message === "string" ? message : "";
        const rule = /^([a-z-]+): /.exec(text);
        if (rule === null) throw err;
        outcome = "refused";
        refusal = text.slice(rule[0].length);
      }
    }
    lines.push({
      line: p.row.line,
      erpContactId: p.row.erpContactId,
      specialtyCode: p.row.specialtyCode,
      outcome,
      previousCode: outcome === "changed" ? p.previousCode : null,
      refusal,
    });
  }
  const count = (o: SpecialtyImportOutcome): number => lines.filter((l) => l.outcome === o).length;
  const result = {
    sha256,
    dryRun: opts.dryRun,
    rows: lines.length,
    filed: count("filed"),
    changed: count("changed"),
    unchanged: count("unchanged"),
    refused: count("refused"),
    changedNothing: count("filed") + count("changed") === 0,
    lines,
  };
  if (opts.dryRun) return { importId: null, ...result };
  const { rows: rec } = await tx.query<{ id: string }>(
    `INSERT INTO crm.contact_specialty_import (tenant_id, imported_by, reason, sha256, row_count, filed, changed, unchanged, refused)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [tenantId, actor, reason.trim(), sha256, result.rows, result.filed, result.changed, result.unchanged, result.refused],
  );
  return { importId: rec[0]!.id, ...result };
}

export interface SpecialtyImportRecord {
  readonly id: string;
  readonly importedAt: string;
  readonly importedBy: string;
  readonly reason: string;
  readonly sha256: string;
  readonly rows: number;
  readonly filed: number;
  readonly changed: number;
  readonly unchanged: number;
  readonly refused: number;
  /** The import filed and moved no doctor (0290, docs/ADR-0029). */
  readonly changedNothing: boolean;
}

/**
 * The company's specialty imports, newest first. `changedOnly` leaves out the ones that changed
 * nothing (a rerun of a file, a file every line of which was refused).
 */
export async function listSpecialtyImports(
  tx: PoolClient,
  opts: { readonly changedOnly?: boolean } = {},
): Promise<readonly SpecialtyImportRecord[]> {
  const { rows } = await tx.query<{
    id: string; imported_at: Date; imported_by: string; reason: string; sha256: string;
    row_count: number; filed: number; changed: number; unchanged: number; refused: number; changed_nothing: boolean;
  }>(
    `SELECT i.id, i.imported_at, rp.display_name AS imported_by, i.reason, i.sha256, i.row_count, i.filed, i.changed, i.unchanged, i.refused,
            i.changed_nothing
       FROM crm.contact_specialty_import i
       JOIN crm.rep_profile rp ON rp.tenant_id = i.tenant_id AND rp.id = i.imported_by
      WHERE NOT ($1::boolean AND i.changed_nothing)
      ORDER BY i.imported_at DESC, i.id LIMIT 100`,
    [opts.changedOnly === true],
  );
  return rows.map((r) => ({
    id: r.id,
    importedAt: r.imported_at.toISOString(),
    importedBy: r.imported_by,
    reason: r.reason,
    sha256: r.sha256,
    rows: r.row_count,
    filed: r.filed,
    changed: r.changed,
    unchanged: r.unchanged,
    refused: r.refused,
    changedNothing: r.changed_nothing,
  }));
}

const UUID = z.string().uuid();
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const REASON = z.string().trim().min(10).max(1000);
const CODE = z.string().regex(SPECIALTY_CODE, "1–32 capital letters, digits, '-' or '_', starting with a letter or digit");
const NAME = z.string().trim().min(1).max(120);

export function registerSpecialtyRoutes(router: Router<Principal>, h: SpecialtyRouteHelpers): void {
  /** The company's specialties, for any signed-in person; `?includeRetired=true` adds retired ones. */
  router.add({
    method: "GET",
    pattern: "/v1/specialties",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const includeRetired = h.parse(z.enum(["true", "false"]).optional(), ctx.query.get("includeRetired") ?? undefined) === "true";
      const data = await h.inTenant(ctx.principal, (tx) => listSpecialties(tx, includeRetired));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/specialties",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(z.object({ code: CODE, nameEn: NAME, nameAr: NAME, reason: REASON }).strict(), ctx.body);
      const specialty = await h.asChange(ctx.principal, input.reason, (tx) => createSpecialty(tx, ctx.principal.tenantId, input));
      return { status: 201, body: { specialty } };
    },
  });

  /** Loads the starter list's entries the company does not have yet (**administrator**, with a reason). */
  router.add({
    method: "POST",
    pattern: "/v1/admin/specialties/starter",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(z.object({ reason: REASON }).strict(), ctx.body);
      const added = await h.asChange(ctx.principal, input.reason, (tx) => loadStarterSpecialties(tx, ctx.principal.tenantId));
      return { status: 200, body: { added } };
    },
  });

  router.add({
    method: "PATCH",
    pattern: "/v1/admin/specialties/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z
          .object({ nameEn: NAME.optional(), nameAr: NAME.optional(), active: z.boolean().optional(), reason: REASON })
          .strict()
          .refine((v) => v.nameEn !== undefined || v.nameAr !== undefined || v.active !== undefined, {
            message: "name nothing to change",
            path: ["_"],
          }),
        ctx.body,
      );
      const specialty = await h.asChange(ctx.principal, input.reason, (tx) =>
        updateSpecialty(tx, id, { nameEn: input.nameEn, nameAr: input.nameAr, active: input.active }),
      );
      return { status: 200, body: { specialty } };
    },
  });

  /**
   * Files doctors from a CSV (**compliance**, **administrator**, with a reason). `dryRun: true`
   * answers what each line would do and writes nothing (200); otherwise the lines that can be filed
   * are, the rest are named, and the import is recorded (201). See `importSpecialties`.
   */
  router.add({
    method: "POST",
    pattern: "/v1/admin/specialties/import",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, SPECIALTY_KEEPERS);
      const input = h.parse(
        z.object({ csv: z.string().min(1).max(2_000_000), reason: REASON, dryRun: z.boolean() }).strict(),
        ctx.body,
      );
      const p = ctx.principal;
      const body = input.dryRun
        ? await h.inTenant(p, (tx) => importSpecialties(tx, p.tenantId, input.csv, p.repProfileId, input.reason, { dryRun: true }))
        : await h.asChange(p, input.reason, (tx) => importSpecialties(tx, p.tenantId, input.csv, p.repProfileId, input.reason, { dryRun: false }));
      return { status: input.dryRun ? 200 : 201, body: { ...body, columns: SPECIALTY_CSV_COLUMNS } };
    },
  });

  /**
   * The company's specialty imports, newest first (**compliance**, **administrator**).
   * `?changedOnly=true` leaves out the imports that filed and moved no doctor.
   */
  router.add({
    method: "GET",
    pattern: "/v1/admin/specialties/imports",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, SPECIALTY_KEEPERS);
      const changedOnly = h.parse(z.enum(["true", "false"]).optional(), ctx.query.get("changedOnly") ?? undefined) === "true";
      const data = await h.inTenant(ctx.principal, (tx) => listSpecialtyImports(tx, { changedOnly }));
      return { status: 200, body: { data, columns: SPECIALTY_CSV_COLUMNS } };
    },
  });

  /**
   * Files a doctor under a specialty, or clears it, with a reason (**compliance**, **administrator**).
   * Answers the doctor's filing as it now stands, with who made it and why.
   */
  router.add({
    method: "PUT",
    pattern: "/v1/doctors/:contactId/specialty",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, SPECIALTY_KEEPERS);
      const contactId = h.parse(ERP_ID, ctx.params["contactId"]);
      const input = h.parse(z.object({ specialtyId: UUID.nullable(), reason: REASON }).strict(), ctx.body);
      const specialty = await h.asChange(ctx.principal, input.reason, (tx) =>
        setDoctorSpecialty(tx, ctx.principal, contactId, input.specialtyId),
      );
      return { status: 200, body: { specialty } };
    },
  });
}
