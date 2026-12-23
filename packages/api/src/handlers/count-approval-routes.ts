import { z } from "zod";

import {
  adjustmentsForCount,
  adjustmentsForRep,
  approvalQueue,
  approversFor,
  countApprovalPolicy,
  decideCountAdjustment,
  getCount,
  getCountAdjustment,
  setCountApprovalPolicy,
} from "@crm/sample";
import { canSupervise } from "@crm/territory";

import { requireRole, type Principal } from "../principal.js";
import { notFound } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import type { RouteHelpers } from "./taxonomy-routes.js";

/**
 * A count's difference waits for a manager (0180, docs/ADR-0018).
 *
 * Registered from `buildRouter` with the shared helpers. The approver rule is the database's
 * (`crm.count_adjustment_approvers`): a route does not decide who may approve, it asks, so the
 * approval queue a manager sees and the refusal a non-approver gets cannot disagree.
 */

type Ctx = RequestContext<Principal>;

const UUID = z.string().uuid();
const REASON = z.string().trim().min(10).max(1000);
const NOTE = z.string().trim().min(1).max(1000);

const DecisionBody = z.object({ note: NOTE.optional() }).strict();
const RejectBody = z.object({ reason: REASON }).strict();
const PolicyBody = z
  .object({
    autoApproveUnits: z.number().min(0).max(999_999_999),
    controlledAlways: z.boolean(),
    escalateAfterHours: z.number().int().min(1).max(720),
    reason: REASON,
  })
  .strict();

const STATUSES = ["pending", "approved", "rejected", "withdrawn"] as const;

export function registerCountApprovalRoutes(router: Router<Principal>, h: RouteHelpers): void {
  /**
   * The requests this caller may decide right now. Empty for a rep who supervises nobody and
   * holds no administrator role — "nothing waits for you" is a fact, not a refusal.
   */
  router.add({
    method: "GET",
    pattern: "/v1/team/samples/count-adjustments",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const data = await h.inTenant(ctx.principal, (tx) => approvalQueue(tx, ctx.principal.repProfileId));
      return { status: 200, body: { data } };
    },
  });

  /** The caller's own requests, or a supervised rep's with `?rep=`. */
  router.add({
    method: "GET",
    pattern: "/v1/samples/count-adjustments",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const p = ctx.principal;
      const rep = ctx.query.get("rep");
      const statusRaw = ctx.query.get("status");
      const status = statusRaw === null ? undefined : h.parse(z.enum(STATUSES), statusRaw);
      const data = await h.inTenant(p, async (tx) => {
        const repProfileId = rep === null ? p.repProfileId : h.parse(UUID, rep);
        if (repProfileId !== p.repProfileId && !(await canSupervise(tx, p.repProfileId, repProfileId))) {
          throw notFound(`no rep ${repProfileId} on your team`);
        }
        return adjustmentsForRep(tx, repProfileId, { status });
      });
      return { status: 200, body: { data } };
    },
  });

  /**
   * One request, with who may decide it now. Visible to the rep it is about, to whoever
   * supervises them, and to anyone the chain currently names — an escalated approver who
   * does not supervise the rep must still be able to read what they are asked to approve.
   */
  router.add({
    method: "GET",
    pattern: "/v1/samples/count-adjustments/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const p = ctx.principal;
      const body = await h.inTenant(p, async (tx) => {
        const adjustment = await getCountAdjustment(tx, id);
        if (adjustment === null) throw notFound(`no count adjustment request ${id}`);
        const approvers = await approversFor(tx, id);
        const visible =
          adjustment.rep_profile_id === p.repProfileId ||
          approvers.some((a) => a.rep_profile_id === p.repProfileId) ||
          adjustment.decided_by === p.repProfileId ||
          (await canSupervise(tx, p.repProfileId, adjustment.rep_profile_id));
        if (!visible) throw notFound(`no count adjustment request ${id}`);
        return {
          ...adjustment,
          approvers: adjustment.status === "pending" ? approvers : [],
          mayDecide: adjustment.status === "pending" && approvers.some((a) => a.rep_profile_id === p.repProfileId),
        };
      });
      return { status: 200, body };
    },
  });

  /** The requests filed for one count, newest first: a count rejected twice shows both. */
  router.add({
    method: "GET",
    pattern: "/v1/samples/counts/:id/adjustments",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const countId = h.parse(UUID, ctx.params["id"]);
      const p = ctx.principal;
      const data = await h.inTenant(p, async (tx) => {
        const count = await getCount(tx, countId);
        if (count === null || !(await canSupervise(tx, p.repProfileId, count.rep_profile_id))) {
          throw notFound(`no sample count ${countId}`);
        }
        return adjustmentsForCount(tx, countId);
      });
      return { status: 200, body: { data } };
    },
  });

  /**
   * Approves: the counted difference is applied, the adjustments are queued for the ERP, and
   * the rep is told. The rep and the person who took the count are refused by the database.
   */
  router.add({
    method: "POST",
    pattern: "/v1/team/samples/count-adjustments/:id/approve",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(DecisionBody, ctx.body ?? {});
      const p = ctx.principal;
      const decision = await h.inTenant(p, (tx) =>
        decideCountAdjustment(tx, p.tenantId, id, p.repProfileId, "approve", input.note ?? null),
      );
      return {
        status: 200,
        body: {
          ...decision.adjustment,
          adjustments: decision.adjustments,
          // What happened to each adjustment's ERP mirror: queued, not applicable (the rep has
          // no ERP custody location), or named as unmirrorable.
          erp: decision.mirrors.map((m) => ({
            applicable: m.applicable,
            enqueued: m.enqueued,
            deadLettered: m.deadLettered,
            unmirroredReason: m.unmirroredReason,
          })),
        },
      };
    },
  });

  /** Rejects with a reason the rep reads: the count goes back to open for a recount. */
  router.add({
    method: "POST",
    pattern: "/v1/team/samples/count-adjustments/:id/reject",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(RejectBody, ctx.body ?? {});
      const p = ctx.principal;
      const decision = await h.inTenant(p, (tx) =>
        decideCountAdjustment(tx, p.tenantId, id, p.repProfileId, "reject", input.reason),
      );
      return { status: 200, body: decision.adjustment };
    },
  });

  // ---- the company's thresholds: administrators ---------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/admin/samples/count-approval-policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const body = await h.inTenant(ctx.principal, (tx) => countApprovalPolicy(tx));
      return { status: 200, body };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/samples/count-approval-policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(PolicyBody, ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        setCountApprovalPolicy(tx, ctx.principal.tenantId, {
          auto_approve_units: String(input.autoApproveUnits),
          controlled_always: input.controlledAlways,
          escalate_after_hours: input.escalateAfterHours,
        }),
      );
      return { status: 200, body };
    },
  });
}
