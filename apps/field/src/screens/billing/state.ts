import { z } from "zod";

import { billingHold, clearBillingHold } from "../../app/billing-hold.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { render } from "../../shell/render.js";

/**
 * The company's CRM subscription, as this device last heard it (0120, docs/ADR-0010).
 *
 * Two reads. `GET /v1/billing/status` is every rep's: the access decision and nothing about money,
 * which is what the banner and the queue need. `GET /v1/admin/billing` is the administrator's
 * screen. Both are reachable whatever the subscription — a lapsed company must be able to see why.
 */

export const ACCESS = ["full", "read_only", "blocked"] as const;

export const BillingStatus = z.object({
  configured: z.boolean(),
  access: z.enum(ACCESS),
  reason: z.string(),
  status: z.string().nullable().optional(),
  lapsedAt: z.string().nullable().optional(),
  graceEndsAt: z.string().nullable().optional(),
});
export type BillingStatus = z.infer<typeof BillingStatus>;

export const BillingSummary = z.union([
  z.object({ configured: z.literal(false) }),
  z.object({
    configured: z.literal(true),
    access: z.enum(ACCESS),
    reason: z.string(),
    status: z.string().nullable(),
    lapsedAt: z.string().nullable(),
    graceEndsAt: z.string().nullable(),
    trialEnd: z.string().nullable(),
    currentPeriodEnd: z.string().nullable(),
    plan: z
      .object({
        module: z.literal("crm_pharma"),
        band: z.string(),
        interval: z.enum(["month", "year"]),
        maxUsers: z.number().int().nullable(),
        monthlyUsd: z.number().nullable(),
        renewsAt: z.string().nullable(),
      })
      .nullable(),
    users: z.number().int(),
    overBand: z.boolean(),
    trialStep: z
      .object({
        status: z.string(),
        outcome: z.string().nullable(),
        attempts: z.number().int(),
        lastError: z.string().nullable(),
        nextAttemptAt: z.string(),
      })
      .nullable(),
    // The free first month of a company that added the CRM to a subscription it already paid for
    // (docs/ADR-0011). Optional so an older server's answer still reads.
    freeMonth: z
      .object({
        open: z.boolean(),
        status: z.string(),
        grantedAt: z.string(),
        freeUntil: z.string(),
        chargedCents: z.number().int().nullable(),
        chargedFrom: z.string().nullable(),
        chargedUntil: z.string().nullable(),
        lastError: z.string().nullable(),
      })
      .nullable()
      .optional(),
    portalAvailable: z.boolean(),
    stripeConfigured: z.boolean(),
  }),
]);
export type BillingSummary = z.infer<typeof BillingSummary>;

/** How often a signed-in device re-asks while the company is NOT in good standing. */
export const LAPSED_POLL_MS = 60_000;
/** And while it is: a lapse is rare, and a write that meets one says so at once anyway. */
export const HEALTHY_POLL_MS = 15 * 60_000;

export const billing: {
  status: BillingStatus | null;
  statusAt: number | null;
  summary: BillingSummary | null;
  summaryLoading: boolean;
  summaryError: string | null;
  portalBusy: boolean;
} = { status: null, statusAt: null, summary: null, summaryLoading: false, summaryError: null, portalBusy: false };

/** What the banner reads: the server's decision, or — before it has answered — what a refused write said. */
export function standing(): { readonly access: (typeof ACCESS)[number]; readonly graceEndsAt: string | null } | null {
  const hold = billingHold.current;
  const status = billing.status;
  // A write refused since the server last answered outranks that answer: the standing changed.
  if (hold !== null && (billing.statusAt === null || hold.at > billing.statusAt)) {
    return status !== null && status.configured && status.access === "blocked"
      ? { access: "blocked", graceEndsAt: null }
      : { access: "read_only", graceEndsAt: null };
  }
  if (status !== null && status.configured) {
    return status.access === "full" ? null : { access: status.access, graceEndsAt: status.graceEndsAt ?? null };
  }
  return null;
}

let polling = false;

/**
 * Asks the server for the company's standing, and if it has just become full again — paid, or the
 * administrator renewed — revives the held queue at once rather than leaving every row to wait out
 * its hold.
 */
export async function loadStatus(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || state.phase !== "ready" || polling) return;
  polling = true;
  try {
    const res = await transport.get("/v1/billing/status");
    if (res.kind !== "ok") return;
    const parsed = BillingStatus.safeParse(res.body);
    if (!parsed.success) return;
    const before = standing();
    billing.status = parsed.data;
    billing.statusAt = Date.now();
    const full = !parsed.data.configured || parsed.data.access === "full";
    if (full) {
      const wasHeld = before !== null || billingHold.current !== null;
      clearBillingHold();
      render();
      if (wasHeld) await drain({ manual: false, revive: true });
      return;
    }
    render();
  } finally {
    polling = false;
  }
}

export async function loadSummary(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  billing.summaryLoading = true;
  render();
  const res = await transport.get("/v1/admin/billing");
  billing.summaryLoading = false;
  if (res.kind === "ok") {
    const parsed = BillingSummary.safeParse(res.body);
    billing.summary = parsed.success ? parsed.data : null;
    billing.summaryError = parsed.success ? null : "unreadable";
  } else {
    billing.summaryError = res.kind === "network" ? "network" : (res.detail ?? `HTTP ${String(res.status)}`);
  }
  render();
}

/** Asks for a billing portal session and sends the administrator there. The URL is never kept. */
export async function openPortal(): Promise<string | null> {
  const transport = runtime.transport;
  if (transport === null) return null;
  billing.portalBusy = true;
  render();
  const res = await transport.request("POST", "/v1/admin/billing/portal", {});
  billing.portalBusy = false;
  render();
  if (res.kind === "ok") {
    const url = z.object({ url: z.string().url() }).safeParse(res.body);
    if (url.success) {
      globalThis.location?.assign(url.data.url);
      return null;
    }
    return "unreadable";
  }
  return res.kind === "network" ? "network" : (res.detail ?? `HTTP ${String(res.status)}`);
}

export function resetBillingForTest(): void {
  billing.status = null;
  billing.statusAt = null;
  billing.summary = null;
  billing.summaryLoading = false;
  billing.summaryError = null;
  billing.portalBusy = false;
  clearBillingHold();
}
