import { runtime } from "../../app/runtime.js";
import { formatDate, formatDecimal } from "../../i18n/format.js";
import { locale } from "../../i18n/index.js";
import { t } from "./i18n.js";

/**
 * What the marketing screens share: the server calls, the vocabulary, and how money is shown
 * (docs/ADR-0015).
 *
 * Nothing here is cached on the device. A marketing request is decided on the server and its
 * budget is checked there, so a request filed offline could not say whether it was accepted; the
 * screens say "no network" and send nothing rather than queue a request that may be refused.
 */

export const REQUEST_TYPES = ["congress_sponsorship", "cme_meeting", "speaker_programme", "materials", "extra_samples", "other"] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];
export const TOV_CATEGORIES = [
  "donation_grant",
  "event_registration",
  "event_travel_accommodation",
  "event_sponsorship",
  "fee_for_service",
  "fee_for_service_expenses",
  "other",
] as const;
export type TovCategory = (typeof TOV_CATEGORIES)[number];
export const PAID_TO = ["hcp", "hco", "third_party"] as const;
export type PaidTo = (typeof PAID_TO)[number];
export type RequestState = "submitted" | "approved" | "refused" | "cancelled" | "completed";

export interface Stage {
  readonly code: string;
  readonly sortOrder: number;
  readonly nameEn: string;
  readonly nameAr: string;
  readonly converted: boolean;
  readonly lost: boolean;
}

export interface Policy {
  readonly reportingCurrency: string | null;
  readonly requireManagerApproval: boolean;
  readonly requireMarketingApproval: boolean;
  readonly marketingApprovalThreshold: string | null;
  readonly requireBudget: boolean;
  readonly hcpAnnualCap: string | null;
  /** The company's functional currency, the first a pair with no direct rate converts through (docs/ADR-0023); absent from older servers. */
  readonly functionalCurrency?: string | null;
  readonly configured: boolean;
}

export interface Me {
  readonly repProfileId: string;
  readonly isMarketingApprover: boolean;
  readonly tenantScope: boolean;
  readonly administrator: boolean;
  readonly policy: Policy;
  readonly defaultTovCategory: Readonly<Record<RequestType, TovCategory>>;
  readonly stages: { readonly custom: boolean; readonly stages: readonly Stage[] };
}

/** One leg of a rate converted through a third currency (docs/ADR-0023). */
export interface RateLeg {
  readonly from: string;
  readonly to: string;
  readonly rate: string;
  readonly inverse: boolean;
  readonly source: "erp" | "company";
  readonly rateOn: string;
}

export type RateSource = "same" | "erp" | "company" | "triangulated";

/**
 * The part of a total converted through other currencies, grouped by conversion (docs/ADR-0026).
 * Null — or absent, from an older server — when nothing in the total was.
 */
export interface TriangulatedShare {
  readonly lines: number;
  readonly converted: string;
  readonly conversions: readonly {
    readonly currency: string;
    readonly rate: string;
    readonly rateOn: string;
    readonly via: string;
    readonly legs: readonly RateLeg[];
    readonly lines: number;
    readonly amount: string;
    readonly converted: string;
  }[];
}

/** `GET /v1/marketing/requests/:id/cap`: where a request leaves its doctor against the annual cap. */
export interface CapStanding {
  readonly year: number;
  readonly cap: string;
  readonly currency: string;
  readonly total: string | null;
  readonly over: boolean;
  readonly unconvertible: readonly string[];
  readonly lines: number;
  readonly includesThisRequest: boolean;
  readonly triangulated: TriangulatedShare | null;
}

export interface ThresholdQuote {
  readonly estimate: string;
  readonly rate: string;
  readonly rateOn: string;
  readonly source: RateSource;
  /** Both legs when `source` is `triangulated`; absent from older servers. */
  readonly basis?: readonly RateLeg[] | null;
  readonly plannedInFuture: boolean;
  readonly nearestEarlier: boolean;
}

export interface Decision {
  readonly by: string;
  readonly byName: string;
  readonly at: string;
  readonly note: string | null;
  /** The absent approver a marketing delegate decided for (docs/ADR-0025); absent from older servers. */
  readonly for?: string | null;
  readonly forName?: string | null;
}

export interface MarketingRequest {
  readonly id: string;
  readonly repProfileId: string;
  readonly repName: string;
  readonly erpAccountId: string;
  readonly accountName: string | null;
  readonly erpContactId: string;
  readonly hcpName: string;
  readonly erpItemId: string;
  readonly productName: string | null;
  readonly visitId: string | null;
  readonly requestType: RequestType;
  readonly plannedOn: string;
  readonly estimatedCost: string;
  readonly currency: string;
  readonly justification: string;
  readonly tovCategory: TovCategory;
  readonly paidTo: PaidTo;
  readonly requiredSteps: readonly ("manager" | "marketing")[];
  /** What the threshold was judged at when the request was filed (ADR-0019); absent from older servers. */
  readonly threshold?: ThresholdQuote | null;
  readonly state: RequestState;
  readonly pendingStep: "manager" | "marketing" | null;
  readonly manager: Decision | null;
  readonly marketing: Decision | null;
  readonly refusal: {
    readonly byName: string;
    readonly at: string;
    readonly step: string;
    readonly reason: string;
    readonly forName?: string | null;
  } | null;
  readonly cancellation: { readonly at: string; readonly reason: string } | null;
  readonly actual: {
    readonly cost: string;
    readonly currency: string;
    readonly on: string;
    readonly expenseClaimId: string | null;
    readonly reference: string | null;
  } | null;
}

/** A request in the approval queue, with how the caller stands on it (docs/ADR-0025). */
export interface QueuedRequest extends MarketingRequest {
  readonly queueStanding?: "supervisor" | "marketing_approver" | "delegate";
  readonly queueOnBehalfOfName?: string | null;
  readonly queueAway?: boolean;
}

export interface StageEvent {
  readonly id: string;
  readonly erpAccountId: string;
  readonly erpContactId: string;
  readonly hcpName: string;
  readonly erpItemId: string;
  readonly productName: string | null;
  readonly stageCode: string;
  readonly converted: boolean;
  readonly lost: boolean;
  readonly effectiveOn: string;
  readonly reason: string;
  readonly setByName: string;
}

export interface Product {
  readonly erpItemId: string;
  readonly sku: string | null;
  readonly name: string | null;
}

/** The outcome of one call, already worded for the reader when it failed. */
export type Reply<T> = { readonly ok: true; readonly body: T } | { readonly ok: false; readonly message: string };

export async function call<T>(method: string, path: string, body?: unknown): Promise<Reply<T>> {
  const transport = runtime.transport;
  if (transport === null) return { ok: false, message: t("offline") };
  const result = body === undefined ? await transport.request(method, path) : await transport.request(method, path, body);
  if (result.kind === "ok") return { ok: true, body: result.body as T };
  if (result.kind === "network") return { ok: false, message: t("noNetwork") };
  return { ok: false, message: t("serverSaid", { detail: result.detail ?? String(result.status) }) };
}

const me: { value: Me | null } = { value: null };

/** Who the caller is to marketing, read once per session and on every marketing screen's entry. */
export async function loadMe(): Promise<Me | null> {
  const r = await call<Me>("GET", "/v1/marketing/me");
  if (r.ok) me.value = r.body;
  return me.value;
}

export function currentMe(): Me | null {
  return me.value;
}

const products: { value: readonly Product[] } = { value: [] };

export async function loadProducts(): Promise<readonly Product[]> {
  if (products.value.length > 0) return products.value;
  const r = await call<{ data?: Product[] }>("GET", "/v1/taxonomy/products?limit=500");
  if (r.ok && Array.isArray(r.body.data)) products.value = r.body.data;
  return products.value;
}

export function knownProducts(): readonly Product[] {
  return products.value;
}

/** A decimal string as money: the server's own digits, the locale's separator, then the code. */
export function money(amount: string | null | undefined, currency: string): string {
  if (amount === null || amount === undefined) return t("dash");
  return `${formatDecimal(amount)} ${currency}`;
}

export function date(value: string): string {
  return formatDate(value);
}

export function stageName(code: string): string {
  const s = me.value?.stages.stages.find((x) => x.code === code);
  if (s === undefined) return code;
  return locale() === "ar" ? s.nameAr : s.nameEn;
}

export function productLabel(id: string, name: string | null): string {
  return name ?? products.value.find((p) => p.erpItemId === id)?.name ?? id;
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** For tests: forget what the module holds. */
export function resetMarketingApiForTest(): void {
  me.value = null;
  products.value = [];
}
