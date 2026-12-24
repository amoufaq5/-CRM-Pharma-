import { evaluateStaleness, readFreshness, type StalenessLevel } from "@crm/sync";
import type { PoolClient } from "pg";
import { z } from "zod";

import type { Principal } from "../principal.js";
import { notFound, validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import { doctorSpecialty, SPECIALTY_KEEPERS, type DoctorSpecialty } from "./specialties.js";

/**
 * Doctors by name (0170, docs/ADR-0017): the contact mirror read as a list a rep searches, one
 * doctor's page, and a lookup that turns the ids other screens hold into names.
 *
 * Every read is scoped to the accounts the caller covers today, `crm.visible_account_ids` — the
 * same function `GET /v1/accounts` uses — so a doctor is listed exactly when the institution they
 * are at is one the caller may see. A manager sees their team's doctors through the territory
 * hierarchy that function already walks.
 *
 * Every answer carries the mirror's freshness. A list that has never synced, or that has been
 * failing for a day, says so beside the doctors, because "no such doctor" and "the CRM has not
 * read the ERP's contacts lately" want different words in front of a rep.
 */

type Ctx = RequestContext<Principal>;

export interface DoctorRouteHelpers {
  inTenant<T>(p: Principal, fn: (tx: PoolClient) => Promise<T>): Promise<T>;
  parse<T>(schema: z.ZodType<T>, value: unknown): T;
}

/** One doctor as the screens read it. Names are null when the ERP withheld them. */
export interface Doctor {
  readonly contactId: string;
  readonly accountId: string;
  readonly accountName: string | null;
  readonly givenName: string | null;
  readonly familyName: string | null;
  readonly nameWithheld: boolean;
  readonly title: string | null;
  readonly isPrimary: boolean | null;
  readonly syncedFrom: string | null;
  /** The CRM's specialty for this doctor (0226, docs/ADR-0022), or null when none is filed. */
  readonly specialty: { readonly id: string; readonly code: string; readonly nameEn: string; readonly nameAr: string; readonly active: boolean } | null;
}

export interface ContactFreshness {
  readonly level: StalenessLevel;
  readonly lastSuccessAt: string | null;
  readonly ageSeconds: number | null;
  readonly lastError: string | null;
}

export interface DoctorTerritory {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** A screen limit. A list is unusable long before this, and a search narrows it. */
export const DOCTOR_PAGE_MAX = 200;
export const DOCTOR_PAGE_DEFAULT = 50;
/** How many ids one lookup may name: a call plan's targets, a page of visits. */
export const DOCTOR_LOOKUP_MAX = 200;
/** Words a search is split into; each must appear in the name, title or id. */
export const DOCTOR_SEARCH_WORDS = 5;

const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const UUID = z.string().uuid();

const SELECT_DOCTOR = `
  SELECT c.erp_contact_id::text AS "contactId",
         c.erp_account_id::text AS "accountId",
         a.name                 AS "accountName",
         c.given_name           AS "givenName",
         c.family_name          AS "familyName",
         c.name_withheld        AS "nameWithheld",
         c.title,
         c.is_primary           AS "isPrimary",
         -- ISO 8601 in UTC, as every other instant the API answers, not the session's text form.
         to_char(c.erp_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "syncedFrom",
         CASE WHEN s.id IS NULL THEN NULL
              ELSE json_build_object('id', s.id, 'code', s.code, 'nameEn', s.name_en, 'nameAr', s.name_ar, 'active', s.active)
         END AS specialty
    FROM crm.contact_snapshot c
    LEFT JOIN crm.account_snapshot a
      ON a.tenant_id = c.tenant_id AND a.erp_account_id = c.erp_account_id
    LEFT JOIN crm.contact_specialty cs
      ON cs.tenant_id = c.tenant_id AND cs.erp_contact_id = c.erp_contact_id
    LEFT JOIN crm.doctor_specialty s
      ON s.tenant_id = cs.tenant_id AND s.id = cs.specialty_id`;

const ORDER = `ORDER BY c.family_name NULLS LAST, c.given_name NULLS LAST, c.erp_contact_id`;

/** The mirror's freshness, in the shape every doctor answer carries. */
export async function contactFreshness(tx: PoolClient, tenantId: string, now: Date = new Date()): Promise<ContactFreshness> {
  const row = await readFreshness(tx, tenantId, "contact");
  if (row === null) return { level: "never_synced", lastSuccessAt: null, ageSeconds: null, lastError: null };
  const s = evaluateStaleness(row, now);
  return {
    level: s.level,
    lastSuccessAt: s.lastSuccessAt === null ? null : s.lastSuccessAt.toISOString(),
    ageSeconds: s.ageSeconds,
    lastError: row.last_error,
  };
}

/** The territories the caller sees, with names, for the list's filter. */
export async function visibleTerritories(tx: PoolClient, repProfileId: string): Promise<readonly DoctorTerritory[]> {
  const { rows } = await tx.query<DoctorTerritory>(
    `SELECT t.id::text AS id, t.code, t.name
       FROM crm.visible_territory_ids($1, CURRENT_DATE) v
       JOIN crm.territory t ON t.id = v.territory_id
      ORDER BY t.name, t.code`,
    [repProfileId],
  );
  return rows;
}

export interface DoctorSearch {
  readonly q?: string | undefined;
  readonly accountId?: string | undefined;
  readonly territoryId?: string | undefined;
  /** A specialty's id, or `none` for doctors with no specialty filed (0226). */
  readonly specialty?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

/** The words of a search, at most `DOCTOR_SEARCH_WORDS`, empty ones dropped. */
export function searchWords(q: string | undefined): readonly string[] {
  if (q === undefined) return [];
  return q
    .normalize("NFC")
    .trim()
    .split(/\s+/u)
    .filter((w) => w !== "")
    .slice(0, DOCTOR_SEARCH_WORDS);
}

/**
 * The doctors the caller may see, optionally searched and narrowed to an account or a territory.
 *
 * Each search word must appear in the folded name, the folded title, or the contact id — folded by
 * `crm.fold_name`, the function that built the mirror's `search_name`, so the database and the
 * query cannot disagree about what "the same name" means. LIKE's wildcards in a word are escaped:
 * a rep typing `%` searches for a percent sign.
 */
export async function searchDoctors(
  tx: PoolClient,
  principal: Principal,
  search: DoctorSearch,
): Promise<{ readonly data: readonly Doctor[]; readonly nextOffset: number | null }> {
  const limit = Math.min(DOCTOR_PAGE_MAX, Math.max(1, search.limit ?? DOCTOR_PAGE_DEFAULT));
  const offset = Math.max(0, search.offset ?? 0);
  const params: unknown[] = [principal.tenantId, principal.repProfileId];
  const where: string[] = [
    "c.tenant_id = $1",
    "c.erp_account_id IN (SELECT v.erp_account_id FROM crm.visible_account_ids($2, CURRENT_DATE) v)",
  ];
  if (search.accountId !== undefined) where.push(`c.erp_account_id = $${params.push(search.accountId)}`);
  if (search.territoryId !== undefined) {
    const t = params.push(search.territoryId);
    where.push(
      `EXISTS (SELECT 1 FROM crm.account_assignment aa
                WHERE aa.tenant_id = $1 AND aa.territory_id = $${t}
                  AND aa.erp_account_id = c.erp_account_id
                  AND aa.valid_from <= CURRENT_DATE AND (aa.valid_to IS NULL OR aa.valid_to > CURRENT_DATE))`,
    );
  }
  if (search.specialty === "none") where.push("s.id IS NULL");
  else if (search.specialty !== undefined) where.push(`s.id = $${params.push(search.specialty)}`);
  for (const word of searchWords(search.q)) {
    const n = params.push(word);
    const pattern = `'%' || replace(replace(replace(crm.fold_name($${n}), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'`;
    where.push(
      `(c.search_name LIKE ${pattern} ESCAPE '\\'
        OR crm.fold_name(c.title) LIKE ${pattern} ESCAPE '\\'
        OR crm.fold_name(s.name_en) LIKE ${pattern} ESCAPE '\\'
        OR crm.fold_name(s.name_ar) LIKE ${pattern} ESCAPE '\\'
        OR lower(c.erp_contact_id::text) = lower($${n}))`,
    );
  }
  // One more than asked, so "is there a next page" is answered without a count.
  const lim = params.push(limit + 1);
  const off = params.push(offset);
  const { rows } = await tx.query<Doctor>(
    `${SELECT_DOCTOR}
      WHERE ${where.join(" AND ")}
      ${ORDER}
      LIMIT $${lim} OFFSET $${off}`,
    params,
  );
  const more = rows.length > limit;
  return { data: more ? rows.slice(0, limit) : rows, nextOffset: more ? offset + limit : null };
}

/**
 * Names for ids other screens hold — a visit's doctor, a plan's targets, a request's doctor.
 *
 * `missing` lists the ids asked for that are not answered: either the mirror does not hold them,
 * or they are at an account the caller does not cover. The two are one answer on purpose — telling
 * a rep that a contact exists at an institution they may not see would be an existence oracle.
 */
export async function lookupDoctors(
  tx: PoolClient,
  principal: Principal,
  ids: readonly string[],
): Promise<{ readonly data: readonly Doctor[]; readonly missing: readonly string[] }> {
  if (ids.length === 0) return { data: [], missing: [] };
  const { rows } = await tx.query<Doctor>(
    `${SELECT_DOCTOR}
      WHERE c.tenant_id = $1
        AND c.erp_contact_id = ANY($3::text[])
        AND c.erp_account_id IN (SELECT v.erp_account_id FROM crm.visible_account_ids($2, CURRENT_DATE) v)
      ${ORDER}`,
    [principal.tenantId, principal.repProfileId, ids],
  );
  const found = new Set(rows.map((r) => r.contactId));
  return { data: rows, missing: ids.filter((id) => !found.has(id)) };
}

export interface DoctorVisit {
  readonly id: string;
  readonly status: string;
  readonly visitType: string;
  readonly occurredAt: string | null;
  readonly plannedFor: string | null;
  readonly outcome: string | null;
}

/** One doctor, the territories their account is in, and the caller's own recent visits to them. */
export async function getDoctor(
  tx: PoolClient,
  principal: Principal,
  contactId: string,
): Promise<{
  readonly doctor: Doctor;
  readonly territories: readonly DoctorTerritory[];
  readonly visits: readonly DoctorVisit[];
  /** The filing with who made it and why (0061), or null when none is filed. */
  readonly specialty: DoctorSpecialty | null;
  /** Whether the caller may file this doctor under a specialty (compliance, administrator). */
  readonly canSetSpecialty: boolean;
} | null> {
  const { data } = await lookupDoctors(tx, principal, [contactId]);
  const doctor = data[0];
  if (doctor === undefined) return null;
  const { rows: territories } = await tx.query<DoctorTerritory>(
    `SELECT t.id::text AS id, t.code, t.name
       FROM crm.account_assignment aa
       JOIN crm.territory t ON t.id = aa.territory_id
       JOIN crm.visible_territory_ids($2, CURRENT_DATE) v ON v.territory_id = aa.territory_id
      WHERE aa.tenant_id = $1 AND aa.erp_account_id = $3
        AND aa.valid_from <= CURRENT_DATE AND (aa.valid_to IS NULL OR aa.valid_to > CURRENT_DATE)
      ORDER BY t.name`,
    [principal.tenantId, principal.repProfileId, doctor.accountId],
  );
  // The caller's own visits only: a manager reads a rep's visits through the team screens, and a
  // doctor's page is the rep's working view of the doctor, not an audit of who else called.
  const { rows: visits } = await tx.query<DoctorVisit>(
    `SELECT v.id::text AS id, v.status, v.visit_type AS "visitType",
            v.occurred_at::text AS "occurredAt", v.planned_for::text AS "plannedFor", v.outcome
       FROM crm.visit v
      WHERE v.tenant_id = $1 AND v.rep_profile_id = $2 AND v.erp_contact_id = $3
      ORDER BY COALESCE(v.occurred_at, v.planned_for::timestamptz) DESC NULLS LAST
      LIMIT 10`,
    [principal.tenantId, principal.repProfileId, contactId],
  );
  return {
    doctor,
    territories,
    visits,
    specialty: await doctorSpecialty(tx, contactId),
    canSetSpecialty: SPECIALTY_KEEPERS.some((r) => principal.roles.includes(r)),
  };
}

function intParam(ctx: Ctx, name: string, h: DoctorRouteHelpers): number | undefined {
  const raw = ctx.query.get(name);
  if (raw === null || raw === "") return undefined;
  return h.parse(z.coerce.number().int().min(0).max(100_000), raw);
}

export function registerDoctorRoutes(router: Router<Principal>, h: DoctorRouteHelpers): void {
  /**
   * The doctor list and search, or (`?ids=a,b`) a lookup of names for ids a screen holds.
   *
   * `?q=` searches by name, title or id; `?account=` and `?territory=` narrow; `?limit=`,
   * `?offset=` page. A territory the caller does not see is a 404, not an empty list, so a typo
   * is not mistaken for "no doctors there".
   */
  router.add({
    method: "GET",
    pattern: "/v1/doctors",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const idsRaw = ctx.query.get("ids");
      if (idsRaw !== null) {
        const ids = [...new Set(idsRaw.split(",").map((s) => s.trim()).filter((s) => s !== ""))];
        if (ids.length > DOCTOR_LOOKUP_MAX) throw validationFailed(`at most ${String(DOCTOR_LOOKUP_MAX)} ids per lookup`);
        const parsed = ids.map((id) => h.parse(ERP_ID, id));
        const body = await h.inTenant(ctx.principal, async (tx) => ({
          ...(await lookupDoctors(tx, ctx.principal, parsed)),
          freshness: await contactFreshness(tx, ctx.principal.tenantId),
        }));
        return { status: 200, body };
      }
      const q = ctx.query.get("q") ?? undefined;
      if (q !== undefined && q.length > 200) throw validationFailed("a search is at most 200 characters");
      const account = ctx.query.get("account");
      const territory = ctx.query.get("territory");
      const specialty = ctx.query.get("specialty");
      const search: DoctorSearch = {
        specialty: specialty === null || specialty === "" ? undefined : specialty === "none" ? "none" : h.parse(UUID, specialty),
        q,
        accountId: account === null || account === "" ? undefined : h.parse(ERP_ID, account),
        territoryId: territory === null || territory === "" ? undefined : h.parse(UUID, territory),
        limit: intParam(ctx, "limit", h),
        offset: intParam(ctx, "offset", h),
      };
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const territories = await visibleTerritories(tx, ctx.principal.repProfileId);
        if (search.territoryId !== undefined && !territories.some((t) => t.id === search.territoryId)) {
          throw notFound("that territory is not one you can see");
        }
        if (search.specialty !== undefined && search.specialty !== "none") {
          const known = await tx.query("SELECT 1 FROM crm.doctor_specialty WHERE id = $1", [search.specialty]);
          if (known.rows.length === 0) throw notFound("that specialty is not in this company's list");
        }
        const page = await searchDoctors(tx, ctx.principal, search);
        return { ...page, territories, freshness: await contactFreshness(tx, ctx.principal.tenantId) };
      });
      return { status: 200, body };
    },
  });

  /** One doctor: their account, the territories it is in, and the caller's recent visits to them. */
  router.add({
    method: "GET",
    pattern: "/v1/doctors/:contactId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const contactId = h.parse(ERP_ID, ctx.params["contactId"]);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const found = await getDoctor(tx, ctx.principal, contactId);
        const freshness = await contactFreshness(tx, ctx.principal.tenantId);
        if (found === null) {
          // One sentence for "not in the mirror" and "at an account you do not cover", for the
          // lookup's reason; the freshness tells a rep whether the list is the likelier cause.
          throw notFound(
            freshness.level === "never_synced"
              ? "the CRM has not read the ERP's contacts yet, so it cannot find this doctor"
              : "no doctor with that id at an account you cover",
          );
        }
        return { ...found, freshness };
      });
      return { status: 200, body };
    },
  });
}
