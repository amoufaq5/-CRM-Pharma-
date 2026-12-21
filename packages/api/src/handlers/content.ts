import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

import { ApiError, notFound } from "../problems.js";

/**
 * The content library (migrations 0140-0143, docs/ADR-0014): approved brochures, leaflets,
 * slide sequences and films a rep shows a doctor, the review that lets them reach a rep, and the
 * record of what was shown at a visit.
 *
 * A store module beside its routes, as the taxonomy is (ADR-0008): one caller, and every rule
 * that matters — the lifecycle, four eyes, the frozen draft, the chunk lengths, the hash, the
 * standing of a version at the moment it was shown — is in the database, so this file reads and
 * writes and translates the database's refusals into the API's problem kinds.
 */

export const CHUNK_SIZE = 524288;

export const CONTENT_KINDS = ["pdf", "slides", "image", "video"] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];
export const CONTENT_FILE_ROLES = ["document", "page", "video", "poster"] as const;
export const CONTENT_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "video/mp4",
  "video/webm",
] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

/** The caps 0141's CHECK holds, stated once for the routes so a refusal names the number. */
export function maxBytesFor(contentType: ContentType): number {
  if (contentType === "application/pdf") return 25 * 1024 * 1024;
  if (contentType === "video/mp4" || contentType === "video/webm") return 50 * 1024 * 1024;
  return 5 * 1024 * 1024;
}

/**
 * A database refusal, as the API answers it.
 *
 * The triggers raise `content-<reason>: <sentence>`. Every one of them is a well-formed request
 * the record's own state refuses — a conflict — except the few named here: a presentation at
 * somebody else's visit is answered like a visit that does not exist, because to this caller it
 * does not; a reviewer who wrote or submitted the version is refused as an actor.
 */
export function translateContentError(err: unknown): never {
  const e = err as { code?: string; message?: string; constraint?: string };
  const message = e.message ?? "";
  if (e.code === "23514" && e.constraint === "content_version_four_eyes") {
    throw new ApiError(
      "forbidden",
      "a version is reviewed by somebody other than the person who wrote it and the person who submitted it",
    );
  }
  if (e.code === "23505") {
    if (e.constraint === "content_item_code_key") throw new ApiError("conflict", "another item already uses this code");
    if (e.constraint === "uq_content_version_open") {
      throw new ApiError("conflict", "this item already has a version in draft or in review; finish that one first");
    }
    if (e.constraint === "content_file_position_key") {
      throw new ApiError("conflict", "this version already has a file in that role and position; remove it first");
    }
    if (e.constraint === "content_version_number_key") throw new ApiError("conflict", "that version number is taken");
  }
  const m = /^content-([a-z-]+): (.*)$/s.exec(message);
  if (m !== null) {
    const [, reason, sentence] = m as unknown as [string, string, string];
    if (reason === "presentation-not-your-visit") throw notFound("no such visit");
    if (reason === "version-not-found") throw notFound(sentence);
    if (reason === "version-transition") throw new ApiError("invalid_transition", sentence);
    throw new ApiError("conflict", sentence);
  }
  throw err;
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    translateContentError(err);
  }
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export interface ContentFileView {
  readonly id: string;
  readonly role: string;
  readonly position: number;
  readonly fileName: string | null;
  readonly contentType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly chunkSize: number;
  readonly chunkCount: number;
  readonly complete: boolean;
  readonly chunksUploaded: number;
}

export interface ContentVersionView {
  readonly id: string;
  readonly itemId: string;
  readonly versionNo: number;
  readonly status: string;
  /** `status`, with the calendar applied: `expired` and `scheduled` are derived, never stored. */
  readonly state: string;
  readonly title: string;
  readonly description: string | null;
  readonly changeSummary: string | null;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly audience: readonly string[];
  readonly externalVideoUrl: string | null;
  readonly createdBy: string;
  readonly createdByName: string;
  readonly createdAt: string;
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly decidedBy: string | null;
  readonly decidedByName: string | null;
  readonly decidedAt: string | null;
  readonly reviewNote: string | null;
  readonly approvedAt: string | null;
  readonly supersededAt: string | null;
  readonly withdrawnAt: string | null;
  readonly withdrawnReason: string | null;
  readonly products: ReadonlyArray<{ readonly erpItemId: string; readonly name: string | null }>;
  readonly areas: ReadonlyArray<{ readonly id: string; readonly code: string; readonly nameEn: string; readonly nameAr: string }>;
  readonly files: readonly ContentFileView[];
  /** What stops it being submitted or approved, in the database's own words; null when ready. */
  readonly unready: string | null;
}

export interface ContentItemView {
  readonly id: string;
  readonly code: string;
  readonly kind: string;
  readonly language: string;
  readonly createdAt: string;
  readonly versions: readonly ContentVersionView[];
}

const VERSION_SELECT = `
  SELECT v.id, v.item_id AS "itemId", v.version_no AS "versionNo", v.status,
         CASE WHEN v.status = 'approved' AND v.valid_until < current_date THEN 'expired'
              WHEN v.status = 'approved' AND v.valid_from > current_date THEN 'scheduled'
              ELSE v.status END AS state,
         v.title, v.description, v.change_summary AS "changeSummary",
         to_char(v.valid_from, 'YYYY-MM-DD') AS "validFrom", to_char(v.valid_until, 'YYYY-MM-DD') AS "validUntil",
         v.audience, v.external_video_url AS "externalVideoUrl",
         v.created_by AS "createdBy", cb.display_name AS "createdByName", v.created_at AS "createdAt",
         v.submitted_by AS "submittedBy", v.submitted_at AS "submittedAt",
         v.decided_by AS "decidedBy", db.display_name AS "decidedByName", v.decided_at AS "decidedAt",
         v.review_note AS "reviewNote", v.approved_at AS "approvedAt", v.superseded_at AS "supersededAt",
         v.withdrawn_at AS "withdrawnAt", v.withdrawn_reason AS "withdrawnReason",
         crm.content_version_unready(v.id) AS unready
    FROM crm.content_version v
    JOIN crm.rep_profile cb ON cb.tenant_id = v.tenant_id AND cb.id = v.created_by
    LEFT JOIN crm.rep_profile db ON db.tenant_id = v.tenant_id AND db.id = v.decided_by`;

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

async function filesOf(tx: PoolClient, versionIds: readonly string[], onlyComplete = false): Promise<Map<string, ContentFileView[]>> {
  const out = new Map<string, ContentFileView[]>();
  if (versionIds.length === 0) return out;
  const { rows } = await tx.query<{
    version_id: string; id: string; role: string; position: number; file_name: string | null; content_type: string;
    byte_size: string; sha256: string; chunk_size: number; chunk_count: number; completed_at: Date | null; uploaded: string;
  }>(
    `SELECT f.version_id, f.id, f.role, f.position, f.file_name, f.content_type, f.byte_size::text, f.sha256,
            f.chunk_size, f.chunk_count, f.completed_at,
            (SELECT count(*) FROM crm.content_chunk c WHERE c.tenant_id = f.tenant_id AND c.file_id = f.id)::text AS uploaded
       FROM crm.content_file f
      WHERE f.version_id = ANY($1::uuid[]) ${onlyComplete ? "AND f.completed_at IS NOT NULL" : ""}
      ORDER BY f.version_id, CASE f.role WHEN 'document' THEN 0 WHEN 'video' THEN 1 WHEN 'poster' THEN 2 ELSE 3 END, f.position`,
    [versionIds],
  );
  for (const r of rows) {
    const list = out.get(r.version_id) ?? [];
    list.push({
      id: r.id,
      role: r.role,
      position: r.position,
      fileName: r.file_name,
      contentType: r.content_type,
      byteSize: Number(r.byte_size),
      sha256: r.sha256,
      chunkSize: r.chunk_size,
      chunkCount: r.chunk_count,
      complete: r.completed_at !== null,
      chunksUploaded: Number(r.uploaded),
    });
    out.set(r.version_id, list);
  }
  return out;
}

async function tagsOf(
  tx: PoolClient,
  versionIds: readonly string[],
): Promise<{
  products: Map<string, { erpItemId: string; name: string | null }[]>;
  areas: Map<string, { id: string; code: string; nameEn: string; nameAr: string }[]>;
}> {
  const products = new Map<string, { erpItemId: string; name: string | null }[]>();
  const areas = new Map<string, { id: string; code: string; nameEn: string; nameAr: string }[]>();
  if (versionIds.length === 0) return { products, areas };
  const p = await tx.query<{ version_id: string; erp_item_id: string; name: string | null }>(
    `SELECT vp.version_id, vp.erp_item_id, ps.name
       FROM crm.content_version_product vp
       LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = vp.tenant_id AND ps.erp_item_id = vp.erp_item_id
      WHERE vp.version_id = ANY($1::uuid[]) ORDER BY ps.name NULLS LAST, vp.erp_item_id`,
    [versionIds],
  );
  for (const r of p.rows) {
    const list = products.get(r.version_id) ?? [];
    list.push({ erpItemId: r.erp_item_id, name: r.name });
    products.set(r.version_id, list);
  }
  const a = await tx.query<{ version_id: string; id: string; code: string; name_en: string; name_ar: string }>(
    `SELECT va.version_id, ta.id, ta.code, ta.name_en, ta.name_ar
       FROM crm.content_version_area va
       JOIN crm.therapeutic_area ta ON ta.tenant_id = va.tenant_id AND ta.id = va.area_id
      WHERE va.version_id = ANY($1::uuid[]) ORDER BY ta.code`,
    [versionIds],
  );
  for (const r of a.rows) {
    const list = areas.get(r.version_id) ?? [];
    list.push({ id: r.id, code: r.code, nameEn: r.name_en, nameAr: r.name_ar });
    areas.set(r.version_id, list);
  }
  return { products, areas };
}

type VersionRow = Omit<ContentVersionView, "products" | "areas" | "files"> & Record<string, unknown>;

async function versionsWhere(tx: PoolClient, where: string, params: unknown[]): Promise<ContentVersionView[]> {
  const { rows } = await tx.query<VersionRow>(`${VERSION_SELECT} WHERE ${where} ORDER BY v.item_id, v.version_no DESC`, params);
  const ids = rows.map((r) => r.id);
  const files = await filesOf(tx, ids);
  const { products, areas } = await tagsOf(tx, ids);
  return rows.map((r) => ({
    ...r,
    createdAt: iso(r.createdAt) ?? "",
    submittedAt: iso(r.submittedAt),
    decidedAt: iso(r.decidedAt),
    approvedAt: iso(r.approvedAt),
    supersededAt: iso(r.supersededAt),
    withdrawnAt: iso(r.withdrawnAt),
    products: products.get(r.id) ?? [],
    areas: areas.get(r.id) ?? [],
    files: files.get(r.id) ?? [],
  }));
}

// ---------------------------------------------------------------------------
// Authoring
// ---------------------------------------------------------------------------

export interface VersionInput {
  readonly title?: string | undefined;
  readonly description?: string | null | undefined;
  readonly changeSummary?: string | null | undefined;
  readonly validFrom?: string | undefined;
  readonly validUntil?: string | undefined;
  readonly audience?: readonly string[] | undefined;
  readonly externalVideoUrl?: string | null | undefined;
  readonly products?: readonly string[] | undefined;
  readonly areaIds?: readonly string[] | undefined;
}

async function setTags(tx: PoolClient, tenantId: string, versionId: string, input: VersionInput): Promise<void> {
  if (input.products !== undefined) {
    await tx.query("DELETE FROM crm.content_version_product WHERE version_id = $1", [versionId]);
    for (const p of new Set(input.products)) {
      await tx.query("INSERT INTO crm.content_version_product (tenant_id, version_id, erp_item_id) VALUES ($1, $2, $3)", [
        tenantId,
        versionId,
        p,
      ]);
    }
  }
  if (input.areaIds !== undefined) {
    await tx.query("DELETE FROM crm.content_version_area WHERE version_id = $1", [versionId]);
    for (const a of new Set(input.areaIds)) {
      const { rowCount } = await tx.query("SELECT 1 FROM crm.therapeutic_area WHERE id = $1", [a]);
      if (rowCount === 0) throw new ApiError("validation_failed", `no therapeutic area ${a}`, { areaIds: "unknown therapeutic area" });
      await tx.query("INSERT INTO crm.content_version_area (tenant_id, version_id, area_id) VALUES ($1, $2, $3)", [
        tenantId,
        versionId,
        a,
      ]);
    }
  }
}

export async function getItem(tx: PoolClient, itemId: string): Promise<ContentItemView> {
  const { rows } = await tx.query<{ id: string; code: string; kind: string; language: string; created_at: Date }>(
    "SELECT id, code, kind, language, created_at FROM crm.content_item WHERE id = $1",
    [itemId],
  );
  const item = rows[0];
  if (item === undefined) throw notFound("no such content item");
  const versions = await versionsWhere(tx, "v.item_id = $1", [itemId]);
  return { id: item.id, code: item.code, kind: item.kind, language: item.language, createdAt: iso(item.created_at) ?? "", versions };
}

export async function createItem(
  tx: PoolClient,
  tenantId: string,
  author: string,
  input: { code: string; kind: ContentKind; language: "en" | "ar" } & VersionInput & { title: string; validFrom: string; validUntil: string },
): Promise<ContentItemView> {
  return guarded(async () => {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.content_item (tenant_id, code, kind, language, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [tenantId, input.code, input.kind, input.language, author],
    );
    const itemId = rows[0]!.id;
    const v = await tx.query<{ id: string }>(
      `INSERT INTO crm.content_version (tenant_id, item_id, version_no, title, description, change_summary,
                                        valid_from, valid_until, audience, external_video_url, created_by)
       VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [
        tenantId,
        itemId,
        input.title,
        input.description ?? null,
        input.changeSummary ?? null,
        input.validFrom,
        input.validUntil,
        [...(input.audience ?? [])],
        input.externalVideoUrl ?? null,
        author,
      ],
    );
    await setTags(tx, tenantId, v.rows[0]!.id, input);
    return getItem(tx, itemId);
  });
}

export async function listItems(
  tx: PoolClient,
  filter: { q?: string | undefined; state?: string | undefined },
): Promise<ReadonlyArray<Omit<ContentItemView, "versions"> & { readonly latest: ContentVersionView | null; readonly current: ContentVersionView | null }>> {
  const params: unknown[] = [];
  let where = "true";
  if (filter.q !== undefined && filter.q !== "") {
    params.push(`%${filter.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    where = `(i.code ILIKE $1 OR EXISTS (SELECT 1 FROM crm.content_version x WHERE x.item_id = i.id AND x.title ILIKE $1))`;
  }
  const { rows } = await tx.query<{ id: string; code: string; kind: string; language: string; created_at: Date }>(
    `SELECT i.id, i.code, i.kind, i.language, i.created_at FROM crm.content_item i WHERE ${where} ORDER BY i.code LIMIT 500`,
    params,
  );
  const versions = await versionsWhere(tx, "v.item_id = ANY($1::uuid[])", [rows.map((r) => r.id)]);
  const out = rows.map((i) => {
    const mine = versions.filter((v) => v.itemId === i.id);
    return {
      id: i.id,
      code: i.code,
      kind: i.kind,
      language: i.language,
      createdAt: iso(i.created_at) ?? "",
      latest: mine[0] ?? null,
      current: mine.find((v) => v.status === "approved") ?? null,
    };
  });
  return filter.state === undefined ? out : out.filter((i) => i.latest?.state === filter.state || i.current?.state === filter.state);
}

export async function newVersion(tx: PoolClient, author: string, itemId: string, changeSummary: string | null): Promise<ContentItemView> {
  return guarded(async () => {
    const latest = await tx.query<{ id: string; version_no: number }>(
      "SELECT id, version_no FROM crm.content_version WHERE item_id = $1 ORDER BY version_no DESC LIMIT 1",
      [itemId],
    );
    const prev = latest.rows[0];
    if (prev === undefined) throw notFound("no such content item");
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.content_version (tenant_id, item_id, version_no, title, description, change_summary,
                                        valid_from, valid_until, audience, external_video_url, created_by)
       SELECT tenant_id, item_id, version_no + 1, title, description, $2, valid_from,
              valid_until, audience, external_video_url, $3
         FROM crm.content_version WHERE id = $1
       RETURNING id`,
      [prev.id, changeSummary, author],
    );
    const id = rows[0]!.id;
    await tx.query(
      `INSERT INTO crm.content_version_product (tenant_id, version_id, erp_item_id)
       SELECT tenant_id, $2, erp_item_id FROM crm.content_version_product WHERE version_id = $1`,
      [prev.id, id],
    );
    await tx.query(
      `INSERT INTO crm.content_version_area (tenant_id, version_id, area_id)
       SELECT tenant_id, $2, area_id FROM crm.content_version_area WHERE version_id = $1`,
      [prev.id, id],
    );
    return getItem(tx, itemId);
  });
}

async function versionItem(tx: PoolClient, versionId: string): Promise<{ itemId: string; status: string; createdBy: string; submittedBy: string | null }> {
  const { rows } = await tx.query<{ item_id: string; status: string; created_by: string; submitted_by: string | null }>(
    "SELECT item_id, status, created_by, submitted_by FROM crm.content_version WHERE id = $1",
    [versionId],
  );
  const r = rows[0];
  if (r === undefined) throw notFound("no such content version");
  return { itemId: r.item_id, status: r.status, createdBy: r.created_by, submittedBy: r.submitted_by };
}

export async function updateVersion(tx: PoolClient, tenantId: string, versionId: string, input: VersionInput): Promise<ContentItemView> {
  return guarded(async () => {
    const v = await versionItem(tx, versionId);
    const sets: string[] = [];
    const params: unknown[] = [versionId];
    const set = (col: string, value: unknown): void => {
      params.push(value);
      sets.push(`${col} = $${params.length}`);
    };
    if (input.title !== undefined) set("title", input.title);
    if (input.description !== undefined) set("description", input.description);
    if (input.changeSummary !== undefined) set("change_summary", input.changeSummary);
    if (input.validFrom !== undefined) set("valid_from", input.validFrom);
    if (input.validUntil !== undefined) set("valid_until", input.validUntil);
    if (input.audience !== undefined) set("audience", [...input.audience]);
    if (input.externalVideoUrl !== undefined) set("external_video_url", input.externalVideoUrl);
    if (sets.length > 0) await tx.query(`UPDATE crm.content_version SET ${sets.join(", ")} WHERE id = $1`, params);
    if (v.status !== "draft" && (input.products !== undefined || input.areaIds !== undefined)) {
      throw new ApiError("conflict", `version is ${v.status} — only a draft can be edited; start a new version`);
    }
    await setTags(tx, tenantId, versionId, input);
    return getItem(tx, v.itemId);
  });
}

export async function addFile(
  tx: PoolClient,
  tenantId: string,
  versionId: string,
  input: { role: string; position: number; fileName: string | null; contentType: ContentType; byteSize: number; sha256: string },
): Promise<ContentFileView> {
  return guarded(async () => {
    await versionItem(tx, versionId);
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.content_file (tenant_id, version_id, role, position, file_name, content_type, byte_size, sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [tenantId, versionId, input.role, input.position, input.fileName, input.contentType, input.byteSize, input.sha256],
    );
    return (await fileById(tx, rows[0]!.id))!;
  });
}

async function fileById(tx: PoolClient, fileId: string): Promise<(ContentFileView & { versionId: string }) | null> {
  const { rows } = await tx.query<{ version_id: string }>("SELECT version_id FROM crm.content_file WHERE id = $1", [fileId]);
  const r = rows[0];
  if (r === undefined) return null;
  const files = await filesOf(tx, [r.version_id]);
  const f = files.get(r.version_id)?.find((x) => x.id === fileId);
  return f === undefined ? null : { ...f, versionId: r.version_id };
}

export async function putChunk(tx: PoolClient, tenantId: string, fileId: string, n: number, bytes: Buffer): Promise<{ stored: boolean }> {
  return guarded(async () => {
    const existing = await tx.query<{ bytes: Buffer }>("SELECT bytes FROM crm.content_chunk WHERE file_id = $1 AND n = $2", [fileId, n]);
    const prior = existing.rows[0];
    if (prior !== undefined) {
      // A retried upload of the same bytes is the same chunk; different bytes under the same
      // index is a second file claiming the first one's place.
      if (Buffer.compare(prior.bytes, bytes) === 0) return { stored: false };
      throw new ApiError("conflict", `chunk ${n} is already uploaded with different bytes; remove the file and upload it again`);
    }
    const f = await tx.query("SELECT 1 FROM crm.content_file WHERE id = $1", [fileId]);
    if (f.rowCount === 0) throw notFound("no such file");
    await tx.query("INSERT INTO crm.content_chunk (tenant_id, file_id, n, bytes) VALUES ($1, $2, $3, $4)", [tenantId, fileId, n, bytes]);
    return { stored: true };
  });
}

export async function completeFile(tx: PoolClient, fileId: string): Promise<ContentFileView> {
  return guarded(async () => {
    const f = await fileById(tx, fileId);
    if (f === null) throw notFound("no such file");
    if (!f.complete) await tx.query("UPDATE crm.content_file SET completed_at = now() WHERE id = $1", [fileId]);
    return (await fileById(tx, fileId))!;
  });
}

export async function removeFile(tx: PoolClient, fileId: string): Promise<void> {
  return guarded(async () => {
    const { rowCount } = await tx.query("DELETE FROM crm.content_file WHERE id = $1", [fileId]);
    if (rowCount === 0) throw notFound("no such file");
  });
}

export async function submitVersion(tx: PoolClient, versionId: string, submitter: string): Promise<ContentItemView> {
  return guarded(async () => {
    const v = await versionItem(tx, versionId);
    await tx.query("UPDATE crm.content_version SET status = 'in_review', submitted_by = $2, submitted_at = now() WHERE id = $1", [
      versionId,
      submitter,
    ]);
    return getItem(tx, v.itemId);
  });
}

export async function approveVersion(tx: PoolClient, versionId: string, reviewer: string, note: string | null): Promise<ContentItemView & { superseded: string | null }> {
  return guarded(async () => {
    const v = await versionItem(tx, versionId);
    const { rows } = await tx.query<{ old: string | null }>("SELECT crm.approve_content_version($1, $2, $3) AS old", [versionId, reviewer, note]);
    return { ...(await getItem(tx, v.itemId)), superseded: rows[0]?.old ?? null };
  });
}

export async function returnVersion(tx: PoolClient, versionId: string, reviewer: string, reason: string): Promise<ContentItemView> {
  return guarded(async () => {
    const v = await versionItem(tx, versionId);
    await tx.query(
      "UPDATE crm.content_version SET status = 'draft', decided_by = $2, decided_at = now(), review_note = $3 WHERE id = $1",
      [versionId, reviewer, reason],
    );
    return getItem(tx, v.itemId);
  });
}

export async function withdrawVersion(tx: PoolClient, versionId: string, actor: string, reason: string): Promise<ContentItemView> {
  return guarded(async () => {
    const v = await versionItem(tx, versionId);
    await tx.query(
      "UPDATE crm.content_version SET status = 'withdrawn', withdrawn_by = $2, withdrawn_at = now(), withdrawn_reason = $3 WHERE id = $1",
      [versionId, actor, reason],
    );
    return getItem(tx, v.itemId);
  });
}

export async function reviewQueue(tx: PoolClient, reviewer: string): Promise<ReadonlyArray<ContentVersionView & { code: string; kind: string; language: string; mayDecide: boolean }>> {
  const versions = await versionsWhere(tx, "v.status = 'in_review'", []);
  const items = await tx.query<{ id: string; code: string; kind: string; language: string }>(
    "SELECT id, code, kind, language FROM crm.content_item WHERE id = ANY($1::uuid[])",
    [versions.map((v) => v.itemId)],
  );
  const byId = new Map(items.rows.map((i) => [i.id, i]));
  return versions.map((v) => {
    const i = byId.get(v.itemId)!;
    return { ...v, code: i.code, kind: i.kind, language: i.language, mayDecide: v.createdBy !== reviewer && v.submittedBy !== reviewer };
  });
}

export async function reviewEvents(tx: PoolClient, versionId: string): Promise<ReadonlyArray<Record<string, unknown>>> {
  const { rows } = await tx.query(
    `SELECT e.event, e.actor, r.display_name AS "actorName", e.note, e.at
       FROM crm.content_review_event e LEFT JOIN crm.rep_profile r ON r.tenant_id = e.tenant_id AND r.id = e.actor
      WHERE e.version_id = $1 ORDER BY e.seq`,
    [versionId],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// The rep's library
// ---------------------------------------------------------------------------

export interface LibraryEntry {
  readonly itemId: string;
  readonly code: string;
  readonly kind: string;
  readonly language: string;
  readonly versionId: string;
  readonly versionNo: number;
  readonly title: string;
  readonly description: string | null;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly audience: readonly string[];
  readonly externalVideoUrl: string | null;
  readonly approvedAt: string;
  readonly products: ReadonlyArray<{ readonly erpItemId: string; readonly name: string | null }>;
  readonly areas: ReadonlyArray<{ readonly id: string; readonly code: string; readonly nameEn: string; readonly nameAr: string }>;
  readonly files: readonly ContentFileView[];
  readonly totalBytes: number;
  /** About a product on one of the caller's live call plans, or an area one of those is in. */
  readonly relevant: boolean;
}

/**
 * What a rep may show today: every approved version whose dates cover today, with what it is
 * about and its files. `relevant` marks the ones about the rep's own products — from their live
 * call plans, the only statement of "what this rep details" this CRM has until the sales
 * structure (lines) lands. A rep with no call-plan product sees everything as relevant rather
 * than an empty library, and `relevanceBasis` says which happened.
 */
export async function library(tx: PoolClient, repProfileId: string): Promise<{
  asOf: string;
  relevanceBasis: "call_plans" | "none";
  data: readonly LibraryEntry[];
}> {
  const today = await tx.query<{ d: string }>("SELECT to_char(current_date, 'YYYY-MM-DD') AS d");
  const planProducts = await tx.query<{ erp_item_id: string }>(
    `SELECT DISTINCT cpp.erp_item_id
       FROM crm.call_plan cp
       JOIN crm.cycle c ON c.tenant_id = cp.tenant_id AND c.id = cp.cycle_id
       JOIN crm.call_plan_product cpp ON cpp.tenant_id = cp.tenant_id AND cpp.call_plan_id = cp.id
      WHERE cp.rep_profile_id = $1 AND cp.status IN ('draft', 'submitted', 'approved') AND c.status <> 'closed'`,
    [repProfileId],
  );
  const mine = planProducts.rows.map((r) => r.erp_item_id);
  const myAreas = await tx.query<{ area_id: string }>(
    `SELECT DISTINCT tc.area_id
       FROM crm.product_classification pc JOIN crm.therapeutic_class tc ON tc.tenant_id = pc.tenant_id AND tc.id = pc.class_id
      WHERE pc.erp_item_id = ANY($1::text[])`,
    [mine],
  );
  const areaSet = new Set(myAreas.rows.map((r) => r.area_id));
  const productSet = new Set(mine);

  const versions = await versionsWhere(tx, "v.status = 'approved' AND current_date BETWEEN v.valid_from AND v.valid_until", []);
  const items = await tx.query<{ id: string; code: string; kind: string; language: string }>(
    "SELECT id, code, kind, language FROM crm.content_item WHERE id = ANY($1::uuid[])",
    [versions.map((v) => v.itemId)],
  );
  const byId = new Map(items.rows.map((i) => [i.id, i]));
  const data = versions
    .map((v): LibraryEntry => {
      const i = byId.get(v.itemId)!;
      const files = v.files.filter((f) => f.complete);
      return {
        itemId: v.itemId,
        code: i.code,
        kind: i.kind,
        language: i.language,
        versionId: v.id,
        versionNo: v.versionNo,
        title: v.title,
        description: v.description,
        validFrom: v.validFrom,
        validUntil: v.validUntil,
        audience: v.audience,
        externalVideoUrl: v.externalVideoUrl,
        approvedAt: v.approvedAt ?? "",
        products: v.products,
        areas: v.areas,
        files,
        totalBytes: files.reduce((s, f) => s + f.byteSize, 0),
        relevant: mine.length === 0 || v.products.some((p) => productSet.has(p.erpItemId)) || v.areas.some((a) => areaSet.has(a.id)),
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));
  return { asOf: today.rows[0]!.d, relevanceBasis: mine.length === 0 ? "none" : "call_plans", data };
}

/**
 * One chunk of a file, for a reader entitled to it: a rep reads only files of a version that is
 * approved and in date today; marketing and compliance read any (they review drafts).
 */
export async function readChunk(
  tx: PoolClient,
  fileId: string,
  n: number,
  reviewer: boolean,
): Promise<{ fileId: string; n: number; chunkCount: number; contentType: string; base64: string }> {
  const { rows } = await tx.query<{ chunk_count: number; content_type: string; servable: boolean; bytes: Buffer | null }>(
    `SELECT f.chunk_count, f.content_type,
            (f.completed_at IS NOT NULL AND v.status = 'approved' AND current_date BETWEEN v.valid_from AND v.valid_until) AS servable,
            c.bytes
       FROM crm.content_file f
       JOIN crm.content_version v ON v.tenant_id = f.tenant_id AND v.id = f.version_id
       LEFT JOIN crm.content_chunk c ON c.tenant_id = f.tenant_id AND c.file_id = f.id AND c.n = $2
      WHERE f.id = $1`,
    [fileId, n],
  );
  const r = rows[0];
  // "No such file" and "not one you may read" are one answer: a rep has no business learning
  // that a withdrawn or draft file exists.
  if (r === undefined || (!r.servable && !reviewer)) throw notFound("no such file");
  if (r.bytes === null) throw notFound(`chunk ${n} of this file is not uploaded`);
  return { fileId, n, chunkCount: r.chunk_count, contentType: r.content_type, base64: r.bytes.toString("base64") };
}

// ---------------------------------------------------------------------------
// Presentations
// ---------------------------------------------------------------------------

export interface PresentationInput {
  readonly id: string;
  readonly visitId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly slides: ReadonlyArray<{ readonly versionId: string; readonly page: number | null; readonly shownMs: number }>;
}

/** The canonical bytes a presentation's hash commits to: instants normalised, order kept. */
export function presentationDigest(p: PresentationInput): string {
  const canonical = JSON.stringify([
    p.id,
    p.visitId,
    new Date(p.startedAt).toISOString(),
    new Date(p.endedAt).toISOString(),
    p.slides.map((s) => [s.versionId, s.page, s.shownMs]),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

export async function recordPresentation(
  tx: PoolClient,
  tenantId: string,
  repProfileId: string,
  input: PresentationInput,
): Promise<{ replayed: boolean; presentation: Record<string, unknown> }> {
  return guarded(async () => {
    const digest = presentationDigest(input);
    const existing = await tx.query<{ body_sha256: string; rep_profile_id: string }>(
      "SELECT body_sha256, rep_profile_id FROM crm.content_presentation WHERE id = $1",
      [input.id],
    );
    const prior = existing.rows[0];
    if (prior !== undefined) {
      if (prior.rep_profile_id !== repProfileId || prior.body_sha256 !== digest) {
        throw new ApiError("conflict", "a different presentation is already recorded under this id; a presentation is never changed once recorded");
      }
      return { replayed: true, presentation: (await presentationsWhere(tx, "p.id = $1", [input.id]))[0]! };
    }
    const visit = await tx.query("SELECT 1 FROM crm.visit WHERE id = $1", [input.visitId]);
    if (visit.rowCount === 0) throw notFound("no such visit");
    const versions = await tx.query<{ id: string }>("SELECT id FROM crm.content_version WHERE id = ANY($1::uuid[])", [
      [...new Set(input.slides.map((s) => s.versionId))],
    ]);
    if (versions.rows.length !== new Set(input.slides.map((s) => s.versionId)).size) {
      throw new ApiError("validation_failed", "a slide names a version this tenant does not have", { slides: "unknown version" });
    }
    await tx.query(
      `INSERT INTO crm.content_presentation (id, tenant_id, rep_profile_id, visit_id, started_at, ended_at, body_sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [input.id, tenantId, repProfileId, input.visitId, input.startedAt, input.endedAt, digest],
    );
    let position = 0;
    for (const s of input.slides) {
      position += 1;
      await tx.query(
        `INSERT INTO crm.content_presentation_slide (tenant_id, presentation_id, position, version_id, page, shown_ms, standing)
         VALUES ($1, $2, $3, $4, $5, $6, 'not_approved')`,
        [tenantId, input.id, position, s.versionId, s.page, s.shownMs],
      );
    }
    return { replayed: false, presentation: (await presentationsWhere(tx, "p.id = $1", [input.id]))[0]! };
  });
}

export async function presentationsWhere(tx: PoolClient, where: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  const { rows } = await tx.query<{
    id: string; visit_id: string; rep_profile_id: string; rep_name: string; started_at: Date; ended_at: Date; recorded_at: Date;
  }>(
    `SELECT p.id, p.visit_id, p.rep_profile_id, r.display_name AS rep_name, p.started_at, p.ended_at, p.recorded_at
       FROM crm.content_presentation p JOIN crm.rep_profile r ON r.tenant_id = p.tenant_id AND r.id = p.rep_profile_id
      WHERE ${where} ORDER BY p.started_at`,
    params,
  );
  if (rows.length === 0) return [];
  const slides = await tx.query<{
    presentation_id: string; position: number; version_id: string; page: number | null; shown_ms: number; standing: string;
    code: string; title: string; version_no: number; kind: string;
  }>(
    `SELECT s.presentation_id, s.position, s.version_id, s.page, s.shown_ms, s.standing, i.code, v.title, v.version_no, i.kind
       FROM crm.content_presentation_slide s
       JOIN crm.content_version v ON v.tenant_id = s.tenant_id AND v.id = s.version_id
       JOIN crm.content_item i ON i.tenant_id = v.tenant_id AND i.id = v.item_id
      WHERE s.presentation_id = ANY($1::uuid[]) ORDER BY s.presentation_id, s.position`,
    [rows.map((r) => r.id)],
  );
  return rows.map((p) => {
    const mine = slides.rows.filter((s) => s.presentation_id === p.id);
    return {
      id: p.id,
      visitId: p.visit_id,
      repProfileId: p.rep_profile_id,
      repName: p.rep_name,
      startedAt: iso(p.started_at),
      endedAt: iso(p.ended_at),
      recordedAt: iso(p.recorded_at),
      totalMs: mine.reduce((s, x) => s + x.shown_ms, 0),
      flagged: mine.some((x) => x.standing !== "approved"),
      slides: mine.map((s) => ({
        position: s.position,
        versionId: s.version_id,
        code: s.code,
        title: s.title,
        versionNo: s.version_no,
        kind: s.kind,
        page: s.page,
        shownMs: s.shown_ms,
        standing: s.standing,
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// The usage report
// ---------------------------------------------------------------------------

/**
 * Which material was shown, how often and for how long, by item, by product and by territory.
 *
 * `reps` is who the caller may see: their own id for `own`, everyone they supervise for `team`,
 * and NULL — the whole tenant — for marketing and compliance. A presentation counts under every
 * product its version names and under the territory its rep was assigned to on the day.
 */
export async function usageReport(
  tx: PoolClient,
  opts: { from: string; to: string; reps: readonly string[] | null },
): Promise<Record<string, unknown>> {
  const base = `
    WITH s AS (
      SELECT s.*, p.rep_profile_id, p.visit_id, p.started_at
        FROM crm.content_presentation_slide s
        JOIN crm.content_presentation p ON p.tenant_id = s.tenant_id AND p.id = s.presentation_id
       WHERE (p.started_at AT TIME ZONE 'UTC')::date BETWEEN $1::date AND $2::date
         AND ($3::uuid[] IS NULL OR p.rep_profile_id = ANY($3::uuid[]))
    )`;
  const params = [opts.from, opts.to, opts.reps === null ? null : [...opts.reps]];
  const byItem = await tx.query(
    `${base}
     SELECT i.id AS "itemId", i.code, i.kind, i.language,
            (SELECT v2.title FROM crm.content_version v2 WHERE v2.item_id = i.id ORDER BY v2.version_no DESC LIMIT 1) AS title,
            count(DISTINCT s.presentation_id)::int AS presentations, count(DISTINCT s.visit_id)::int AS visits,
            count(DISTINCT s.rep_profile_id)::int AS reps, sum(s.shown_ms)::bigint AS "shownMs",
            (sum(s.shown_ms) / greatest(count(DISTINCT s.presentation_id), 1))::bigint AS "avgMsPerPresentation",
            count(DISTINCT s.page) FILTER (WHERE s.page IS NOT NULL)::int AS "pagesShown",
            count(DISTINCT s.presentation_id) FILTER (WHERE s.standing <> 'approved')::int AS flagged
       FROM s JOIN crm.content_version v ON v.tenant_id = s.tenant_id AND v.id = s.version_id
              JOIN crm.content_item i ON i.tenant_id = v.tenant_id AND i.id = v.item_id
      GROUP BY i.id, i.code, i.kind, i.language
      ORDER BY presentations DESC, "shownMs" DESC, i.code`,
    params,
  );
  const byPage = await tx.query(
    `${base}
     SELECT i.code, v.version_no AS "versionNo", s.page, count(*)::int AS views, sum(s.shown_ms)::bigint AS "shownMs"
       FROM s JOIN crm.content_version v ON v.tenant_id = s.tenant_id AND v.id = s.version_id
              JOIN crm.content_item i ON i.tenant_id = v.tenant_id AND i.id = v.item_id
      WHERE s.page IS NOT NULL
      GROUP BY i.code, v.version_no, s.page ORDER BY i.code, v.version_no, s.page`,
    params,
  );
  const byProduct = await tx.query(
    `${base}
     SELECT vp.erp_item_id AS "erpItemId", ps.name,
            count(DISTINCT s.presentation_id)::int AS presentations, sum(s.shown_ms)::bigint AS "shownMs"
       FROM s JOIN crm.content_version_product vp ON vp.tenant_id = s.tenant_id AND vp.version_id = s.version_id
              LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = vp.tenant_id AND ps.erp_item_id = vp.erp_item_id
      GROUP BY vp.erp_item_id, ps.name ORDER BY presentations DESC, vp.erp_item_id`,
    params,
  );
  const byTerritory = await tx.query(
    `${base}
     SELECT t.id AS "territoryId", t.code, t.name,
            count(DISTINCT s.presentation_id)::int AS presentations, sum(s.shown_ms)::bigint AS "shownMs"
       FROM s JOIN crm.territory_assignment ta
              ON ta.tenant_id = s.tenant_id AND ta.rep_profile_id = s.rep_profile_id AND ta.role = 'primary'
             AND ta.valid_from <= (s.started_at AT TIME ZONE 'UTC')::date
             AND (ta.valid_to IS NULL OR ta.valid_to >= (s.started_at AT TIME ZONE 'UTC')::date)
            JOIN crm.territory t ON t.tenant_id = ta.tenant_id AND t.id = ta.territory_id
      GROUP BY t.id, t.code, t.name ORDER BY presentations DESC, t.code`,
    params,
  );
  const totals = await tx.query(
    `${base}
     SELECT count(DISTINCT s.presentation_id)::int AS presentations, count(DISTINCT s.visit_id)::int AS visits,
            count(DISTINCT s.rep_profile_id)::int AS reps, coalesce(sum(s.shown_ms), 0)::bigint AS "shownMs",
            count(DISTINCT s.presentation_id) FILTER (WHERE s.standing <> 'approved')::int AS flagged
       FROM s`,
    params,
  );
  const num = (rows: Record<string, unknown>[]): Record<string, unknown>[] =>
    rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && /Ms$/.test(k) ? Number(v) : v])));
  return {
    byItem: num(byItem.rows),
    byPage: num(byPage.rows),
    byProduct: num(byProduct.rows),
    byTerritory: num(byTerritory.rows),
    totals: num(totals.rows)[0] ?? {},
  };
}
