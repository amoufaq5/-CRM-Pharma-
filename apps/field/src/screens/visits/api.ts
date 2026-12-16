import { VISIT_STATUSES, type TransportResult } from "@crm/client";
import { z } from "zod";

import { runtime } from "../../app/runtime.js";

/**
 * The visit and call-plan routes this area reads, as the API answers them.
 *
 * Declared HERE rather than in `@crm/client` for the reason that package gives for its own
 * copies (the server's schemas live inside `buildRoutes` and drag `pg` with them) and one more:
 * that package is shared by every area, and these shapes are read by this one. Every answer is
 * parsed on the way in — a screen that trusts a body it did not check renders `undefined`.
 *
 * Shapes are the store's columns (`packages/visit`, `packages/callplan`) as the routes return
 * them. Timestamps that the store casts to text arrive in Postgres's own spelling
 * (`2026-06-15 09:00:00+00`), not ISO — `model.ts`'s `isoFromPg` is the one place that reads it.
 */

export const VisitRow = z
  .object({
    id: z.string().uuid(),
    rep_profile_id: z.string(),
    erp_account_id: z.string(),
    erp_contact_id: z.string().nullable(),
    visit_type: z.string(),
    status: z.enum(VISIT_STATUSES),
    planned_for: z.string().nullable(),
    occurred_at: z.string().nullable(),
    duration_minutes: z.number().int().nullable(),
    outcome: z.string().nullable(),
    notes: z.string().nullable(),
    recorded_at: z.string(),
  })
  .passthrough();
export type VisitRow = z.infer<typeof VisitRow>;

export const VisitLine = z.object({
  id: z.string(),
  erp_item_id: z.string(),
  position: z.number().int(),
  key_message: z.string().nullable(),
  reaction: z.string().nullable(),
});
export type VisitLine = z.infer<typeof VisitLine>;

export const VisitList = z.object({ data: z.array(VisitRow) });
export const VisitDetail = z.object({ visit: VisitRow, products: z.array(VisitLine) });
export type VisitDetail = z.infer<typeof VisitDetail>;
export const VisitOnly = z.object({ visit: VisitRow });

export const Product = z.object({
  erp_item_id: z.string(),
  sku: z.string().nullable(),
  name: z.string().nullable(),
  list_price: z.string().nullable(),
  currency: z.string().nullable(),
  status: z.string().nullable(),
  category: z.string().nullable(),
});
export type Product = z.infer<typeof Product>;
export const ProductList = z.object({ data: z.array(Product) });

/** A ledger row — read only for the disbursements made during a visit. */
export const LedgerRow = z
  .object({
    id: z.string(),
    lot_id: z.string(),
    kind: z.string(),
    quantity: z.string(),
    erp_account_id: z.string().nullable(),
    visit_id: z.string().nullable(),
    recipient_name: z.string().nullable(),
    occurred_at: z.string(),
  })
  .passthrough();
export type LedgerRow = z.infer<typeof LedgerRow>;
export const LedgerList = z.object({ data: z.array(LedgerRow) });

export const CYCLE_STATUSES = ["planning", "active", "closed"] as const;
export const Cycle = z.object({
  id: z.string().uuid(),
  code: z.string(),
  name: z.string(),
  starts_on: z.string(),
  ends_on: z.string(),
  status: z.enum(CYCLE_STATUSES),
});
export type Cycle = z.infer<typeof Cycle>;
export const CycleList = z.object({ data: z.array(Cycle) });

export const PLAN_STATUSES = ["draft", "submitted", "approved", "superseded", "withdrawn"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const Plan = z
  .object({
    id: z.string().uuid(),
    cycle_id: z.string().uuid(),
    rep_profile_id: z.string().uuid(),
    status: z.enum(PLAN_STATUSES),
    revision: z.number().int(),
    submitted_by: z.string().nullable(),
    submitted_at: z.string().nullable(),
    approved_by: z.string().nullable(),
    approved_at: z.string().nullable(),
    superseded_by: z.string().nullable(),
  })
  .passthrough();
export type Plan = z.infer<typeof Plan>;
export const PlanList = z.object({ data: z.array(Plan) });

export const TeamPlan = Plan.extend({ display_name: z.string() });
export type TeamPlan = z.infer<typeof TeamPlan>;
export const TeamPlanList = z.object({ data: z.array(TeamPlan) });

export const Target = z.object({
  id: z.string().uuid(),
  erp_account_id: z.string(),
  erp_contact_id: z.string().nullable(),
  segment: z.string().nullable(),
  target_calls: z.number().int(),
  notes: z.string().nullable(),
});
export type Target = z.infer<typeof Target>;

export const PlanProduct = z.object({
  id: z.string(),
  erp_item_id: z.string(),
  position: z.number().int(),
  key_message: z.string().nullable(),
});
export type PlanProduct = z.infer<typeof PlanProduct>;
export const PlanProductList = z.object({ data: z.array(PlanProduct) });

export const PlanDetail = Plan.extend({ targets: z.array(Target), products: z.array(PlanProduct) });
export type PlanDetail = z.infer<typeof PlanDetail>;

export const TargetAdherence = z.object({
  target_id: z.string(),
  erp_account_id: z.string(),
  erp_contact_id: z.string().nullable(),
  segment: z.string().nullable(),
  target_calls: z.number().int(),
  actual_calls: z.number().int(),
  met: z.boolean(),
  last_call_at: z.string().nullable(),
});
export type TargetAdherence = z.infer<typeof TargetAdherence>;

export const PlanSummary = z.object({
  targets: z.number().int(),
  targets_met: z.number().int(),
  targets_touched: z.number().int(),
  planned_calls: z.number().int(),
  actual_calls: z.number().int(),
  coverage_pct: z.string().nullable(),
  attainment_pct: z.string().nullable(),
});
export type PlanSummary = z.infer<typeof PlanSummary>;
export const Adherence = z.object({ summary: PlanSummary, targets: z.array(TargetAdherence) });
export type Adherence = z.infer<typeof Adherence>;

export const TeamAdherenceRow = z.object({
  rep_profile_id: z.string(),
  display_name: z.string(),
  employee_number: z.string(),
  call_plan_id: z.string().nullable(),
  plan_status: z.enum(PLAN_STATUSES).nullable(),
  targets: z.number().int().nullable(),
  targets_met: z.number().int().nullable(),
  targets_touched: z.number().int().nullable(),
  planned_calls: z.number().int().nullable(),
  actual_calls: z.number().int().nullable(),
  coverage_pct: z.string().nullable(),
  attainment_pct: z.string().nullable(),
});
export type TeamAdherenceRow = z.infer<typeof TeamAdherenceRow>;
export const TeamAdherenceList = z.object({ data: z.array(TeamAdherenceRow) });

export const TeamMember = z
  .object({
    rep_profile_id: z.string(),
    display_name: z.string(),
    employee_number: z.string(),
    status: z.string(),
  })
  .passthrough();
export type TeamMember = z.infer<typeof TeamMember>;
export const TeamRoster = z.object({ data: z.array(TeamMember) });

export const Supersession = z.object({ superseded: Plan, replacement: Plan });

/**
 * What a read came back as: the parsed body, or why there is none.
 *
 * Three kinds on purpose. `offline` is this app's normal state and says nothing is wrong;
 * `refused` carries the server's own sentence, shown as written; `unreadable` is a 200 the
 * schema refused — a captive portal's login page, or a server that drifted — and is a bug
 * worth saying out loud rather than rendering as an empty list.
 */
export type Fetched<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly kind: "offline" | "refused" | "unreadable"; readonly status?: number; readonly detail: string };

export function readResult<T>(result: TransportResult, schema: z.ZodType<T>): Fetched<T> {
  if (result.kind === "network") return { ok: false, kind: "offline", detail: result.detail ?? "" };
  if (result.kind === "status") {
    return { ok: false, kind: "refused", status: result.status, detail: result.detail ?? `HTTP ${result.status}` };
  }
  // 204 has no body; a schema that accepts `undefined` is how a caller says it expects none.
  const parsed = schema.safeParse(result.body ?? undefined);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : { ok: false, kind: "unreadable", detail: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") };
}

/** A read through the app's transport. With no transport yet (booting) it is "offline". */
export async function fetchJson<T>(path: string, schema: z.ZodType<T>): Promise<Fetched<T>> {
  const transport = runtime.transport;
  if (transport === null) return { ok: false, kind: "offline", detail: "" };
  return readResult(await transport.get(path), schema);
}

/** A write that needs an answer now — a transition, an approval — never queued. */
export async function sendJson<T>(method: string, path: string, body: unknown, schema: z.ZodType<T>): Promise<Fetched<T>> {
  const transport = runtime.transport;
  if (transport === null) return { ok: false, kind: "offline", detail: "" };
  return readResult(await transport.request(method, path, body), schema);
}

/** `encodeURIComponent` for an id that came from a server response and goes into a path. */
export const seg = (value: string): string => encodeURIComponent(value);
