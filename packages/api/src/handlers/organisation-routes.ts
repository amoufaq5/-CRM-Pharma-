import {
  configProposals,
  proposeConfigChange,
  type ConfigProposal,
} from "@crm/db";
import { notifyPendingApprovals } from "@crm/notify";
import {
  addLineProduct,
  clearOrganisationAuthority,
  closeNode,
  createNode,
  createSalesLine,
  endAccountPlacement,
  endAssignment,
  endLineProduct,
  findReps,
  importOrganisation,
  listSalesLines,
  moveNode,
  nodeDetail,
  organisationBootstrapping,
  organisationLevels,
  organisationTree,
  OrganisationImportError,
  placeAccount,
  placeRep,
  renameNode,
  setOrganisationLevels,
  setTreeSalesLine,
  spendOrganisationProposal,
} from "@crm/territory";
import type { PoolClient } from "pg";
import { z } from "zod";

import { requireAnyRole, requireRole, type Principal } from "../principal.js";
import { validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import type { RouteHelpers } from "./taxonomy-routes.js";

/**
 * Building and maintaining the sales organisation from the app (0130–0133, docs/ADR-0012).
 *
 * WHO: reads for `sales_operations` and `administrator` — an administrator appoints the sales
 * operations people and must be able to see what they built — and every write for
 * `sales_operations` alone. The administrator does not edit the tree: the people who answer for
 * the sales force's shape are the ones who change it, and the configuration log names them.
 *
 * TWO PEOPLE for the changes that alter who supervises whom: granting a manager, and moving or
 * closing a node that has reps or a manager beneath it. The route does not decide which those
 * are. It ATTEMPTS the change; the database refuses it with `four-eyes-required` only after every
 * check on its merits has passed (the guard trigger fires last, 0133), and the route turns that
 * refusal into a proposal and answers 202. So a cycle, a closed parent or a different sales line
 * is refused at once, by name, and never sent to a second person who could only agree to an
 * impossible change. An import is the exception: past a tenant's first structure every applied
 * import is proposed whole, by its digest, because a file can do in one go what each of the rules
 * above exists to slow down.
 */

type Ctx = RequestContext<Principal>;

const UUID = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const REASON = z.string().trim().min(10).max(1000);
const NODE_CODE = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, "1–64 letters, digits, '-', '_' or '.'");
const LINE_CODE = z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,31}$/, "1–32 capital letters, digits, '-' or '_'");
const NAME = z.string().trim().min(1).max(200);
const LEVEL = z.string().trim().min(1).max(60);

const READERS = ["administrator", "sales_operations"] as const;

function isFourEyesRequired(err: unknown): boolean {
  const e = err as { name?: string; message?: string };
  return e?.name === "ConfigFourEyesError" && (e.message ?? "").includes("four-eyes-required");
}

/** Every proposal an organisation act can make, by `crm.four_eyes_rule.table_name`. */
export const ORGANISATION_PROPOSAL_TABLES = [
  "organisation_manager",
  "organisation_move",
  "organisation_closure",
  "organisation_import",
] as const;

export function isOrganisationProposal(tableName: string): boolean {
  return (ORGANISATION_PROPOSAL_TABLES as readonly string[]).includes(tableName);
}

/**
 * Performs an approved organisation proposal (called from the generic approve route).
 *
 * The proposal is SPENT FIRST — `crm.require_four_eyes` checks it is approved, unspent, for this
 * row and these values, and that both people still hold the grant — and only then is the act
 * performed, under its authority. Spending first rather than letting the act's trigger do it means
 * an approved proposal is consumed even if, by the time it is approved, the node has emptied and
 * the act would no longer have needed it: an approval authorises one change and is then gone.
 */
export async function applyOrganisationProposal(
  tx: PoolClient,
  p: Principal,
  proposal: ConfigProposal,
): Promise<unknown> {
  const key = proposal.row_key;
  const ch = proposal.changes;
  await spendOrganisationProposal(tx, proposal.table_name, key, ch);
  const applied = await performOrganisationProposal(tx, p, proposal);
  // Cleared on success only: after a failure the transaction is aborted and rolls back, and the
  // setting is transaction-local, so a cleanup statement there would only mask the real refusal.
  await clearOrganisationAuthority(tx);
  return applied;
}

async function performOrganisationProposal(tx: PoolClient, p: Principal, proposal: ConfigProposal): Promise<unknown> {
  const key = proposal.row_key;
  const ch = proposal.changes;
  switch (proposal.table_name) {
    case "organisation_move":
      return await moveNode(tx, p.tenantId, {
        territoryId: String(key["territory_id"]),
        toParentId: ch["to_parent_id"] === null ? null : String(ch["to_parent_id"]),
        effectiveFrom: String(ch["effective_from"]),
      });
    case "organisation_closure":
      return await closeNode(tx, {
        territoryId: String(key["territory_id"]),
        closedOn: String(ch["closed_on"]),
        moveTo: ch["move_to"] === null || ch["move_to"] === undefined ? null : String(ch["move_to"]),
      });
    case "organisation_manager":
      return await placeRep(tx, p.tenantId, {
        territoryId: String(key["territory_id"]),
        repProfileId: String(key["rep_profile_id"]),
        role: "manager",
        validFrom: String(ch["valid_from"]),
        validTo: ch["valid_to"] === null || ch["valid_to"] === undefined ? null : String(ch["valid_to"]),
      });
    case "organisation_import": {
      const csv = ch["csv"];
      if (typeof csv !== "string") throw new OrganisationImportError("the proposal carries no file");
      const report = await importOrganisation(tx, p.tenantId, csv, { dryRun: false });
      if (report.sha256 !== ch["sha256"]) {
        throw new OrganisationImportError("the file in the proposal no longer matches the digest that was approved");
      }
      if (!report.applied) {
        // Rolls the approval back with it: the proposal stays pending, and its proposer can
        // withdraw it and send a corrected file.
        throw validationFailed(
          `the approved file no longer applies cleanly (${String(report.problems.length)} problem(s)); nothing was changed`,
          Object.fromEntries(report.problems.map((x) => [`line ${String(x.line)}`, x.message])),
        );
      }
      return report;
    }
    default:
      throw new OrganisationImportError(`${proposal.table_name} is not an organisation proposal`);
  }
}

export function registerOrganisationRoutes(router: Router<Principal>, h: RouteHelpers): void {
  const propose = async (
    ctx: Ctx,
    input: { tableName: string; rowKey: Record<string, unknown>; changes: Record<string, unknown>; reason: string },
  ): Promise<HandlerResult> => {
    const proposal = await h.inTenant(ctx.principal, async (tx) => {
      const { proposal } = await proposeConfigChange(tx, ctx.principal.tenantId, {
        tableName: input.tableName,
        rowKey: input.rowKey,
        changes: input.changes,
        proposedBy: ctx.principal.repProfileId,
        reason: input.reason,
      });
      await notifyPendingApprovals(tx, ctx.principal.tenantId, { onlyProposalId: proposal.id });
      return proposal;
    });
    return { status: 202, body: { proposal } };
  };

  /** Attempts an act; on `four-eyes-required`, proposes it instead (see the module comment). */
  const attemptOrPropose = async <T>(
    ctx: Ctx,
    reason: string,
    act: (tx: PoolClient) => Promise<T>,
    proposal: { tableName: string; rowKey: Record<string, unknown>; changes: Record<string, unknown> },
    okStatus = 200,
  ): Promise<HandlerResult> => {
    try {
      return { status: okStatus, body: await h.asChange(ctx.principal, reason, act) };
    } catch (err) {
      if (!isFourEyesRequired(err)) throw err;
      return propose(ctx, { ...proposal, reason });
    }
  };

  // ---- reads ------------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/admin/organisation",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, READERS);
      const on = ctx.query.get("on");
      const date = on === null ? undefined : h.parse(ISO_DATE, on);
      const body = await h.inTenant(ctx.principal, async (tx) => ({
        ...(await organisationTree(tx, ctx.principal.tenantId, date)),
        lines: await listSalesLines(tx, ctx.principal.tenantId),
        bootstrapping: await organisationBootstrapping(tx, ctx.principal.tenantId),
      }));
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/organisation/nodes/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, READERS);
      const id = h.parse(UUID, ctx.params["id"]);
      return { status: 200, body: await h.inTenant(ctx.principal, (tx) => nodeDetail(tx, ctx.principal.tenantId, id)) };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/organisation/reps",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, READERS);
      const data = await h.inTenant(ctx.principal, (tx) => findReps(tx, ctx.principal.tenantId, ctx.query.get("q")));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/organisation/levels",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, READERS);
      return { status: 200, body: await h.inTenant(ctx.principal, (tx) => organisationLevels(tx, ctx.principal.tenantId)) };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/organisation/lines",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, READERS);
      const data = await h.inTenant(ctx.principal, (tx) => listSalesLines(tx, ctx.principal.tenantId));
      return { status: 200, body: { data } };
    },
  });

  /**
   * The organisation's proposals — waiting first, then the recent decisions — so the people who
   * approve them have one list that is about the sales force alone. Deciding goes through the
   * generic `/v1/admin/four-eyes/:id/{approve,reject,withdraw}`, which applies an approved one.
   */
  router.add({
    method: "GET",
    pattern: "/v1/admin/organisation/approvals",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, READERS);
      const data = await h.inTenant(ctx.principal, async (tx) =>
        (await configProposals(tx, ctx.principal.tenantId, { limit: 200 }))
          .filter((x) => isOrganisationProposal(x.table_name))
          // The file itself stays on the proposal row; the list carries its digest, not 512 KB.
          .map((x) =>
            x.table_name === "organisation_import"
              ? { ...x, changes: { sha256: x.changes["sha256"], rows: x.changes["rows"] } }
              : x,
          ),
      );
      return { status: 200, body: { data, me: ctx.principal.repProfileId } };
    },
  });

  // ---- writes: sales operations -------------------------------------------------

  router.add({
    method: "PUT",
    pattern: "/v1/admin/organisation/levels",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const input = h.parse(
        z
          .object({ en: z.array(LEVEL).min(1).max(8), ar: z.array(LEVEL).min(1).max(8), reason: REASON })
          .refine((v) => v.en.length === v.ar.length, { message: "name every level in both languages", path: ["ar"] }),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        setOrganisationLevels(tx, ctx.principal.tenantId, { en: input.en, ar: input.ar }),
      );
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/nodes",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const input = h.parse(
        z.object({
          code: NODE_CODE,
          name: NAME,
          parentId: UUID.nullish(),
          salesLineId: UUID.nullish(),
          reason: REASON,
        }),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        createNode(tx, ctx.principal.tenantId, {
          code: input.code,
          name: input.name,
          parentId: input.parentId ?? null,
          salesLineId: input.salesLineId ?? null,
        }),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "PATCH",
    pattern: "/v1/admin/organisation/nodes/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z
          .object({ name: NAME.optional(), code: NODE_CODE.optional(), reason: REASON })
          .refine((v) => v.name !== undefined || v.code !== undefined, { message: "supply a name, a code or both", path: ["name"] }),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        renameNode(tx, ctx.principal.tenantId, id, {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.code !== undefined ? { code: input.code } : {}),
        }),
      );
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/nodes/:id/move",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ toParentId: UUID.nullable(), effectiveFrom: ISO_DATE, reason: REASON }), ctx.body);
      return attemptOrPropose(
        ctx,
        input.reason,
        (tx) => moveNode(tx, ctx.principal.tenantId, { territoryId: id, toParentId: input.toParentId, effectiveFrom: input.effectiveFrom }),
        {
          tableName: "organisation_move",
          rowKey: { territory_id: id },
          changes: { to_parent_id: input.toParentId, effective_from: input.effectiveFrom },
        },
      );
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/nodes/:id/close",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ closedOn: ISO_DATE, moveTo: UUID.nullish(), reason: REASON }), ctx.body);
      return attemptOrPropose(
        ctx,
        input.reason,
        (tx) => closeNode(tx, { territoryId: id, closedOn: input.closedOn, moveTo: input.moveTo ?? null }),
        {
          tableName: "organisation_closure",
          rowKey: { territory_id: id },
          changes: { closed_on: input.closedOn, move_to: input.moveTo ?? null },
        },
      );
    },
  });

  /** Assigns a rep (primary or secondary) or a manager to a node; a manager takes two people. */
  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/nodes/:id/people",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z
          .object({
            repProfileId: UUID,
            role: z.enum(["primary", "secondary", "manager"]),
            validFrom: ISO_DATE,
            validTo: ISO_DATE.nullish(),
            reason: REASON,
          })
          .refine((v) => v.validTo === null || v.validTo === undefined || v.validTo > v.validFrom, {
            message: "validTo must be after validFrom — the range is half-open",
            path: ["validTo"],
          }),
        ctx.body,
      );
      return attemptOrPropose(
        ctx,
        input.reason,
        (tx) =>
          placeRep(tx, ctx.principal.tenantId, {
            territoryId: id,
            repProfileId: input.repProfileId,
            role: input.role,
            validFrom: input.validFrom,
            validTo: input.validTo ?? null,
          }),
        {
          tableName: "organisation_manager",
          rowKey: { territory_id: id, rep_profile_id: input.repProfileId },
          changes: { valid_from: input.validFrom, valid_to: input.validTo ?? null },
        },
        201,
      );
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/assignments/:id/end",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ endOn: ISO_DATE, reason: REASON }), ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        endAssignment(tx, ctx.principal.tenantId, { assignmentId: id, endOn: input.endOn }),
      );
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/nodes/:id/accounts",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ erpAccountId: ERP_ID, validFrom: ISO_DATE, reason: REASON }), ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        placeAccount(tx, ctx.principal.tenantId, { erpAccountId: input.erpAccountId, territoryId: id, validFrom: input.validFrom }),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/account-placements/:id/end",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ endOn: ISO_DATE, reason: REASON }), ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        endAccountPlacement(tx, ctx.principal.tenantId, { id, endOn: input.endOn }),
      );
      return { status: 200, body };
    },
  });

  /**
   * The import. `dryRun: true` answers the report and writes nothing. A real run on a tenant
   * still building its first structure applies at once; past that, it is rehearsed and — if clean
   * — proposed whole, by digest, for a second person.
   */
  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/import",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const input = h.parse(z.object({ csv: z.string().min(1), dryRun: z.boolean(), reason: REASON }), ctx.body);
      const problemsOf = (r: { problems: readonly { line: number; message: string }[] }): Record<string, string> =>
        Object.fromEntries(r.problems.map((x) => [`line ${String(x.line)}`, x.message]));

      if (input.dryRun) {
        const report = await h.asChange(ctx.principal, input.reason, (tx) =>
          importOrganisation(tx, ctx.principal.tenantId, input.csv, { dryRun: true }),
        );
        return { status: 200, body: report };
      }
      const outcome = await h.asChange(ctx.principal, input.reason, async (tx) => {
        const bootstrapping = await organisationBootstrapping(tx, ctx.principal.tenantId);
        const report = await importOrganisation(tx, ctx.principal.tenantId, input.csv, { dryRun: !bootstrapping });
        return { bootstrapping, report };
      });
      if (outcome.report.problems.length > 0) {
        throw validationFailed(
          `the file has ${String(outcome.report.problems.length)} problem(s); nothing was changed`,
          problemsOf(outcome.report),
        );
      }
      if (outcome.bootstrapping) return { status: 201, body: outcome.report };
      const proposed = await propose(ctx, {
        tableName: "organisation_import",
        rowKey: { tenant_id: ctx.principal.tenantId },
        changes: { sha256: outcome.report.sha256, rows: outcome.report.rows, csv: input.csv },
        reason: input.reason,
      });
      return { status: 202, body: { ...(proposed.body as object), report: { ...outcome.report, applied: false } } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/lines",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const input = h.parse(z.object({ code: LINE_CODE, nameEn: NAME, nameAr: NAME, reason: REASON }), ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        createSalesLine(tx, ctx.principal.tenantId, { code: input.code, nameEn: input.nameEn, nameAr: input.nameAr }),
      );
      return { status: 201, body };
    },
  });

  /** Puts a whole tree into a line (or out of every line), named by its root. */
  router.add({
    method: "PUT",
    pattern: "/v1/admin/organisation/nodes/:id/line",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ salesLineId: UUID.nullable(), reason: REASON }), ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        setTreeSalesLine(tx, { rootId: id, salesLineId: input.salesLineId }),
      );
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/lines/:id/products",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z.object({ erpItemId: ERP_ID, validFrom: ISO_DATE, validTo: ISO_DATE.nullish(), reason: REASON }),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        addLineProduct(tx, ctx.principal.tenantId, {
          salesLineId: id,
          erpItemId: input.erpItemId,
          validFrom: input.validFrom,
          validTo: input.validTo ?? null,
        }),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/organisation/line-products/:id/end",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "sales_operations");
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ endOn: ISO_DATE, reason: REASON }), ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        endLineProduct(tx, ctx.principal.tenantId, { id, endOn: input.endOn }),
      );
      return { status: 200, body };
    },
  });
}
