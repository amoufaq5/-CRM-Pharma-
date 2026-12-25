import {
  ErpProgress,
  ExpenseAccountMap,
  ExpenseCategoryList,
  ExpenseClaim,
  ExpenseClaimList,
  ExpenseQueueList,
  type ExpenseQueueClaim,
  ExpenseReceiptList,
  HcpSpendReport,
  type TransportResult,
} from "@crm/client";
import type { z } from "zod";

import { runtime } from "../../app/runtime.js";

/**
 * The expenses area's own state.
 *
 * Kept here rather than on the app-wide `State`, which every area shares: these lists are read on
 * the expenses screens and nowhere else, and they are loaded when a screen is entered rather than
 * by the app-wide refresh — a rep who never opens Expenses never asks for them.
 *
 * Each loadable value is one of four things, and the screen says which: not asked yet, asking,
 * the answer, or why there is none. "Not asked" and "empty" are different sentences.
 */
export type Loadable<T> =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly value: T }
  | { readonly status: "failed"; readonly offline: boolean; readonly detail: string };

export const IDLE = { status: "idle" } as const;

export interface ClaimDetail {
  readonly claim: ExpenseClaim;
  readonly erp: ErpProgress | null;
  readonly receipts: z.infer<typeof ExpenseReceiptList>["data"];
}

export interface ExpensesState {
  mine: Loadable<readonly ExpenseClaim[]>;
  /** The categories Finance has mapped, which the form offers alongside the standard ones. */
  categories: Loadable<readonly string[]>;
  /** One claim by id, with its ERP progress and receipt chain. */
  detail: Record<string, Loadable<ClaimDetail>>;
  team: Loadable<readonly ExpenseClaim[]>;
  /** 0280: the submitted claims this person can decide now, absence applied. */
  queue: Loadable<readonly ExpenseQueueClaim[]>;
  teamFilter: "submitted" | "approved" | "posted" | "all";
  accountMap: Loadable<ExpenseAccountMap>;
  /** The category whose account is being set on the admin screen, with a code to start from. */
  editingMapping: { readonly category: string; readonly code: string } | null;
  hcpReport: Loadable<HcpSpendReport>;
  hcpPeriod: { readonly from: string; readonly to: string };
  /** An action in flight, so its button cannot be pressed twice. */
  busy: string | null;
  /** Unsent claim ids last rendered, so a drain that lands one can trigger a re-read. */
  unsentSeen: ReadonlySet<string>;
}

function firstOfMonth(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

export const expenses: ExpensesState = {
  mine: IDLE,
  categories: IDLE,
  detail: {},
  team: IDLE,
  queue: IDLE,
  teamFilter: "submitted",
  accountMap: IDLE,
  editingMapping: null,
  hcpReport: IDLE,
  hcpPeriod: { from: firstOfMonth(new Date()), to: new Date().toISOString().slice(0, 10) },
  busy: null,
  unsentSeen: new Set(),
};

/** Test seam: back to a device that has asked nothing. */
export function resetExpensesState(): void {
  expenses.mine = IDLE;
  expenses.categories = IDLE;
  expenses.detail = {};
  expenses.team = IDLE;
  expenses.queue = IDLE;
  expenses.teamFilter = "submitted";
  expenses.accountMap = IDLE;
  expenses.editingMapping = null;
  expenses.hcpReport = IDLE;
  expenses.busy = null;
  expenses.unsentSeen = new Set();
}

/** A failed read, as the four-state value the screens render. */
export function failure(result: Exclude<TransportResult, { kind: "ok" }>): Loadable<never> {
  return {
    status: "failed",
    offline: result.kind === "network",
    detail: result.kind === "network" ? (result.detail ?? "offline") : (result.detail ?? `HTTP ${result.status}`),
  };
}

/** GET and validate. A 200 that is not the contract is a failure, never an empty list. */
export async function read<S extends z.ZodTypeAny>(path: string, schema: S): Promise<Loadable<z.infer<S>>> {
  const transport = runtime.transport;
  if (transport === null) return { status: "failed", offline: true, detail: "not signed in" };
  const result = await transport.get(path);
  if (result.kind !== "ok") return failure(result);
  const parsed = schema.safeParse(result.body);
  return parsed.success
    ? { status: "ready", value: parsed.data }
    : { status: "failed", offline: false, detail: "the server's answer was not what this app expects" };
}

export async function loadMine(): Promise<void> {
  const out = await read("/v1/expenses", ExpenseClaimList);
  expenses.mine = out.status === "ready" ? { status: "ready", value: out.value.data } : out;
}

export async function loadCategories(): Promise<void> {
  const out = await read("/v1/expense-categories", ExpenseCategoryList);
  expenses.categories = out.status === "ready" ? { status: "ready", value: out.value.data } : out;
}

export async function loadTeam(): Promise<void> {
  const q = expenses.teamFilter === "all" ? "" : `?state=${expenses.teamFilter}`;
  const out = await read(`/v1/team/expenses${q}`, ExpenseClaimList);
  expenses.team = out.status === "ready" ? { status: "ready", value: out.value.data } : out;
  await loadQueue();
}

/**
 * What waits for this person's decision (0280): their team's submitted claims, unless they are away
 * and somebody else can decide, and the claims of an away supervisor who named them for expense
 * claims. The same rule the approve route enforces.
 */
export async function loadQueue(): Promise<void> {
  const out = await read("/v1/team/expenses/queue", ExpenseQueueList);
  expenses.queue = out.status === "ready" ? { status: "ready", value: out.value.data } : out;
}

export async function loadAccountMap(): Promise<void> {
  expenses.accountMap = await read("/v1/admin/expense-accounts", ExpenseAccountMap);
}

export async function loadHcpReport(): Promise<void> {
  const { from, to } = expenses.hcpPeriod;
  expenses.hcpReport = await read(
    `/v1/reports/hcp-spend?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    HcpSpendReport,
  );
}

/**
 * One claim, its ERP progress and its receipts — three reads, because they are three questions
 * the server answers separately. The claim is the one that decides the screen; the other two
 * degrade to "not known" rather than failing it.
 */
export async function loadDetail(id: string): Promise<void> {
  const claim = await read(`/v1/expenses/${encodeURIComponent(id)}`, ExpenseClaim);
  if (claim.status !== "ready") {
    expenses.detail = { ...expenses.detail, [id]: claim };
    return;
  }
  const [erp, receipts] = await Promise.all([
    read(`/v1/expenses/${encodeURIComponent(id)}/erp`, ErpProgress),
    read(`/v1/expenses/${encodeURIComponent(id)}/receipts`, ExpenseReceiptList),
  ]);
  expenses.detail = {
    ...expenses.detail,
    [id]: {
      status: "ready",
      value: {
        claim: claim.value,
        erp: erp.status === "ready" ? erp.value : null,
        receipts: receipts.status === "ready" ? receipts.value.data : [],
      },
    },
  };
}
