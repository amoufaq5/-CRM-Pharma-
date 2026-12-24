import { z } from "zod";

import { ErpRecordId, IsoDate, Uuid } from "./api.js";

/**
 * Places captured offline (docs/ADR-0020): a practice or pharmacy pinned, a pharmacy found in the
 * field, and a doctor linked to the pharmacy that dispenses for them — queued on the device and
 * sent to `POST /v1/sync/places` when the signal returns.
 *
 * WHAT THE DEVICE SAYS IS WHAT IT SAW, never what it decided. The server decides every one of
 * these against the register as it is when the item arrives (the pin already set by somebody
 * else, the pharmacy somebody added this morning), and what changed there meanwhile wins. So a pin
 * carries `seen`: the pin the screen showed the rep when they captured it, or null when it showed
 * none. That one fact is what lets the server tell "I am the first to pin this practice" from "I
 * am moving a pin I looked at", and refuse either one when the register no longer matches it.
 */

const Lat = z.number().min(-90).max(90);
const Lng = z.number().min(-180).max(180);

export const PlaceLocationBody = z
  .object({
    latitude: Lat,
    longitude: Lng,
    accuracyM: z.number().min(0).max(100000).optional(),
    address: z.string().trim().min(1).max(400).optional(),
  })
  .strict();
export type PlaceLocationBody = z.infer<typeof PlaceLocationBody>;

/** When the rep captured the item, by the device's clock. The server dates a pin with it. */
const CapturedAt = z.string().datetime({ offset: true });

export const PlacePinBody = z
  .object({
    kind: z.literal("pin"),
    id: Uuid,
    target: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("account"), accountId: ErpRecordId, contactId: ErpRecordId.optional() }).strict(),
      z.object({ kind: z.literal("pharmacy"), pharmacyId: Uuid }).strict(),
    ]),
    location: PlaceLocationBody,
    capturedAt: CapturedAt,
    /** The pin the screen showed when this was captured; null when the place showed no pin. */
    seen: z.object({ latitude: Lat, longitude: Lng }).strict().nullable(),
    /** Required by the server for a move (`seen` set): at least ten characters. */
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();
export type PlacePinBody = z.infer<typeof PlacePinBody>;

export const PlacePharmacyBody = z
  .object({
    kind: z.literal("pharmacy"),
    id: Uuid,
    name: z.string().trim().min(1).max(200),
    licenceNumber: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9/._ -]{0,63}$/).optional(),
    chain: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().regex(/^[+0-9][0-9 ()-]{3,31}$/).optional(),
    address: z.string().trim().min(1).max(400).optional(),
    city: z.string().trim().min(1).max(120).optional(),
    location: PlaceLocationBody.optional(),
    /** "This is a different pharmacy from the namesake close by" — set when a refusal said so. */
    confirmDistinct: z.boolean().optional(),
    capturedAt: CapturedAt,
  })
  .strict();
export type PlacePharmacyBody = z.infer<typeof PlacePharmacyBody>;

export const PlaceLinkBody = z
  .object({
    kind: z.literal("link"),
    id: Uuid,
    accountId: ErpRecordId,
    contactId: ErpRecordId.optional(),
    pharmacyId: Uuid,
    sharePct: z.number().min(0).max(100).optional(),
    note: z.string().trim().min(1).max(1000).optional(),
    /** The day the rep learned it: the link holds from then, not from when it reached the server. */
    validFrom: IsoDate,
    capturedAt: CapturedAt,
    /**
     * Set only by the device, when it moved this link away from a pharmacy the server refused as a
     * duplicate (docs/ADR-0022, ADR-0026): what the link was queued with and the server's reason,
     * so the server records the move with the link and tells the rep once it lands.
     */
    redirectedFrom: z
      .object({
        pharmacyId: Uuid,
        pharmacyName: z.string().trim().min(1).max(200),
        reason: z.string().trim().min(1).max(1000),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PlaceLinkBody = z.infer<typeof PlaceLinkBody>;

export type PlaceSyncBody = PlacePinBody | PlacePharmacyBody | PlaceLinkBody;

/** What the server answers for an item it took; the per-row `outcome` of `/v1/sync/places`. */
export const PLACE_SYNC_OUTCOMES = ["set", "proposed", "already_there", "added", "replayed", "linked", "already_linked"] as const;
export type PlaceSyncOutcome = (typeof PLACE_SYNC_OUTCOMES)[number];
