/**
 * The prescriber licence register (0181, docs/ADR-0018).
 *
 * A licence is recorded, amended or revoked, and every one of those acts writes an event
 * with the person and the reason — the register is something an inspector asks to see, so
 * its history is part of it. The check that matters lives in the database: a disbursement
 * trigger refuses a hand-over the company says needs a licence the prescriber does not
 * hold on that day, whichever path wrote it.
 */
import { createHash } from "node:crypto";

import type { PoolClient } from "pg";

import { noticeText, raiseNotification } from "@crm/notify";

import { HcpLicenceError, translateSampleError } from "./errors.js";

export type LicenceRequiredFor = "none" | "controlled" | "drug_samples";

export interface LicencePolicy {
  readonly required_for: LicenceRequiredFor;
  readonly warn_days: number;
  readonly configured: boolean;
}

export const DEFAULT_LICENCE_POLICY: LicencePolicy = { required_for: "none", warn_days: 30, configured: false };

export interface HcpLicence {
  readonly id: string;
  readonly erp_contact_id: string;
  readonly hcp_name: string;
  readonly licence_number: string;
  readonly issuing_authority: string;
  readonly country: string;
  readonly region: string | null;
  readonly specialty: string | null;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly document_reference: string | null;
  readonly source: "manual" | "import";
  readonly import_id: string | null;
  readonly recorded_by: string;
  readonly recorded_at: string;
  readonly updated_at: string;
  readonly revoked_by: string | null;
  readonly revoked_at: string | null;
  readonly revocation_reason: string | null;
}

export interface LicenceInput {
  readonly erpContactId: string;
  readonly hcpName: string;
  readonly licenceNumber: string;
  readonly issuingAuthority: string;
  readonly country: string;
  readonly region?: string | null | undefined;
  readonly specialty?: string | null | undefined;
  readonly validFrom: string;
  readonly validTo?: string | null | undefined;
  readonly documentReference?: string | null | undefined;
}

export interface LicenceEvent {
  readonly id: string;
  readonly kind: "recorded" | "amended" | "revoked";
  readonly actor: string;
  readonly reason: string;
  readonly import_id: string | null;
  readonly before: Record<string, unknown> | null;
  readonly after: Record<string, unknown>;
  readonly at: string;
}

export interface LicenceStanding {
  readonly standing: "valid" | "not_yet_valid" | "expired" | "revoked" | "absent";
  readonly licence_id: string | null;
  readonly licence_number: string | null;
  readonly issuing_authority: string | null;
  readonly valid_from: string | null;
  readonly valid_to: string | null;
}

export interface ExpiringLicence {
  readonly licence_id: string;
  readonly erp_contact_id: string;
  readonly hcp_name: string;
  readonly licence_number: string;
  readonly issuing_authority: string;
  readonly valid_to: string;
  readonly days_left: number;
}

const COLUMNS = `id, erp_contact_id::text AS erp_contact_id, hcp_name, licence_number, issuing_authority, country,
  region, specialty, valid_from::text AS valid_from, valid_to::text AS valid_to, document_reference, source,
  import_id, recorded_by, recorded_at, updated_at, revoked_by, revoked_at, revocation_reason`;

/** The fields an event records, so "before" and "after" compare like with like. */
function snapshot(l: HcpLicence): Record<string, unknown> {
  return {
    erpContactId: l.erp_contact_id,
    hcpName: l.hcp_name,
    licenceNumber: l.licence_number,
    issuingAuthority: l.issuing_authority,
    country: l.country,
    region: l.region,
    specialty: l.specialty,
    validFrom: l.valid_from,
    validTo: l.valid_to,
    documentReference: l.document_reference,
  };
}

function requireReason(reason: string): string {
  const r = reason.trim();
  if (r.length < 10 || r.length > 1000) {
    throw new HcpLicenceError("reason", "a change to the licence register states its reason in 10 to 1000 characters");
  }
  return r;
}

export async function licencePolicy(tx: PoolClient): Promise<LicencePolicy> {
  const { rows } = await tx.query<Omit<LicencePolicy, "configured">>(
    `SELECT required_for, warn_days FROM crm.hcp_licence_policy`,
  );
  return rows[0] === undefined ? DEFAULT_LICENCE_POLICY : { ...rows[0], configured: true };
}

/** Sets the policy. Must run inside `withAttribution` (the table records who changed it and why). */
export async function setLicencePolicy(
  tx: PoolClient,
  tenantId: string,
  policy: Omit<LicencePolicy, "configured">,
): Promise<LicencePolicy> {
  await tx.query(
    `INSERT INTO crm.hcp_licence_policy (tenant_id, required_for, warn_days) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id) DO UPDATE
       SET required_for = EXCLUDED.required_for, warn_days = EXCLUDED.warn_days, updated_at = now()`,
    [tenantId, policy.required_for, policy.warn_days],
  );
  return licencePolicy(tx);
}

export async function getLicence(tx: PoolClient, id: string): Promise<HcpLicence | null> {
  const { rows } = await tx.query<HcpLicence>(`SELECT ${COLUMNS} FROM crm.hcp_licence WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function listLicences(
  tx: PoolClient,
  opts: {
    readonly erpContactId?: string | undefined;
    readonly includeRevoked?: boolean | undefined;
    readonly search?: string | undefined;
    readonly limit?: number | undefined;
  } = {},
): Promise<readonly HcpLicence[]> {
  const { rows } = await tx.query<HcpLicence>(
    `SELECT ${COLUMNS} FROM crm.hcp_licence
      WHERE ($1::text IS NULL OR erp_contact_id = $1)
        AND ($2::boolean OR revoked_at IS NULL)
        AND ($3::text IS NULL OR hcp_name ILIKE '%' || $3 || '%' OR licence_number ILIKE '%' || $3 || '%')
      ORDER BY hcp_name, valid_to DESC NULLS FIRST, id
      LIMIT $4`,
    [opts.erpContactId ?? null, opts.includeRevoked ?? false, opts.search ?? null, Math.min(opts.limit ?? 200, 500)],
  );
  return rows;
}

export async function licenceEvents(tx: PoolClient, licenceId: string): Promise<readonly LicenceEvent[]> {
  const { rows } = await tx.query<LicenceEvent>(
    `SELECT id, kind, actor, reason, import_id, before, after, at FROM crm.hcp_licence_event
      WHERE licence_id = $1 ORDER BY at, id`,
    [licenceId],
  );
  return rows;
}

export async function licenceStanding(tx: PoolClient, erpContactId: string, on: string): Promise<LicenceStanding> {
  const { rows } = await tx.query<LicenceStanding>(
    `SELECT standing, licence_id, licence_number, issuing_authority, valid_from::text AS valid_from,
            valid_to::text AS valid_to
       FROM crm.hcp_licence_standing($1, $2::date)`,
    [erpContactId, on],
  );
  return rows[0]!;
}

async function insertLicence(
  tx: PoolClient,
  tenantId: string,
  input: LicenceInput,
  actor: string,
  source: "manual" | "import",
  importId: string | null,
): Promise<HcpLicence> {
  const { rows } = await tx.query<HcpLicence>(
    `INSERT INTO crm.hcp_licence (tenant_id, erp_contact_id, hcp_name, licence_number, issuing_authority, country,
                                  region, specialty, valid_from, valid_to, document_reference, source, import_id,
                                  recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10::date, $11, $12, $13, $14)
     RETURNING ${COLUMNS}`,
    [
      tenantId,
      input.erpContactId,
      input.hcpName.trim(),
      input.licenceNumber.trim(),
      input.issuingAuthority.trim(),
      input.country.trim().toUpperCase(),
      input.region?.trim() || null,
      input.specialty?.trim() || null,
      input.validFrom,
      input.validTo ?? null,
      input.documentReference?.trim() || null,
      source,
      importId,
      actor,
    ],
  );
  return rows[0]!;
}

async function writeEvent(
  tx: PoolClient,
  tenantId: string,
  licenceId: string,
  kind: LicenceEvent["kind"],
  actor: string,
  reason: string,
  importId: string | null,
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
): Promise<void> {
  await tx.query(
    `INSERT INTO crm.hcp_licence_event (tenant_id, licence_id, kind, actor, reason, import_id, before, after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [tenantId, licenceId, kind, actor, reason, importId, before === null ? null : JSON.stringify(before), JSON.stringify(after)],
  );
}

export async function recordLicence(
  tx: PoolClient,
  tenantId: string,
  input: LicenceInput,
  actor: string,
  reason: string,
): Promise<HcpLicence> {
  const why = requireReason(reason);
  try {
    const licence = await insertLicence(tx, tenantId, input, actor, "manual", null);
    await writeEvent(tx, tenantId, licence.id, "recorded", actor, why, null, null, snapshot(licence));
    return licence;
  } catch (err) {
    throw translateSampleError(err);
  }
}

/** The fields an amendment may change. Authority and number are the licence's identity, and are not here. */
export type LicenceAmendment = {
  readonly [K in keyof Omit<LicenceInput, "erpContactId" | "licenceNumber" | "issuingAuthority">]?: LicenceInput[K] | undefined;
};

export async function amendLicence(
  tx: PoolClient,
  tenantId: string,
  licenceId: string,
  patch: LicenceAmendment,
  actor: string,
  reason: string,
): Promise<HcpLicence | null> {
  const why = requireReason(reason);
  const before = await getLicence(tx, licenceId);
  if (before === null) return null;
  const has = (k: keyof LicenceAmendment): boolean => patch[k] !== undefined;
  try {
    const { rows } = await tx.query<HcpLicence>(
      `UPDATE crm.hcp_licence SET
         hcp_name = $2, country = $3, region = $4, specialty = $5, valid_from = $6::date, valid_to = $7::date,
         document_reference = $8
       WHERE id = $1
       RETURNING ${COLUMNS}`,
      [
        licenceId,
        has("hcpName") ? patch.hcpName!.trim() : before.hcp_name,
        has("country") ? patch.country!.trim().toUpperCase() : before.country,
        has("region") ? patch.region?.trim() || null : before.region,
        has("specialty") ? patch.specialty?.trim() || null : before.specialty,
        has("validFrom") ? patch.validFrom : before.valid_from,
        has("validTo") ? (patch.validTo ?? null) : before.valid_to,
        has("documentReference") ? patch.documentReference?.trim() || null : before.document_reference,
      ],
    );
    const after = rows[0]!;
    await writeEvent(tx, tenantId, licenceId, "amended", actor, why, null, snapshot(before), snapshot(after));
    return after;
  } catch (err) {
    throw translateSampleError(err);
  }
}

export async function revokeLicence(
  tx: PoolClient,
  tenantId: string,
  licenceId: string,
  actor: string,
  reason: string,
): Promise<HcpLicence | null> {
  const why = requireReason(reason);
  const before = await getLicence(tx, licenceId);
  if (before === null) return null;
  try {
    const { rows } = await tx.query<HcpLicence>(
      `UPDATE crm.hcp_licence SET revoked_by = $2, revoked_at = now(), revocation_reason = $3
        WHERE id = $1 RETURNING ${COLUMNS}`,
      [licenceId, actor, why],
    );
    const after = rows[0]!;
    await writeEvent(tx, tenantId, licenceId, "revoked", actor, why, null, snapshot(before), {
      ...snapshot(after),
      revokedAt: after.revoked_at,
    });
    return after;
  } catch (err) {
    throw translateSampleError(err);
  }
}

// ---- CSV import -------------------------------------------------------------------------------

/** The columns an import file carries, in any order. The first four and `valid_from` are required. */
export const LICENCE_CSV_COLUMNS = [
  "erp_contact_id",
  "hcp_name",
  "licence_number",
  "issuing_authority",
  "country",
  "region",
  "specialty",
  "valid_from",
  "valid_to",
  "document_reference",
] as const;

const REQUIRED_CSV = ["erp_contact_id", "hcp_name", "licence_number", "issuing_authority", "country", "valid_from"] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const LICENCE_IMPORT_MAX_ROWS = 5000;

export interface CsvRowProblem {
  readonly line: number;
  readonly problem: string;
}

/** Thrown when an import file is not acceptable as a whole. Nothing is written. */
export class LicenceImportError extends Error {
  readonly problems: readonly CsvRowProblem[];
  constructor(message: string, problems: readonly CsvRowProblem[] = []) {
    super(message);
    this.name = "LicenceImportError";
    this.problems = problems;
  }
}

function splitCsv(text: string): string[][] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      record.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += ch;
  }
  if (quoted) throw new LicenceImportError("a quoted field in the file is never closed");
  record.push(field);
  records.push(record);
  return records;
}

/**
 * Reads an import file into licence inputs, or refuses it whole with every problem named.
 * An import is all or nothing: half a register is worse than the old one.
 */
export function parseLicenceCsv(text: string): readonly LicenceInput[] {
  const records = splitCsv(text);
  const [head, ...body] = records;
  if (head === undefined || head.every((f) => f.trim() === "")) throw new LicenceImportError("the file is empty");
  const header = head.map((h) => h.trim().toLowerCase());
  const missing = REQUIRED_CSV.filter((c) => !header.includes(c));
  if (missing.length > 0) throw new LicenceImportError(`the file has no ${missing.join(", ")} column`);
  const unknown = header.filter((h) => h !== "" && !(LICENCE_CSV_COLUMNS as readonly string[]).includes(h));
  if (unknown.length > 0) throw new LicenceImportError(`the file has columns the register does not hold: ${unknown.join(", ")}`);

  const out: LicenceInput[] = [];
  const problems: CsvRowProblem[] = [];
  const seen = new Map<string, number>();
  body.forEach((fields, index) => {
    const line = index + 2;
    if (fields.every((f) => f.trim() === "")) return;
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      row[h] = (fields[i] ?? "").trim();
    });
    const rowProblems: string[] = [];
    for (const c of REQUIRED_CSV) if (row[c] === "" || row[c] === undefined) rowProblems.push(`${c} is empty`);
    const country = (row["country"] ?? "").toUpperCase();
    if (country !== "" && !/^[A-Z]{2}$/.test(country)) rowProblems.push(`country "${row["country"]}" is not a two-letter code`);
    for (const c of ["valid_from", "valid_to"]) {
      const v = row[c] ?? "";
      if (v !== "" && (!ISO_DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)))) rowProblems.push(`${c} "${v}" is not a date (YYYY-MM-DD)`);
    }
    if ((row["valid_to"] ?? "") !== "" && (row["valid_from"] ?? "") !== "" && row["valid_to"]! < row["valid_from"]!) {
      rowProblems.push("valid_to is before valid_from");
    }
    const key = `${(row["issuing_authority"] ?? "").toLowerCase()}\u0000${row["licence_number"] ?? ""}`;
    const earlier = seen.get(key);
    if (earlier !== undefined) rowProblems.push(`the same licence is on line ${String(earlier)} too`);
    else seen.set(key, line);
    if (rowProblems.length > 0) {
      for (const problem of rowProblems) problems.push({ line, problem });
      return;
    }
    out.push({
      erpContactId: row["erp_contact_id"]!,
      hcpName: row["hcp_name"]!,
      licenceNumber: row["licence_number"]!,
      issuingAuthority: row["issuing_authority"]!,
      country,
      region: row["region"] || null,
      specialty: row["specialty"] || null,
      validFrom: row["valid_from"]!,
      validTo: row["valid_to"] || null,
      documentReference: row["document_reference"] || null,
    });
  });
  if (problems.length > 0) {
    throw new LicenceImportError(`${String(problems.length)} problem(s) in the file; nothing was imported`, problems);
  }
  if (out.length === 0) throw new LicenceImportError("the file has a header and no licences");
  if (out.length > LICENCE_IMPORT_MAX_ROWS) {
    throw new LicenceImportError(`the file has ${String(out.length)} licences; one import takes at most ${String(LICENCE_IMPORT_MAX_ROWS)}`);
  }
  return out;
}

export interface LicenceImportResult {
  readonly importId: string | null;
  readonly sha256: string;
  readonly rows: number;
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly dryRun: boolean;
}

function sameLicence(existing: HcpLicence, input: LicenceInput): boolean {
  const e = snapshot(existing);
  return (
    e["erpContactId"] === input.erpContactId &&
    e["hcpName"] === input.hcpName &&
    e["country"] === input.country &&
    e["region"] === (input.region ?? null) &&
    e["specialty"] === (input.specialty ?? null) &&
    e["validFrom"] === input.validFrom &&
    e["validTo"] === (input.validTo ?? null) &&
    e["documentReference"] === (input.documentReference ?? null)
  );
}

/**
 * Imports a CSV file into the register, in one transaction, with the reason recorded once
 * on the import and on every event it writes.
 *
 * A licence already on the register (same authority and number) is amended when the file
 * says something different and left alone when it does not; a licence for a different
 * prescriber under the same number is refused, because that is a mistake in the file, not
 * an amendment. With `dryRun` the counts are computed and nothing is written.
 */
export async function importLicences(
  tx: PoolClient,
  tenantId: string,
  csv: string,
  actor: string,
  reason: string,
  opts: { readonly dryRun?: boolean } = {},
): Promise<LicenceImportResult> {
  const why = requireReason(reason);
  const inputs = parseLicenceCsv(csv);
  const sha256 = createHash("sha256").update(csv, "utf8").digest("hex");
  const { rows: existing } = await tx.query<HcpLicence>(`SELECT ${COLUMNS} FROM crm.hcp_licence`);
  const byKey = new Map(existing.map((l) => [`${l.issuing_authority}\u0000${l.licence_number}`, l]));
  const plan: { input: LicenceInput; current: HcpLicence | undefined }[] = [];
  const problems: CsvRowProblem[] = [];
  inputs.forEach((input, i) => {
    const current = byKey.get(`${input.issuingAuthority}\u0000${input.licenceNumber}`);
    if (current !== undefined && current.erp_contact_id !== input.erpContactId) {
      problems.push({ line: i + 2, problem: `licence ${input.licenceNumber} (${input.issuingAuthority}) is registered to another prescriber` });
    } else if (current !== undefined && current.revoked_at !== null) {
      problems.push({ line: i + 2, problem: `licence ${input.licenceNumber} (${input.issuingAuthority}) was revoked and does not change` });
    }
    plan.push({ input, current });
  });
  if (problems.length > 0) {
    throw new LicenceImportError(`${String(problems.length)} problem(s) against the register; nothing was imported`, problems);
  }
  const created = plan.filter((p) => p.current === undefined).length;
  const unchanged = plan.filter((p) => p.current !== undefined && sameLicence(p.current, p.input)).length;
  const updated = plan.length - created - unchanged;
  if (opts.dryRun === true) {
    return { importId: null, sha256, rows: plan.length, created, updated, unchanged, dryRun: true };
  }
  try {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.hcp_licence_import (tenant_id, imported_by, reason, sha256, row_count, created, updated, unchanged)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [tenantId, actor, why, sha256, plan.length, created, updated, unchanged],
    );
    const importId = rows[0]!.id;
    for (const { input, current } of plan) {
      if (current === undefined) {
        const licence = await insertLicence(tx, tenantId, input, actor, "import", importId);
        await writeEvent(tx, tenantId, licence.id, "recorded", actor, why, importId, null, snapshot(licence));
      } else if (!sameLicence(current, input)) {
        const { rows: after } = await tx.query<HcpLicence>(
          `UPDATE crm.hcp_licence SET hcp_name = $2, country = $3, region = $4, specialty = $5,
                  valid_from = $6::date, valid_to = $7::date, document_reference = $8
            WHERE id = $1 RETURNING ${COLUMNS}`,
          [
            current.id,
            input.hcpName,
            input.country,
            input.region ?? null,
            input.specialty ?? null,
            input.validFrom,
            input.validTo ?? null,
            input.documentReference ?? null,
          ],
        );
        await writeEvent(tx, tenantId, current.id, "amended", actor, why, importId, snapshot(current), snapshot(after[0]!));
      }
    }
    return { importId, sha256, rows: plan.length, created, updated, unchanged, dryRun: false };
  } catch (err) {
    throw translateSampleError(err);
  }
}

// ---- expiry warnings --------------------------------------------------------------------------

export async function expiringLicences(tx: PoolClient, on: string, withinDays: number): Promise<readonly ExpiringLicence[]> {
  const { rows } = await tx.query<ExpiringLicence>(
    `SELECT licence_id, erp_contact_id, hcp_name, licence_number, issuing_authority, valid_to::text AS valid_to, days_left
       FROM crm.hcp_licences_expiring($1::date, $2) ORDER BY valid_to, hcp_name`,
    [on, withinDays],
  );
  return rows;
}

export interface LicenceWarningResult {
  readonly expiring: number;
  readonly notified: number;
}

/**
 * Warns before a licence runs out: the compliance officers, and the reps who own the
 * prescriber's account. Once per recipient per licence per end date, so a renewal that
 * moves the date warns again when the new date approaches, and nothing else does.
 */
export async function warnExpiringLicences(tx: PoolClient, tenantId: string, on: string): Promise<LicenceWarningResult> {
  const policy = await licencePolicy(tx);
  const expiring = await expiringLicences(tx, on, policy.warn_days);
  if (expiring.length === 0) return { expiring: 0, notified: 0 };
  const { rows: compliance } = await tx.query<{ rep_profile_id: string }>(
    `SELECT rep_profile_id FROM crm.role_holders('compliance', $1::date)`,
    [on],
  );
  let notified = 0;
  for (const licence of expiring) {
    const { rows: owners } = await tx.query<{ rep_profile_id: string }>(
      `SELECT DISTINCT o.rep_profile_id
         FROM crm.contact_snapshot c
         CROSS JOIN LATERAL crm.account_owners_on(c.erp_account_id::text, $2::date) o
        WHERE c.erp_contact_id = $1`,
      [licence.erp_contact_id, on],
    );
    const recipients = new Set([...compliance, ...owners].map((r) => r.rep_profile_id));
    for (const recipient of recipients) {
      const result = await raiseNotification(tx, tenantId, {
        recipientRepProfileId: recipient,
        kind: "hcp_licence_expiring",
        severity: licence.days_left <= 7 ? "warning" : "info",
        text: noticeText("hcp_licence_expiring", {
          hcpName: licence.hcp_name,
          licenceNumber: licence.licence_number,
          issuingAuthority: licence.issuing_authority,
          validTo: licence.valid_to,
          daysLeft: licence.days_left,
        }),
        dedupKey: `hcp_licence_expiring:${licence.licence_id}:${licence.valid_to}`,
        // The licence is the subject (0232): renewed, replaced, revoked or past, it settles.
        subjectTable: "crm.hcp_licence",
        subjectId: licence.licence_id,
        payload: { licenceId: licence.licence_id, erpContactId: licence.erp_contact_id, validTo: licence.valid_to },
      });
      if (result.created) notified += 1;
    }
  }
  return { expiring: expiring.length, notified };
}
