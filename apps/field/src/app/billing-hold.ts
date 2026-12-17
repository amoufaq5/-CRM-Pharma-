/**
 * The company's CRM subscription held this device's queue (0120, docs/ADR-0010).
 *
 * Here and not in `state.ts` because one area reads it and one loop writes it: the drain records
 * that the server answered a write with a subscription refusal, and the billing area — which owns
 * the banner and the status poll — listens, re-reads the company's standing and, the moment it is
 * full again, revives the queue. The rows themselves are never touched here; `@crm/client` keeps
 * them pending with their attempt counts (`hold`).
 *
 * Remembered on the device as well as in memory: a held row waits five minutes before it is
 * offered again, so an app reopened after the company paid must still know to revive the queue at
 * once rather than leave a rep's day sitting there for the rest of that wait.
 */
export interface BillingHold {
  readonly reason: string;
  readonly at: number;
}

const KEY = "crm.field.billingHold";

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function remembered(): BillingHold | null {
  try {
    const raw = storage()?.getItem(KEY);
    if (raw === null || raw === undefined) return null;
    const v = JSON.parse(raw) as { reason?: unknown; at?: unknown };
    return typeof v.reason === "string" && typeof v.at === "number" ? { reason: v.reason, at: v.at } : null;
  } catch {
    return null;
  }
}

export const billingHold: { current: BillingHold | null } = { current: remembered() };

const listeners: (() => void)[] = [];

/** Called after a drain whose writes were held. */
export function noteBillingHold(reason: string, at: number): void {
  billingHold.current = { reason, at };
  try {
    storage()?.setItem(KEY, JSON.stringify(billingHold.current));
  } catch {
    // A device that cannot remember still holds the queue; only the reopen case is slower.
  }
  for (const fn of listeners) fn();
}

export function clearBillingHold(): void {
  billingHold.current = null;
  try {
    storage()?.removeItem(KEY);
  } catch {
    // As above.
  }
}

export function onBillingHold(fn: () => void): void {
  listeners.push(fn);
}
