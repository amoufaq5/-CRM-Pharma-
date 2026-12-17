import type { AccessDecision, BillingService, BandResult } from "@crm/billing";
import { formatBandResult, BAND_OUTCOME_NEEDS_OPERATOR } from "@crm/billing";

import { requireRole, type Principal } from "../principal.js";
import { ApiError, validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";

/**
 * The CRM bills its own module (0120, docs/ADR-0010): the access gate every authenticated request
 * passes, the Stripe webhook, the status a rep's app reads for its banner, and the administrator's
 * billing screen and portal link.
 *
 * Nothing here exists unless the deployment turned billing on. With `CRM_BILLING` off there is no
 * webhook route, no gate, and the two status routes answer `configured: false` — today's behaviour,
 * said out loud.
 */

type Ctx = RequestContext<Principal>;

export interface BillingRouteDeps {
  readonly billing?: BillingService;
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/**
 * Routes a company can always reach, whatever its subscription: the billing routes themselves (an
 * administrator of a lapsed company must be able to see why and open the portal to pay), the
 * session and its sign-out, a device's registration and revocation (a lost phone is revoked
 * whether or not the invoice is paid), and the notices — which is where the band notice and the
 * lapse are read.
 *
 * Prefixes on the path, never the method: these are ALL methods, and anything not listed is
 * judged by the access rule.
 */
const ALWAYS_REACHABLE = [/^\/v1\/billing\//, /^\/v1\/admin\/billing(\/|$)/, /^\/v1\/auth\//, /^\/v1\/me$/, /^\/v1\/me\/devices(\/|$)/, /^\/v1\/me\/roles$/, /^\/v1\/notifications(\/|$)/];

export function alwaysReachable(path: string): boolean {
  return ALWAYS_REACHABLE.some((re) => re.test(path));
}

/** The two subscription refusals, carrying the decision so a client builds its banner from it. */
export function subscriptionRefusal(decision: AccessDecision): ApiError {
  const billing = { access: decision.access as "read_only" | "blocked", reason: decision.reason, status: decision.status, graceEndsAt: decision.graceEndsAt };
  if (decision.access === "read_only") {
    return new ApiError(
      "subscription_read_only",
      `this company's CRM subscription is ${decision.status ?? "not active"}, so the CRM is read-only` +
        (decision.graceEndsAt !== null ? ` until ${decision.graceEndsAt}, when reads stop too` : "") +
        `. Nothing was changed. An administrator can pay from Administration → Billing.`,
      undefined,
      billing,
    );
  }
  const why =
    decision.reason === "grace_expired"
      ? `has been lapsed for more than 14 days (since ${decision.lapsedAt ?? "?"})`
      : decision.reason === "crm_not_subscribed"
        ? "carries no CRM line"
        : `is ${decision.status ?? "not active"}`;
  return new ApiError(
    "subscription_blocked",
    `this company's CRM subscription ${why}, so the CRM is blocked. An administrator can see why and pay from Administration → Billing.`,
    undefined,
    { ...billing, access: "blocked" },
  );
}

/**
 * The gate. Called once per authenticated request, after the principal is resolved, and only when
 * billing is configured. Throws the refusal; returns otherwise.
 */
export async function enforceBilling(billing: BillingService | undefined, principal: Principal, method: string, path: string): Promise<void> {
  if (billing === undefined || alwaysReachable(path)) return;
  const decision = await billing.access(principal.tenantId);
  if (decision.access === "full") return;
  if (decision.access === "read_only" && SAFE_METHODS.has(method)) return;
  throw subscriptionRefusal(decision);
}

/**
 * The writes that change who is counted: an administrator creating a rep with a CRM login, issuing
 * one a password, linking an SSO identity, or enabling a disabled login. Recounted after the write
 * commits, outside the request — nobody is ever refused for going over a band.
 */
const LOGIN_CHANGES = [/^\/v1\/admin\/sign-in\/reps$/, /^\/v1\/admin\/sign-in\/reps\/[^/]+\/(enable|password|sso-link)$/];

export function isLoginChange(method: string, path: string): boolean {
  return method === "POST" && LOGIN_CHANGES.some((re) => re.test(path));
}

/** The log line for a band pass the login hook triggered. */
export function reportBandResult(r: BandResult, log: (level: "info" | "warn", line: string) => void): void {
  const line = formatBandResult(r);
  if (line !== null) log(BAND_OUTCOME_NEEDS_OPERATOR[r.outcome] ? "warn" : "info", `[billing] ${line}`);
}

function headerOf(ctx: RequestContext<unknown>, name: string): string {
  const raw = ctx.headers[name];
  return (Array.isArray(raw) ? raw[0] : raw) ?? "";
}

export function addBillingRoutes(router: Router<Principal>, deps: BillingRouteDeps): void {
  const billing = deps.billing;

  // The webhook: public, because Stripe holds no CRM session — the signature over the raw body is
  // its authentication. Registered only when billing is on, so an unconfigured deployment has no
  // endpoint to probe.
  if (billing !== undefined) {
    router.add({
      method: "POST",
      pattern: "/v1/billing/stripe/webhook",
      public: true,
      handler: async (ctx): Promise<HandlerResult> => {
        const r = await billing.ingest(ctx.rawBody ?? "", headerOf(ctx, "stripe-signature"));
        if (!r.ok) throw validationFailed(`the Stripe signature did not verify (${r.reason})`, { "stripe-signature": r.reason });
        return { status: 200, body: { received: true, ...(r.applied ? { applied: true, record: r.record, status: r.status, hasCrmLine: r.hasCrmLine } : { applied: false, why: r.why }) } };
      },
    });
  }

  // What every rep's app reads for its banner: the decision, and nothing about price.
  router.add({
    method: "GET",
    pattern: "/v1/billing/status",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      if (billing === undefined) return { status: 200, body: { configured: false, access: "full", reason: "billing_off" } };
      const d = await billing.access(ctx.principal.tenantId);
      return {
        status: 200,
        body: { configured: true, access: d.access, reason: d.reason, status: d.status, lapsedAt: d.lapsedAt, graceEndsAt: d.graceEndsAt },
      };
    },
  });

  // The administrator's screen: plan, band, users against the cap, trial end, status.
  router.add({
    method: "GET",
    pattern: "/v1/admin/billing",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      if (billing === undefined) return { status: 200, body: { configured: false } };
      return { status: 200, body: await billing.summary(ctx.principal.tenantId) };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/billing/portal",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      if (billing === undefined) throw new ApiError("conflict", "billing is not turned on for this deployment, so there is no billing portal");
      const { url } = await billing.portal(ctx.principal.tenantId);
      // A portal session URL is a bearer credential for the company's billing; nothing may keep it.
      return { status: 201, body: { url }, headers: { "cache-control": "no-store" } };
    },
  });
}
