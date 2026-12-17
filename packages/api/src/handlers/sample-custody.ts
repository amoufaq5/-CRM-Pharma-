import { withAttribution, withTenantContext } from "@crm/db";
import {
  DISCREPANCY_KINDS,
  ISSUE_RESOLUTIONS,
  confirmIssue,
  countUnits,
  disputeIssue,
  getCount,
  getIssue,
  getUnit,
  issuesFor,
  nameIssueLot,
  recordCountUnits,
  resolveIssue,
  setStockLocation,
  stockLocations,
  teamIssues,
  teamReconciliation,
  unitHistory,
  unitsFor,
  type UnitStatus,
} from "@crm/sample";
import { canSupervise } from "@crm/territory";
import type { PoolClient } from "pg";
import { z } from "zod";

import { requireRole, type Principal } from "../principal.js";
import { forbidden, notFound, validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import type { HandlerDeps } from "./routes.js";

/**
 * Custody that starts in the ERP (ADR-0005): issues, controlled units, the reconciliation.
 *
 * Its own module because `routes.ts` is the one file every slice of this product edits;
 * these routes need nothing from it but its dependencies, and the few helpers they share
 * are three lines each.
 */

type Ctx = RequestContext<Principal>;

const UUID = z.string().uuid();
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const SERIALS = z.array(z.string().regex(/^[A-Za-z0-9._/-]{1,64}$/)).min(1).max(500);
const QUANTITY = z.union([z.string().regex(/^\d{1,13}(\.\d{1,3})?$/), z.number().min(0)]);
const UNIT_STATUSES = ["registered", "held", "in_transit", "disbursed", "returned", "destroyed", "written_off", "missing"] as const;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const errors: Record<string, string> = {};
  for (const issue of result.error.issues) errors[issue.path.join(".") || "_"] = issue.message;
  throw validationFailed("the request body is not valid", errors);
}

async function inTenant<T>(deps: HandlerDeps, p: Principal, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await deps.pool.connect();
  try {
    return await withTenantContext(client, p.tenantId, fn);
  } finally {
    client.release();
  }
}

/** A 404 rather than a 403 for a rep the caller may not read — `routes.ts`'s rule. */
async function requireVisibleRep(tx: PoolClient, p: Principal, repProfileId: string, what: string): Promise<void> {
  if (!(await canSupervise(tx, p.repProfileId, repProfileId))) throw notFound(what);
}

const ConfirmBody = z.object({
  /** The receipt's id, minted by the device, so a replayed confirmation collapses. */
  id: UUID,
  occurredAt: z.string().datetime(),
  serials: SERIALS.optional(),
});

const DiscrepancyBody = z
  .object({
    /** Minted by the device, so a replayed report collapses. */
    id: UUID,
    kind: z.enum(DISCREPANCY_KINDS as unknown as [string, ...string[]]),
    receivedQuantity: QUANTITY,
    observedLotNumber: z.string().regex(/^[A-Za-z0-9._/-]{1,64}$/).nullish(),
    observedExpiryDate: ISO_DATE.nullish(),
    /** On `wrong_serials`: every serial that arrived, one per unit received (docs/ADR-0009). */
    observedSerials: SERIALS.nullish(),
    note: z.string().trim().min(1).max(500),
    occurredAt: z.string().datetime(),
  })
  .refine((b) => b.kind !== "wrong_lot" || (b.observedLotNumber ?? null) !== null, {
    message: "say which lot arrived",
    path: ["observedLotNumber"],
  })
  .refine((b) => b.kind !== "wrong_expiry" || (b.observedExpiryDate ?? null) !== null, {
    message: "say which expiry the packs carry",
    path: ["observedExpiryDate"],
  })
  .refine((b) => b.kind !== "wrong_serials" || (b.observedSerials ?? null) !== null, {
    message: "name the serials that arrived",
    path: ["observedSerials"],
  })
  .refine((b) => b.kind === "wrong_serials" || (b.observedSerials ?? null) === null, {
    message: "serials are named only on a wrong_serials report",
    path: ["observedSerials"],
  });

const NameLotBody = z.object({
  lotNumber: z.string().regex(/^[A-Za-z0-9._/-]{1,64}$/),
  expiryDate: ISO_DATE,
  materialKind: z.enum(["drug_sample", "promo_material"]),
  controlled: z.boolean(),
});

const ResolveBody = z.object({
  /** The receipt's id, when the resolution records one. */
  id: UUID,
  resolution: z.enum(ISSUE_RESOLUTIONS as unknown as [string, ...string[]]),
  note: z.string().trim().min(1).max(500),
  occurredAt: z.string().datetime(),
  serials: SERIALS.optional(),
});

const CountUnitsBody = z.object({ lotId: UUID, serials: z.array(z.string().regex(/^[A-Za-z0-9._/-]{1,64}$/)).max(500) });

const LocationBody = z.object({ erpWarehouseId: ERP_ID, reason: z.string().trim().min(10).max(500) });

export function registerSampleCustodyRoutes(router: Router<Principal>, deps: HandlerDeps): void {
  /** The caller's issues: what the warehouse sent them, open ones first. */
  router.add({
    method: "GET",
    pattern: "/v1/samples/issues",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const openOnly = ctx.query.get("open") === "true";
      const data = await inTenant(deps, ctx.principal, (tx) => issuesFor(tx, ctx.principal.repProfileId, { openOnly }));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/samples/issues/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = parse(UUID, ctx.params["id"]);
      const p = ctx.principal;
      const body = await inTenant(deps, p, async (tx) => {
        const issue = await getIssue(tx, id);
        if (issue === null) throw notFound(`no sample issue ${id}`);
        await requireVisibleRep(tx, p, issue.rep_profile_id, `no sample issue ${id}`);
        return issue;
      });
      return { status: 200, body };
    },
  });

  /**
   * The rep confirms the issue arrived as issued, which is the only way stock enters their bag.
   *
   * Only the rep it was made to may confirm it: a manager who confirmed for them would be
   * declaring stock into somebody else's bag through the front door of the issue.
   */
  router.add({
    method: "POST",
    pattern: "/v1/samples/issues/:id/confirm",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const issueId = parse(UUID, ctx.params["id"]);
      const input = parse(ConfirmBody, ctx.body);
      const p = ctx.principal;
      const body = await inTenant(deps, p, async (tx) => {
        const issue = await getIssue(tx, issueId);
        if (issue === null || issue.rep_profile_id !== p.repProfileId) throw notFound(`no sample issue ${issueId}`);
        return confirmIssue(tx, p.tenantId, {
          issueId,
          repProfileId: p.repProfileId,
          transactionId: input.id,
          occurredAt: new Date(input.occurredAt),
          ...(input.serials !== undefined ? { serials: input.serials } : {}),
        });
      });
      return { status: 201, body };
    },
  });

  /** The rep reports that what arrived differs. Nothing enters the bag; a manager resolves it. */
  router.add({
    method: "POST",
    pattern: "/v1/samples/issues/:id/discrepancy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const issueId = parse(UUID, ctx.params["id"]);
      const input = parse(DiscrepancyBody, ctx.body);
      const p = ctx.principal;
      const body = await inTenant(deps, p, async (tx) => {
        const issue = await getIssue(tx, issueId);
        if (issue === null || issue.rep_profile_id !== p.repProfileId) throw notFound(`no sample issue ${issueId}`);
        if (Number(input.receivedQuantity) > Number(issue.quantity)) {
          throw validationFailed("more cannot arrive than was issued", {
            receivedQuantity: `at most ${issue.quantity}`,
          });
        }
        return disputeIssue(tx, p.tenantId, {
          issueId,
          repProfileId: p.repProfileId,
          discrepancyId: input.id,
          kind: input.kind as (typeof DISCREPANCY_KINDS)[number],
          receivedQuantity: input.receivedQuantity,
          observedLotNumber: input.observedLotNumber ?? null,
          observedExpiryDate: input.observedExpiryDate ?? null,
          observedSerials: input.observedSerials ?? null,
          note: input.note,
          occurredAt: new Date(input.occurredAt),
        });
      });
      return { status: 201, body };
    },
  });

  /** The open issues of the caller's team: lots to name, differences to resolve. */
  router.add({
    method: "GET",
    pattern: "/v1/team/samples/issues",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const data = await inTenant(deps, ctx.principal, (tx) => teamIssues(tx, ctx.principal.repProfileId));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/team/samples/issues/:id/lot",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const issueId = parse(UUID, ctx.params["id"]);
      const input = parse(NameLotBody, ctx.body);
      const p = ctx.principal;
      const body = await inTenant(deps, p, async (tx) => {
        const issue = await getIssue(tx, issueId);
        if (issue === null) throw notFound(`no sample issue ${issueId}`);
        if (issue.rep_profile_id === p.repProfileId) {
          throw forbidden("the rep an issue was made to cannot name its lot");
        }
        await requireVisibleRep(tx, p, issue.rep_profile_id, `no sample issue ${issueId}`);
        return nameIssueLot(tx, p.tenantId, { issueId, actorRepProfileId: p.repProfileId, ...input });
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/team/samples/issues/:id/resolve",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const issueId = parse(UUID, ctx.params["id"]);
      const input = parse(ResolveBody, ctx.body);
      const p = ctx.principal;
      const body = await inTenant(deps, p, async (tx) => {
        const issue = await getIssue(tx, issueId);
        if (issue === null) throw notFound(`no sample issue ${issueId}`);
        if (issue.rep_profile_id === p.repProfileId) {
          throw forbidden("the rep who reported a difference cannot resolve it");
        }
        await requireVisibleRep(tx, p, issue.rep_profile_id, `no sample issue ${issueId}`);
        return resolveIssue(tx, p.tenantId, {
          issueId,
          resolverRepProfileId: p.repProfileId,
          resolution: input.resolution as (typeof ISSUE_RESOLUTIONS)[number],
          note: input.note,
          transactionId: input.id,
          occurredAt: new Date(input.occurredAt),
          ...(input.serials !== undefined ? { serials: input.serials } : {}),
        });
      });
      return { status: 200, body };
    },
  });

  /** The newest reconciliation per rep on the caller's team, most differences first. */
  router.add({
    method: "GET",
    pattern: "/v1/team/samples/reconciliation",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const data = await inTenant(deps, ctx.principal, (tx) => teamReconciliation(tx, ctx.principal.repProfileId));
      return { status: 200, body: { data } };
    },
  });

  /** Which ERP warehouse is each rep's stock location. Administrators only. */
  router.add({
    method: "GET",
    pattern: "/v1/admin/samples/stock-locations",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const data = await inTenant(deps, ctx.principal, (tx) => stockLocations(tx));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/samples/stock-locations/:repId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const repId = parse(UUID, ctx.params["repId"]);
      const input = parse(LocationBody, ctx.body);
      const p = ctx.principal;
      const body = await inTenant(deps, p, async (tx) => {
        const { rows } = await tx.query("SELECT 1 FROM crm.rep_profile WHERE id = $1", [repId]);
        if (rows.length === 0) throw notFound(`no rep ${repId}`);
        await withAttribution(tx, { repProfileId: p.repProfileId, reason: input.reason }, (a) =>
          setStockLocation(a, p.tenantId, repId, input.erpWarehouseId),
        );
        return (await stockLocations(tx)).find((l) => l.rep_profile_id === repId);
      });
      return { status: 200, body };
    },
  });

  /** The controlled units the caller answers for, optionally of one lot or one state. */
  router.add({
    method: "GET",
    pattern: "/v1/samples/units",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const lot = ctx.query.get("lotId");
      const status = ctx.query.get("status");
      const rep = ctx.query.get("rep");
      const p = ctx.principal;
      const data = await inTenant(deps, p, async (tx) => {
        const repProfileId = rep !== null ? parse(UUID, rep) : p.repProfileId;
        await requireVisibleRep(tx, p, repProfileId, `no rep ${repProfileId} on your team`);
        return unitsFor(tx, {
          repProfileId,
          ...(lot !== null ? { lotId: parse(UUID, lot) } : {}),
          ...(status !== null ? { status: parse(z.enum(UNIT_STATUSES), status) as UnitStatus } : {}),
        });
      });
      return { status: 200, body: { data } };
    },
  });

  /** Where one controlled unit has been, and who answered for it at each step. */
  router.add({
    method: "GET",
    pattern: "/v1/samples/units/:id/history",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = parse(UUID, ctx.params["id"]);
      const p = ctx.principal;
      const body = await inTenant(deps, p, async (tx) => {
        const unit = await getUnit(tx, id);
        if (unit === null || unit.holder_rep_profile_id === null) throw notFound(`no unit ${id}`);
        await requireVisibleRep(tx, p, unit.holder_rep_profile_id, `no unit ${id}`);
        return { ...unit, history: await unitHistory(tx, id) };
      });
      return { status: 200, body };
    },
  });

  /** Counts a controlled lot by the serials seen. Replaces any earlier answer for the lot. */
  router.add({
    method: "POST",
    pattern: "/v1/samples/counts/:id/units",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const countId = parse(UUID, ctx.params["id"]);
      const input = parse(CountUnitsBody, ctx.body);
      const p = ctx.principal;
      const body = await inTenant(deps, p, async (tx) => {
        const count = await getCount(tx, countId);
        if (count === null) throw notFound(`no sample count ${countId}`);
        await requireVisibleRep(tx, p, count.rep_profile_id, `no sample count ${countId}`);
        const line = await recordCountUnits(tx, p.tenantId, { countId, lotId: input.lotId, serials: input.serials });
        return { ...line, units: await countUnits(tx, countId) };
      });
      return { status: 201, body };
    },
  });
}
