import type { PoolClient } from "pg";
import { z } from "zod";

import { fourEyesRequired, proposeConfigChange } from "@crm/db";
import { notifyPendingApprovals } from "@crm/notify";
import {
  absencePeople,
  absencesFor,
  cancelAbsence,
  companyCalendar,
  getAbsence,
  mayRecordAbsenceFor,
  personCalendar,
  setPersonTimeZone,
  APPROVAL_KINDS,
  recordAbsence,
  adjustmentsForCount,
  adjustmentsForRep,
  approvalQueue,
  approversFor,
  countApprovalPolicy,
  decideCountAdjustment,
  getCount,
  getCountAdjustment,
  setCountApprovalPolicy,
  setCompanyTimeZone,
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

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date is YYYY-MM-DD");
/**
 * A wall-clock time in the absent person's zone (0250; 0280 made it the person's own zone when
 * they keep one, else the company's): no offset, because the zone is theirs.
 */
const LOCAL_TIME = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "a time is YYYY-MM-DDTHH:MM, in the absent person's time zone");
const ABSENCE_REASON = z.string().trim().min(3).max(500);
const AbsenceBody = z
  .object({
    /** Whose absence. Omitted: the caller's own. */
    repProfileId: UUID.optional(),
    /** Whole days, both inclusive. */
    startsOn: DAY.optional(),
    endsOn: DAY.optional(),
    /** Part of a day (0250, docs/ADR-0025): from `startsAt` up to `endsAt`, in the company's zone. */
    startsAt: LOCAL_TIME.optional(),
    endsAt: LOCAL_TIME.optional(),
    /** The default delegate: takes every kind not named below. */
    delegateRepProfileId: UUID.nullable().optional(),
    stockCountDelegateRepProfileId: UUID.nullable().optional(),
    marketingDelegateRepProfileId: UUID.nullable().optional(),
    fourEyesDelegateRepProfileId: UUID.nullable().optional(),
    /** 0280. Who decides the absent person's expense claims meanwhile. */
    expenseDelegateRepProfileId: UUID.nullable().optional(),
    /**
     * 0280. Kinds left with nobody standing in — not the default delegate, nobody. Distinct from
     * an omitted per-kind delegate, which means "the default delegate takes it".
     */
    noDelegateFor: z.array(z.enum(APPROVAL_KINDS)).max(APPROVAL_KINDS.length).optional(),
    reason: ABSENCE_REASON,
  })
  .strict()
  .refine(
    (b) =>
      !(b.noDelegateFor ?? []).some(
        (k) =>
          (k === "stock_count" && b.stockCountDelegateRepProfileId) ||
          (k === "marketing" && b.marketingDelegateRepProfileId) ||
          (k === "four_eyes" && b.fourEyesDelegateRepProfileId) ||
          (k === "expense" && b.expenseDelegateRepProfileId),
      ),
    { message: "a kind is either given a delegate or left with nobody, not both", path: ["noDelegateFor"] },
  )
  .refine(
    (b) =>
      (b.startsOn !== undefined && b.endsOn !== undefined && b.startsAt === undefined && b.endsAt === undefined) ||
      (b.startsAt !== undefined && b.endsAt !== undefined && b.startsOn === undefined && b.endsOn === undefined),
    { message: "an absence gives either startsOn and endsOn (whole days) or startsAt and endsAt (part of a day)", path: ["startsOn"] },
  );
const CalendarBody = z.object({ timeZone: z.string().trim().min(1).max(64), reason: REASON }).strict();
const CancelAbsenceBody = z.object({ reason: ABSENCE_REASON }).strict();
const PersonZoneBody = z
  .object({
    /** Whose zone. Omitted: the caller's own. */
    repProfileId: UUID.optional(),
    /** An IANA zone, or null to read their absences in the company's zone again. */
    timeZone: z.string().trim().min(1).max(64).nullable(),
  })
  .strict();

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

  // ---- the absence calendar (0230, docs/ADR-0023 §1) ------------------------------------------
  //
  // While an approver is away their stock-count requests go to the delegate they named, or to the
  // next level up, at once. Who may record or cancel an absence is the database's rule (the person,
  // a manager over them, an administrator); these routes ask it first only so a refusal reads as
  // "not yours" rather than as a trigger's sentence, and the trigger asks again as the row lands.

  /** One person's absences — the caller's own, or with `?rep=` somebody they may record for. */
  router.add({
    method: "GET",
    pattern: "/v1/absences",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const p = ctx.principal;
      const rep = ctx.query.get("rep");
      const upcoming = ctx.query.get("upcoming") === "true";
      const data = await h.inTenant(p, async (tx) => {
        const repProfileId = rep === null ? p.repProfileId : h.parse(UUID, rep);
        if (repProfileId !== p.repProfileId && !(await mayRecordAbsenceFor(tx, p.repProfileId, repProfileId))) {
          throw notFound(`no rep ${repProfileId} whose absences you may see`);
        }
        return absencesFor(tx, repProfileId, { upcomingOnly: upcoming });
      });
      return { status: 200, body: { data } };
    },
  });

  /**
   * Who an absence can name to take over: every active person in the company, by name only. And
   * whose absences the caller may record: themself, the people they supervise today, or anybody
   * when they are an administrator — the trigger's rule, read for the form.
   */
  router.add({
    method: "GET",
    pattern: "/v1/absences/people",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const p = ctx.principal;
      const body = await h.inTenant(p, async (tx) => ({
        data: await absencePeople(tx, p.repProfileId),
        // The zone the form's times are read in (0250), so the screen can say so.
        timeZone: (await companyCalendar(tx)).time_zone,
      }));
      return { status: 200, body };
    },
  });

  /** Records an absence. The recorder is the caller, never the body. */
  router.add({
    method: "POST",
    pattern: "/v1/absences",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const p = ctx.principal;
      const input = h.parse(AbsenceBody, ctx.body);
      const result = await h.inTenant(p, (tx) =>
        recordAbsence(tx, p.tenantId, {
          repProfileId: input.repProfileId ?? p.repProfileId,
          ...(input.startsOn !== undefined ? { startsOn: input.startsOn } : {}),
          ...(input.endsOn !== undefined ? { endsOn: input.endsOn } : {}),
          ...(input.startsAt !== undefined ? { startsAt: input.startsAt } : {}),
          ...(input.endsAt !== undefined ? { endsAt: input.endsAt } : {}),
          delegateRepProfileId: input.delegateRepProfileId ?? null,
          stockCountDelegateRepProfileId: input.stockCountDelegateRepProfileId ?? null,
          marketingDelegateRepProfileId: input.marketingDelegateRepProfileId ?? null,
          fourEyesDelegateRepProfileId: input.fourEyesDelegateRepProfileId ?? null,
          expenseDelegateRepProfileId: input.expenseDelegateRepProfileId ?? null,
          noDelegateFor: input.noDelegateFor ?? [],
          reason: input.reason,
          recordedBy: p.repProfileId,
        }),
      );
      return { status: 201, body: { ...result.absence, approversTold: result.told } };
    },
  });

  /** Cancels an absence, with a reason. Never edited: a wrong one is cancelled and recorded again. */
  router.add({
    method: "POST",
    pattern: "/v1/absences/:id/cancel",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(CancelAbsenceBody, ctx.body ?? {});
      const p = ctx.principal;
      const result = await h.inTenant(p, async (tx) => {
        const absence = await getAbsence(tx, id);
        // Somebody who may neither see nor cancel it is told it does not exist, as a 404.
        if (
          absence === null ||
          (absence.rep_profile_id !== p.repProfileId &&
            absence.recorded_by !== p.repProfileId &&
            !(await mayRecordAbsenceFor(tx, p.repProfileId, absence.rep_profile_id)))
        ) {
          throw notFound(`no absence ${id}`);
        }
        return cancelAbsence(tx, p.tenantId, id, p.repProfileId, input.reason);
      });
      return { status: 200, body: { ...result.absence, approversTold: result.told } };
    },
  });

  // ---- a person's own time zone (0280, docs/ADR-0028) ----------------------------------------

  /**
   * The zone one person's part-day absences are read in — the caller's own, or with `?rep=`
   * somebody whose absences they may record. Their own zone when they keep one, else the company's.
   */
  router.add({
    method: "GET",
    pattern: "/v1/absences/time-zone",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const p = ctx.principal;
      const rep = ctx.query.get("rep");
      const body = await h.inTenant(p, async (tx) => {
        const repProfileId = rep === null ? p.repProfileId : h.parse(UUID, rep);
        if (repProfileId !== p.repProfileId && !(await mayRecordAbsenceFor(tx, p.repProfileId, repProfileId))) {
          throw notFound(`no rep ${repProfileId} whose absences you may see`);
        }
        return personCalendar(tx, repProfileId);
      });
      return { status: 200, body };
    },
  });

  /**
   * Sets one person's own zone, or clears it. The person, a manager over them, or an
   * administrator — the absence rule, which the row's trigger asks again. It moves no absence
   * already recorded: each keeps the zone it was read in.
   */
  router.add({
    method: "PUT",
    pattern: "/v1/absences/time-zone",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const p = ctx.principal;
      const input = h.parse(PersonZoneBody, ctx.body);
      const repProfileId = input.repProfileId ?? p.repProfileId;
      const body = await h.inTenant(p, async (tx) => {
        if (repProfileId !== p.repProfileId && !(await mayRecordAbsenceFor(tx, p.repProfileId, repProfileId))) {
          throw notFound(`no rep ${repProfileId} whose absences you may see`);
        }
        return setPersonTimeZone(tx, p.tenantId, repProfileId, input.timeZone, p.repProfileId);
      });
      return { status: 200, body };
    },
  });

  // ---- the company's time zone (0250, docs/ADR-0025) -----------------------------------------

  /**
   * The zone a part-day absence's times are read in, for the administrators' setting. Everybody
   * else reads it beside the people list (`/v1/absences/people`), which is where the form needs it.
   */
  router.add({
    method: "GET",
    pattern: "/v1/admin/company-calendar",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const body = await h.inTenant(ctx.principal, (tx) => companyCalendar(tx));
      return { status: 200, body };
    },
  });

  /**
   * Sets the company's zone. One signature: it changes how the next part-day absence's times are
   * read, and moves no absence already recorded — each keeps the zone it was read in.
   */
  router.add({
    method: "PUT",
    pattern: "/v1/admin/company-calendar",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(CalendarBody, ctx.body);
      const p = ctx.principal;
      const body = await h.asChange(p, input.reason, (tx) => setCompanyTimeZone(tx, p.tenantId, input.timeZone));
      return { status: 200, body };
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

  /**
   * Sets the thresholds, or proposes them when the change lets more through (0230,
   * docs/ADR-0023 §2).
   *
   * Raising `autoApproveUnits` or turning `controlledAlways` off means fewer differences reach a
   * manager, so it takes two administrators: this route files a proposal and answers 202, and
   * the change happens when a second administrator approves it at `/v1/admin/four-eyes/:id/approve`.
   * Lowering the threshold, turning the controlled check back on and every change to the
   * escalation period take one signature and are written at once (200). Which is which is the
   * database's answer (`crm.four_eyes_required_for`), asked against the policy in force, and the
   * trigger asks again as the write lands — so a route that guessed wrong would be refused, not
   * obeyed.
   */
  router.add({
    method: "PUT",
    pattern: "/v1/admin/samples/count-approval-policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(PolicyBody, ctx.body);
      const p = ctx.principal;
      const changes = {
        auto_approve_units: input.autoApproveUnits,
        controlled_always: input.controlledAlways,
        escalate_after_hours: input.escalateAfterHours,
      };
      const rowKey = { tenant_id: p.tenantId };
      const needed = await h.inTenant(p, (tx) => fourEyesRequired(tx, "count_approval_policy", changes, rowKey));
      if (needed.length > 0) {
        const proposal = await h.inTenant(p, async (tx) => {
          const result = await proposeConfigChange(tx, p.tenantId, {
            tableName: "count_approval_policy",
            rowKey,
            // The whole policy as asked, so the approver sees all three figures and the applier
            // writes all three.
            changes,
            proposedBy: p.repProfileId,
            reason: input.reason,
          });
          await notifyPendingApprovals(tx, p.tenantId, { onlyProposalId: result.proposal.id });
          return result.proposal;
        });
        return { status: 202, body: proposal };
      }
      const body = await h.asChange(p, input.reason, (tx) =>
        setCountApprovalPolicy(tx, p.tenantId, {
          auto_approve_units: String(input.autoApproveUnits),
          controlled_always: input.controlledAlways,
          escalate_after_hours: input.escalateAfterHours,
        }),
      );
      return { status: 200, body };
    },
  });
}

/**
 * Applies an approved count-approval-policy proposal (0230). Called from `applyProposal` in
 * `routes.ts`, inside the attribution block the approve route opens with the proposal named, so
 * the write meets the same trigger — and the same re-check of both administrators — as any other.
 * A figure the proposal does not carry keeps the value in force.
 */
export async function applyCountApprovalPolicyProposal(
  tx: PoolClient,
  tenantId: string,
  changes: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const current = await countApprovalPolicy(tx);
  const units = changes["auto_approve_units"];
  const controlled = changes["controlled_always"];
  const hours = changes["escalate_after_hours"];
  return setCountApprovalPolicy(tx, tenantId, {
    auto_approve_units:
      typeof units === "number" || typeof units === "string" ? String(units) : current.auto_approve_units,
    controlled_always: typeof controlled === "boolean" ? controlled : current.controlled_always,
    escalate_after_hours: typeof hours === "number" ? hours : current.escalate_after_hours,
  });
}
