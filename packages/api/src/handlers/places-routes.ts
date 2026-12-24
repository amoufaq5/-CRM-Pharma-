import type { PoolClient } from "pg";
import { z } from "zod";

import { requireRole, type Principal } from "../principal.js";
import { toProblem, validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import {
  addLink,
  addPharmacy,
  DuplicatePharmacyError,
  assignPharmacy,
  changesToDecide,
  checkSummary,
  decideChange,
  decidePharmacy,
  doctorPin,
  doctorsForPharmacy,
  endLink,
  getPharmacy,
  getPlace,
  importAccountLocations,
  importPharmacies,
  linkReport,
  linksForDoctor,
  listPharmacies,
  nearbyPharmacies,
  parseCsv,
  pharmacyCorrections,
  pharmacyTerritory,
  placePolicy,
  replayPlaceItem,
  setLocation,
  setPlacePolicy,
  teamChecks,
  translated,
  updatePharmacy,
  VERDICTS,
  visitCheck,
  type PlaceKey,
  type PlaceSyncItem,
} from "./places.js";

/**
 * The routes over places (0135–0137, docs/ADR-0013): pins, the pharmacy register, the nearby
 * search, doctor ↔ pharmacy links and check-in verification.
 *
 * Registered from `buildRouter` with the helpers every route there uses, passed in so this file
 * and `routes.ts` do not import each other — the taxonomy's arrangement (ADR-0008).
 */
export interface PlaceRouteHelpers {
  inTenant<T>(p: Principal, fn: (tx: PoolClient) => Promise<T>): Promise<T>;
  asChange<T>(p: Principal, reason: string, fn: (tx: PoolClient) => Promise<T>): Promise<T>;
  parse<T>(schema: z.ZodType<T>, value: unknown): T;
}

type Ctx = RequestContext<Principal>;

const UUID = z.string().uuid();
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const REASON = z.string().trim().min(10).max(1000);
const LAT = z.number().min(-90).max(90);
const LNG = z.number().min(-180).max(180);
const OPT_TEXT = (max: number) => z.string().trim().min(1).max(max).optional();

const Location = z
  .object({
    latitude: LAT,
    longitude: LNG,
    accuracyM: z.number().min(0).max(100000).optional(),
    address: OPT_TEXT(400),
  })
  .strict();

const SetLocation = Location.extend({ reason: z.string().trim().max(1000).optional() }).strict();

const CAPTURED_AT = z.string().datetime({ offset: true });

/** What a queued place carries (ADR-0020); the client's `PlaceSyncItem` is the same shape. */
const SyncItem = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("pin"),
      id: UUID,
      target: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("account"), accountId: ERP_ID, contactId: ERP_ID.optional() }).strict(),
        z.object({ kind: z.literal("pharmacy"), pharmacyId: UUID }).strict(),
      ]),
      location: Location,
      capturedAt: CAPTURED_AT,
      seen: z.object({ latitude: LAT, longitude: LNG }).strict().nullable(),
      reason: z.string().trim().max(1000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("pharmacy"),
      id: UUID,
      name: z.string().trim().min(1).max(200),
      licenceNumber: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9/._ -]{0,63}$/).optional(),
      chain: OPT_TEXT(120),
      phone: z.string().trim().regex(/^[+0-9][0-9 ()-]{3,31}$/).optional(),
      address: OPT_TEXT(400),
      city: OPT_TEXT(120),
      location: Location.optional(),
      confirmDistinct: z.boolean().optional(),
      capturedAt: CAPTURED_AT,
    })
    .strict(),
  z
    .object({
      kind: z.literal("link"),
      id: UUID,
      accountId: ERP_ID,
      contactId: ERP_ID.optional(),
      pharmacyId: UUID,
      sharePct: z.number().min(0).max(100).optional(),
      note: OPT_TEXT(1000),
      validFrom: ISO_DATE,
      capturedAt: CAPTURED_AT,
      // The device moved this link away from a pharmacy the server refused as a duplicate (0260).
      redirectedFrom: z
        .object({
          pharmacyId: UUID,
          pharmacyName: z.string().trim().min(1).max(200),
          reason: z.string().trim().min(1).max(1000),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);
type SyncItemBody = z.infer<typeof SyncItem>;

function syncItem(b: SyncItemBody): PlaceSyncItem {
  switch (b.kind) {
    case "pin":
      return {
        kind: "pin",
        id: b.id,
        target: b.target.kind === "account" ? { kind: "account", accountId: b.target.accountId, contactId: b.target.contactId ?? null } : b.target,
        at: b.location,
        capturedAt: b.capturedAt,
        seen: b.seen,
        reason: b.reason,
      };
    case "pharmacy":
      return b;
    case "link":
      return { ...b, contactId: b.contactId ?? null };
  }
}

const query = (ctx: Ctx): Record<string, string> => Object.fromEntries(ctx.query.entries());

/** A CSV import body: the file's text and why it is being imported (0061). */
const CsvBody = z.object({ csv: z.string().min(1).max(900_000), reason: REASON }).strict();
const MAX_IMPORT_ROWS = 5000;

export function registerPlaceRoutes(router: Router<Principal>, h: PlaceRouteHelpers): void {
  // ---- pins -----------------------------------------------------------------------------------

  /** A doctor's practice pin. `?contact=` for the one doctor at an account who practises elsewhere. */
  router.add({
    method: "GET",
    pattern: "/v1/places/accounts/:accountId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const accountId = h.parse(ERP_ID, ctx.params["accountId"]);
      const contact = h.parse(ERP_ID.optional(), ctx.query.get("contact") ?? undefined);
      const place = await h.inTenant(ctx.principal, (tx) =>
        getPlace(tx, ctx.principal, { kind: "account", accountId, contactId: contact ?? null }),
      );
      return { status: 200, body: { place } };
    },
  });

  /**
   * Pins a practice: `201` when it had no pin, `202` with the proposal when it had one — moving a
   * pin is decided by somebody else (0135), so the caller learns it is waiting rather than done.
   */
  router.add({
    method: "PUT",
    pattern: "/v1/places/accounts/:accountId/location",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const accountId = h.parse(ERP_ID, ctx.params["accountId"]);
      const input = h.parse(SetLocation.extend({ contactId: ERP_ID.optional() }).strict(), ctx.body);
      const key: PlaceKey = { kind: "account", accountId, contactId: input.contactId ?? null };
      const result = await h.inTenant(ctx.principal, (tx) => setLocation(tx, ctx.principal, key, input, input.reason));
      return { status: result.outcome === "set" ? 201 : 202, body: result };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/pharmacies/:id/location",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(SetLocation, ctx.body);
      const result = await h.inTenant(ctx.principal, (tx) =>
        setLocation(tx, ctx.principal, { kind: "pharmacy", pharmacyId: id }, input, input.reason),
      );
      return { status: result.outcome === "set" ? 201 : 202, body: result };
    },
  });

  /**
   * Places a rep recorded offline (ADR-0020): pins, pharmacies and prescriber links, decided in
   * the order they arrive, each in its own transaction, by the rules a live write meets against
   * the register as it is now. One verdict per item, in the shape every sync route answers, so a
   * refusal reaches the rep's outbox with its reason rather than vanishing.
   */
  router.add({
    method: "POST",
    pattern: "/v1/sync/places",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const { items } = h.parse(z.object({ items: z.array(SyncItem).max(200) }).strict(), ctx.body);
      const results: Array<{ id: string; ok: boolean; outcome?: string; type?: string; error?: string; duplicateOf?: string }> = [];
      for (const item of items) {
        try {
          const outcome = await h.inTenant(ctx.principal, (tx) => replayPlaceItem(tx, ctx.principal, syncItem(item)));
          results.push({ id: item.id, ok: true, outcome });
        } catch (err) {
          const problem = toProblem(err);
          results.push({
            id: item.id,
            ok: false,
            type: problem.kind,
            error: problem.detail ?? problem.message,
            // The pharmacy already in the register, when a queued one was refused as a duplicate of
            // it unambiguously: the device re-points what it queued with the refused one (0226).
            ...(err instanceof DuplicatePharmacyError && err.duplicateOf !== null ? { duplicateOf: err.duplicateOf } : {}),
          });
        }
      }
      const accepted = results.filter((r) => r.ok).length;
      return { status: 200, body: { accepted, rejected: results.length - accepted, results } };
    },
  });

  /** The proposed moves the caller may decide. */
  router.add({
    method: "GET",
    pattern: "/v1/team/place-changes",
    handler: async (ctx: Ctx): Promise<HandlerResult> => ({
      status: 200,
      body: { data: await h.inTenant(ctx.principal, (tx) => changesToDecide(tx, ctx.principal)) },
    }),
  });

  router.add({
    method: "POST",
    pattern: "/v1/place-changes/:id/:action",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const action = h.parse(z.enum(["approve", "reject", "withdraw"]), ctx.params["action"]);
      const body = h.parse(z.object({ reason: z.string().trim().max(1000).optional() }).strict(), ctx.body ?? {});
      const change = await h.inTenant(ctx.principal, (tx) =>
        decideChange(tx, ctx.principal, id, { action, reason: body.reason }),
      );
      return { status: 200, body: { change } };
    },
  });

  /** Practice pins from a spreadsheet (**administrator**): pins the unpinned, never moves a pin. */
  router.add({
    method: "POST",
    pattern: "/v1/admin/places/import",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(CsvBody, ctx.body);
      const { header, rows } = parseCsv(input.csv);
      requireColumns(header, ["erp_account_id", "latitude", "longitude"]);
      tooMany(rows.length);
      const data = await h.asChange(ctx.principal, input.reason, (tx) => importAccountLocations(tx, ctx.principal, rows, input.reason));
      return { status: 200, body: { data, counts: counts(data) } };
    },
  });

  // ---- the pharmacy register ------------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/pharmacies",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(
        z
          .object({
            q: z.string().max(100).optional(),
            mine: z.enum(["true", "false"]).optional(),
            status: z.enum(["pending", "active", "rejected", "closed", "decidable"]).optional(),
            limit: z.coerce.number().int().min(1).max(500).optional(),
          })
          .strict(),
        query(ctx),
      );
      const data = await h.inTenant(ctx.principal, (tx) =>
        listPharmacies(tx, ctx.principal, { search: q.q, mine: q.mine === "true", status: q.status, limit: q.limit ?? 100 }),
      );
      return { status: 200, body: { data } };
    },
  });

  /**
   * Pharmacies near a point, nearest first: the caller's own position (`lat`, `lng` — used for this
   * answer and never stored) or a doctor's pin (`accountId`, optionally `contactId`), which also marks
   * the pharmacies that doctor is linked to.
   */
  router.add({
    method: "GET",
    pattern: "/v1/pharmacies/nearby",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(
        z
          .object({
            lat: z.coerce.number().min(-90).max(90).optional(),
            lng: z.coerce.number().min(-180).max(180).optional(),
            accountId: ERP_ID.optional(),
            contactId: ERP_ID.optional(),
            radiusKm: z.coerce.number().min(0.05).max(50).optional(),
            limit: z.coerce.number().int().min(1).max(200).optional(),
          })
          .strict()
          .refine((v) => (v.lat === undefined) === (v.lng === undefined), { message: "lat and lng come together", path: ["lat"] })
          .refine((v) => v.accountId !== undefined || v.lat !== undefined, {
            message: "search from a doctor (accountId) or from a point (lat, lng)",
            path: ["accountId"],
          }),
        query(ctx),
      );
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const doctor = q.accountId === undefined ? undefined : { accountId: q.accountId, contactId: q.contactId ?? null };
        let centre: { latitude: number; longitude: number };
        if (q.lat !== undefined && q.lng !== undefined) {
          centre = { latitude: q.lat, longitude: q.lng };
        } else {
          const pin = await doctorPin(tx, ctx.principal, q.accountId!, q.contactId ?? null);
          centre = { latitude: pin.latitude, longitude: pin.longitude };
        }
        const radiusKm = q.radiusKm ?? 2;
        const data = await nearbyPharmacies(tx, ctx.principal, {
          ...centre,
          radiusKm,
          limit: q.limit ?? 50,
          ...(doctor !== undefined ? { doctor } : {}),
        });
        return { centre, radiusKm, data };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/pharmacies/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const on = h.parse(ISO_DATE.optional(), ctx.query.get("on") ?? undefined);
      const body = await h.inTenant(ctx.principal, async (tx) => ({
        pharmacy: await getPharmacy(tx, ctx.principal, id),
        place: await getPlace(tx, ctx.principal, { kind: "pharmacy", pharmacyId: id }),
        doctors: await doctorsForPharmacy(tx, ctx.principal, id, on ?? null),
      }));
      return { status: 200, body };
    },
  });

  /**
   * Adds a pharmacy under a device-minted id. A rep's addition waits for somebody else to confirm
   * it; an administrator's is in the register at once. `201` when written, `200` for a replay.
   */
  router.add({
    method: "POST",
    pattern: "/v1/pharmacies",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const input = h.parse(
        z
          .object({
            id: UUID,
            name: z.string().trim().min(1).max(200),
            licenceNumber: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9/._ -]{0,63}$/).optional(),
            chain: OPT_TEXT(120),
            phone: z.string().trim().regex(/^[+0-9][0-9 ()-]{3,31}$/).optional(),
            address: OPT_TEXT(400),
            city: OPT_TEXT(120),
            location: Location.optional(),
            confirmDistinct: z.boolean().optional(),
          })
          .strict(),
        ctx.body,
      );
      const result = await h.inTenant(ctx.principal, (tx) => addPharmacy(tx, ctx.principal, input));
      return { status: result.created ? 201 : 200, body: result };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/pharmacies/:id/:decision",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const decision = h.parse(z.enum(["approve", "reject"]), ctx.params["decision"]);
      const body = h.parse(z.object({ reason: z.string().trim().max(1000).optional() }).strict(), ctx.body ?? {});
      const pharmacy = await h.inTenant(ctx.principal, (tx) =>
        decidePharmacy(tx, ctx.principal, id, { approve: decision === "approve", reason: body.reason }),
      );
      return { status: 200, body: { pharmacy } };
    },
  });

  /** Corrects the register's facts, links an ERP customer, or closes a pharmacy (**administrator**). */
  router.add({
    method: "PATCH",
    pattern: "/v1/admin/pharmacies/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const id = h.parse(UUID, ctx.params["id"]);
      const nullable = (max: number) => z.string().trim().min(1).max(max).nullable().optional();
      const input = h.parse(
        z
          .object({
            name: z.string().trim().min(1).max(200).optional(),
            licenceNumber: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9/._ -]{0,63}$/).nullable().optional(),
            chain: nullable(120),
            phone: z.string().trim().regex(/^[+0-9][0-9 ()-]{3,31}$/).nullable().optional(),
            address: nullable(400),
            city: nullable(120),
            erpAccountId: ERP_ID.nullable().optional(),
            status: z.literal("closed").optional(),
            // Who corrected the register and why is a record (0226, docs/ADR-0022), like a
            // territory change (0061): the database refuses the correction without both.
            reason: REASON,
          })
          .strict(),
        ctx.body,
      );
      const { reason, ...changes } = input;
      const pharmacy = await h.asChange(ctx.principal, reason, (tx) => updatePharmacy(tx, ctx.principal, id, changes));
      return { status: 200, body: { pharmacy } };
    },
  });

  /** Every correction of a pharmacy's facts, with who made it and why (**administrator**, 0226). */
  router.add({
    method: "GET",
    pattern: "/v1/admin/pharmacies/:id/corrections",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const id = h.parse(UUID, ctx.params["id"]);
      const data = await h.inTenant(ctx.principal, (tx) => pharmacyCorrections(tx, ctx.principal, id));
      return { status: 200, body: { data } };
    },
  });

  /** The territories to choose from and the pharmacy's assignments with their reasons (**administrator**). */
  router.add({
    method: "GET",
    pattern: "/v1/admin/pharmacies/:id/territory",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const id = h.parse(UUID, ctx.params["id"]);
      const body = await h.inTenant(ctx.principal, (tx) => pharmacyTerritory(tx, ctx.principal, id));
      return { status: 200, body };
    },
  });

  /** A pharmacy's territory from a date (**administrator**, with a reason — 0061). */
  router.add({
    method: "PUT",
    pattern: "/v1/admin/pharmacies/:id/territory",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ territoryId: UUID, validFrom: ISO_DATE, reason: REASON }).strict(), ctx.body);
      const pharmacy = await h.asChange(ctx.principal, input.reason, (tx) =>
        assignPharmacy(tx, ctx.principal, id, { territoryId: input.territoryId, validFrom: input.validFrom }),
      );
      return { status: 200, body: { pharmacy } };
    },
  });

  /**
   * The register from a spreadsheet (**administrator**). Columns: `name` (required),
   * `licence_number`, `chain`, `phone`, `address`, `city`, `latitude`, `longitude`,
   * `erp_account_id`, `territory` (a territory code). Deduplicated by licence, then by a namesake
   * close by; every row answers with what happened to it.
   */
  router.add({
    method: "POST",
    pattern: "/v1/admin/pharmacies/import",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(CsvBody.extend({ validFrom: ISO_DATE.optional() }).strict(), ctx.body);
      const { header, rows } = parseCsv(input.csv);
      requireColumns(header, ["name"]);
      tooMany(rows.length);
      const validFrom = input.validFrom ?? new Date().toISOString().slice(0, 10);
      const data = await h.asChange(ctx.principal, input.reason, (tx) =>
        importPharmacies(tx, ctx.principal, rows, validFrom, input.reason),
      );
      return { status: 200, body: { data, counts: counts(data) } };
    },
  });

  // ---- doctor ↔ pharmacy links ------------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/accounts/:accountId/pharmacy-links",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const accountId = h.parse(ERP_ID, ctx.params["accountId"]);
      const q = h.parse(
        z.object({ contactId: ERP_ID.optional(), on: ISO_DATE.optional(), history: z.enum(["true", "false"]).optional() }).strict(),
        query(ctx),
      );
      const data = await h.inTenant(ctx.principal, (tx) =>
        linksForDoctor(tx, ctx.principal, {
          accountId,
          contactId: q.contactId ?? null,
          on: q.on ?? null,
          history: q.history === "true",
        }),
      );
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/accounts/:accountId/pharmacy-links",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const accountId = h.parse(ERP_ID, ctx.params["accountId"]);
      const input = h.parse(
        z
          .object({
            id: UUID,
            contactId: ERP_ID.optional(),
            pharmacyId: UUID,
            sharePct: z.number().min(0).max(100).optional(),
            note: OPT_TEXT(1000),
            validFrom: ISO_DATE.optional(),
          })
          .strict(),
        ctx.body,
      );
      const result = await h.inTenant(ctx.principal, async (tx) =>
        addLink(tx, ctx.principal, {
          id: input.id,
          accountId,
          contactId: input.contactId ?? null,
          pharmacyId: input.pharmacyId,
          sharePct: input.sharePct,
          note: input.note,
          validFrom:
            input.validFrom ?? (await tx.query<{ d: string }>("SELECT CURRENT_DATE::text AS d")).rows[0]!.d,
        }),
      );
      return { status: result.created ? 201 : 200, body: result };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/pharmacy-links/:id/end",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const body = h.parse(z.object({ validTo: ISO_DATE.optional() }).strict(), ctx.body ?? {});
      const link = await h.inTenant(ctx.principal, (tx) => endLink(tx, ctx.principal, id, body.validTo ?? null));
      return { status: 200, body: { link } };
    },
  });

  /** Pharmacies per doctor and doctors per pharmacy, over the accounts the caller covers. */
  router.add({
    method: "GET",
    pattern: "/v1/reports/pharmacy-links",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(z.object({ on: ISO_DATE.optional() }).strict(), query(ctx));
      const body = await h.inTenant(ctx.principal, (tx) => linkReport(tx, ctx.principal, q.on ?? null));
      return { status: 200, body };
    },
  });

  // ---- check-in verification -----------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/visits/:id/place-check",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const check = await h.inTenant(ctx.principal, (tx) => visitCheck(tx, ctx.principal, id));
      return { status: 200, body: { check } };
    },
  });

  /**
   * The team's verdicts in a period — by default the ones worth a look (far, low accuracy, no
   * position, no pin); `?verdict=` repeats to choose.
   */
  router.add({
    method: "GET",
    pattern: "/v1/team/place-checks",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const raw = query(ctx);
      const q = h.parse(
        z
          .object({
            from: ISO_DATE,
            to: ISO_DATE,
            repId: UUID.optional(),
            limit: z.coerce.number().int().min(1).max(500).optional(),
          })
          .refine((v) => v.from <= v.to, { message: "from must not be after to", path: ["from"] }),
        { from: raw["from"], to: raw["to"], repId: raw["repId"], limit: raw["limit"] },
      );
      const verdicts = h.parse(
        z.array(z.enum(VERDICTS as unknown as [string, ...string[]])),
        ctx.query.getAll("verdict"),
      ) as typeof VERDICTS[number][];
      const data = await h.inTenant(ctx.principal, (tx) =>
        teamChecks(tx, ctx.principal, {
          from: q.from,
          to: q.to,
          repId: q.repId,
          verdicts: verdicts.length > 0 ? verdicts : VERDICTS.filter((v) => v !== "near"),
          limit: q.limit ?? 200,
        }),
      );
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/reports/place-checks",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(
        z
          .object({ from: ISO_DATE, to: ISO_DATE, scope: z.enum(["own", "team"]).optional() })
          .strict()
          .refine((v) => v.from <= v.to, { message: "from must not be after to", path: ["from"] }),
        query(ctx),
      );
      const body = await h.inTenant(ctx.principal, async (tx) => ({
        from: q.from,
        to: q.to,
        scope: q.scope ?? "own",
        policy: await placePolicy(tx),
        data: await checkSummary(tx, ctx.principal, { from: q.from, to: q.to, scope: q.scope ?? "own" }),
      }));
      return { status: 200, body };
    },
  });

  // ---- policy ---------------------------------------------------------------------------------

  /** The thresholds every rep is measured against — readable by every rep. */
  router.add({
    method: "GET",
    pattern: "/v1/place-policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => ({
      status: 200,
      body: await h.inTenant(ctx.principal, (tx) => placePolicy(tx)),
    }),
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/place-policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(
        z
          .object({
            farThresholdM: z.number().int().min(25).max(10000),
            maxAccuracyM: z.number().int().min(5).max(5000),
            reason: REASON,
          })
          .strict(),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        translated(() => setPlacePolicy(tx, ctx.principal.tenantId, input)),
      );
      return { status: 200, body };
    },
  });
}

function requireColumns(header: readonly string[], needed: readonly string[]): void {
  const missing = needed.filter((c) => !header.includes(c));
  if (missing.length > 0) {
    throw validationFailed(`the file has no ${missing.join(", ")} column — the header names the columns`);
  }
}

function tooMany(n: number): void {
  if (n === 0) throw validationFailed("the file has a header and no rows");
  if (n > MAX_IMPORT_ROWS) {
    throw validationFailed(`${String(n)} rows is more than one import takes (${String(MAX_IMPORT_ROWS)}); split the file`);
  }
}

function counts(rows: ReadonlyArray<{ readonly outcome: string }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.outcome] = (out[r.outcome] ?? 0) + 1;
  return out;
}
