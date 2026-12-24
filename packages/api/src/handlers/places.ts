import { raiseNotification } from "@crm/notify";
import type { PoolClient } from "pg";

import type { Principal } from "../principal.js";
import { ApiError, forbidden, notFound, validationFailed } from "../problems.js";

/**
 * Places (migrations 0135–0137, docs/ADR-0013): where a doctor practises and where a pharmacy
 * stands, how far a visit's check-in was from its place, the pharmacy register, the nearby
 * search, and which pharmacies dispense a doctor's prescriptions.
 *
 * A store module beside its routes, like the taxonomy (ADR-0008): one caller, and the rules that
 * matter — the four-eyed pin, the verdict, who may link a doctor — are in the database, so this
 * file asks questions and translates refusals rather than re-deciding anything.
 *
 * NO ERROR CLASSES OF ITS OWN. Every refusal leaves here as an `ApiError` of the kind the client
 * acts on, so `toProblem` needs no new case and the error audit has nothing new to chase.
 */

const conflict = (detail: string): ApiError => new ApiError("conflict", detail);

/** The database speaks `<rule>: <sentence>`; the sentence is for the caller, the rule is not. */
const sentence = (message: string): string => message.replace(/^[a-z-]+: /, "");

/** Refusals that are about WHO is asking rather than the state of the record. */
const FORBIDDEN_RULES = ["place-change-decider", "pharmacy-decider", "pharmacy-link-outside-territory"];

export async function translated<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const e = err as { code?: string; message?: string; constraint?: string };
    const message = typeof e.message === "string" ? e.message : "";
    const rule = /^([a-z-]+): /.exec(message)?.[1];
    if (rule !== undefined && (rule.startsWith("place-") || rule.startsWith("pharmacy-") || rule.startsWith("visit-place-check-"))) {
      throw FORBIDDEN_RULES.includes(rule) ? forbidden(sentence(message)) : conflict(sentence(message));
    }
    if (e.code === "23505") {
      if (e.constraint === "pharmacy_licence_key") throw conflict("a pharmacy with that licence number is already in the register");
      if (e.constraint === "pharmacy_erp_account_key") throw conflict("that ERP account is already a pharmacy in the register");
      if (e.constraint === "pharmacy_pkey" || e.constraint === "prescriber_pharmacy_link_pkey") {
        throw conflict("that id is already used for a different record");
      }
      throw conflict("that record already exists");
    }
    if (e.code === "23P01") {
      if (e.constraint === "prescriber_pharmacy_link_no_overlap") {
        throw conflict("this doctor is already linked to that pharmacy for an overlapping period");
      }
      if (e.constraint === "pharmacy_assignment_no_overlap") {
        throw conflict("the pharmacy already has a territory for an overlapping period");
      }
    }
    if (e.code === "23503") throw notFound("a record it names does not exist in this tenant");
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

export type PlaceKey =
  | { readonly kind: "account"; readonly accountId: string; readonly contactId: string | null }
  | { readonly kind: "pharmacy"; readonly pharmacyId: string };

export interface LocationInput {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM?: number | undefined;
  readonly address?: string | undefined;
}

export interface PlaceChangeView {
  readonly id: string;
  readonly placeLocationId: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly address: string | null;
  readonly distanceMovedM: number;
  readonly reason: string;
  readonly proposedBy: { readonly id: string; readonly name: string };
  /** When the server received the proposal. */
  readonly proposedAt: string;
  /** When the proposer captured the new point (0226); earlier than `proposedAt` for a move queued offline. */
  readonly capturedAt: string;
  readonly status: "pending" | "approved" | "rejected" | "withdrawn";
  readonly decidedBy: { readonly id: string; readonly name: string } | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
}

export interface PlaceView {
  readonly id: string;
  readonly kind: "account" | "pharmacy";
  readonly erpAccountId: string | null;
  readonly erpContactId: string | null;
  readonly pharmacyId: string | null;
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly address: string | null;
  readonly source: "field_capture" | "import";
  readonly capturedBy: { readonly id: string; readonly name: string };
  readonly capturedAt: string;
  readonly moved: boolean;
  readonly pendingChange: PlaceChangeView | null;
  /** Why the import that wrote this pin was run (0200); null for a field capture and older imports. */
  readonly importReason: string | null;
  /** When the server received it; later than `capturedAt` for a pin captured offline (ADR-0020). */
  readonly receivedAt: string;
  /** Every proposed move of this pin that has been decided or withdrawn, oldest first. */
  readonly history: readonly PlaceChangeView[];
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v));

interface ChangeRow {
  id: string;
  place_location_id: string;
  latitude: string;
  longitude: string;
  accuracy_m: string | null;
  address: string | null;
  distance_moved_m: string;
  reason: string;
  proposed_by: string;
  proposed_by_name: string;
  proposed_at: Date;
  captured_at: Date;
  status: PlaceChangeView["status"];
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
}

const CHANGE_SELECT = `
  SELECT c.id, c.place_location_id, c.latitude, c.longitude, c.accuracy_m, c.address, c.distance_moved_m,
         c.reason, c.proposed_by, pp.display_name AS proposed_by_name, c.proposed_at, c.captured_at, c.status,
         c.decided_by, dp.display_name AS decided_by_name, c.decided_at, c.decision_reason
    FROM crm.place_location_change c
    JOIN crm.rep_profile pp ON pp.tenant_id = c.tenant_id AND pp.id = c.proposed_by
    LEFT JOIN crm.rep_profile dp ON dp.tenant_id = c.tenant_id AND dp.id = c.decided_by`;

const changeOf = (r: ChangeRow): PlaceChangeView => ({
  id: r.id,
  placeLocationId: r.place_location_id,
  latitude: Number(r.latitude),
  longitude: Number(r.longitude),
  accuracyM: num(r.accuracy_m),
  address: r.address,
  distanceMovedM: Number(r.distance_moved_m),
  reason: r.reason,
  proposedBy: { id: r.proposed_by, name: r.proposed_by_name },
  proposedAt: iso(r.proposed_at) ?? "",
  capturedAt: iso(r.captured_at) ?? "",
  status: r.status,
  decidedBy: r.decided_by === null ? null : { id: r.decided_by, name: r.decided_by_name ?? "" },
  decidedAt: iso(r.decided_at),
  decisionReason: r.decision_reason,
});

interface PlaceRow {
  id: string;
  place_kind: "account" | "pharmacy";
  erp_account_id: string | null;
  erp_contact_id: string | null;
  pharmacy_id: string | null;
  latitude: string;
  longitude: string;
  accuracy_m: string | null;
  address: string | null;
  source: "field_capture" | "import";
  captured_by: string;
  captured_by_name: string;
  captured_at: Date;
  created_at: Date;
  last_change_id: string | null;
  import_reason: string | null;
}

const PLACE_SELECT = `
  SELECT pl.id, pl.place_kind, pl.erp_account_id, pl.erp_contact_id, pl.pharmacy_id, pl.latitude, pl.longitude,
         pl.accuracy_m, pl.address, pl.source, pl.captured_by, rp.display_name AS captured_by_name,
         pl.captured_at, pl.created_at, pl.last_change_id, pl.import_reason
    FROM crm.place_location pl
    JOIN crm.rep_profile rp ON rp.tenant_id = pl.tenant_id AND rp.id = pl.captured_by`;

function keyOf(key: PlaceKey): string {
  return key.kind === "account" ? `account:${key.accountId}:${key.contactId ?? ""}` : `pharmacy:${key.pharmacyId}`;
}

async function placeRow(tx: PoolClient, key: PlaceKey): Promise<PlaceRow | null> {
  const { rows } = await tx.query<PlaceRow>(`${PLACE_SELECT} WHERE pl.place_key = $1`, [keyOf(key)]);
  return rows[0] ?? null;
}

async function viewOf(tx: PoolClient, r: PlaceRow): Promise<PlaceView> {
  const pending = await tx.query<ChangeRow>(`${CHANGE_SELECT} WHERE c.place_location_id = $1 AND c.status = 'pending'`, [r.id]);
  const decided = await tx.query<ChangeRow>(
    `${CHANGE_SELECT} WHERE c.place_location_id = $1 AND c.status <> 'pending' ORDER BY c.proposed_at, c.id`,
    [r.id],
  );
  return {
    id: r.id,
    kind: r.place_kind,
    erpAccountId: r.erp_account_id,
    erpContactId: r.erp_contact_id,
    pharmacyId: r.pharmacy_id,
    latitude: Number(r.latitude),
    longitude: Number(r.longitude),
    accuracyM: num(r.accuracy_m),
    address: r.address,
    source: r.source,
    capturedBy: { id: r.captured_by, name: r.captured_by_name },
    capturedAt: iso(r.captured_at) ?? "",
    moved: r.last_change_id !== null,
    pendingChange: pending.rows[0] === undefined ? null : changeOf(pending.rows[0]),
    importReason: r.import_reason,
    receivedAt: iso(r.created_at) ?? "",
    history: decided.rows.map(changeOf),
  };
}

// ---------------------------------------------------------------------------------------------
// Who may see what
// ---------------------------------------------------------------------------------------------

async function isAdministrator(p: Principal): Promise<boolean> {
  return p.roles.includes("administrator");
}

/** The account must be one the caller covers today; anything else is a 404, as for a visit. */
export async function requireVisibleAccount(tx: PoolClient, p: Principal, accountId: string): Promise<void> {
  const { rows } = await tx.query<{ ok: boolean }>("SELECT crm.rep_can_see_account($1, $2, CURRENT_DATE) AS ok", [
    p.repProfileId,
    accountId,
  ]);
  if (rows[0]?.ok !== true) throw notFound(`account ${accountId} is not one you cover`);
}

interface PharmacyRow {
  id: string;
  name: string;
  licence_number: string | null;
  chain: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  erp_account_id: string | null;
  status: "pending" | "active" | "rejected" | "closed";
  source: "field" | "import" | "admin";
  created_by: string;
  created_by_name: string;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  latitude: string | null;
  longitude: string | null;
  territory_code: string | null;
  mine: boolean;
  can_decide: boolean;
}

export interface PharmacyView {
  readonly id: string;
  readonly name: string;
  readonly licenceNumber: string | null;
  readonly chain: string | null;
  readonly phone: string | null;
  readonly address: string | null;
  readonly city: string | null;
  readonly erpAccountId: string | null;
  readonly status: PharmacyRow["status"];
  readonly source: PharmacyRow["source"];
  readonly createdBy: { readonly id: string; readonly name: string };
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
  readonly location: { readonly latitude: number; readonly longitude: number } | null;
  readonly territoryCode: string | null;
  /** In a territory the caller covers (directly, or as the ERP account they cover). */
  readonly mine: boolean;
  /** A pending pharmacy the caller may confirm or reject. */
  readonly canDecide: boolean;
}

const pharmacyOf = (r: PharmacyRow): PharmacyView => ({
  id: r.id,
  name: r.name,
  licenceNumber: r.licence_number,
  chain: r.chain,
  phone: r.phone,
  address: r.address,
  city: r.city,
  erpAccountId: r.erp_account_id,
  status: r.status,
  source: r.source,
  createdBy: { id: r.created_by, name: r.created_by_name },
  decidedAt: iso(r.decided_at),
  decisionReason: r.decision_reason,
  location: r.latitude === null || r.longitude === null ? null : { latitude: Number(r.latitude), longitude: Number(r.longitude) },
  territoryCode: r.territory_code,
  mine: r.mine,
  canDecide: r.can_decide,
});

/**
 * The register as one caller sees it. `$1` is the caller, `$2` whether they are an administrator.
 *
 * VISIBILITY. An active or closed pharmacy is company-wide — a doctor's patients fill scripts
 * wherever they like, so a rep must be able to find a pharmacy outside their own territory to
 * link it. A pending one is seen by the rep who added it and by whoever may decide it; a rejected
 * one only by them too, so a refusal does not leave a phantom in everybody's search.
 */
const PHARMACY_SELECT = `
  WITH mine AS (SELECT pharmacy_id FROM crm.visible_pharmacy_ids($1, CURRENT_DATE))
  SELECT ph.id, ph.name, ph.licence_number, ph.chain, ph.phone, ph.address, ph.city, ph.erp_account_id,
         ph.status, ph.source, ph.created_by, cp.display_name AS created_by_name,
         ph.decided_by, ph.decided_at, ph.decision_reason,
         pl.latitude, pl.longitude,
         (SELECT t.code FROM crm.pharmacy_assignment pa JOIN crm.territory t ON t.tenant_id = pa.tenant_id AND t.id = pa.territory_id
           WHERE pa.tenant_id = ph.tenant_id AND pa.pharmacy_id = ph.id
             AND pa.valid_from <= CURRENT_DATE AND (pa.valid_to IS NULL OR pa.valid_to > CURRENT_DATE)) AS territory_code,
         EXISTS (SELECT 1 FROM mine m WHERE m.pharmacy_id = ph.id) AS mine,
         (ph.status = 'pending' AND ph.created_by <> $1
          AND ($2::boolean OR crm.rep_can_supervise($1, ph.created_by, CURRENT_DATE))) AS can_decide
    FROM crm.pharmacy ph
    JOIN crm.rep_profile cp ON cp.tenant_id = ph.tenant_id AND cp.id = ph.created_by
    LEFT JOIN crm.place_location pl ON pl.tenant_id = ph.tenant_id AND pl.place_kind = 'pharmacy' AND pl.pharmacy_id = ph.id
   WHERE (ph.status IN ('active', 'closed') OR ph.created_by = $1
          OR $2::boolean OR crm.rep_can_supervise($1, ph.created_by, CURRENT_DATE))`;

export async function getPharmacy(tx: PoolClient, p: Principal, id: string): Promise<PharmacyView> {
  const { rows } = await tx.query<PharmacyRow>(`${PHARMACY_SELECT} AND ph.id = $3`, [
    p.repProfileId,
    await isAdministrator(p),
    id,
  ]);
  const row = rows[0];
  if (row === undefined) throw notFound(`pharmacy ${id} is not in the register`);
  return pharmacyOf(row);
}

export async function listPharmacies(
  tx: PoolClient,
  p: Principal,
  q: {
    readonly search?: string | undefined;
    readonly mine: boolean;
    readonly status?: PharmacyRow["status"] | "decidable" | undefined;
    readonly limit: number;
  },
): Promise<readonly PharmacyView[]> {
  const params: unknown[] = [p.repProfileId, await isAdministrator(p)];
  const where: string[] = [];
  if (q.search !== undefined && q.search.trim() !== "") {
    params.push(`%${q.search.trim().toLowerCase()}%`);
    const i = params.length;
    where.push(`(lower(ph.name) LIKE $${i} OR lower(COALESCE(ph.licence_number, '')) LIKE $${i}
                 OR lower(COALESCE(ph.city, '')) LIKE $${i} OR lower(COALESCE(ph.chain, '')) LIKE $${i})`);
  }
  if (q.mine) where.push("EXISTS (SELECT 1 FROM mine m WHERE m.pharmacy_id = ph.id)");
  if (q.status === "decidable") {
    where.push(`ph.status = 'pending' AND ph.created_by <> $1 AND ($2::boolean OR crm.rep_can_supervise($1, ph.created_by, CURRENT_DATE))`);
  } else if (q.status !== undefined) {
    params.push(q.status);
    where.push(`ph.status = $${params.length}`);
  } else {
    where.push("ph.status IN ('active', 'pending')");
  }
  params.push(q.limit);
  const { rows } = await tx.query<PharmacyRow>(
    `${PHARMACY_SELECT}${where.map((w) => ` AND ${w}`).join("")}
      ORDER BY ph.name, ph.id LIMIT $${params.length}`,
    params,
  );
  return rows.map(pharmacyOf);
}

/** Name to the import's and the duplicate check's key: lower case, letters and digits only. */
export const nameKey = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** How close two pharmacies of one name must be to be called the same one. */
export const DUPLICATE_RADIUS_M = 75;

export interface PharmacyInput {
  readonly id: string;
  readonly name: string;
  readonly licenceNumber?: string | undefined;
  readonly chain?: string | undefined;
  readonly phone?: string | undefined;
  readonly address?: string | undefined;
  readonly city?: string | undefined;
  readonly location?: LocationInput | undefined;
  /** "I have seen the near namesake you found and this is a different pharmacy." */
  readonly confirmDistinct?: boolean | undefined;
  /** When the device captured it, for a pharmacy queued offline (ADR-0020); dates its pin. */
  readonly capturedAt?: string | undefined;
}

/**
 * A pharmacy found again: refused, and naming the one already in the register (0135). `duplicateOf`
 * is that pharmacy when the match is unambiguous and it is one the caller may link, so a device can
 * re-point what it queued with the refused one (0226, docs/ADR-0022); null otherwise, and then the
 * sentence says why.
 */
export class DuplicatePharmacyError extends ApiError {
  constructor(
    detail: string,
    readonly duplicateOf: string | null,
  ) {
    super("conflict", detail);
  }
}

/** Whether the caller may link a doctor to this pharmacy: an active one, or a pending one they added. */
function linkableBy(p: Principal, ph: { readonly status: PharmacyRow["status"]; readonly created_by: string }): boolean {
  return ph.status === "active" || (ph.status === "pending" && ph.created_by === p.repProfileId);
}

/** Every pharmacy of that name within the duplicate radius, nearest first (at most a handful). */
async function nearNamesakes(
  tx: PoolClient,
  name: string,
  at: LocationInput,
  excluding: string | null,
): Promise<ReadonlyArray<{ id: string; name: string; distance_m: string; status: PharmacyRow["status"]; created_by: string }>> {
  const { rows } = await tx.query<{ id: string; name: string; distance_m: string; status: PharmacyRow["status"]; created_by: string }>(
    `SELECT ph.id, ph.name, crm.distance_m($1, $2, pl.latitude, pl.longitude) AS distance_m, ph.status, ph.created_by
       FROM crm.pharmacy ph
       JOIN crm.place_location pl ON pl.tenant_id = ph.tenant_id AND pl.place_kind = 'pharmacy' AND pl.pharmacy_id = ph.id
      WHERE ph.name_key = lower(regexp_replace($3, '[^[:alnum:]]+', '', 'g'))
        AND ph.status IN ('active', 'pending') AND ($4::uuid IS NULL OR ph.id <> $4)
        AND pl.latitude BETWEEN $1 - 0.01 AND $1 + 0.01
        AND crm.distance_m($1, $2, pl.latitude, pl.longitude) <= $5
      ORDER BY 3, ph.id LIMIT 5`,
    [at.latitude, at.longitude, name, excluding, DUPLICATE_RADIUS_M],
  );
  return rows;
}

async function nearNamesake(
  tx: PoolClient,
  name: string,
  at: LocationInput,
  excluding: string | null,
): Promise<{ id: string; name: string; distance_m: string } | null> {
  const { rows } = await tx.query<{ id: string; name: string; distance_m: string }>(
    `SELECT ph.id, ph.name, crm.distance_m($1, $2, pl.latitude, pl.longitude) AS distance_m
       FROM crm.pharmacy ph
       JOIN crm.place_location pl ON pl.tenant_id = ph.tenant_id AND pl.place_kind = 'pharmacy' AND pl.pharmacy_id = ph.id
      WHERE ph.name_key = lower(regexp_replace($3, '[^[:alnum:]]+', '', 'g'))
        AND ph.status IN ('active', 'pending') AND ($4::uuid IS NULL OR ph.id <> $4)
        AND pl.latitude BETWEEN $1 - 0.01 AND $1 + 0.01
        AND crm.distance_m($1, $2, pl.latitude, pl.longitude) <= $5
      ORDER BY 3 LIMIT 1`,
    [at.latitude, at.longitude, name, excluding, DUPLICATE_RADIUS_M],
  );
  return rows[0] ?? null;
}

/**
 * Adds a pharmacy. A rep's is `pending` until somebody who supervises them (or an administrator)
 * confirms it; an administrator's is `active` at once. Idempotent on the device-minted id: the
 * same pharmacy sent twice by the same rep is the one row, answered `created: false`.
 */
export async function addPharmacy(
  tx: PoolClient,
  p: Principal,
  input: PharmacyInput,
): Promise<{ readonly created: boolean; readonly pharmacy: PharmacyView }> {
  const existing = await tx.query<{ created_by: string; name: string }>(
    "SELECT created_by, name FROM crm.pharmacy WHERE id = $1",
    [input.id],
  );
  if (existing.rows[0] !== undefined) {
    if (existing.rows[0].created_by === p.repProfileId && existing.rows[0].name === input.name) {
      return { created: false, pharmacy: await getPharmacy(tx, p, input.id) };
    }
    throw conflict("that id is already used for a different pharmacy");
  }
  if (input.licenceNumber !== undefined) {
    const same = await tx.query<{ id: string; name: string; status: PharmacyRow["status"]; created_by: string }>(
      "SELECT id, name, status, created_by FROM crm.pharmacy WHERE licence_number = $1",
      [input.licenceNumber],
    );
    const twin = same.rows[0];
    if (twin !== undefined) {
      // A licence names one pharmacy, so the match is unambiguous; it is a link target only if this
      // rep may link it (0226).
      const target = linkableBy(p, twin) ? twin.id : null;
      throw new DuplicatePharmacyError(
        `licence ${input.licenceNumber} is already in the register as "${twin.name}" (${twin.id}) — link that one instead${
          target === null ? `; it is ${twin.status}${twin.status === "pending" ? " and not yours" : ""}, so nothing queued with this one was moved to it` : ""
        }`,
        target,
      );
    }
  }
  if (input.location !== undefined && input.confirmDistinct !== true) {
    const twins = await nearNamesakes(tx, input.name, input.location, null);
    const twin = twins[0];
    if (twin !== undefined) {
      // Unambiguous only when ONE pharmacy of that name is that close, and it is one this rep may
      // link; otherwise the refusal says why nothing queued with it was moved (0226).
      const target = twins.length === 1 && linkableBy(p, twin) ? twin.id : null;
      const why =
        target !== null
          ? ""
          : twins.length > 1
            ? `; ${String(twins.length)} pharmacies of that name are within ${String(DUPLICATE_RADIUS_M)} m, so nothing queued with this one was moved to either`
            : `; it is ${twin.status}${twin.status === "pending" ? " and not yours" : ""}, so nothing queued with this one was moved to it`;
      throw new DuplicatePharmacyError(
        `"${twin.name}" (${twin.id}) is ${Number(twin.distance_m).toFixed(0)} m from here — link that one, or send confirmDistinct if this is a different pharmacy${why}`,
        target,
      );
    }
  }
  const admin = await isAdministrator(p);
  await translated(() =>
    tx.query(
      `INSERT INTO crm.pharmacy (id, tenant_id, name, licence_number, chain, phone, address, city, status, source, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        input.id,
        p.tenantId,
        input.name,
        input.licenceNumber ?? null,
        input.chain ?? null,
        input.phone ?? null,
        input.address ?? null,
        input.city ?? null,
        admin ? "active" : "pending",
        admin ? "admin" : "field",
        p.repProfileId,
      ],
    ),
  );
  if (input.location !== undefined) {
    await insertPlace(tx, p, { kind: "pharmacy", pharmacyId: input.id }, input.location, "field_capture", {
      capturedAt: input.capturedAt,
    });
  }
  return { created: true, pharmacy: await getPharmacy(tx, p, input.id) };
}

export async function decidePharmacy(
  tx: PoolClient,
  p: Principal,
  id: string,
  decision: { readonly approve: boolean; readonly reason?: string | undefined },
): Promise<PharmacyView> {
  const current = await getPharmacy(tx, p, id);
  if (current.status !== "pending") throw conflict(`this pharmacy is ${current.status} already`);
  if (current.createdBy.id === p.repProfileId) {
    throw forbidden("a pharmacy you added is confirmed by somebody else — your manager, or an administrator");
  }
  if (!current.canDecide) throw forbidden("only somebody who supervises the rep who added it, or an administrator, decides it");
  if (!decision.approve && (decision.reason === undefined || decision.reason.trim().length < 3)) {
    throw validationFailed("a rejection says why", { reason: "required when rejecting" });
  }
  await translated(() =>
    tx.query(
      `UPDATE crm.pharmacy SET status = $2, decided_by = $3, decided_at = now(), decision_reason = $4 WHERE id = $1`,
      [id, decision.approve ? "active" : "rejected", p.repProfileId, decision.reason ?? null],
    ),
  );
  return getPharmacy(tx, p, id);
}

/** An administrator's correction of the register's facts, or a closure. */
export async function updatePharmacy(
  tx: PoolClient,
  p: Principal,
  id: string,
  changes: {
    readonly name?: string | undefined;
    readonly licenceNumber?: string | null | undefined;
    readonly chain?: string | null | undefined;
    readonly phone?: string | null | undefined;
    readonly address?: string | null | undefined;
    readonly city?: string | null | undefined;
    readonly erpAccountId?: string | null | undefined;
    readonly status?: "closed" | undefined;
  },
): Promise<PharmacyView> {
  await getPharmacy(tx, p, id);
  const sets: string[] = [];
  const params: unknown[] = [id];
  const col: Record<string, string> = {
    name: "name",
    licenceNumber: "licence_number",
    chain: "chain",
    phone: "phone",
    address: "address",
    city: "city",
    erpAccountId: "erp_account_id",
    status: "status",
  };
  for (const [k, c] of Object.entries(col)) {
    const v = (changes as Record<string, unknown>)[k];
    if (v === undefined) continue;
    params.push(v);
    sets.push(`${c} = $${params.length}`);
  }
  if (sets.length === 0) throw validationFailed("nothing to change");
  if (changes.erpAccountId !== undefined && changes.erpAccountId !== null) {
    // An account that becomes a pharmacy takes its territory from the account (0135), so an open
    // pharmacy assignment would be a second answer to the same question.
    const open = await tx.query("SELECT 1 FROM crm.pharmacy_assignment WHERE pharmacy_id = $1 AND (valid_to IS NULL OR valid_to > CURRENT_DATE)", [id]);
    if (open.rows.length > 0) {
      throw conflict("end the pharmacy's territory assignment first: an ERP account's territory is the account's assignment");
    }
  }
  await translated(() => tx.query(`UPDATE crm.pharmacy SET ${sets.join(", ")} WHERE id = $1`, params));
  return getPharmacy(tx, p, id);
}

/** Moves a non-account pharmacy into a territory from a date, closing the assignment before it. */
export async function assignPharmacy(
  tx: PoolClient,
  p: Principal,
  id: string,
  input: { readonly territoryId: string; readonly validFrom: string },
): Promise<PharmacyView> {
  await getPharmacy(tx, p, id);
  await translated(async () => {
    await tx.query(
      `UPDATE crm.pharmacy_assignment SET valid_to = $2::date
        WHERE pharmacy_id = $1 AND valid_from < $2::date AND (valid_to IS NULL OR valid_to > $2::date)`,
      [id, input.validFrom],
    );
    await tx.query(
      `INSERT INTO crm.pharmacy_assignment (tenant_id, pharmacy_id, territory_id, valid_from) VALUES ($1, $2, $3, $4)`,
      [p.tenantId, id, input.territoryId, input.validFrom],
    );
  });
  return getPharmacy(tx, p, id);
}

// ---------------------------------------------------------------------------------------------
// Pins
// ---------------------------------------------------------------------------------------------

/** The place must be one the caller may pin: a doctor they cover, or a pharmacy in use. */
async function requirePinnable(tx: PoolClient, p: Principal, key: PlaceKey): Promise<void> {
  if (key.kind === "account") {
    await requireVisibleAccount(tx, p, key.accountId);
    return;
  }
  const ph = await getPharmacy(tx, p, key.pharmacyId);
  if (ph.status === "rejected" || ph.status === "closed") throw conflict(`this pharmacy is ${ph.status}`);
}

/**
 * How a pin came to be written, beyond the place and the point: the id the device minted for it
 * (a pin queued offline, ADR-0020), when the device captured it, and why an import ran (0200).
 */
interface PinOrigin {
  readonly id?: string | undefined;
  readonly capturedAt?: string | undefined;
  readonly importReason?: string | undefined;
}

async function insertPlace(
  tx: PoolClient,
  p: Principal,
  key: PlaceKey,
  at: LocationInput,
  source: "field_capture" | "import",
  origin: PinOrigin = {},
): Promise<boolean> {
  const { rowCount } = await translated(() =>
    tx.query(
      `INSERT INTO crm.place_location
         (id, tenant_id, place_kind, erp_account_id, erp_contact_id, pharmacy_id, latitude, longitude, accuracy_m, address,
          source, captured_by, captured_at, import_reason)
       VALUES (COALESCE($12::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               LEAST(COALESCE($13::timestamptz, now()), now()), $14)
       ON CONFLICT (tenant_id, place_key) DO NOTHING`,
      [
        p.tenantId,
        key.kind,
        key.kind === "account" ? key.accountId : null,
        key.kind === "account" ? key.contactId : null,
        key.kind === "pharmacy" ? key.pharmacyId : null,
        at.latitude,
        at.longitude,
        at.accuracyM ?? null,
        at.address ?? null,
        source,
        p.repProfileId,
        origin.id ?? null,
        origin.capturedAt ?? null,
        origin.importReason ?? null,
      ],
    ),
  );
  return (rowCount ?? 0) > 0;
}

export async function getPlace(tx: PoolClient, p: Principal, key: PlaceKey): Promise<PlaceView | null> {
  if (key.kind === "account") await requireVisibleAccount(tx, p, key.accountId);
  else await getPharmacy(tx, p, key.pharmacyId);
  const row = await placeRow(tx, key);
  return row === null ? null : viewOf(tx, row);
}

/**
 * Sets a place's pin. The first one is captured directly; any later one is a PROPOSAL somebody
 * else decides (0135). Two reps capturing a new place at once both arrive here: the second finds
 * the first's pin and becomes a proposal, which is the honest description of what they did.
 */
export async function setLocation(
  tx: PoolClient,
  p: Principal,
  key: PlaceKey,
  at: LocationInput,
  reason: string | undefined,
): Promise<{ readonly outcome: "set" | "proposed"; readonly place: PlaceView }> {
  await requirePinnable(tx, p, key);
  if (await insertPlace(tx, p, key, at, "field_capture")) {
    const row = await placeRow(tx, key);
    if (row === null) throw new Error("a pin just written could not be read back");
    return { outcome: "set", place: await viewOf(tx, row) };
  }
  const row = await placeRow(tx, key);
  if (row === null) throw new Error("a place conflict with no place");
  if (
    Number(row.latitude) === Number(at.latitude.toFixed(6)) &&
    Number(row.longitude) === Number(at.longitude.toFixed(6)) &&
    (at.address === undefined || at.address === row.address)
  ) {
    throw conflict("the place is already pinned there");
  }
  if (reason === undefined || reason.trim().length < 10) {
    throw validationFailed("this place is pinned already; moving it needs a reason a manager will read", {
      reason: "at least 10 characters",
    });
  }
  await translated(() =>
    tx.query(
      `INSERT INTO crm.place_location_change
         (tenant_id, place_location_id, latitude, longitude, accuracy_m, address, distance_moved_m, reason, proposed_by)
       VALUES ($1, $2, $3, $4, $5, $6, crm.distance_m($7::numeric, $8::numeric, $3::numeric, $4::numeric), $9, $10)`,
      [
        p.tenantId,
        row.id,
        at.latitude,
        at.longitude,
        at.accuracyM ?? null,
        at.address ?? row.address,
        row.latitude,
        row.longitude,
        reason,
        p.repProfileId,
      ],
    ),
  );
  return { outcome: "proposed", place: await viewOf(tx, row) };
}

export interface ChangeToDecide extends PlaceChangeView {
  readonly place: PlaceView;
  readonly placeName: string | null;
}

/** The proposals the caller may decide: made by somebody they supervise, or any if administrator. */
export async function changesToDecide(tx: PoolClient, p: Principal): Promise<readonly ChangeToDecide[]> {
  const { rows } = await tx.query<ChangeRow & { place_name: string | null }>(
    `${CHANGE_SELECT.replace(
      "FROM crm.place_location_change c",
      "FROM crm.place_location_change c JOIN crm.place_location pl ON pl.tenant_id = c.tenant_id AND pl.id = c.place_location_id",
    ).replace(
      "SELECT c.id,",
      `SELECT COALESCE((SELECT s.name FROM crm.account_snapshot s WHERE s.tenant_id = pl.tenant_id AND s.erp_account_id = pl.erp_account_id),
                       (SELECT ph.name FROM crm.pharmacy ph WHERE ph.tenant_id = pl.tenant_id AND ph.id = pl.pharmacy_id)) AS place_name, c.id,`,
    )}
      WHERE c.status = 'pending' AND c.proposed_by <> $1
        AND ($2::boolean OR crm.rep_can_supervise($1, c.proposed_by, CURRENT_DATE))
      ORDER BY c.proposed_at`,
    [p.repProfileId, await isAdministrator(p)],
  );
  const out: ChangeToDecide[] = [];
  for (const r of rows) {
    const place = await tx.query<PlaceRow>(`${PLACE_SELECT} WHERE pl.id = $1`, [r.place_location_id]);
    if (place.rows[0] === undefined) continue;
    out.push({ ...changeOf(r), place: await viewOf(tx, place.rows[0]), placeName: r.place_name });
  }
  return out;
}

/**
 * Decides a proposal, or withdraws one's own. Approving moves the pin in the same transaction —
 * the database refuses the move otherwise, and stamps the proposal spent as it lets it through.
 */
export async function decideChange(
  tx: PoolClient,
  p: Principal,
  id: string,
  decision: { readonly action: "approve" | "reject" | "withdraw"; readonly reason?: string | undefined },
): Promise<PlaceChangeView> {
  const { rows } = await tx.query<ChangeRow>(`${CHANGE_SELECT} WHERE c.id = $1 FOR UPDATE OF c`, [id]);
  const change = rows[0];
  if (change === undefined) throw notFound(`proposal ${id} does not exist`);
  if (change.status !== "pending") throw conflict(`this proposal was ${change.status} already`);

  if (decision.action === "withdraw") {
    if (change.proposed_by !== p.repProfileId) throw forbidden("only the rep who proposed a change withdraws it");
    await translated(() =>
      tx.query(
        `UPDATE crm.place_location_change SET status = 'withdrawn', decided_at = now(), decision_reason = $2 WHERE id = $1`,
        [id, decision.reason ?? null],
      ),
    );
  } else {
    if (change.proposed_by === p.repProfileId) {
      throw forbidden("a pin you proposed to move is decided by somebody else — your manager, or an administrator");
    }
    const may = await tx.query<{ ok: boolean }>("SELECT crm.rep_can_supervise($1, $2, CURRENT_DATE) AS ok", [
      p.repProfileId,
      change.proposed_by,
    ]);
    if (may.rows[0]?.ok !== true && !(await isAdministrator(p))) {
      throw forbidden("a moved pin is decided by somebody who supervises the proposer, or an administrator");
    }
    if (decision.action === "reject" && (decision.reason === undefined || decision.reason.trim().length < 3)) {
      throw validationFailed("a rejection says why", { reason: "required when rejecting" });
    }
    await translated(async () => {
      await tx.query(
        `UPDATE crm.place_location_change SET status = $2, decided_by = $3, decided_at = now(), decision_reason = $4 WHERE id = $1`,
        [id, decision.action === "approve" ? "approved" : "rejected", p.repProfileId, decision.reason ?? null],
      );
      if (decision.action === "approve") {
        await tx.query(
          `UPDATE crm.place_location SET latitude = c.latitude, longitude = c.longitude, accuracy_m = c.accuracy_m,
                  address = c.address, last_change_id = c.id
             FROM crm.place_location_change c
            WHERE c.id = $1 AND crm.place_location.id = c.place_location_id`,
          [id],
        );
      }
    });
  }
  const after = await tx.query<ChangeRow>(`${CHANGE_SELECT} WHERE c.id = $1`, [id]);
  return changeOf(after.rows[0]!);
}

// ---------------------------------------------------------------------------------------------
// Nearby
// ---------------------------------------------------------------------------------------------

export interface NearbyPharmacy extends PharmacyView {
  readonly distanceM: number;
  /** Linked to the doctor the search was centred on, today. */
  readonly linked: boolean;
}

/** Metres per degree of latitude on the same sphere `crm.distance_m` uses. */
const M_PER_DEG = (Math.PI / 180) * 6371008.8;

/**
 * Pharmacies within `radiusKm` of a point, nearest first. A bounding box on the indexed
 * coordinates narrows the rows, then the great-circle distance decides — the box is a few percent
 * wider than the circle so nothing on the edge is lost to the approximation. Does not wrap the
 * antimeridian, which no market this CRM serves straddles.
 */
export async function nearbyPharmacies(
  tx: PoolClient,
  p: Principal,
  q: {
    readonly latitude: number;
    readonly longitude: number;
    readonly radiusKm: number;
    readonly limit: number;
    readonly doctor?: { readonly accountId: string; readonly contactId: string | null } | undefined;
  },
): Promise<readonly NearbyPharmacy[]> {
  const radiusM = q.radiusKm * 1000;
  const dLat = (radiusM / M_PER_DEG) * 1.02;
  const cos = Math.max(Math.cos((q.latitude * Math.PI) / 180), 0.01);
  const dLng = Math.min(180, dLat / cos);
  const { rows } = await tx.query<PharmacyRow & { distance_m: string; linked: boolean }>(
    `${PHARMACY_SELECT.replace(
      "pl.latitude, pl.longitude,",
      `pl.latitude, pl.longitude, crm.distance_m($3, $4, pl.latitude, pl.longitude) AS distance_m,
       EXISTS (SELECT 1 FROM crm.prescriber_pharmacy_link l
                WHERE l.tenant_id = ph.tenant_id AND l.pharmacy_id = ph.id AND l.erp_account_id = $9
                  AND l.erp_contact_id IS NOT DISTINCT FROM $10
                  AND l.valid_from <= CURRENT_DATE AND (l.valid_to IS NULL OR l.valid_to > CURRENT_DATE)) AS linked,`,
    ).replace("LEFT JOIN crm.place_location pl", "JOIN crm.place_location pl")}
       AND ph.status IN ('active', 'pending') AND (ph.status = 'active' OR ph.created_by = $1)
       AND pl.latitude BETWEEN $3 - $5 AND $3 + $5
       AND pl.longitude BETWEEN $4 - $6 AND $4 + $6
       AND crm.distance_m($3, $4, pl.latitude, pl.longitude) <= $7
     ORDER BY distance_m, ph.name LIMIT $8`,
    [
      p.repProfileId,
      await isAdministrator(p),
      q.latitude,
      q.longitude,
      dLat,
      dLng,
      radiusM,
      q.limit,
      q.doctor?.accountId ?? null,
      q.doctor?.contactId ?? null,
    ],
  );
  return rows.map((r) => ({ ...pharmacyOf(r), distanceM: Number(r.distance_m), linked: r.linked }));
}

/** The doctor's own pin, else the practice's — the point a nearby search from a doctor centres on. */
export async function doctorPin(
  tx: PoolClient,
  p: Principal,
  accountId: string,
  contactId: string | null,
): Promise<PlaceView> {
  await requireVisibleAccount(tx, p, accountId);
  const own = contactId === null ? null : await placeRow(tx, { kind: "account", accountId, contactId });
  const row = own ?? (await placeRow(tx, { kind: "account", accountId, contactId: null }));
  if (row === null) {
    throw conflict("this doctor's practice is not pinned yet — pin it, or search from where you are standing");
  }
  return viewOf(tx, row);
}

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

export interface LinkView {
  readonly id: string;
  readonly erpAccountId: string;
  readonly erpContactId: string | null;
  readonly accountName: string | null;
  readonly pharmacy: { readonly id: string; readonly name: string; readonly status: string; readonly city: string | null };
  readonly sharePct: number | null;
  readonly note: string | null;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly createdBy: { readonly id: string; readonly name: string };
  /**
   * Set when the link was queued with a pharmacy the server refused as a duplicate and the device
   * moved it to this one (0260, docs/ADR-0026): the queued pharmacy's id (never in the register),
   * the name the rep gave it, and the server's sentence refusing it. Null for every other link.
   */
  readonly redirectedFrom: LinkRedirect | null;
}

/** What a link moved from a refused duplicate was queued with (0260). */
export interface LinkRedirect {
  readonly pharmacyId: string;
  readonly pharmacyName: string;
  readonly reason: string;
}

interface LinkRow {
  id: string;
  erp_account_id: string;
  erp_contact_id: string | null;
  account_name: string | null;
  pharmacy_id: string;
  pharmacy_name: string;
  pharmacy_status: string;
  pharmacy_city: string | null;
  share_pct: string | null;
  note: string | null;
  valid_from: string;
  valid_to: string | null;
  created_by: string;
  created_by_name: string;
  redirected_from_id: string | null;
  redirected_from_name: string | null;
  redirected_reason: string | null;
}

const LINK_SELECT = `
  SELECT l.id, l.erp_account_id, l.erp_contact_id, s.name AS account_name, l.pharmacy_id, ph.name AS pharmacy_name,
         ph.status AS pharmacy_status, ph.city AS pharmacy_city, l.share_pct, l.note, l.valid_from::text AS valid_from,
         l.valid_to::text AS valid_to, l.created_by, rp.display_name AS created_by_name,
         l.redirected_from_id, l.redirected_from_name, l.redirected_reason
    FROM crm.prescriber_pharmacy_link l
    JOIN crm.pharmacy ph ON ph.tenant_id = l.tenant_id AND ph.id = l.pharmacy_id
    JOIN crm.rep_profile rp ON rp.tenant_id = l.tenant_id AND rp.id = l.created_by
    LEFT JOIN crm.account_snapshot s ON s.tenant_id = l.tenant_id AND s.erp_account_id = l.erp_account_id`;

const linkOf = (r: LinkRow): LinkView => ({
  id: r.id,
  erpAccountId: r.erp_account_id,
  erpContactId: r.erp_contact_id,
  accountName: r.account_name,
  pharmacy: { id: r.pharmacy_id, name: r.pharmacy_name, status: r.pharmacy_status, city: r.pharmacy_city },
  sharePct: num(r.share_pct),
  note: r.note,
  validFrom: r.valid_from,
  validTo: r.valid_to,
  createdBy: { id: r.created_by, name: r.created_by_name },
  redirectedFrom:
    r.redirected_from_id === null || r.redirected_from_name === null || r.redirected_reason === null
      ? null
      : { pharmacyId: r.redirected_from_id, pharmacyName: r.redirected_from_name, reason: r.redirected_reason },
});

/** A doctor's links: those in force on `on`, or (`history`) every one there has been. */
export async function linksForDoctor(
  tx: PoolClient,
  p: Principal,
  q: { readonly accountId: string; readonly contactId: string | null; readonly on: string | null; readonly history: boolean },
): Promise<readonly LinkView[]> {
  await requireVisibleAccount(tx, p, q.accountId);
  const { rows } = await tx.query<LinkRow>(
    `${LINK_SELECT}
      WHERE l.erp_account_id = $1 AND ($2::text IS NULL OR l.erp_contact_id IS NULL OR l.erp_contact_id = $2)
        AND ($4::boolean OR (l.valid_from <= COALESCE($3::date, CURRENT_DATE)
                             AND (l.valid_to IS NULL OR l.valid_to > COALESCE($3::date, CURRENT_DATE))))
      ORDER BY l.valid_to NULLS FIRST, l.share_pct DESC NULLS LAST, ph.name`,
    [q.accountId, q.contactId, q.on, q.history],
  );
  return rows.map(linkOf);
}

export async function addLink(
  tx: PoolClient,
  p: Principal,
  input: {
    readonly id: string;
    readonly accountId: string;
    readonly contactId: string | null;
    readonly pharmacyId: string;
    readonly sharePct?: number | undefined;
    readonly note?: string | undefined;
    readonly validFrom: string;
    /** Only from the device's queue (0260): the refused duplicate this link was moved away from. */
    readonly redirectedFrom?: LinkRedirect | undefined;
  },
): Promise<{ readonly created: boolean; readonly link: LinkView }> {
  if (input.redirectedFrom !== undefined && input.redirectedFrom.pharmacyId === input.pharmacyId) {
    throw validationFailed("a link moved away from a refused pharmacy names a different pharmacy than the one it was moved to", {
      redirectedFrom: "the same pharmacy",
    });
  }
  await requireVisibleAccount(tx, p, input.accountId);
  const existing = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [input.id]);
  if (existing.rows[0] !== undefined) {
    const e = existing.rows[0];
    if (e.created_by === p.repProfileId && e.pharmacy_id === input.pharmacyId && e.erp_account_id === input.accountId) {
      return { created: false, link: linkOf(e) };
    }
    throw conflict("that id is already used for a different link");
  }
  await translated(() =>
    tx.query(
      `INSERT INTO crm.prescriber_pharmacy_link
         (id, tenant_id, erp_account_id, erp_contact_id, pharmacy_id, share_pct, note, valid_from, created_by,
          redirected_from_id, redirected_from_name, redirected_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        input.id,
        p.tenantId,
        input.accountId,
        input.contactId,
        input.pharmacyId,
        input.sharePct ?? null,
        input.note ?? null,
        input.validFrom,
        p.repProfileId,
        input.redirectedFrom?.pharmacyId ?? null,
        input.redirectedFrom?.pharmacyName ?? null,
        input.redirectedFrom?.reason ?? null,
      ],
    ),
  );
  const created = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [input.id]);
  return { created: true, link: linkOf(created.rows[0]!) };
}

/**
 * Ends a link. The end date is exclusive, as everywhere in this schema, and defaults to today —
 * or to the day after it began, for a link recorded and regretted on the same day, which then
 * reads as having held for that one day rather than for none.
 */
export async function endLink(tx: PoolClient, p: Principal, id: string, validTo: string | null): Promise<LinkView> {
  const { rows } = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [id]);
  const link = rows[0];
  if (link === undefined) throw notFound(`link ${id} does not exist`);
  await requireVisibleAccount(tx, p, link.erp_account_id);
  if (link.valid_to !== null) throw conflict(`this link ended on ${link.valid_to} already`);
  await translated(() =>
    tx.query(
      `UPDATE crm.prescriber_pharmacy_link
          SET valid_to = GREATEST(COALESCE($2::date, CURRENT_DATE), valid_from + 1), ended_by = $3
        WHERE id = $1`,
      [id, validTo, p.repProfileId],
    ),
  );
  const after = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [id]);
  return linkOf(after.rows[0]!);
}

/** Doctors who dispense through a pharmacy, among the accounts the caller covers on `on`. */
export async function doctorsForPharmacy(
  tx: PoolClient,
  p: Principal,
  pharmacyId: string,
  on: string | null,
): Promise<readonly LinkView[]> {
  await getPharmacy(tx, p, pharmacyId);
  const { rows } = await tx.query<LinkRow>(
    `${LINK_SELECT}
      JOIN crm.visible_account_ids($2, COALESCE($3::date, CURRENT_DATE)) va ON va.erp_account_id = l.erp_account_id::text
      WHERE l.pharmacy_id = $1
        AND l.valid_from <= COALESCE($3::date, CURRENT_DATE) AND (l.valid_to IS NULL OR l.valid_to > COALESCE($3::date, CURRENT_DATE))
      ORDER BY s.name NULLS LAST, l.erp_account_id`,
    [pharmacyId, p.repProfileId, on],
  );
  return rows.map(linkOf);
}

export interface LinkReport {
  readonly on: string;
  /** Pharmacies per doctor: every covered doctor with at least one link in force. */
  readonly byDoctor: ReadonlyArray<{
    readonly erpAccountId: string;
    readonly erpContactId: string | null;
    readonly accountName: string | null;
    readonly pharmacies: ReadonlyArray<{ readonly id: string; readonly name: string; readonly sharePct: number | null }>;
  }>;
  /** Doctors per pharmacy, counted over the same covered doctors. */
  readonly byPharmacy: ReadonlyArray<{
    readonly pharmacyId: string;
    readonly name: string;
    readonly city: string | null;
    readonly doctors: number;
  }>;
  /** Covered doctors with no link at all — what a manager asks the team to find out. */
  readonly doctorsWithoutLinks: number;
}

/**
 * The link report over the accounts the caller covers on a date. A manager covers the team's
 * accounts through the territory hierarchy (0011), so "my team's" needs no second rule.
 */
export async function linkReport(tx: PoolClient, p: Principal, on: string | null): Promise<LinkReport> {
  const day = (await tx.query<{ d: string }>("SELECT COALESCE($1::date, CURRENT_DATE)::text AS d", [on])).rows[0]!.d;
  const links = await tx.query<LinkRow>(
    `${LINK_SELECT}
      JOIN crm.visible_account_ids($1, $2::date) va ON va.erp_account_id = l.erp_account_id::text
      WHERE l.valid_from <= $2::date AND (l.valid_to IS NULL OR l.valid_to > $2::date)
      ORDER BY s.name NULLS LAST, l.erp_account_id, l.erp_contact_id NULLS FIRST, l.share_pct DESC NULLS LAST, ph.name`,
    [p.repProfileId, day],
  );
  const byDoctor = new Map<string, { erpAccountId: string; erpContactId: string | null; accountName: string | null; pharmacies: { id: string; name: string; sharePct: number | null }[] }>();
  const byPharmacy = new Map<string, { pharmacyId: string; name: string; city: string | null; doctors: Set<string> }>();
  for (const r of links.rows) {
    const doctorKey = `${r.erp_account_id}:${r.erp_contact_id ?? ""}`;
    const d = byDoctor.get(doctorKey) ?? { erpAccountId: r.erp_account_id, erpContactId: r.erp_contact_id, accountName: r.account_name, pharmacies: [] };
    d.pharmacies.push({ id: r.pharmacy_id, name: r.pharmacy_name, sharePct: num(r.share_pct) });
    byDoctor.set(doctorKey, d);
    const ph = byPharmacy.get(r.pharmacy_id) ?? { pharmacyId: r.pharmacy_id, name: r.pharmacy_name, city: r.pharmacy_city, doctors: new Set<string>() };
    ph.doctors.add(doctorKey);
    byPharmacy.set(r.pharmacy_id, ph);
  }
  const without = await tx.query<{ n: string }>(
    `SELECT count(*) AS n FROM crm.visible_account_ids($1, $2::date) va
      WHERE NOT EXISTS (SELECT 1 FROM crm.prescriber_pharmacy_link l
                         WHERE l.erp_account_id = va.erp_account_id
                           AND l.valid_from <= $2::date AND (l.valid_to IS NULL OR l.valid_to > $2::date))`,
    [p.repProfileId, day],
  );
  return {
    on: day,
    byDoctor: [...byDoctor.values()],
    byPharmacy: [...byPharmacy.values()]
      .map((x) => ({ pharmacyId: x.pharmacyId, name: x.name, city: x.city, doctors: x.doctors.size }))
      .sort((a, b) => b.doctors - a.doctors || a.name.localeCompare(b.name)),
    doctorsWithoutLinks: Number(without.rows[0]!.n),
  };
}

// ---------------------------------------------------------------------------------------------
// Check-in verification
// ---------------------------------------------------------------------------------------------

export type Verdict = "near" | "far_from_place" | "low_accuracy" | "no_checkin" | "no_place";
export const VERDICTS: readonly Verdict[] = ["near", "far_from_place", "low_accuracy", "no_checkin", "no_place"];

export interface VisitCheckView {
  readonly visitId: string;
  readonly repProfileId: string;
  readonly repName: string;
  readonly erpAccountId: string;
  readonly accountName: string | null;
  readonly occurredAt: string | null;
  readonly verdict: Verdict;
  readonly distanceM: number | null;
  readonly checkinAccuracyM: number | null;
  readonly farThresholdM: number;
  readonly maxAccuracyM: number;
  readonly place: { readonly latitude: number; readonly longitude: number } | null;
  readonly frozen: boolean;
  readonly checkedAt: string;
}

interface CheckRow {
  visit_id: string;
  rep_profile_id: string;
  rep_name: string;
  erp_account_id: string;
  account_name: string | null;
  occurred_at: Date | null;
  verdict: Verdict;
  distance_m: string | null;
  checkin_accuracy_m: string | null;
  far_threshold_m: number;
  max_accuracy_m: number;
  place_latitude: string | null;
  place_longitude: string | null;
  frozen: boolean;
  checked_at: Date;
}

const CHECK_SELECT = `
  SELECT c.visit_id, c.rep_profile_id, rp.display_name AS rep_name, v.erp_account_id, s.name AS account_name,
         c.occurred_at, c.verdict, c.distance_m, c.checkin_accuracy_m, c.far_threshold_m, c.max_accuracy_m,
         c.place_latitude, c.place_longitude, c.frozen, c.checked_at
    FROM crm.visit_place_check c
    JOIN crm.visit v ON v.tenant_id = c.tenant_id AND v.id = c.visit_id
    JOIN crm.rep_profile rp ON rp.tenant_id = c.tenant_id AND rp.id = c.rep_profile_id
    LEFT JOIN crm.account_snapshot s ON s.tenant_id = v.tenant_id AND s.erp_account_id = v.erp_account_id`;

const checkOf = (r: CheckRow): VisitCheckView => ({
  visitId: r.visit_id,
  repProfileId: r.rep_profile_id,
  repName: r.rep_name,
  erpAccountId: r.erp_account_id,
  accountName: r.account_name,
  occurredAt: iso(r.occurred_at),
  verdict: r.verdict,
  distanceM: num(r.distance_m),
  checkinAccuracyM: num(r.checkin_accuracy_m),
  farThresholdM: r.far_threshold_m,
  maxAccuracyM: r.max_accuracy_m,
  place: r.place_latitude === null || r.place_longitude === null ? null : { latitude: Number(r.place_latitude), longitude: Number(r.place_longitude) },
  frozen: r.frozen,
  checkedAt: iso(r.checked_at) ?? "",
});

/** One visit's verdict, for its rep or anybody who supervises them; `null` while there is none. */
export async function visitCheck(tx: PoolClient, p: Principal, visitId: string): Promise<VisitCheckView | null> {
  const v = await tx.query<{ ok: boolean }>(
    "SELECT crm.rep_can_supervise($1, rep_profile_id, CURRENT_DATE) AS ok FROM crm.visit WHERE id = $2",
    [p.repProfileId, visitId],
  );
  if (v.rows[0]?.ok !== true) throw notFound(`visit ${visitId} not found`);
  const { rows } = await tx.query<CheckRow>(`${CHECK_SELECT} WHERE c.visit_id = $1`, [visitId]);
  return rows[0] === undefined ? null : checkOf(rows[0]);
}

/** Verdicts of visits in a period, for the caller's team (which includes the caller). */
export async function teamChecks(
  tx: PoolClient,
  p: Principal,
  q: { readonly from: string; readonly to: string; readonly repId?: string | undefined; readonly verdicts: readonly Verdict[]; readonly limit: number },
): Promise<readonly VisitCheckView[]> {
  if (q.repId !== undefined) {
    const ok = await tx.query<{ ok: boolean }>("SELECT crm.rep_can_supervise($1, $2, CURRENT_DATE) AS ok", [p.repProfileId, q.repId]);
    if (ok.rows[0]?.ok !== true) throw notFound(`rep ${q.repId} is not on your team`);
  }
  const { rows } = await tx.query<CheckRow>(
    `${CHECK_SELECT}
      WHERE crm.rep_can_supervise($1, c.rep_profile_id, CURRENT_DATE)
        AND c.occurred_at >= $2::date AND c.occurred_at < ($3::date + 1)
        AND ($4::uuid IS NULL OR c.rep_profile_id = $4)
        AND c.verdict = ANY ($5::text[])
      ORDER BY c.occurred_at DESC, c.visit_id
      LIMIT $6`,
    [p.repProfileId, q.from, q.to, q.repId ?? null, q.verdicts, q.limit],
  );
  return rows.map(checkOf);
}

export interface CheckSummaryRow {
  readonly repProfileId: string;
  readonly repName: string;
  readonly visits: number;
  readonly near: number;
  readonly farFromPlace: number;
  readonly lowAccuracy: number;
  readonly noCheckin: number;
  readonly noPlace: number;
}

/** Per-rep counts by verdict, for the caller alone (`own`) or everyone they may supervise. */
export async function checkSummary(
  tx: PoolClient,
  p: Principal,
  q: { readonly from: string; readonly to: string; readonly scope: "own" | "team" },
): Promise<readonly CheckSummaryRow[]> {
  const { rows } = await tx.query<{
    rep_profile_id: string;
    rep_name: string;
    visits: string;
    near: string;
    far: string;
    low: string;
    no_checkin: string;
    no_place: string;
  }>(
    `SELECT c.rep_profile_id, rp.display_name AS rep_name, count(*) AS visits,
            count(*) FILTER (WHERE c.verdict = 'near') AS near,
            count(*) FILTER (WHERE c.verdict = 'far_from_place') AS far,
            count(*) FILTER (WHERE c.verdict = 'low_accuracy') AS low,
            count(*) FILTER (WHERE c.verdict = 'no_checkin') AS no_checkin,
            count(*) FILTER (WHERE c.verdict = 'no_place') AS no_place
       FROM crm.visit_place_check c
       JOIN crm.rep_profile rp ON rp.tenant_id = c.tenant_id AND rp.id = c.rep_profile_id
      WHERE c.occurred_at >= $2::date AND c.occurred_at < ($3::date + 1)
        AND CASE WHEN $4 = 'own' THEN c.rep_profile_id = $1 ELSE crm.rep_can_supervise($1, c.rep_profile_id, CURRENT_DATE) END
      GROUP BY c.rep_profile_id, rp.display_name
      ORDER BY count(*) FILTER (WHERE c.verdict = 'far_from_place') DESC, rp.display_name`,
    [p.repProfileId, q.from, q.to, q.scope],
  );
  return rows.map((r) => ({
    repProfileId: r.rep_profile_id,
    repName: r.rep_name,
    visits: Number(r.visits),
    near: Number(r.near),
    farFromPlace: Number(r.far),
    lowAccuracy: Number(r.low),
    noCheckin: Number(r.no_checkin),
    noPlace: Number(r.no_place),
  }));
}

// ---------------------------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------------------------

export interface PlacePolicy {
  readonly farThresholdM: number;
  readonly maxAccuracyM: number;
  readonly isDefault: boolean;
}

export async function placePolicy(tx: PoolClient): Promise<PlacePolicy> {
  const { rows } = await tx.query<{ far_threshold_m: number; max_accuracy_m: number; is_default: boolean }>(
    "SELECT far_threshold_m, max_accuracy_m, is_default FROM crm.place_policy_in_force()",
  );
  const r = rows[0]!;
  return { farThresholdM: r.far_threshold_m, maxAccuracyM: r.max_accuracy_m, isDefault: r.is_default };
}

/** Sets the thresholds. Inside the caller's attribution block (0061); measures from now on. */
export async function setPlacePolicy(
  tx: PoolClient,
  tenantId: string,
  input: { readonly farThresholdM: number; readonly maxAccuracyM: number },
): Promise<PlacePolicy> {
  await tx.query(
    `INSERT INTO crm.place_policy (tenant_id, far_threshold_m, max_accuracy_m) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id) DO UPDATE SET far_threshold_m = EXCLUDED.far_threshold_m,
            max_accuracy_m = EXCLUDED.max_accuracy_m, updated_at = now()`,
    [tenantId, input.farThresholdM, input.maxAccuracyM],
  );
  return placePolicy(tx);
}

// ---------------------------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------------------------

/**
 * A small RFC 4180 reader: a header row, commas, double-quoted fields with `""` escapes, CRLF or
 * LF. Enough for what a spreadsheet exports; a file that is not that shape is refused whole with
 * the line it broke on rather than half-imported.
 */
export function parseCsv(text: string): { readonly header: readonly string[]; readonly rows: ReadonlyArray<Readonly<Record<string, string>>> } {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  let line = 1;
  const src = text.replace(/^\uFEFF/, "");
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
      record.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      record.push(field);
      if (record.some((f) => f !== "")) records.push(record);
      record = [];
      field = "";
      line++;
    } else field += ch;
  }
  if (quoted) throw validationFailed(`line ${String(line)}: a quoted field is never closed`);
  record.push(field);
  if (record.some((f) => f !== "")) records.push(record);
  const [head, ...body] = records;
  if (head === undefined) throw validationFailed("the file is empty");
  const header = head.map((h) => h.trim().toLowerCase());
  const rows = body.map((r, n) => {
    if (r.length !== header.length) {
      throw validationFailed(`row ${String(n + 2)} has ${String(r.length)} fields where the header has ${String(header.length)}`);
    }
    return Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()]));
  });
  return { header, rows };
}

export interface ImportRowResult {
  readonly row: number;
  readonly outcome: string;
  readonly id?: string | undefined;
  readonly detail?: string | undefined;
}

const COORD = (s: string | undefined, min: number, max: number): number | null => {
  if (s === undefined || s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= min && n <= max ? n : Number.NaN;
};

const ERP_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * Imports practice locations. A place with no pin is pinned; one already pinned is NOT moved by an
 * import — moving a pin takes a proposal somebody decides, and a spreadsheet is not a decision —
 * so it is reported `pinned_differently` for an administrator to propose deliberately.
 */
export async function importAccountLocations(
  tx: PoolClient,
  p: Principal,
  rows: ReadonlyArray<Readonly<Record<string, string>>>,
  reason: string,
): Promise<readonly ImportRowResult[]> {
  const out: ImportRowResult[] = [];
  for (const [n, r] of rows.entries()) {
    const row = n + 2;
    const accountId = r["erp_account_id"] ?? "";
    const contactId = r["erp_contact_id"] ?? "";
    const lat = COORD(r["latitude"], -90, 90);
    const lng = COORD(r["longitude"], -180, 180);
    if (!ERP_ID_RE.test(accountId) || (contactId !== "" && !ERP_ID_RE.test(contactId))) {
      out.push({ row, outcome: "invalid", detail: "erp_account_id (and erp_contact_id, when given) must be ERP ids" });
      continue;
    }
    if (lat === null || lng === null || Number.isNaN(lat) || Number.isNaN(lng)) {
      out.push({ row, outcome: "invalid", detail: "latitude and longitude are required, in range" });
      continue;
    }
    const known = await tx.query("SELECT 1 FROM crm.account_snapshot WHERE erp_account_id = $1", [accountId]);
    if (known.rows.length === 0) {
      out.push({ row, outcome: "unknown_account", detail: `account ${accountId} is not in the ERP mirror` });
      continue;
    }
    const key: PlaceKey = { kind: "account", accountId, contactId: contactId === "" ? null : contactId };
    const address = r["address"] !== undefined && r["address"] !== "" ? r["address"].slice(0, 400) : undefined;
    const at: LocationInput = { latitude: lat, longitude: lng, ...(address !== undefined ? { address } : {}) };
    if (await insertPlace(tx, p, key, at, "import", { importReason: reason })) {
      const pl = await placeRow(tx, key);
      out.push({ row, outcome: "pinned", id: pl?.id });
      continue;
    }
    const pl = await placeRow(tx, key);
    const same = pl !== null && Number(pl.latitude) === Number(lat.toFixed(6)) && Number(pl.longitude) === Number(lng.toFixed(6));
    out.push({ row, outcome: same ? "unchanged" : "pinned_differently", id: pl?.id });
  }
  return out;
}

/**
 * Imports pharmacies with dedupe: the licence number first, then a namesake within
 * `DUPLICATE_RADIUS_M`. A licence match fills a missing pin and is otherwise left as it is — the
 * register's facts are corrected one pharmacy at a time, not overwritten by the next spreadsheet.
 * A namesake match is reported and skipped, for a person to look at. Runs in the caller's
 * attribution block, because an optional `territory` column writes an assignment (0061).
 */
export async function importPharmacies(
  tx: PoolClient,
  p: Principal,
  rows: ReadonlyArray<Readonly<Record<string, string>>>,
  validFrom: string,
  reason: string,
): Promise<readonly ImportRowResult[]> {
  const out: ImportRowResult[] = [];
  const territories = new Map(
    (await tx.query<{ code: string; id: string }>("SELECT code, id FROM crm.territory")).rows.map((t) => [t.code, t.id]),
  );
  for (const [n, r] of rows.entries()) {
    const row = n + 2;
    const name = (r["name"] ?? "").slice(0, 200);
    if (name === "") {
      out.push({ row, outcome: "invalid", detail: "name is required" });
      continue;
    }
    const licence = r["licence_number"] ?? r["license_number"] ?? "";
    if (licence !== "" && !/^[A-Za-z0-9][A-Za-z0-9/._ -]{0,63}$/.test(licence)) {
      out.push({ row, outcome: "invalid", detail: "licence_number has characters a licence does not" });
      continue;
    }
    const lat = COORD(r["latitude"], -90, 90);
    const lng = COORD(r["longitude"], -180, 180);
    if ((lat === null) !== (lng === null) || Number.isNaN(lat) || Number.isNaN(lng)) {
      out.push({ row, outcome: "invalid", detail: "latitude and longitude come together, in range" });
      continue;
    }
    const at: LocationInput | null = lat === null || lng === null ? null : { latitude: lat, longitude: lng };
    const territoryCode = r["territory"] ?? "";
    const territoryId = territoryCode === "" ? null : territories.get(territoryCode);
    if (territoryId === undefined) {
      out.push({ row, outcome: "invalid", detail: `territory ${territoryCode} does not exist` });
      continue;
    }

    if (licence !== "") {
      const same = await tx.query<{ id: string }>("SELECT id FROM crm.pharmacy WHERE licence_number = $1", [licence]);
      if (same.rows[0] !== undefined) {
        const id = same.rows[0].id;
        const pinned = at !== null && (await insertPlace(tx, p, { kind: "pharmacy", pharmacyId: id }, at, "import", { importReason: reason }));
        out.push({ row, outcome: pinned ? "matched_pinned" : "matched", id });
        continue;
      }
    }
    if (at !== null) {
      const twin = await nearNamesake(tx, name, at, null);
      if (twin !== null) {
        out.push({ row, outcome: "duplicate_suspected", id: twin.id, detail: `"${twin.name}" is ${Number(twin.distance_m).toFixed(0)} m away` });
        continue;
      }
    }
    const opt = (k: string, max: number): string | null => {
      const v = r[k];
      return v === undefined || v === "" ? null : v.slice(0, max);
    };
    const phone = opt("phone", 32);
    if (phone !== null && !/^[+0-9][0-9 ()-]{3,31}$/.test(phone)) {
      out.push({ row, outcome: "invalid", detail: "phone is not a telephone number" });
      continue;
    }
    const erpAccount = opt("erp_account_id", 200);
    if (erpAccount !== null && !ERP_ID_RE.test(erpAccount)) {
      out.push({ row, outcome: "invalid", detail: "erp_account_id is not an ERP id" });
      continue;
    }
    if (erpAccount !== null && territoryId !== null) {
      out.push({ row, outcome: "invalid", detail: "a pharmacy that is an ERP account takes the account's territory; leave territory empty" });
      continue;
    }
    const id = (await tx.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0]!.id;
    try {
      await tx.query("SAVEPOINT pharmacy_import_row");
      await translated(() =>
        tx.query(
          `INSERT INTO crm.pharmacy (id, tenant_id, name, licence_number, chain, phone, address, city, erp_account_id, status, source, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', 'import', $10)`,
          [id, p.tenantId, name, licence === "" ? null : licence, opt("chain", 120), phone, opt("address", 400), opt("city", 120), erpAccount, p.repProfileId],
        ),
      );
      if (at !== null) await insertPlace(tx, p, { kind: "pharmacy", pharmacyId: id }, at, "import", { importReason: reason });
      if (territoryId !== null) {
        await tx.query(
          "INSERT INTO crm.pharmacy_assignment (tenant_id, pharmacy_id, territory_id, valid_from) VALUES ($1, $2, $3, $4)",
          [p.tenantId, id, territoryId, validFrom],
        );
      }
      await tx.query("RELEASE SAVEPOINT pharmacy_import_row");
      out.push({ row, outcome: "added", id });
    } catch (err) {
      await tx.query("ROLLBACK TO SAVEPOINT pharmacy_import_row");
      out.push({ row, outcome: "refused", detail: err instanceof ApiError ? (err.detail ?? err.message) : "the row was refused" });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Places captured offline (docs/ADR-0020)
// ---------------------------------------------------------------------------------------------

/**
 * A pin, a pharmacy or a prescriber link a rep recorded with no signal, sent later in a batch.
 *
 * THE RULE: AN ITEM IS DECIDED AGAINST THE REGISTER AS IT IS WHEN IT ARRIVES, by the same rules a
 * live write meets, and what changed on the server meanwhile wins. The device cannot know what
 * happened while it was in a basement, so it says what it SAW — `seen` is the pin it showed the
 * rep, or null when it showed none — and the server compares that with the pin as it is now:
 *
 * - A first pin (`seen: null`) on a place that is still unpinned is set, dated when the device
 *   captured it. One somebody else pinned meanwhile is REFUSED, naming who and how far apart the
 *   two points are: their pin stands, and a rep who thinks it wrong proposes a move from the
 *   place's screen, with a reason, like anybody else. Turning the rep's capture into a proposal
 *   by itself would file a proposal the rep never wrote a reason for.
 * - A proposed move (`seen` set, with a reason) against the pin the rep saw becomes the proposal;
 *   against a pin that moved meanwhile it is refused, because the reason was written about a
 *   point that is no longer there.
 * - The same point as the pin already has is accepted as `already_there`: the fact the rep
 *   recorded is true, and nothing is written.
 * - A pharmacy meets the licence rule and the namesake-within-75-m rule against the register as
 *   it is now; a duplicate is refused naming the pharmacy that is already there.
 * - A link meets the coverage rule on the date it was captured and today; a link somebody else
 *   recorded meanwhile for the same doctor and pharmacy is accepted as `already_linked`.
 *
 * IDEMPOTENT PER ITEM. Every row an item writes is written under the id the device minted for it
 * — the pin, the proposal, the pharmacy, the link — so a batch replayed after a lost reply finds
 * them and answers the outcome it answered the first time. An id already used for a different
 * record is refused.
 */
export type PlaceSyncItem =
  | {
      readonly kind: "pin";
      readonly id: string;
      readonly target: PlaceKey;
      readonly at: LocationInput;
      readonly capturedAt: string;
      readonly seen: { readonly latitude: number; readonly longitude: number } | null;
      readonly reason?: string | undefined;
    }
  | ({ readonly kind: "pharmacy" } & PharmacyInput & { readonly capturedAt: string })
  | {
      readonly kind: "link";
      readonly id: string;
      readonly accountId: string;
      readonly contactId: string | null;
      readonly pharmacyId: string;
      readonly sharePct?: number | undefined;
      readonly note?: string | undefined;
      readonly validFrom: string;
      readonly capturedAt: string;
      /** Set by the device when it moved this link away from a pharmacy refused as a duplicate (0260). */
      readonly redirectedFrom?: LinkRedirect | undefined;
    };

export type PlaceSyncOutcome =
  | "set"
  | "proposed"
  | "already_there"
  | "added"
  | "replayed"
  | "linked"
  | "already_linked";

const samePoint = (
  a: { readonly latitude: string | number; readonly longitude: string | number },
  b: { readonly latitude: number; readonly longitude: number },
): boolean =>
  Number(Number(a.latitude).toFixed(6)) === Number(b.latitude.toFixed(6)) &&
  Number(Number(a.longitude).toFixed(6)) === Number(b.longitude.toFixed(6));

async function metresBetween(tx: PoolClient, a: { latitude: string | number; longitude: string | number }, b: LocationInput): Promise<number> {
  const { rows } = await tx.query<{ d: string }>("SELECT crm.distance_m($1::numeric, $2::numeric, $3::numeric, $4::numeric) AS d", [
    a.latitude,
    a.longitude,
    b.latitude,
    b.longitude,
  ]);
  return Math.round(Number(rows[0]?.d ?? 0));
}

const day = (v: Date): string => v.toISOString().slice(0, 10);

async function replayPin(tx: PoolClient, p: Principal, item: Extract<PlaceSyncItem, { kind: "pin" }>): Promise<PlaceSyncOutcome> {
  const key = item.target;
  // A replay: the pin or the proposal this item wrote the first time.
  const asPin = await tx.query<{ place_key: string }>("SELECT place_key FROM crm.place_location WHERE id = $1", [item.id]);
  if (asPin.rows[0] !== undefined) {
    if (asPin.rows[0].place_key === keyOf(key)) return "set";
    throw conflict("that id is already used for a different record");
  }
  const asChange = await tx.query<{ place_key: string; proposed_by: string }>(
    `SELECT pl.place_key, c.proposed_by FROM crm.place_location_change c
       JOIN crm.place_location pl ON pl.tenant_id = c.tenant_id AND pl.id = c.place_location_id
      WHERE c.id = $1`,
    [item.id],
  );
  if (asChange.rows[0] !== undefined) {
    if (asChange.rows[0].place_key === keyOf(key) && asChange.rows[0].proposed_by === p.repProfileId) return "proposed";
    throw conflict("that id is already used for a different record");
  }

  await requirePinnable(tx, p, key);
  let current = await placeRow(tx, key);
  if (current === null) {
    if (await insertPlace(tx, p, key, item.at, "field_capture", { id: item.id, capturedAt: item.capturedAt })) return "set";
    current = await placeRow(tx, key);
    if (current === null) throw new Error("a place conflict with no place");
  }
  if (samePoint(current, item.at)) return "already_there";

  if (item.seen === null) {
    const apart = await metresBetween(tx, current, item.at);
    const who =
      current.last_change_id === null
        ? `${current.captured_by_name} pinned it on ${day(current.captured_at)}`
        : "its pin was moved by an approved proposal";
    throw conflict(
      `while this waited on your device, ${who}, ${String(apart)} m from the point you captured — their pin stands; open the place and propose a move, with a reason, if it is wrong`,
    );
  }
  if (!samePoint(current, item.seen)) {
    const apart = await metresBetween(tx, current, { latitude: item.seen.latitude, longitude: item.seen.longitude });
    throw conflict(
      `the pin was moved after you proposed this — it is now ${String(apart)} m from where you saw it, so your reason was about a point that is no longer there; look at it again and propose afresh if it is still wrong`,
    );
  }
  if (item.reason === undefined || item.reason.trim().length < 10) {
    throw validationFailed("this place is pinned already; moving it needs a reason a manager will read", {
      reason: "at least 10 characters",
    });
  }
  await translated(() =>
    tx.query(
      // The device's capture time, clamped to the server's now as a pin's is (0200): a fast device
      // clock dates the move to its arrival, never to tomorrow (0226).
      `INSERT INTO crm.place_location_change
         (id, tenant_id, place_location_id, latitude, longitude, accuracy_m, address, distance_moved_m, reason, proposed_by,
          captured_at)
       VALUES ($11, $1, $2, $3, $4, $5, $6, crm.distance_m($7::numeric, $8::numeric, $3::numeric, $4::numeric), $9, $10,
               LEAST($12::timestamptz, now()))`,
      [
        p.tenantId,
        current.id,
        item.at.latitude,
        item.at.longitude,
        item.at.accuracyM ?? null,
        item.at.address ?? current.address,
        current.latitude,
        current.longitude,
        item.reason,
        p.repProfileId,
        item.id,
        item.capturedAt,
      ],
    ),
  );
  return "proposed";
}

async function replayLink(tx: PoolClient, p: Principal, item: Extract<PlaceSyncItem, { kind: "link" }>): Promise<PlaceSyncOutcome> {
  try {
    await tx.query("SAVEPOINT place_sync_link");
    const result = await addLink(tx, p, item);
    // Inside the savepoint, so a failure to tell the rep is handled as the link's own failure.
    if (result.created && result.link.redirectedFrom !== null) await tellRedirected(tx, p, result.link);
    await tx.query("RELEASE SAVEPOINT place_sync_link");
    return result.created ? "linked" : "replayed";
  } catch (err) {
    await tx.query("ROLLBACK TO SAVEPOINT place_sync_link");
    if (!(err instanceof ApiError) || !/overlapping period/.test(err.detail ?? err.message)) throw err;
    // Somebody recorded the same doctor and pharmacy while this waited: the fact stands.
    const { rows } = await tx.query(
      `SELECT 1 FROM crm.prescriber_pharmacy_link
        WHERE erp_account_id = $1 AND erp_contact_id IS NOT DISTINCT FROM $2 AND pharmacy_id = $3
          AND (valid_to IS NULL OR valid_to > $4::date)`,
      [item.accountId, item.contactId, item.pharmacyId, item.validFrom],
    );
    if (rows.length > 0) return "already_linked";
    throw err;
  }
}

/**
 * Tells the rep, once, that a link they queued was recorded with the pharmacy already in the
 * register (0260, docs/ADR-0026). The device said so while the link waited; this is the record of
 * it after it landed, in the inbox, so the move is not silent once it succeeds. No subject: the
 * notice settles nothing and is pruned at the usual horizon.
 */
async function tellRedirected(tx: PoolClient, p: Principal, link: LinkView): Promise<void> {
  const r = link.redirectedFrom;
  if (r === null) return;
  const doctor = link.accountName ?? link.erpAccountId;
  await raiseNotification(tx, p.tenantId, {
    recipientRepProfileId: p.repProfileId,
    kind: "place_link_redirected",
    severity: "info",
    subject: "A pharmacy link you recorded offline went to the pharmacy already in the register",
    body: `Your link from ${doctor} to "${r.pharmacyName}" was recorded with ${link.pharmacy.name}, because the pharmacy you added was refused: ${r.reason}`,
    dedupKey: `place_link_redirected:${link.id}`,
    payload: {
      linkId: link.id,
      erpAccountId: link.erpAccountId,
      erpContactId: link.erpContactId,
      pharmacyId: link.pharmacy.id,
      redirectedFromId: r.pharmacyId,
    },
  });
}

/** One queued item, decided now. The caller runs each in its own transaction, in batch order. */
export async function replayPlaceItem(tx: PoolClient, p: Principal, item: PlaceSyncItem): Promise<PlaceSyncOutcome> {
  switch (item.kind) {
    case "pin":
      return replayPin(tx, p, item);
    case "pharmacy": {
      const result = await addPharmacy(tx, p, item);
      return result.created ? "added" : "replayed";
    }
    case "link":
      return replayLink(tx, p, item);
  }
}

// ---------------------------------------------------------------------------------------------
// A pharmacy's territory, for the administration screen (docs/ADR-0020)
// ---------------------------------------------------------------------------------------------

export interface PharmacyTerritoryView {
  readonly territories: ReadonlyArray<{ readonly id: string; readonly code: string; readonly name: string }>;
  readonly assignments: ReadonlyArray<{
    readonly id: string;
    readonly territoryId: string;
    readonly territoryCode: string;
    readonly territoryName: string;
    readonly validFrom: string;
    readonly validTo: string | null;
    readonly reason: string | null;
    readonly changedBy: string | null;
  }>;
}

/**
 * The territories an administrator can choose from, and the pharmacy's assignments, newest first,
 * each with the reason it was made (0061's record of the change).
 */
export async function pharmacyTerritory(tx: PoolClient, p: Principal, id: string): Promise<PharmacyTerritoryView> {
  await getPharmacy(tx, p, id);
  const territories = await tx.query<{ id: string; code: string; name: string }>(
    "SELECT id, code, name FROM crm.territory WHERE status = 'active' ORDER BY code",
  );
  const assignments = await tx.query<{
    id: string;
    territory_id: string;
    code: string;
    name: string;
    valid_from: string;
    valid_to: string | null;
    reason: string | null;
    changed_by: string | null;
  }>(
    `SELECT pa.id, pa.territory_id, t.code, t.name, pa.valid_from::text AS valid_from, pa.valid_to::text AS valid_to,
            cc.reason, rp.display_name AS changed_by
       FROM crm.pharmacy_assignment pa
       JOIN crm.territory t ON t.tenant_id = pa.tenant_id AND t.id = pa.territory_id
       LEFT JOIN LATERAL (
         SELECT c.reason, c.changed_by FROM crm.config_change c
          WHERE c.tenant_id = pa.tenant_id AND c.table_name = 'pharmacy_assignment' AND c.action = 'created'
            AND c.row_key ->> 'id' = pa.id::text
          ORDER BY c.changed_at LIMIT 1) cc ON true
       LEFT JOIN crm.rep_profile rp ON rp.tenant_id = pa.tenant_id AND rp.id = cc.changed_by
      WHERE pa.pharmacy_id = $1
      ORDER BY pa.valid_from DESC`,
    [id],
  );
  return {
    territories: territories.rows,
    assignments: assignments.rows.map((r) => ({
      id: r.id,
      territoryId: r.territory_id,
      territoryCode: r.code,
      territoryName: r.name,
      validFrom: r.valid_from,
      validTo: r.valid_to,
      reason: r.reason,
      changedBy: r.changed_by,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Who corrected a pharmacy's facts, and why (0226, docs/ADR-0022)
// ---------------------------------------------------------------------------------------------

/** The register's facts a correction can move, as the API names them. */
const CORRECTABLE: Readonly<Record<string, string>> = {
  name: "name",
  licence_number: "licenceNumber",
  chain: "chain",
  phone: "phone",
  address: "address",
  city: "city",
  erp_account_id: "erpAccountId",
  status: "status",
};

export interface PharmacyCorrection {
  readonly changedAt: string;
  readonly changedBy: { readonly id: string; readonly name: string };
  readonly reason: string;
  /** Each fact that moved, as the API names it, with what it held before and after. */
  readonly changes: ReadonlyArray<{ readonly field: string; readonly from: string | null; readonly to: string | null }>;
}

/**
 * Every correction of a pharmacy's facts, newest first, from 0061's record of the change: who made
 * it, the reason they gave, and each fact before and after. Corrections made before 0226 recorded
 * nothing and so are not here; the pharmacy's `updated_at` is all that says they happened.
 */
export async function pharmacyCorrections(tx: PoolClient, p: Principal, id: string): Promise<readonly PharmacyCorrection[]> {
  await getPharmacy(tx, p, id);
  const { rows } = await tx.query<{
    changed_at: Date;
    changed_by: string;
    changed_by_name: string;
    reason: string;
    changed_columns: string[];
    before: Record<string, unknown> | null;
    after: Record<string, unknown>;
  }>(
    `SELECT c.changed_at, c.changed_by, rp.display_name AS changed_by_name, c.reason, c.changed_columns, c.before, c.after
       FROM crm.config_change c
       JOIN crm.rep_profile rp ON rp.tenant_id = c.tenant_id AND rp.id = c.changed_by
      WHERE c.table_name = 'pharmacy' AND c.row_key ->> 'id' = $1
      ORDER BY c.changed_at DESC, c.id`,
    [id],
  );
  const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return rows.map((r) => ({
    changedAt: iso(r.changed_at) ?? "",
    changedBy: { id: r.changed_by, name: r.changed_by_name },
    reason: r.reason,
    changes: r.changed_columns
      .filter((c) => CORRECTABLE[c] !== undefined)
      .map((c) => ({ field: CORRECTABLE[c] ?? c, from: text(r.before?.[c]), to: text(r.after[c]) })),
  }));
}
