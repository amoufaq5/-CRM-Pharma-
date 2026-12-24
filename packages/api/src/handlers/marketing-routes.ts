import type { PoolClient } from "pg";
import { z } from "zod";

import { requireRole, type Principal } from "../principal.js";
import { forbidden } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import {
  approvalQueue,
  cancelRequest,
  createBudget,
  currentStages,
  decideRequest,
  DEFAULT_TOV_CATEGORY,
  fileRequest,
  getPolicy,
  getRequest,
  hcpCapStanding,
  hasTenantScope,
  hcpHistory,
  isMarketingApprover,
  listApprovers,
  budgetTotals,
  listBudgets,
  listFxRates,
  listMyRequests,
  listStages,
  PAID_TO,
  recordActual,
  recordStage,
  replaceStages,
  REQUEST_STATES,
  REQUEST_TYPES,
  requestsForHcp,
  requireReportingCurrency,
  scopeReps,
  setApprover,
  setFxRate,
  setPolicy,
  teamStageEvents,
  TOV_CATEGORIES,
  updateBudget,
} from "./marketing.js";
import { ACQUISITION_DEFINITIONS, acquisitionCsv, acquisitionReport, costCard } from "./marketing-reports.js";
import type { RouteHelpers } from "./taxonomy-routes.js";

/**
 * Marketing requests, budgets, adoption stages, the doctor's cost card and the acquisition report
 * (migrations 0145–0148, docs/ADR-0015).
 *
 * Registered from `buildRouter` with the same helpers the taxonomy module takes, so this file and
 * `routes.ts` do not import each other. The store does the work; a route parses, checks the
 * caller's standing, and picks the transaction shape — `asChange` for a write to configuration
 * under 0061's attribution, `inTenant` for everything else.
 */

type Ctx = RequestContext<Principal>;

const UUID = z.string().uuid();
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const CURRENCY = z.string().regex(/^[A-Z]{3}$/, "a three-letter ISO 4217 code");
const AMOUNT = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,2})?$/, "a positive amount with at most two decimals")
  .refine((v) => Number(v) > 0, "must be more than zero");
const REASON = z.string().trim().min(10).max(1000);
const SCOPE = z.enum(["team", "tenant"]);

const PERIOD = z
  .object({ from: ISO_DATE, to: ISO_DATE })
  .refine((v) => v.from <= v.to, { message: "from must not be after to", path: ["from"] })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 3 * 366 * 86_400_000, {
    message: "a period is at most three years",
    path: ["to"],
  });

/** First and last day of the current calendar year, UTC — the cost card's default period. */
function thisYear(): { from: string; to: string } {
  const y = new Date().getUTCFullYear();
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

/** Administrators manage budgets; so do marketing approvers, who decide the spend against them. */
async function requireBudgetManager(tx: PoolClient, p: Principal): Promise<void> {
  if (p.roles.includes("administrator")) return;
  if (await isMarketingApprover(tx, p.repProfileId)) return;
  throw forbidden("marketing budgets are managed by administrators and marketing approvers");
}

export function registerMarketingRoutes(router: Router<Principal>, h: RouteHelpers): void {
  // ---- who am I, and what can I file ----------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/marketing/me",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const policy = await getPolicy(tx);
        return {
          repProfileId: ctx.principal.repProfileId,
          isMarketingApprover: await isMarketingApprover(tx, ctx.principal.repProfileId),
          tenantScope: await hasTenantScope(tx, ctx.principal),
          administrator: ctx.principal.roles.includes("administrator"),
          policy,
          requestTypes: REQUEST_TYPES,
          tovCategories: TOV_CATEGORIES,
          paidTo: PAID_TO,
          defaultTovCategory: DEFAULT_TOV_CATEGORY,
          stages: await listStages(tx),
        };
      });
      return { status: 200, body };
    },
  });

  // ---- requests --------------------------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/marketing/requests",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(
        z.object({ state: z.enum(REQUEST_STATES).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }),
        Object.fromEntries(ctx.query.entries()),
      );
      const data = await h.inTenant(ctx.principal, (tx) =>
        listMyRequests(tx, ctx.principal, {
          ...(q.state !== undefined ? { states: [q.state] } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        }),
      );
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/marketing/requests",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const input = h.parse(
        z
          .object({
            id: UUID.optional(),
            erpAccountId: ERP_ID,
            erpContactId: ERP_ID,
            hcpName: z.string().trim().min(1).max(200),
            erpItemId: ERP_ID,
            visitId: UUID.nullable().optional(),
            requestType: z.enum(REQUEST_TYPES),
            plannedOn: ISO_DATE,
            estimatedCost: AMOUNT,
            currency: CURRENCY,
            justification: z.string().trim().min(10).max(2000),
            tovCategory: z.enum(TOV_CATEGORIES).optional(),
            paidTo: z.enum(PAID_TO).optional(),
            hcpCountry: z.string().regex(/^[A-Z]{2}$/, "a two-letter ISO 3166 code").nullable().optional(),
          })
          .strict(),
        ctx.body,
      );
      const result = await h.inTenant(ctx.principal, (tx) =>
        fileRequest(tx, ctx.principal, {
          erpAccountId: input.erpAccountId,
          erpContactId: input.erpContactId,
          hcpName: input.hcpName,
          erpItemId: input.erpItemId,
          requestType: input.requestType,
          plannedOn: input.plannedOn,
          estimatedCost: input.estimatedCost,
          currency: input.currency,
          justification: input.justification,
          ...(input.id !== undefined ? { id: input.id } : {}),
          ...(input.visitId !== undefined ? { visitId: input.visitId } : {}),
          ...(input.tovCategory !== undefined ? { tovCategory: input.tovCategory } : {}),
          ...(input.paidTo !== undefined ? { paidTo: input.paidTo } : {}),
          ...(input.hcpCountry !== undefined ? { hcpCountry: input.hcpCountry } : {}),
        }),
      );
      return { status: result.created ? 201 : 200, body: result.request };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/marketing/requests/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      return { status: 200, body: await h.inTenant(ctx.principal, (tx) => getRequest(tx, ctx.principal, id)) };
    },
  });

  /**
   * Where the request leaves its doctor against the company's annual cap, with the basis of every
   * conversion in the total (docs/ADR-0026), for whoever may read the request. `standing` is null
   * when the company keeps no cap or no reporting currency.
   */
  router.add({
    method: "GET",
    pattern: "/v1/marketing/requests/:id/cap",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        await getRequest(tx, ctx.principal, id);
        return { standing: await hcpCapStanding(tx, id) };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/marketing/requests/:id/approve",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ note: z.string().trim().max(1000).optional() }).strict(), ctx.body ?? {});
      const body = await h.inTenant(ctx.principal, (tx) =>
        decideRequest(tx, ctx.principal, id, { decision: "approve", note: input.note }),
      );
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/marketing/requests/:id/refuse",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ reason: REASON }).strict(), ctx.body);
      const body = await h.inTenant(ctx.principal, (tx) =>
        decideRequest(tx, ctx.principal, id, { decision: "refuse", reason: input.reason }),
      );
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/marketing/requests/:id/cancel",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(z.object({ reason: z.string().trim().min(3).max(1000) }).strict(), ctx.body);
      const body = await h.inTenant(ctx.principal, (tx) => cancelRequest(tx, ctx.principal, id, input.reason));
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/marketing/requests/:id/actual",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z
          .object({
            actualCost: z
              .string()
              .regex(/^\d{1,12}(\.\d{1,2})?$/, "an amount with at most two decimals")
              .optional(),
            currency: CURRENCY.optional(),
            actualOn: ISO_DATE.optional(),
            expenseClaimId: UUID.optional(),
            reference: z.string().trim().max(200).optional(),
          })
          .strict()
          .refine((v) => v.expenseClaimId === undefined || (v.actualCost === undefined && v.currency === undefined && v.actualOn === undefined), {
            message: "name an expense claim, or give the amount, currency and date — not both",
            path: ["expenseClaimId"],
          }),
        ctx.body,
      );
      const body = await h.inTenant(ctx.principal, (tx) => recordActual(tx, ctx.principal, id, input));
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/marketing/queue",
    handler: async (ctx: Ctx): Promise<HandlerResult> => ({
      status: 200,
      body: { data: await h.inTenant(ctx.principal, (tx) => approvalQueue(tx, ctx.principal)) },
    }),
  });

  // ---- budgets --------------------------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/marketing/budgets",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(z.object({ includeInactive: z.enum(["true", "false"]).optional() }), Object.fromEntries(ctx.query.entries()));
      const data = await h.inTenant(ctx.principal, async (tx) => {
        if (!(await hasTenantScope(tx, ctx.principal))) {
          throw forbidden("marketing budgets are read by marketing approvers, compliance and administrators");
        }
        return listBudgets(tx, { includeInactive: q.includeInactive === "true" });
      });
      // Each budget stays in its own currency; the sum is in the reporting currency (ADR-0019 §3).
      return { status: 200, body: { data, totals: budgetTotals(data) } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/marketing/budgets",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const input = h.parse(
        z
          .object({
            erpItemId: ERP_ID,
            territoryId: UUID.nullable().optional(),
            periodStart: ISO_DATE,
            periodEnd: ISO_DATE,
            amount: AMOUNT,
            currency: CURRENCY,
            reason: REASON,
          })
          .strict()
          .refine((v) => v.periodStart <= v.periodEnd, { message: "the period must not end before it starts", path: ["periodEnd"] }),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, async (tx) => {
        await requireBudgetManager(tx, ctx.principal);
        return createBudget(tx, ctx.principal.tenantId, { ...input, territoryId: input.territoryId ?? null });
      });
      return { status: 201, body };
    },
  });

  router.add({
    method: "PATCH",
    pattern: "/v1/admin/marketing/budgets/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(
        z.object({ amount: AMOUNT.optional(), active: z.boolean().optional(), reason: REASON }).strict(),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, async (tx) => {
        await requireBudgetManager(tx, ctx.principal);
        return updateBudget(tx, id, {
          ...(input.amount !== undefined ? { amount: input.amount } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
        });
      });
      return { status: 200, body };
    },
  });

  // ---- configuration: administrators ------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/admin/marketing/policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      return { status: 200, body: await h.inTenant(ctx.principal, (tx) => getPolicy(tx)) };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/marketing/policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(
        z
          .object({
            reportingCurrency: CURRENCY.nullable(),
            requireManagerApproval: z.boolean(),
            requireMarketingApproval: z.boolean(),
            marketingApprovalThreshold: AMOUNT.nullable(),
            requireBudget: z.boolean(),
            hcpAnnualCap: AMOUNT.nullable(),
            // docs/ADR-0023: the first currency a pair with no direct rate converts through.
            // Omitted: unchanged; null: none, so USD then EUR.
            functionalCurrency: CURRENCY.nullable().optional(),
            reason: REASON,
          })
          .strict(),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, (tx) => setPolicy(tx, ctx.principal.tenantId, input));
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/marketing/approvers",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      return { status: 200, body: { data: await h.inTenant(ctx.principal, (tx) => listApprovers(tx)) } };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/marketing/approvers/:repId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const repId = h.parse(UUID, ctx.params["repId"]);
      const input = h.parse(z.object({ active: z.boolean(), reason: REASON }).strict(), ctx.body);
      await h.asChange(ctx.principal, input.reason, (tx) => setApprover(tx, ctx.principal.tenantId, repId, input.active));
      return { status: 204 };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/marketing/fx-rates",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      return { status: 200, body: { data: await h.inTenant(ctx.principal, (tx) => listFxRates(tx)) } };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/marketing/fx-rates",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(
        z
          .object({
            fromCurrency: CURRENCY,
            toCurrency: CURRENCY,
            validFrom: ISO_DATE,
            rate: z.string().regex(/^\d{1,10}(\.\d{1,10})?$/, "a positive rate with at most ten decimals").refine((v) => Number(v) > 0, "must be more than zero"),
            reason: REASON,
          })
          .strict()
          .refine((v) => v.fromCurrency !== v.toCurrency, { message: "a rate converts between two different currencies", path: ["toCurrency"] }),
        ctx.body,
      );
      await h.asChange(ctx.principal, input.reason, (tx) => setFxRate(tx, ctx.principal.tenantId, input));
      return { status: 204 };
    },
  });

  // ---- adoption stages --------------------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/marketing/stages",
    handler: async (ctx: Ctx): Promise<HandlerResult> => ({
      status: 200,
      body: await h.inTenant(ctx.principal, (tx) => listStages(tx)),
    }),
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/marketing/stages",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const input = h.parse(
        z
          .object({
            stages: z
              .array(
                z
                  .object({
                    code: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, "1–32 lower-case letters, digits or '_', starting with a letter"),
                    sortOrder: z.number().int().min(0).max(1000),
                    nameEn: z.string().trim().min(1).max(80),
                    nameAr: z.string().trim().min(1).max(80),
                    converted: z.boolean(),
                    lost: z.boolean(),
                  })
                  .strict(),
              )
              .min(2)
              .max(20),
            reason: REASON,
          })
          .strict(),
        ctx.body,
      );
      const body = await h.asChange(ctx.principal, input.reason, async (tx) => {
        await replaceStages(tx, ctx.principal.tenantId, input.stages);
        return listStages(tx);
      });
      return { status: 200, body };
    },
  });

  /** A rep sets a doctor's stage for one product. */
  router.add({
    method: "POST",
    pattern: "/v1/hcps/:contactId/stages",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const contactId = h.parse(ERP_ID, ctx.params["contactId"]);
      const input = h.parse(
        z
          .object({
            erpAccountId: ERP_ID,
            hcpName: z.string().trim().min(1).max(200),
            erpItemId: ERP_ID,
            stageCode: z.string().min(1).max(32),
            effectiveOn: ISO_DATE,
            reason: z.string().trim().min(3).max(1000),
          })
          .strict(),
        ctx.body,
      );
      const body = await h.inTenant(ctx.principal, (tx) => recordStage(tx, ctx.principal, { ...input, erpContactId: contactId }));
      return { status: 201, body };
    },
  });

  /** The doctor's page: stages per product with their history, and the requests about them. */
  router.add({
    method: "GET",
    pattern: "/v1/hcps/:contactId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const contactId = h.parse(ERP_ID, ctx.params["contactId"]);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const tenantScope = await hasTenantScope(tx, ctx.principal);
        const history = await hcpHistory(tx, ctx.principal, contactId, tenantScope);
        const reps = await scopeReps(tx, ctx.principal, tenantScope ? "tenant" : "team");
        return {
          erpContactId: contactId,
          stages: await listStages(tx),
          current: currentStages(history),
          history,
          requests: await requestsForHcp(tx, reps, contactId),
        };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/hcps/:contactId/cost",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const contactId = h.parse(ERP_ID, ctx.params["contactId"]);
      const raw = Object.fromEntries(ctx.query.entries());
      const q = h.parse(
        z.object({ from: ISO_DATE.optional(), to: ISO_DATE.optional(), scope: SCOPE.optional() }),
        raw,
      );
      const period = h.parse(PERIOD, { ...thisYear(), ...(q.from !== undefined ? { from: q.from } : {}), ...(q.to !== undefined ? { to: q.to } : {}) });
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const currency = await requireReportingCurrency(tx);
        const reps = await scopeReps(tx, ctx.principal, q.scope ?? "team");
        return costCard(tx, { contactId, from: period.from, to: period.to, currency, reps });
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/marketing/team/stages",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(z.object({ from: ISO_DATE, to: ISO_DATE, scope: SCOPE.optional() }), Object.fromEntries(ctx.query.entries()));
      const period = h.parse(PERIOD, { from: q.from, to: q.to });
      const data = await h.inTenant(ctx.principal, async (tx) =>
        teamStageEvents(tx, await scopeReps(tx, ctx.principal, q.scope ?? "team"), period),
      );
      return { status: 200, body: { data } };
    },
  });

  // ---- the acquisition report -------------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/reports/acquisition/definitions",
    handler: async (): Promise<HandlerResult> => ({ status: 200, body: ACQUISITION_DEFINITIONS }),
  });

  /**
   * Acquisition cost and conversion. `format=csv` answers `{filename, csv}` rather than raw bytes:
   * the router writes JSON for every route, and the field app turns the string into a download.
   */
  router.add({
    method: "GET",
    pattern: "/v1/reports/acquisition",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const q = h.parse(
        z.object({
          from: ISO_DATE,
          to: ISO_DATE,
          itemId: ERP_ID.optional(),
          scope: SCOPE.optional(),
          format: z.enum(["json", "csv"]).optional(),
        }),
        Object.fromEntries(ctx.query.entries()),
      );
      const period = h.parse(PERIOD, { from: q.from, to: q.to });
      const report = await h.inTenant(ctx.principal, async (tx) => {
        const currency = await requireReportingCurrency(tx);
        const reps = await scopeReps(tx, ctx.principal, q.scope ?? "team");
        return acquisitionReport(tx, { ...period, erpItemId: q.itemId ?? null, currency, reps });
      });
      if (q.format === "csv") {
        return {
          status: 200,
          body: {
            filename: `acquisition-${period.from}-${period.to}${q.itemId !== undefined ? `-${q.itemId}` : ""}.csv`,
            contentType: "text/csv",
            csv: acquisitionCsv(report),
          },
        };
      }
      return { status: 200, body: report };
    },
  });
}
