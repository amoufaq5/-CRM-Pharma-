import type { z } from "zod";

import { state } from "../../app/state.js";
import { render } from "../../shell/render.js";
import { ensureDoctorNames } from "../doctors/directory.js";
import {
  Adherence,
  CycleList,
  fetchJson,
  LedgerList,
  PlanDetail,
  PlanList,
  ProductList,
  seg,
  TeamAdherenceList,
  TeamPlanList,
  TeamRoster,
  VisitDetail,
  VisitList,
  type Fetched,
  type LedgerRow,
} from "./api.js";
import { cycleOn, isLivePlan, isManager, localDay } from "./model.js";

/**
 * This area's own state — not `app/state.ts`, which is the shell's (see that file's last note).
 *
 * Every read is a SLOT: the last good answer, when it arrived, whether a read is in flight, and
 * why the last one failed. A screen renders from the slot, so "loading", "offline, showing what
 * the device had" and "the server refused" are three different sentences rather than one blank.
 *
 * A few slots are also kept in `localStorage`, per rep, so the Today block and the record form
 * still work after the app is reopened with no signal: the catalogue (the products a rep picks
 * while detailing), the cycles, their plan's adherence and their open visits. That is a
 * CONVENIENCE cache: nothing in it is a record, and a device that lost it loses nothing a rep
 * did — what they did is in the outbox.
 */

export type Failure = Exclude<Fetched<unknown>, { ok: true }>;

export interface Slot<T> {
  data: T | null;
  /** Epoch ms of the answer in `data`; from the device cache if it came from there. */
  at: number | null;
  loading: boolean;
  failure: Failure | null;
}

export function emptySlot<T>(): Slot<T> {
  return { data: null, at: null, loading: false, failure: null };
}

/** A slot per key — a visit, a plan, a cycle, a rep. */
export class SlotMap<T> {
  private readonly slots = new Map<string, Slot<T>>();
  get(key: string): Slot<T> {
    let slot = this.slots.get(key);
    if (slot === undefined) {
      slot = emptySlot<T>();
      this.slots.set(key, slot);
    }
    return slot;
  }
  clear(): void {
    this.slots.clear();
  }
}

export const visits = {
  /** `GET /v1/visits`, the list screen's current filter. */
  list: emptySlot<z.infer<typeof VisitList>["data"]>(),
  listFilter: "",
  /** Open visits and today's, for the Today block — two small reads, not the whole history. */
  open: emptySlot<z.infer<typeof VisitList>["data"]>(),
  doneToday: emptySlot<z.infer<typeof VisitList>["data"]>(),
  detail: new SlotMap<z.infer<typeof VisitDetail>>(),
  /** The rep's own ledger, read for the samples handed out during one visit. */
  ledger: emptySlot<readonly LedgerRow[]>(),
  products: emptySlot<z.infer<typeof ProductList>["data"]>(),
  productQuery: "",
  cycles: emptySlot<z.infer<typeof CycleList>["data"]>(),
  myPlans: emptySlot<z.infer<typeof PlanList>["data"]>(),
  plan: new SlotMap<z.infer<typeof PlanDetail>>(),
  adherence: new SlotMap<z.infer<typeof Adherence>>(),
  roster: emptySlot<z.infer<typeof TeamRoster>["data"]>(),
  teamPlans: emptySlot<z.infer<typeof TeamPlanList>["data"]>(),
  teamPlanFilter: "submitted",
  teamAdherence: new SlotMap<z.infer<typeof TeamAdherenceList>["data"]>(),
  repVisits: new SlotMap<z.infer<typeof VisitList>["data"]>(),
  /** The record form's extra products, beyond the plan's emphasis, in the order added. */
  extraProducts: [] as string[],
  /** Which form `extraProducts` belongs to, so another visit's additions do not leak in. */
  extraFor: "",
  /** A write in flight: buttons that would send a second one are disabled. */
  busy: false,
};

/** Forget everything — on sign-out, so the next rep on the device sees none of this. */
export function resetVisitsArea(): void {
  for (const key of Object.keys(visits) as (keyof typeof visits)[]) {
    const value = visits[key];
    if (value instanceof SlotMap) value.clear();
  }
  Object.assign(visits, {
    list: emptySlot(),
    open: emptySlot(),
    doneToday: emptySlot(),
    ledger: emptySlot(),
    products: emptySlot(),
    cycles: emptySlot(),
    myPlans: emptySlot(),
    roster: emptySlot(),
    teamPlans: emptySlot(),
    extraProducts: [],
    extraFor: "",
    busy: false,
  });
}

// ---- the device cache -----------------------------------------------------------

const CACHE_PREFIX = "crm.field.visits.";

function cacheKey(name: string): string | null {
  const rep = state.me?.repProfileId;
  return rep === undefined ? null : `${CACHE_PREFIX}${rep}.${name}`;
}

function readCache<T>(name: string, schema: z.ZodType<T>): { data: T; at: number } | null {
  const key = cacheKey(name);
  if (key === null) return null;
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === undefined) return null;
    const parsed = JSON.parse(raw) as { at?: unknown; body?: unknown };
    const body = schema.safeParse(parsed.body);
    return body.success && typeof parsed.at === "number" ? { data: body.data, at: parsed.at } : null;
  } catch {
    return null;
  }
}

function writeCache(name: string, body: unknown, at: number): void {
  const key = cacheKey(name);
  if (key === null) return;
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify({ at, body }));
  } catch {
    // Full, or blocked: the cache is a convenience and the screen still has the answer.
  }
}

// ---- reads ----------------------------------------------------------------------

/**
 * Fill a slot from one route, render, and keep the last good answer if the new read fails.
 *
 * Keeping it is the point: a rep who loses signal on the plan screen keeps the plan, with a
 * line saying how old it is, rather than an error where the plan was.
 */
export async function fill<B, T>(
  slot: Slot<T>,
  path: string,
  schema: z.ZodType<B>,
  pick: (body: B) => T,
  cache?: string,
): Promise<void> {
  if (slot.data === null && cache !== undefined) {
    const cached = readCache(cache, schema);
    if (cached !== null) {
      slot.data = pick(cached.data);
      slot.at = cached.at;
    }
  }
  slot.loading = true;
  render();
  const result = await fetchJson(path, schema);
  slot.loading = false;
  if (result.ok) {
    slot.data = pick(result.data);
    slot.at = Date.now();
    slot.failure = null;
    if (cache !== undefined) writeCache(cache, result.data, slot.at);
  } else {
    slot.failure = result;
  }
  render();
}

const dataOf = <T>(body: { data: T }): T => body.data;

export function loadProducts(): Promise<void> {
  const q = visits.productQuery.trim();
  return fill(
    visits.products,
    `/v1/products${q !== "" ? `?q=${encodeURIComponent(q)}` : ""}`,
    ProductList,
    dataOf,
    // Only the unfiltered catalogue is worth keeping: it is what the record form offers.
    q === "" ? "products" : undefined,
  );
}

/** The catalogue, once — the record form and the plan screens need names, not a fresh read. */
export async function ensureProducts(): Promise<void> {
  // A search on the catalogue screen narrows this same slot; the form needs all of it.
  if (visits.products.loading || (visits.products.data !== null && visits.productQuery === "")) return;
  visits.productQuery = "";
  await loadProducts();
}

export function loadVisitList(): Promise<void> {
  const status = visits.listFilter;
  const qs = status === "" ? "" : status === "open" ? "?status=planned&status=in_progress" : `?status=${encodeURIComponent(status)}`;
  return fill(visits.list, `/v1/visits${qs}`, VisitList, dataOf).then(() => {
    // Name the doctors the rows carry (ADR-0017); quietly, the rows show ids until it answers.
    void ensureDoctorNames((visits.list.data ?? []).map((v) => v.erp_contact_id));
  });
}

export function loadVisit(id: string): Promise<void> {
  return fill(visits.detail.get(id), `/v1/visits/${seg(id)}`, VisitDetail, (b) => b);
}

export function loadLedger(): Promise<void> {
  return fill(visits.ledger, "/v1/samples/ledger?limit=500", LedgerList, dataOf);
}

export function loadCycles(): Promise<void> {
  return fill(visits.cycles, "/v1/cycles", CycleList, dataOf, "cycles");
}

export function loadMyPlans(): Promise<void> {
  return fill(visits.myPlans, "/v1/call-plans", PlanList, dataOf, "plans");
}

export async function loadPlan(id: string): Promise<void> {
  await Promise.all([
    fill(visits.plan.get(id), `/v1/call-plans/${seg(id)}`, PlanDetail, (b) => b, `plan.${id}`),
    fill(visits.adherence.get(id), `/v1/call-plans/${seg(id)}/adherence`, Adherence, (b) => b, `adherence.${id}`),
  ]);
}

export function loadRoster(): Promise<void> {
  return fill(visits.roster, "/v1/team", TeamRoster, dataOf, "roster");
}

export function loadTeamPlans(): Promise<void> {
  const status = visits.teamPlanFilter;
  return fill(visits.teamPlans, `/v1/team/call-plans${status !== "" ? `?status=${encodeURIComponent(status)}` : ""}`, TeamPlanList, dataOf);
}

export function loadTeamAdherence(cycleId: string): Promise<void> {
  return fill(visits.teamAdherence.get(cycleId), `/v1/team/adherence?cycle=${seg(cycleId)}`, TeamAdherenceList, dataOf);
}

export function loadRepVisits(repId: string): Promise<void> {
  return fill(visits.repVisits.get(repId), `/v1/team/visits?rep=${seg(repId)}`, VisitList, dataOf);
}

/** The cycle covering today on this device, from whatever the cycles slot holds. */
export function currentCycle(now: number) {
  return cycleOn(visits.cycles.data ?? [], localDay(now));
}

/** The rep's own live plan for a cycle — at most one exists (0015). */
export function myLivePlanFor(cycleId: string) {
  const me = state.me?.repProfileId;
  return (visits.myPlans.data ?? []).find((p) => p.cycle_id === cycleId && p.rep_profile_id === me && isLivePlan(p.status)) ?? null;
}

/** Whether this reader sees the team screens. See `isManager` for the two sources. */
export function managerNow(): boolean {
  return isManager(state.roles, visits.roster.data?.length ?? 0);
}

/**
 * Everything the Today block needs, in the order it needs it: open visits and today's, the
 * cycle, the rep's plan for it and how far through it they are, and whether they manage anyone.
 *
 * Every read is cached on the device, so reopening the app with no signal still shows the day.
 */
let todayInFlight: Promise<void> | null = null;

export function loadToday(now: number): Promise<void> {
  if (todayInFlight !== null) return todayInFlight;
  const run = async (): Promise<void> => {
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    await Promise.all([
      fill(visits.open, "/v1/visits?status=planned&status=in_progress", VisitList, dataOf, "open"),
      fill(visits.doneToday, `/v1/visits?from=${encodeURIComponent(startOfDay.toISOString())}`, VisitList, dataOf, `done.${localDay(now)}`),
      loadCycles(),
      loadMyPlans(),
      loadRoster(),
    ]);
    void ensureDoctorNames([...(visits.open.data ?? []), ...(visits.doneToday.data ?? [])].map((v) => v.erp_contact_id));
    const cycle = currentCycle(now);
    const plan = cycle !== null ? myLivePlanFor(cycle.id) : null;
    const tasks: Promise<void>[] = [];
    if (plan !== null) tasks.push(loadPlan(plan.id));
    if (managerNow()) {
      visits.teamPlanFilter = "submitted";
      tasks.push(loadTeamPlans());
    }
    await Promise.all(tasks);
  };
  todayInFlight = run().finally(() => {
    todayInFlight = null;
  });
  return todayInFlight;
}
