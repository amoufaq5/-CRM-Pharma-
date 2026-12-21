import type { PoolClient } from "pg";
import { z } from "zod";

import { requireAnyRole, requireRole, type Principal } from "../principal.js";
import { ApiError, notFound } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import {
  addFile,
  approveVersion,
  CHUNK_SIZE,
  completeFile,
  CONTENT_FILE_ROLES,
  CONTENT_KINDS,
  CONTENT_TYPES,
  createItem,
  getItem,
  library,
  listItems,
  maxBytesFor,
  newVersion,
  presentationsWhere,
  putChunk,
  readChunk,
  recordPresentation,
  removeFile,
  returnVersion,
  reviewEvents,
  reviewQueue,
  submitVersion,
  updateVersion,
  usageReport,
  withdrawVersion,
} from "./content.js";

/**
 * The content library's routes (0140-0143, docs/ADR-0014).
 *
 * Who may do what, stated once:
 *   - every rep reads the library (approved, in-date material) and its bytes, and records what
 *     they presented at their own visits;
 *   - `marketing` authors: items, versions, files, chunks, submission;
 *   - `compliance` reviews: the queue, approval and return — never of a version they wrote or
 *     submitted (a CHECK, answered 403);
 *   - either may withdraw approved material, and either reads every item and every draft;
 *   - the usage report covers the caller, their team, or — for marketing and compliance — the
 *     whole tenant.
 */
export interface ContentRouteHelpers {
  inTenant<T>(p: Principal, fn: (tx: PoolClient) => Promise<T>): Promise<T>;
  parse<T>(schema: z.ZodType<T>, value: unknown): T;
}

type Ctx = RequestContext<Principal>;

const UUID = z.string().uuid();
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const ISO_INSTANT = z.string().datetime({ offset: true });
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const AUDIENCE = z.array(z.string().regex(/^[a-z][a-z0-9_-]{1,39}$/, "a specialty code: lowercase, 2–40 characters")).max(30);
const REASON = z.string().trim().min(10).max(1000);
const VIDEO_URL = z.string().max(2000).regex(/^https:\/\/\S+$/, "an https link");

const versionFields = {
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).nullable(),
  changeSummary: z.string().max(2000).nullable(),
  validFrom: ISO_DATE,
  validUntil: ISO_DATE,
  audience: AUDIENCE,
  externalVideoUrl: VIDEO_URL.nullable(),
  products: z.array(ERP_ID).max(50),
  areaIds: z.array(UUID).max(20),
};

const REVIEWERS = ["marketing", "compliance"] as const;
const isReviewer = (p: Principal): boolean => p.roles.includes("marketing") || p.roles.includes("compliance");

export function registerContentRoutes(router: Router<Principal>, h: ContentRouteHelpers): void {
  // ---- the rep's library --------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/content/library",
    handler: async (ctx: Ctx): Promise<HandlerResult> => ({
      status: 200,
      body: await h.inTenant(ctx.principal, (tx) => library(tx, ctx.principal.repProfileId)),
    }),
  });

  /** One chunk of a file, base64 — the shape 0033's attachment bytes take, one 512 KiB piece at a time. */
  router.add({
    method: "GET",
    pattern: "/v1/content/files/:id/chunks/:n",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const n = h.parse(z.coerce.number().int().min(0).max(1000), ctx.params["n"]);
      // `no-store` like every answer here: the device keeps the bytes in its own store, where it
      // can delete them when the version is withdrawn, and not in an HTTP cache it cannot reach.
      const body = await h.inTenant(ctx.principal, (tx) => readChunk(tx, id, n, isReviewer(ctx.principal)));
      return { status: 200, body };
    },
  });

  // ---- presentations ---------------------------------------------------------------

  router.add({
    method: "POST",
    pattern: "/v1/content/presentations",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const input = h.parse(
        z
          .object({
            id: UUID,
            visitId: UUID,
            startedAt: ISO_INSTANT,
            endedAt: ISO_INSTANT,
            slides: z
              .array(
                z
                  .object({
                    versionId: UUID,
                    page: z.number().int().min(1).max(200).nullable(),
                    shownMs: z.number().int().min(0).max(43200000),
                  })
                  .strict(),
              )
              .min(1)
              .max(1000),
          })
          .strict()
          .refine((v) => Date.parse(v.endedAt) >= Date.parse(v.startedAt), { message: "endedAt is before startedAt", path: ["endedAt"] })
          .refine((v) => Date.parse(v.startedAt) <= Date.now() + 10 * 60 * 1000, { message: "startedAt is in the future", path: ["startedAt"] }),
        ctx.body,
      );
      const out = await h.inTenant(ctx.principal, (tx) =>
        recordPresentation(tx, ctx.principal.tenantId, ctx.principal.repProfileId, input),
      );
      return { status: out.replayed ? 200 : 201, body: out.presentation };
    },
  });

  /** What was shown at a visit — readable by whoever may read the visit. */
  router.add({
    method: "GET",
    pattern: "/v1/visits/:id/presentations",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const data = await h.inTenant(ctx.principal, async (tx) => {
        const { rows } = await tx.query<{ ok: boolean }>(
          "SELECT crm.rep_can_supervise($1, v.rep_profile_id) AS ok FROM crm.visit v WHERE v.id = $2",
          [ctx.principal.repProfileId, id],
        );
        if (rows[0] === undefined || (rows[0].ok !== true && !isReviewer(ctx.principal))) throw notFound("no such visit");
        return presentationsWhere(tx, "p.visit_id = $1", [id]);
      });
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/reports/content-usage",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(
        z
          .object({ from: ISO_DATE, to: ISO_DATE, scope: z.enum(["own", "team", "all"]).optional() })
          .refine((v) => v.from <= v.to, { message: "from must not be after to", path: ["from"] }),
        Object.fromEntries(ctx.query.entries()),
      );
      const scope = q.scope ?? "own";
      if (scope === "all") requireAnyRole(ctx.principal, REVIEWERS);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        let reps: string[] | null = [ctx.principal.repProfileId];
        if (scope === "team") {
          const { rows } = await tx.query<{ rep_profile_id: string }>("SELECT rep_profile_id FROM crm.managed_rep_ids($1)", [
            ctx.principal.repProfileId,
          ]);
          reps = [ctx.principal.repProfileId, ...rows.map((r) => r.rep_profile_id)];
        } else if (scope === "all") {
          reps = null;
        }
        return usageReport(tx, { from: q.from, to: q.to, reps });
      });
      return { status: 200, body: { from: q.from, to: q.to, scope, ...body } };
    },
  });

  // ---- authoring and review: marketing and compliance --------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/content/items",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, REVIEWERS);
      const q = h.parse(
        z.object({ q: z.string().max(100).optional(), state: z.string().max(20).optional() }),
        Object.fromEntries(ctx.query.entries()),
      );
      const data = await h.inTenant(ctx.principal, (tx) => listItems(tx, q));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/content/items",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "marketing");
      const input = h.parse(
        z
          .object({
            code: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/, "1–40 letters, digits, '.', '_', '/' or '-'"),
            kind: z.enum(CONTENT_KINDS),
            language: z.enum(["en", "ar"]),
            title: versionFields.title,
            description: versionFields.description.optional(),
            changeSummary: versionFields.changeSummary.optional(),
            validFrom: versionFields.validFrom,
            validUntil: versionFields.validUntil,
            audience: versionFields.audience.optional(),
            externalVideoUrl: versionFields.externalVideoUrl.optional(),
            products: versionFields.products.optional(),
            areaIds: versionFields.areaIds.optional(),
          })
          .strict()
          .refine((v) => v.validUntil >= v.validFrom, { message: "validUntil is before validFrom", path: ["validUntil"] }),
        ctx.body,
      );
      const body = await h.inTenant(ctx.principal, (tx) =>
        createItem(tx, ctx.principal.tenantId, ctx.principal.repProfileId, input),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/content/items/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, REVIEWERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const item = await getItem(tx, id);
        const events: Record<string, readonly Record<string, unknown>[]> = {};
        for (const v of item.versions) events[v.id] = await reviewEvents(tx, v.id);
        return { ...item, events };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/content/items/:id/versions",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "marketing");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ changeSummary: versionFields.changeSummary.optional() }).strict(), ctx.body ?? {});
      const body = await h.inTenant(ctx.principal, (tx) =>
        newVersion(tx, ctx.principal.repProfileId, id, input.changeSummary ?? null),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "PATCH",
    pattern: "/v1/content/versions/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "marketing");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z
          .object({
            title: versionFields.title.optional(),
            description: versionFields.description.optional(),
            changeSummary: versionFields.changeSummary.optional(),
            validFrom: versionFields.validFrom.optional(),
            validUntil: versionFields.validUntil.optional(),
            audience: versionFields.audience.optional(),
            externalVideoUrl: versionFields.externalVideoUrl.optional(),
            products: versionFields.products.optional(),
            areaIds: versionFields.areaIds.optional(),
          })
          .strict()
          .refine((v) => Object.keys(v).length > 0, { message: "name something to change", path: ["_"] }),
        ctx.body,
      );
      const body = await h.inTenant(ctx.principal, (tx) => updateVersion(tx, ctx.principal.tenantId, id, input));
      return { status: 200, body };
    },
  });

  /** Declares a file: its role, type, size and SHA-256. The bytes follow as chunks. */
  router.add({
    method: "POST",
    pattern: "/v1/content/versions/:id/files",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "marketing");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z
          .object({
            role: z.enum(CONTENT_FILE_ROLES),
            position: z.number().int().min(1).max(200).optional(),
            fileName: z.string().trim().min(1).max(200).optional(),
            contentType: z.enum(CONTENT_TYPES),
            byteSize: z.number().int().min(1),
            sha256: z.string().regex(/^[0-9a-f]{64}$/, "64 lowercase hex digits"),
          })
          .strict()
          .superRefine((v, c) => {
            const max = maxBytesFor(v.contentType);
            if (v.byteSize > max) {
              c.addIssue({ code: "custom", path: ["byteSize"], message: `a ${v.contentType} file may be at most ${max} bytes` });
            }
          }),
        ctx.body,
      );
      const body = await h.inTenant(ctx.principal, (tx) =>
        addFile(tx, ctx.principal.tenantId, id, {
          role: input.role,
          position: input.position ?? 1,
          fileName: input.fileName ?? null,
          contentType: input.contentType,
          byteSize: input.byteSize,
          sha256: input.sha256,
        }),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/content/files/:id/chunks/:n",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "marketing");
      const id = h.parse(UUID, ctx.params["id"]);
      const n = h.parse(z.coerce.number().int().min(0).max(1000), ctx.params["n"]);
      const input = h.parse(
        z.object({ base64: z.string().min(4).max(Math.ceil(CHUNK_SIZE / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/, "base64") }).strict(),
        ctx.body,
      );
      const bytes = Buffer.from(input.base64, "base64");
      if (bytes.length === 0 || bytes.length > CHUNK_SIZE) throw new ApiError("validation_failed", `a chunk is 1 to ${CHUNK_SIZE} bytes`);
      const out = await h.inTenant(ctx.principal, (tx) => putChunk(tx, ctx.principal.tenantId, id, n, bytes));
      return { status: out.stored ? 201 : 200, body: { fileId: id, n, bytes: bytes.length, stored: out.stored } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/content/files/:id/complete",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "marketing");
      const id = h.parse(UUID, ctx.params["id"]);
      const body = await h.inTenant(ctx.principal, (tx) => completeFile(tx, id));
      return { status: 200, body };
    },
  });

  router.add({
    method: "DELETE",
    pattern: "/v1/content/files/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "marketing");
      const id = h.parse(UUID, ctx.params["id"]);
      await h.inTenant(ctx.principal, (tx) => removeFile(tx, id));
      return { status: 204 };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/content/versions/:id/submit",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "marketing");
      const id = h.parse(UUID, ctx.params["id"]);
      const body = await h.inTenant(ctx.principal, (tx) => submitVersion(tx, id, ctx.principal.repProfileId));
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/content/review-queue",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "compliance");
      const data = await h.inTenant(ctx.principal, (tx) => reviewQueue(tx, ctx.principal.repProfileId));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/content/versions/:id/approve",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "compliance");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ note: z.string().trim().max(2000).optional() }).strict(), ctx.body ?? {});
      const body = await h.inTenant(ctx.principal, (tx) => approveVersion(tx, id, ctx.principal.repProfileId, input.note ?? null));
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/content/versions/:id/return",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "compliance");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ reason: REASON }).strict(), ctx.body);
      const body = await h.inTenant(ctx.principal, (tx) => returnVersion(tx, id, ctx.principal.repProfileId, input.reason));
      return { status: 200, body };
    },
  });

  /** Takes approved material out of every rep's library at their next sync. */
  router.add({
    method: "POST",
    pattern: "/v1/content/versions/:id/withdraw",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, REVIEWERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ reason: REASON }).strict(), ctx.body);
      const body = await h.inTenant(ctx.principal, (tx) => withdrawVersion(tx, id, ctx.principal.repProfileId, input.reason));
      return { status: 200, body };
    },
  });
}
