import { z } from "zod";

/**
 * The doctors area's pure layer (docs/ADR-0017): the shapes `GET /v1/doctors` answers, how a
 * doctor is named, what the mirror's freshness means to a rep, and the links that carry a doctor
 * to the screens that act on one. No DOM, no transport, no clock — tested without a browser.
 */

/** One entry of the company's specialty list (0226, docs/ADR-0022), in both languages. */
export const Specialty = z.object({
  id: z.string(),
  code: z.string(),
  nameEn: z.string(),
  nameAr: z.string(),
  active: z.boolean(),
});
export type Specialty = z.infer<typeof Specialty>;

export const SpecialtyList = z.object({ data: z.array(Specialty) });

/** What `POST /v1/admin/specialties/import` answers, dry run or not (docs/ADR-0026). */
export const SpecialtyImportAnswer = z.object({
  importId: z.string().nullable(),
  sha256: z.string(),
  dryRun: z.boolean(),
  rows: z.number(),
  filed: z.number(),
  changed: z.number(),
  unchanged: z.number(),
  refused: z.number(),
  lines: z.array(
    z.object({
      line: z.number(),
      erpContactId: z.string(),
      specialtyCode: z.string(),
      outcome: z.enum(["filed", "changed", "unchanged", "refused"]),
      previousCode: z.string().nullable(),
      refusal: z.string().nullable(),
    }),
  ),
});
export type SpecialtyImportAnswer = z.infer<typeof SpecialtyImportAnswer>;

export const SpecialtyImportRecord = z.object({
  id: z.string(),
  importedAt: z.string(),
  importedBy: z.string(),
  reason: z.string(),
  sha256: z.string(),
  rows: z.number(),
  filed: z.number(),
  changed: z.number(),
  unchanged: z.number(),
  refused: z.number(),
  changedNothing: z.boolean().optional(),
});
export type SpecialtyImportRecord = z.infer<typeof SpecialtyImportRecord>;
export const SpecialtyImportList = z.object({ data: z.array(SpecialtyImportRecord) });

/** A doctor's filing with who made it and why. */
export const DoctorSpecialty = Specialty.extend({
  setAt: z.string().nullable(),
  setBy: z.string().nullable(),
  reason: z.string().nullable(),
});
export type DoctorSpecialty = z.infer<typeof DoctorSpecialty>;

/** A specialty's name in the screen's language. */
export function specialtyName(s: Pick<Specialty, "nameEn" | "nameAr">, locale: "en" | "ar"): string {
  return locale === "ar" ? s.nameAr : s.nameEn;
}

export const Doctor = z.object({
  contactId: z.string(),
  accountId: z.string(),
  accountName: z.string().nullable(),
  givenName: z.string().nullable(),
  familyName: z.string().nullable(),
  nameWithheld: z.boolean(),
  title: z.string().nullable(),
  isPrimary: z.boolean().nullable(),
  syncedFrom: z.string().nullable(),
  /** Absent from a server older than 0226, which kept no specialty. */
  specialty: Specialty.nullable().optional(),
});
export type Doctor = z.infer<typeof Doctor>;

export const FRESHNESS_LEVELS = ["fresh", "warn", "block", "never_synced"] as const;
export type FreshnessLevel = (typeof FRESHNESS_LEVELS)[number];

export const Freshness = z.object({
  level: z.enum(FRESHNESS_LEVELS),
  lastSuccessAt: z.string().nullable(),
  ageSeconds: z.number().nullable(),
  lastError: z.string().nullable(),
});
export type Freshness = z.infer<typeof Freshness>;

export const Territory = z.object({ id: z.string(), code: z.string(), name: z.string() });
export type Territory = z.infer<typeof Territory>;

export const DoctorPage = z.object({
  data: z.array(Doctor),
  nextOffset: z.number().int().nullable(),
  territories: z.array(Territory),
  freshness: Freshness,
});
export type DoctorPage = z.infer<typeof DoctorPage>;

export const DoctorLookup = z.object({
  data: z.array(Doctor),
  missing: z.array(z.string()),
  freshness: Freshness,
});
export type DoctorLookup = z.infer<typeof DoctorLookup>;

export const DoctorVisit = z.object({
  id: z.string(),
  status: z.string(),
  visitType: z.string(),
  occurredAt: z.string().nullable(),
  plannedFor: z.string().nullable(),
  outcome: z.string().nullable(),
});
export type DoctorVisit = z.infer<typeof DoctorVisit>;

export const DoctorDetail = z.object({
  doctor: Doctor,
  territories: z.array(Territory),
  visits: z.array(DoctorVisit),
  freshness: Freshness,
  specialty: DoctorSpecialty.nullable().optional(),
  canSetSpecialty: z.boolean().optional(),
});
export type DoctorDetail = z.infer<typeof DoctorDetail>;

/**
 * A doctor's name as the screens show it: given then family name, as the ERP spells them.
 *
 * `null` when the ERP withheld the name or holds none — the caller then shows its own words
 * ("name withheld by the ERP") beside the id, never an empty string a rep could mistake for a
 * doctor with no name.
 */
export function doctorName(d: Pick<Doctor, "givenName" | "familyName" | "nameWithheld">): string | null {
  if (d.nameWithheld) return null;
  const name = [d.givenName, d.familyName]
    .filter((s): s is string => s !== null && s.trim() !== "")
    .join(" ")
    .trim();
  return name === "" ? null : name;
}

/** What the freshness line says, as a catalog key, its tone and its `{when}`. */
export interface FreshnessLine {
  readonly tone: "note" | "warn" | "error";
  readonly key: "neverSynced" | "syncedFresh" | "syncedWarn" | "syncedBlock";
  /** Epoch milliseconds of the last success, for `ago`, or null when it never synced. */
  readonly at: number | null;
}

/**
 * How old the list is, in the words a rep acts on: a list that never synced cannot list anyone,
 * a stale one may miss a doctor added since, a blocked one should not be trusted.
 */
export function freshnessLine(f: Freshness): FreshnessLine {
  const at = f.lastSuccessAt === null ? null : Date.parse(f.lastSuccessAt);
  const when = at !== null && Number.isFinite(at) ? at : null;
  switch (f.level) {
    case "never_synced":
      return { tone: "warn", key: "neverSynced", at: null };
    case "block":
      return { tone: "error", key: "syncedBlock", at: when };
    case "warn":
      return { tone: "warn", key: "syncedWarn", at: when };
    default:
      return { tone: "note", key: "syncedFresh", at: when };
  }
}

/** The filters a list was asked for, read from the route's query. Unknown values are dropped. */
export interface DoctorFilters {
  readonly q: string;
  readonly territory: string;
  readonly account: string;
  /** A specialty's id, `none` for doctors with none filed, or empty for all (0226). */
  readonly specialty?: string;
}

export function filtersFrom(query: URLSearchParams): DoctorFilters {
  const read = (name: string, max: number): string => (query.get(name) ?? "").trim().slice(0, max);
  return { q: read("q", 200), territory: read("territory", 64), account: read("account", 200), specialty: read("specialty", 64) };
}

/** The API path for a page of the list. Empty filters are not sent. */
export function doctorsPath(filters: DoctorFilters, offset = 0, limit = 50): string {
  const q = new URLSearchParams();
  if (filters.q !== "") q.set("q", filters.q);
  if (filters.territory !== "") q.set("territory", filters.territory);
  if (filters.account !== "") q.set("account", filters.account);
  if ((filters.specialty ?? "") !== "") q.set("specialty", filters.specialty ?? "");
  q.set("limit", String(limit));
  if (offset > 0) q.set("offset", String(offset));
  return `/v1/doctors?${q.toString()}`;
}

/** The route query a set of filters is kept under, so Back returns to the same search. */
export function filtersQuery(filters: DoctorFilters): Record<string, string> {
  const out: Record<string, string> = {};
  if (filters.q !== "") out["q"] = filters.q;
  if (filters.territory !== "") out["territory"] = filters.territory;
  if (filters.account !== "") out["account"] = filters.account;
  if ((filters.specialty ?? "") !== "") out["specialty"] = filters.specialty ?? "";
  return out;
}

/** Ids to look up, de-duplicated, empty and over-long ones dropped, in chunks the API accepts. */
export function lookupChunks(ids: Iterable<string | null | undefined>, size = 200): readonly (readonly string[])[] {
  const unique = [...new Set([...ids].filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id)))];
  const out: string[][] = [];
  for (let i = 0; i < unique.length; i += size) out.push(unique.slice(i, i + size));
  return out;
}

/**
 * The query that carries a doctor to a screen acting on one: the account they are at, their id
 * and the name to show, so the screen does not ask for any of it again.
 */
export function doctorQuery(d: Pick<Doctor, "accountId" | "contactId" | "givenName" | "familyName" | "nameWithheld">): Record<string, string> {
  const name = doctorName(d);
  return { account: d.accountId, contact: d.contactId, ...(name !== null ? { name } : {}) };
}
