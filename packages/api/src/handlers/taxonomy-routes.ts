import type { PoolClient } from "pg";
import { z } from "zod";

import { requireRole, type Principal } from "../principal.js";
import { notFound } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import {
  classifyProduct,
  createArea,
  createClass,
  detailingByArea,
  listProducts,
  planEmphasis,
  taxonomyTree,
  TAXONOMY_CODE,
  updateArea,
  updateClass,
} from "./taxonomy.js";

/**
 * The routes over the CRM's therapeutic taxonomy (0094) and the ERP connection's admin view
 * (0092, 0093) — docs/ADR-0004.
 *
 * Registered from `buildRouter` with the three helpers every route there uses, passed in rather
 * than imported so this file and `routes.ts` do not import each other.
 */
export interface RouteHelpers {
  inTenant<T>(p: Principal, fn: (tx: PoolClient) => Promise<T>): Promise<T>;
  asChange<T>(p: Principal, reason: string, fn: (tx: PoolClient) => Promise<T>): Promise<T>;
  parse<T>(schema: z.ZodType<T>, value: unknown): T;
  /** Refuses a call plan the caller may neither own nor supervise, as a 404. */
  requireVisiblePlan(tx: PoolClient, p: Principal, planId: string): Promise<unknown>;
}

type Ctx = RequestContext<Principal>;

const UUID = z.string().uuid();
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const REASON = z.string().trim().min(10).max(1000);
const CODE = z.string().regex(TAXONOMY_CODE, "1–32 capital letters, digits, '-' or '_', starting with a letter or digit");
const NAME = z.string().trim().min(1).max(120);

export function registerTaxonomyRoutes(router: Router<Principal>, h: RouteHelpers): void {
  // ---- read: every rep ------------------------------------------------------

  /** The taxonomy, for any rep: a call plan and a report are read through it. */
  router.add({
    method: "GET",
    pattern: "/v1/taxonomy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => ({
      status: 200,
      body: await h.inTenant(ctx.principal, (tx) => taxonomyTree(tx)),
    }),
  });

  router.add({
    method: "GET",
    pattern: "/v1/taxonomy/products",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(
        z.object({
          areaId: UUID.optional(),
          classId: UUID.optional(),
          unclassified: z.enum(["true", "false"]).optional(),
          limit: z.coerce.number().int().min(1).max(500).optional(),
        }),
        Object.fromEntries(ctx.query.entries()),
      );
      const data = await h.inTenant(ctx.principal, (tx) =>
        listProducts(tx, {
          ...(q.areaId !== undefined ? { areaId: q.areaId } : {}),
          ...(q.classId !== undefined ? { classId: q.classId } : {}),
          unclassified: q.unclassified === "true",
          limit: q.limit ?? 200,
        }),
      );
      return { status: 200, body: { data } };
    },
  });

  /**
   * A call plan's product emphasis by therapeutic area. The plan is reached through the same
   * own-or-supervised rule as the plan itself, so this route can show nothing the plan route
   * would hide.
   */
  router.add({
    method: "GET",
    pattern: "/v1/call-plans/:id/emphasis",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        await h.requireVisiblePlan(tx, ctx.principal, id);
        return planEmphasis(tx, id);
      });
      return { status: 200, body };
    },
  });

  /**
   * Completed detailing by therapeutic area. `scope=team` covers everyone the caller may
   * supervise (which includes the caller); a rep with no team gets their own figures either way.
   */
  router.add({
    method: "GET",
    pattern: "/v1/reports/detailing-by-area",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(
        z
          .object({ from: ISO_DATE, to: ISO_DATE, scope: z.enum(["own", "team"]).optional() })
          .refine((v) => v.from <= v.to, { message: "from must not be after to", path: ["from"] }),
        Object.fromEntries(ctx.query.entries()),
      );
      const data = await h.inTenant(ctx.principal, (tx) =>
        detailingByArea(tx, {
          repProfileId: ctx.principal.repProfileId,
          scope: q.scope ?? "own",
          from: q.from,
          to: q.to,
        }),
      );
      return { status: 200, body: { from: q.from, to: q.to, scope: q.scope ?? "own", data } };
    },
  });

  // ---- write: administrators, one signature (0094) ---------------------------

  router.add({
    method: "POST",
    pattern: "/v1/admin/taxonomy/areas",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(z.object({ code: CODE, nameEn: NAME, nameAr: NAME, reason: REASON }).strict(), ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        createArea(tx, ctx.principal.tenantId, input),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "PATCH",
    pattern: "/v1/admin/taxonomy/areas/:id",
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
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        updateArea(tx, id, {
          ...(input.nameEn !== undefined ? { nameEn: input.nameEn } : {}),
          ...(input.nameAr !== undefined ? { nameAr: input.nameAr } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
        }),
      );
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/taxonomy/classes",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(
        z.object({ areaId: UUID, code: CODE, nameEn: NAME, nameAr: NAME, reason: REASON }).strict(),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        createClass(tx, ctx.principal.tenantId, input),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "PATCH",
    pattern: "/v1/admin/taxonomy/classes/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z
          .object({
            areaId: UUID.optional(),
            nameEn: NAME.optional(),
            nameAr: NAME.optional(),
            active: z.boolean().optional(),
            reason: REASON,
          })
          .strict()
          .refine(
            (v) => v.areaId !== undefined || v.nameEn !== undefined || v.nameAr !== undefined || v.active !== undefined,
            { message: "name nothing to change", path: ["_"] },
          ),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        updateClass(tx, id, {
          ...(input.areaId !== undefined ? { areaId: input.areaId } : {}),
          ...(input.nameEn !== undefined ? { nameEn: input.nameEn } : {}),
          ...(input.nameAr !== undefined ? { nameAr: input.nameAr } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
        }),
      );
      return { status: 200, body };
    },
  });

  /** Files a product under a class, or (`classId: null`) under none. */
  router.add({
    method: "PUT",
    pattern: "/v1/admin/taxonomy/products/:erpItemId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const erpItemId = h.parse(ERP_ID, ctx.params["erpItemId"]);
      const input = h.parse(z.object({ classId: UUID.nullable(), reason: REASON }).strict(), ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        classifyProduct(tx, ctx.principal.tenantId, erpItemId, input.classId),
      );
      return { status: 200, body };
    },
  });
}

// ===========================================================================
// The ERP connection, as an administrator sees it (0092, 0093).
// ===========================================================================

/** A rotation the database refused, with its named reason (`erp-agent-rotation-*`). */
export class ErpAgentRotationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ErpAgentRotationError";
  }
}

async function rotationAct<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const message = (err as { message?: string }).message ?? "";
    if (message.startsWith("erp-agent-rotation-no-principal") || message.startsWith("erp-agent-rotation-nothing-staged")) {
      throw notFound(message.replace(/^erp-agent-rotation-[a-z-]+: /, ""));
    }
    if (message.startsWith("erp-agent-rotation-")) {
      throw new ErpAgentRotationError(message.replace(/^erp-agent-rotation-[a-z-]+: /, ""));
    }
    throw err;
  }
}

/**
 * What the administrator sees of the CRM's connection to the ERP, and the three acts of a key
 * rotation. Reads and writes only the CRM's own rows: the API holds no ERP credential and never
 * presents a key; the scheduler does the verifying and reports back through these rows.
 */
export function registerErpConnectionRoutes(router: Router<Principal>, h: RouteHelpers): void {
  router.add({
    method: "GET",
    pattern: "/v1/admin/erp-connection",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const { rows: principal } = await tx.query<Record<string, unknown>>(
          `SELECT credential, enabled, agent_id::text AS "agentId", erp_role AS "erpRole",
                  next_agent_id::text AS "nextAgentId", next_staged_at AS "nextStagedAt",
                  next_verified_at AS "nextVerifiedAt", next_verified_roles AS "nextVerifiedRoles",
                  next_refusal AS "nextRefusal", previous_agent_id::text AS "previousAgentId",
                  switched_at AS "switchedAt", current_confirmed_at AS "currentConfirmedAt"
             FROM crm.erp_service_principal`,
        );
        const { rows: standing } = await tx.query<Record<string, unknown>>(
          `SELECT state, erp_status AS "erpStatus", reason, detail, since, observed_at AS "observedAt",
                  next_probe_at AS "nextProbeAt", crm.erp_standing_holds_writes(state) AS "holdsWrites"
             FROM crm.erp_tenant_standing`,
        );
        const { rows: rotation } = await tx.query<Record<string, unknown>>(
          `SELECT event, agent_id::text AS "agentId", actor, reason, detail, at
             FROM crm.erp_agent_rotation_event ORDER BY at DESC, id DESC LIMIT 20`,
        );
        const { rows: changes } = await tx.query<Record<string, unknown>>(
          `SELECT from_state AS "fromState", to_state AS "toState", erp_status AS "erpStatus", reason, detail, at
             FROM crm.erp_tenant_standing_change ORDER BY at DESC, id DESC LIMIT 20`,
        );
        return { principal: principal[0] ?? null, standing: standing[0] ?? null, rotation, standingChanges: changes };
      });
      return { status: 200, body };
    },
  });

  /** Stage the agent a rotation moves to. Its key must also be loaded into the scheduler. */
  router.add({
    method: "POST",
    pattern: "/v1/admin/erp-connection/rotation",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(z.object({ agentId: UUID, reason: REASON }).strict(), ctx.body);
      await h.inTenant(ctx.principal, (tx) =>
        rotationAct(() =>
          tx.query("SELECT crm.stage_next_erp_agent($1, $2, $3, $4)", [
            ctx.principal.tenantId,
            input.agentId,
            `rep:${ctx.principal.repProfileId}`,
            input.reason,
          ]),
        ),
      );
      return { status: 202, body: { staged: input.agentId } };
    },
  });

  /** Switch to the staged agent. Refused until the scheduler has verified its key, recently. */
  router.add({
    method: "POST",
    pattern: "/v1/admin/erp-connection/rotation/switch",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(z.object({ agentId: UUID, reason: REASON }).strict(), ctx.body);
      await h.inTenant(ctx.principal, (tx) =>
        rotationAct(() =>
          tx.query("SELECT crm.switch_to_next_erp_agent($1, $2, $3, $4)", [
            ctx.principal.tenantId,
            input.agentId,
            `rep:${ctx.principal.repProfileId}`,
            input.reason,
          ]),
        ),
      );
      return { status: 200, body: { switchedTo: input.agentId } };
    },
  });

  router.add({
    method: "DELETE",
    pattern: "/v1/admin/erp-connection/rotation",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(z.object({ reason: REASON }).strict(), ctx.body);
      await h.inTenant(ctx.principal, (tx) =>
        rotationAct(() =>
          tx.query("SELECT crm.cancel_next_erp_agent($1, $2, $3)", [
            ctx.principal.tenantId,
            `rep:${ctx.principal.repProfileId}`,
            input.reason,
          ]),
        ),
      );
      return { status: 200, body: { cancelled: true } };
    },
  });
}
