import type { PoolClient } from "pg";
import { z } from "zod";

import { requireAnyRole, requireRole, type Principal } from "../principal.js";
import { ApiError, notFound } from "../problems.js";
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
