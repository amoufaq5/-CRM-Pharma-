import { z } from "zod";

import { Uuid } from "./api.js";

/**
 * The approved-material wire shapes (docs/ADR-0014): the rep's library, the chunks a device
 * downloads, and the record of what was shown at a visit.
 *
 * Their own module, like `expenses.ts`, because they are one area's contract. Responses are
 * `.passthrough()` for the reason the rest of this package's are: a client that refused a field
 * the server added would break on every deploy for no gain.
 */

/** `CHUNK_SIZE` in the API, and the length every chunk but the last must have (0141). */
export const CONTENT_CHUNK_SIZE = 524_288;

export const CONTENT_KINDS = ["pdf", "slides", "image", "video"] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

export const CONTENT_FILE_ROLES = ["document", "page", "video", "poster"] as const;
export type ContentFileRole = (typeof CONTENT_FILE_ROLES)[number];

export const CONTENT_FILE_TYPES = ["application/pdf", "image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm"] as const;
export type ContentFileType = (typeof CONTENT_FILE_TYPES)[number];

/** 0141's per-file caps, so the upload form refuses before a byte is sent. */
export function contentMaxBytes(contentType: string): number {
  if (contentType === "application/pdf") return 25 * 1024 * 1024;
  if (contentType.startsWith("video/")) return 50 * 1024 * 1024;
  return 5 * 1024 * 1024;
}

/** The version standings 0142 records per slide, judged when the presentation started. */
export const CONTENT_STANDINGS = ["approved", "superseded", "withdrawn", "out_of_date", "not_approved"] as const;
export type ContentStanding = (typeof CONTENT_STANDINGS)[number];

export const ContentFile = z
  .object({
    id: Uuid,
    role: z.string(),
    position: z.number().int(),
    fileName: z.string().nullable(),
    contentType: z.string(),
    byteSize: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    chunkSize: z.number().int().positive(),
    chunkCount: z.number().int().nonnegative(),
    complete: z.boolean(),
    chunksUploaded: z.number().int().nonnegative(),
  })
  .passthrough();
export type ContentFile = z.infer<typeof ContentFile>;

const ProductRef = z.object({ erpItemId: z.string(), name: z.string().nullable() }).passthrough();
const AreaRef = z.object({ id: z.string(), code: z.string(), nameEn: z.string(), nameAr: z.string() }).passthrough();

export const LibraryEntry = z
  .object({
    itemId: Uuid,
    code: z.string(),
    kind: z.string(),
    language: z.string(),
    versionId: Uuid,
    versionNo: z.number().int(),
    title: z.string(),
    description: z.string().nullable(),
    validFrom: z.string(),
    validUntil: z.string(),
    audience: z.array(z.string()),
    externalVideoUrl: z.string().nullable(),
    approvedAt: z.string(),
    products: z.array(ProductRef),
    areas: z.array(AreaRef),
    files: z.array(ContentFile),
    totalBytes: z.number().int().nonnegative(),
    relevant: z.boolean(),
  })
  .passthrough();
export type LibraryEntry = z.infer<typeof LibraryEntry>;

export const ContentLibrary = z
  .object({
    asOf: z.string(),
    relevanceBasis: z.enum(["call_plans", "none"]),
    data: z.array(LibraryEntry),
  })
  .passthrough();
export type ContentLibrary = z.infer<typeof ContentLibrary>;

export const ContentChunk = z
  .object({
    fileId: Uuid,
    n: z.number().int().nonnegative(),
    chunkCount: z.number().int().positive(),
    contentType: z.string(),
    base64: z.string(),
  })
  .passthrough();
export type ContentChunk = z.infer<typeof ContentChunk>;

/**
 * `POST /v1/content/presentations`. Minted on the device when the presenter opens, and sent
 * through the outbox, because a rep details in a clinic basement as often as anywhere: what was
 * shown is evidence, and it must survive having no signal. The server replays a resend of the
 * same body and refuses a different body under the same id.
 */
export const PresentationBody = z
  .object({
    id: Uuid,
    visitId: Uuid,
    startedAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }),
    slides: z
      .array(
        z
          .object({
            versionId: Uuid,
            /** A page of a slide sequence; null for a PDF, an image or a video, which have none. */
            page: z.number().int().min(1).max(200).nullable(),
            shownMs: z.number().int().min(0).max(43_200_000),
          })
          .strict(),
      )
      .min(1)
      .max(1000),
  })
  .strict();
export type PresentationBody = z.infer<typeof PresentationBody>;

export const PresentationView = z
  .object({
    id: Uuid,
    visitId: Uuid,
    repProfileId: Uuid,
    repName: z.string().nullable(),
    startedAt: z.string(),
    endedAt: z.string(),
    recordedAt: z.string(),
    totalMs: z.number(),
    flagged: z.boolean(),
    slides: z.array(
      z
        .object({
          position: z.number().int(),
          versionId: Uuid,
          code: z.string(),
          title: z.string(),
          versionNo: z.number().int(),
          kind: z.string(),
          page: z.number().int().nullable(),
          shownMs: z.number(),
          standing: z.string(),
        })
        .passthrough(),
    ),
  })
  .passthrough();
export type PresentationView = z.infer<typeof PresentationView>;

export const PresentationList = z.object({ data: z.array(PresentationView) }).passthrough();
