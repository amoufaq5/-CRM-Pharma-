import type { PoolClient } from "pg";

/**
 * The CRM's therapeutic taxonomy (migration 0094, docs/ADR-0008, risk R5).
 *
 * The ERP's `Item` carries a free-text `category` and nothing a pharma field force plans
 * against, so the CRM owns how products are grouped for engagement: areas, the classes within
 * them, and which ERP item belongs to which class. Every write here runs inside an attribution
 * block the route opens (0061) — one signature, not four eyes, for the reason 0094 states.
 *
 * A store module, not a package, deliberately: it has one caller (the routes beside it) and no
 * process other than the API reads it. The report and the plan emphasis are SQL so that the API
 * and a future export cannot disagree about which product counts under which area.
 */

/** Refused because of the taxonomy's own state: a duplicate code, or a retired parent. */
export class TaxonomyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaxonomyConflictError";
  }
}

/** The area, class or product named does not exist in this tenant (RLS makes "another tenant's" the same answer). */
export class TaxonomyNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaxonomyNotFoundError";
  }
}

/** The same rule the database's CHECK applies, stated once for the routes' schema. */
export const TAXONOMY_CODE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;

export interface TherapeuticArea {
  readonly id: string;
  readonly code: string;
  readonly nameEn: string;
  readonly nameAr: string;
  readonly active: boolean;
  readonly updatedAt: string;
}

export interface TherapeuticClass extends TherapeuticArea {
  readonly areaId: string;
}

export interface TaxonomyTree {
  readonly areas: ReadonlyArray<
    TherapeuticArea & {
      readonly products: number;
      readonly classes: ReadonlyArray<TherapeuticClass & { readonly products: number }>;
    }
  >;
  /** Products in the ERP mirror filed under no class — what an administrator has left to do. */
  readonly unclassified: number;
}

interface AreaRow {
  id: string;
  code: string;
  name_en: string;
  name_ar: string;
  active: boolean;
  updated_at: Date;
}
interface ClassRow extends AreaRow {
  area_id: string;
}

const areaOf = (r: AreaRow): TherapeuticArea => ({
  id: r.id,
  code: r.code,
  nameEn: r.name_en,
  nameAr: r.name_ar,
  active: r.active,
  updatedAt: r.updated_at.toISOString(),
});
const classOf = (r: ClassRow): TherapeuticClass => ({ ...areaOf(r), areaId: r.area_id });

/**
 * Turns the database's refusals into the two errors the API maps. A duplicate code is a
 * conflict naming the code; the retired-parent triggers already speak a sentence, which is kept.
 */
async function translated<T>(fn: () => Promise<T>, what: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const e = err as { code?: string; message?: string; constraint?: string };
    if (e.code === "23505") {
      throw new TaxonomyConflictError(`${what}: that code is already used in this tenant`);
    }
    if (typeof e.message === "string" && e.message.startsWith("taxonomy-")) {
      throw new TaxonomyConflictError(e.message.replace(/^taxonomy-[a-z-]+: /, ""));
    }
    if (e.code === "23503") {
      throw new TaxonomyNotFoundError(`${what}: the parent it names does not exist`);
    }
    throw err;
  }
}

export async function taxonomyTree(tx: PoolClient): Promise<TaxonomyTree> {
  const areas = await tx.query<AreaRow & { products: string }>(
    `SELECT a.id, a.code, a.name_en, a.name_ar, a.active, a.updated_at,
            (SELECT count(*) FROM crm.product_classification pc
               JOIN crm.therapeutic_class c ON c.tenant_id = pc.tenant_id AND c.id = pc.class_id
              WHERE c.area_id = a.id) AS products
       FROM crm.therapeutic_area a
      ORDER BY a.active DESC, a.code`,
  );
  const classes = await tx.query<ClassRow & { products: string }>(
    `SELECT c.id, c.area_id, c.code, c.name_en, c.name_ar, c.active, c.updated_at,
            (SELECT count(*) FROM crm.product_classification pc WHERE pc.class_id = c.id) AS products
       FROM crm.therapeutic_class c
      ORDER BY c.active DESC, c.code`,
  );
  const { rows: un } = await tx.query<{ n: string }>(
    `SELECT count(*) AS n FROM crm.product_snapshot ps
      WHERE NOT EXISTS (SELECT 1 FROM crm.product_classification pc
                         WHERE pc.tenant_id = ps.tenant_id AND pc.erp_item_id = ps.erp_item_id
                           AND pc.class_id IS NOT NULL)`,
  );
  return {
    areas: areas.rows.map((a) => ({
      ...areaOf(a),
      products: Number(a.products),
      classes: classes.rows
        .filter((c) => c.area_id === a.id)
        .map((c) => ({ ...classOf(c), products: Number(c.products) })),
    })),
    unclassified: Number(un[0]?.n ?? 0),
  };
}

export async function createArea(
  tx: PoolClient,
  tenantId: string,
  input: { readonly code: string; readonly nameEn: string; readonly nameAr: string },
): Promise<TherapeuticArea> {
  return translated(async () => {
    const { rows } = await tx.query<AreaRow>(
      `INSERT INTO crm.therapeutic_area (tenant_id, code, name_en, name_ar)
       VALUES ($1, $2, $3, $4)
       RETURNING id, code, name_en, name_ar, active, updated_at`,
      [tenantId, input.code, input.nameEn.trim(), input.nameAr.trim()],
    );
    return areaOf(rows[0]!);
  }, `therapeutic area ${input.code}`);
}

export async function updateArea(
  tx: PoolClient,
  id: string,
  patch: { readonly nameEn?: string; readonly nameAr?: string; readonly active?: boolean },
): Promise<TherapeuticArea> {
  return translated(async () => {
    const { rows } = await tx.query<AreaRow>(
      `UPDATE crm.therapeutic_area
          SET name_en = COALESCE($2, name_en), name_ar = COALESCE($3, name_ar),
              active = COALESCE($4, active), updated_at = now()
        WHERE id = $1
        RETURNING id, code, name_en, name_ar, active, updated_at`,
      [id, patch.nameEn?.trim() ?? null, patch.nameAr?.trim() ?? null, patch.active ?? null],
    );
    if (rows[0] === undefined) throw new TaxonomyNotFoundError(`no therapeutic area ${id}`);
    return areaOf(rows[0]);
  }, "therapeutic area");
}

export async function createClass(
  tx: PoolClient,
  tenantId: string,
  input: { readonly areaId: string; readonly code: string; readonly nameEn: string; readonly nameAr: string },
): Promise<TherapeuticClass> {
  await requireArea(tx, input.areaId);
  return translated(async () => {
    const { rows } = await tx.query<ClassRow>(
      `INSERT INTO crm.therapeutic_class (tenant_id, area_id, code, name_en, name_ar)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, area_id, code, name_en, name_ar, active, updated_at`,
      [tenantId, input.areaId, input.code, input.nameEn.trim(), input.nameAr.trim()],
    );
    return classOf(rows[0]!);
  }, `therapeutic class ${input.code}`);
}

export async function updateClass(
  tx: PoolClient,
  id: string,
  patch: { readonly areaId?: string; readonly nameEn?: string; readonly nameAr?: string; readonly active?: boolean },
): Promise<TherapeuticClass> {
  if (patch.areaId !== undefined) await requireArea(tx, patch.areaId);
  return translated(async () => {
    const { rows } = await tx.query<ClassRow>(
      `UPDATE crm.therapeutic_class
          SET area_id = COALESCE($2, area_id), name_en = COALESCE($3, name_en),
              name_ar = COALESCE($4, name_ar), active = COALESCE($5, active)
        WHERE id = $1
        RETURNING id, area_id, code, name_en, name_ar, active, updated_at`,
      [id, patch.areaId ?? null, patch.nameEn?.trim() ?? null, patch.nameAr?.trim() ?? null, patch.active ?? null],
    );
    if (rows[0] === undefined) throw new TaxonomyNotFoundError(`no therapeutic class ${id}`);
    return classOf(rows[0]);
  }, "therapeutic class");
}

async function requireArea(tx: PoolClient, id: string): Promise<void> {
  const { rows } = await tx.query("SELECT 1 FROM crm.therapeutic_area WHERE id = $1", [id]);
  if (rows.length === 0) throw new TaxonomyNotFoundError(`no therapeutic area ${id}`);
}

/**
 * Files an ERP item under a class, or (with `null`) records that it is filed under none.
 *
 * The item must be in the ERP mirror NOW: classifying an id the CRM has never seen would let a
 * typo become a row no report could ever name. It need not STAY there — 0094 deliberately has no
 * foreign key to the snapshot, so an item the ERP later drops keeps its history.
 */
export async function classifyProduct(
  tx: PoolClient,
  tenantId: string,
  erpItemId: string,
  classId: string | null,
): Promise<{ readonly erpItemId: string; readonly classId: string | null }> {
  const { rows: seen } = await tx.query("SELECT 1 FROM crm.product_snapshot WHERE erp_item_id = $1", [erpItemId]);
  if (seen.length === 0) {
    throw new TaxonomyNotFoundError(`no product ${erpItemId} in the ERP mirror; sync products before classifying it`);
  }
  if (classId !== null) {
    const { rows } = await tx.query("SELECT 1 FROM crm.therapeutic_class WHERE id = $1", [classId]);
    if (rows.length === 0) throw new TaxonomyNotFoundError(`no therapeutic class ${classId}`);
  }
  return translated(async () => {
    await tx.query(
      `INSERT INTO crm.product_classification (tenant_id, erp_item_id, class_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, erp_item_id) DO UPDATE SET class_id = EXCLUDED.class_id
       WHERE crm.product_classification.class_id IS DISTINCT FROM EXCLUDED.class_id`,
      [tenantId, erpItemId, classId],
    );
    return { erpItemId, classId };
  }, `product ${erpItemId}`);
}

export interface ClassifiedProduct {
  readonly erpItemId: string;
  readonly sku: string | null;
  readonly name: string | null;
  /** False for an item classified while the ERP had it and dropped by the ERP since. */
  readonly inMirror: boolean;
  readonly classId: string | null;
  readonly classCode: string | null;
  readonly areaId: string | null;
  readonly areaCode: string | null;
}

/** Products with their classification. `unclassified` lists only what is left to file. */
export async function listProducts(
  tx: PoolClient,
  filter: { readonly areaId?: string; readonly classId?: string; readonly unclassified?: boolean; readonly limit: number },
): Promise<readonly ClassifiedProduct[]> {
  const { rows } = await tx.query<{
    erp_item_id: string;
    sku: string | null;
    name: string | null;
    in_mirror: boolean;
    class_id: string | null;
    class_code: string | null;
    area_id: string | null;
    area_code: string | null;
  }>(
    `SELECT COALESCE(ps.erp_item_id, pc.erp_item_id) AS erp_item_id, ps.sku, ps.name,
            ps.erp_item_id IS NOT NULL AS in_mirror,
            c.id AS class_id, c.code AS class_code, a.id AS area_id, a.code AS area_code
       FROM crm.product_snapshot ps
       FULL OUTER JOIN crm.product_classification pc
         ON pc.tenant_id = ps.tenant_id AND pc.erp_item_id = ps.erp_item_id
       LEFT JOIN crm.therapeutic_class c ON c.tenant_id = pc.tenant_id AND c.id = pc.class_id
       LEFT JOIN crm.therapeutic_area a ON a.tenant_id = c.tenant_id AND a.id = c.area_id
      WHERE ($1::uuid IS NULL OR a.id = $1)
        AND ($2::uuid IS NULL OR c.id = $2)
        AND (NOT $3 OR (c.id IS NULL AND ps.erp_item_id IS NOT NULL))
      ORDER BY ps.name NULLS LAST, COALESCE(ps.erp_item_id, pc.erp_item_id)
      LIMIT $4`,
    [filter.areaId ?? null, filter.classId ?? null, filter.unclassified === true, filter.limit],
  );
  return rows.map((r) => ({
    erpItemId: r.erp_item_id,
    sku: r.sku,
    name: r.name,
    inMirror: r.in_mirror,
    classId: r.class_id,
    classCode: r.class_code,
    areaId: r.area_id,
    areaCode: r.area_code,
  }));
}

export interface AreaShare {
  /** Null for the products filed under no area. */
  readonly areaId: string | null;
  readonly code: string | null;
  readonly nameEn: string | null;
  readonly nameAr: string | null;
}

/**
 * A call plan's product emphasis by therapeutic area: how many of its products, and how early in
 * the detailing order, fall in each area. Position matters (0015: "the first product discussed
 * gets the attention"), so the lowest position is reported beside the count.
 */
export async function planEmphasis(
  tx: PoolClient,
  planId: string,
): Promise<{
  readonly products: ReadonlyArray<{ readonly erpItemId: string; readonly position: number; readonly name: string | null; readonly classCode: string | null } & AreaShare>;
  readonly areas: ReadonlyArray<AreaShare & { readonly products: number; readonly firstPosition: number; readonly share: number }>;
}> {
  const { rows } = await tx.query<{
    erp_item_id: string;
    position: number;
    name: string | null;
    class_code: string | null;
    area_id: string | null;
    area_code: string | null;
    name_en: string | null;
    name_ar: string | null;
  }>(
    `SELECT cpp.erp_item_id, cpp.position, ps.name, c.code AS class_code,
            a.id AS area_id, a.code AS area_code, a.name_en, a.name_ar
       FROM crm.call_plan_product cpp
       LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = cpp.tenant_id AND ps.erp_item_id = cpp.erp_item_id
       LEFT JOIN crm.product_classification pc ON pc.tenant_id = cpp.tenant_id AND pc.erp_item_id = cpp.erp_item_id
       LEFT JOIN crm.therapeutic_class c ON c.tenant_id = pc.tenant_id AND c.id = pc.class_id
       LEFT JOIN crm.therapeutic_area a ON a.tenant_id = c.tenant_id AND a.id = c.area_id
      WHERE cpp.call_plan_id = $1
      ORDER BY cpp.position`,
    [planId],
  );
  const products = rows.map((r) => ({
    erpItemId: r.erp_item_id,
    position: r.position,
    name: r.name,
    classCode: r.class_code,
    areaId: r.area_id,
    code: r.area_code,
    nameEn: r.name_en,
    nameAr: r.name_ar,
  }));
  const byArea = new Map<string, { share: AreaShare; products: number; firstPosition: number }>();
  for (const p of products) {
    const key = p.areaId ?? "";
    const entry = byArea.get(key);
    if (entry === undefined) {
      byArea.set(key, {
        share: { areaId: p.areaId, code: p.code, nameEn: p.nameEn, nameAr: p.nameAr },
        products: 1,
        firstPosition: p.position,
      });
    } else {
      entry.products += 1;
      entry.firstPosition = Math.min(entry.firstPosition, p.position);
    }
  }
  const total = products.length;
  const areas = [...byArea.values()]
    .map((e) => ({
      ...e.share,
      products: e.products,
      firstPosition: e.firstPosition,
      share: total === 0 ? 0 : Math.round((e.products / total) * 1000) / 1000,
    }))
    .sort((x, y) => x.firstPosition - y.firstPosition);
  return { products, areas };
}

export interface DetailingByArea extends AreaShare {
  readonly visits: number;
  readonly details: number;
  readonly positive: number;
  readonly negative: number;
}

/**
 * Completed detailing in a period, by therapeutic area, for the caller alone or for everyone the
 * caller may supervise (`crm.rep_can_supervise`, which answers yes for oneself). Products filed
 * under no class form their own row, so the report never silently drops detailing.
 */
export async function detailingByArea(
  tx: PoolClient,
  input: { readonly repProfileId: string; readonly scope: "own" | "team"; readonly from: string; readonly to: string },
): Promise<readonly DetailingByArea[]> {
  const { rows } = await tx.query<{
    area_id: string | null;
    area_code: string | null;
    name_en: string | null;
    name_ar: string | null;
    visits: string;
    details: string;
    positive: string;
    negative: string;
  }>(
    `SELECT a.id AS area_id, a.code AS area_code, a.name_en, a.name_ar,
            count(DISTINCT v.id) AS visits, count(*) AS details,
            count(*) FILTER (WHERE vp.reaction = 'positive') AS positive,
            count(*) FILTER (WHERE vp.reaction = 'negative') AS negative
       FROM crm.visit v
       JOIN crm.visit_product vp ON vp.tenant_id = v.tenant_id AND vp.visit_id = v.id
       LEFT JOIN crm.product_classification pc ON pc.tenant_id = vp.tenant_id AND pc.erp_item_id = vp.erp_item_id
       LEFT JOIN crm.therapeutic_class c ON c.tenant_id = pc.tenant_id AND c.id = pc.class_id
       LEFT JOIN crm.therapeutic_area a ON a.tenant_id = c.tenant_id AND a.id = c.area_id
      WHERE v.status = 'completed'
        AND v.occurred_at >= $2::date AND v.occurred_at < ($3::date + 1)
        AND CASE WHEN $4 = 'own' THEN v.rep_profile_id = $1
                 ELSE crm.rep_can_supervise($1, v.rep_profile_id, CURRENT_DATE) END
      GROUP BY a.id, a.code, a.name_en, a.name_ar
      ORDER BY count(*) DESC, a.code NULLS LAST`,
    [input.repProfileId, input.from, input.to, input.scope],
  );
  return rows.map((r) => ({
    areaId: r.area_id,
    code: r.area_code,
    nameEn: r.name_en,
    nameAr: r.name_ar,
    visits: Number(r.visits),
    details: Number(r.details),
    positive: Number(r.positive),
    negative: Number(r.negative),
  }));
}
