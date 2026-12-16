import type { Holding, OutboxEntry } from "@crm/client";

/**
 * How much of a lot a rep may hand out from this device: their CONFIRMED holding — the server's,
 * plus receipt confirmations queued here (`queuedIn`) — less everything already queued against
 * it (ADR-0006).
 *
 * "Confirmed" is the server's last answer, the holdings `refreshReference` wrote to the cache —
 * not `state.holdings`, which screens decrement optimistically and which therefore already
 * carries this device's own arithmetic. Every queued movement that takes stock out of the bag
 * (a hand-out, a transfer, a write-off, a return) and has not been refused is subtracted, so two
 * hand-outs queued offline cannot each spend the same ten packs.
 *
 * The screen's own figure is a second bound, and the lower one wins: once a queued movement
 * has been accepted it leaves the queue, and until the next refresh the cache still shows the
 * stock it spent. `state.holdings` was decremented when it was queued, so it still remembers.
 *
 * Arithmetic in THOUSANDTHS, as integers: the column is numeric(16,3) and sent as text, and
 * floating-point subtraction of "10.000" − "9.700" is not "0.300".
 */
export const SPENDING_KINDS = new Set<OutboxEntry["kind"]>(["disbursement", "transfer", "write_off", "return_to_warehouse"]);

/** "12.5" → 12500. Null for anything that is not a non-negative decimal with ≤3 places. */
export function toThousandths(value: string): number | null {
  const m = /^(\d{1,13})(?:\.(\d{1,3}))?$/.exec(value.trim());
  if (m === null) return null;
  const whole = Number(m[1]);
  const frac = Number(((m[2] ?? "") + "000").slice(0, 3));
  return whole * 1000 + frac;
}

export function fromThousandths(value: number): string {
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  return `${sign}${Math.floor(abs / 1000)}.${String(abs % 1000).padStart(3, "0")}`;
}

function lotAndQuantity(entry: OutboxEntry): { lotId: string; quantity: string } | null {
  if (!SPENDING_KINDS.has(entry.kind)) return null;
  const body = entry.body as { lotId?: unknown; quantity?: unknown };
  return typeof body.lotId === "string" && typeof body.quantity === "string" ? { lotId: body.lotId, quantity: body.quantity } : null;
}

/**
 * Thousandths queued INTO a lot by receipt confirmations that may still land (ADR-0005, 0082).
 *
 * A confirmation is the only way stock enters a rep's custody from their own device, and the
 * samples area lets a rep hand out stock they confirmed offline: the hand-over is queued
 * behind the confirmation and the two land in one drain. So stock confirmed here and still
 * queued is CONFIRMED stock for this gate too — otherwise the offline policy (ADR-0006) would
 * refuse, as "not confirmed", exactly the hand-over ADR-0005 was written to allow. The
 * quantity is the issue's, copied onto the entry when it was queued (`IssueConfirmationEntry`).
 * A refused confirmation is left out: the stock it would have confirmed is not held.
 */
export function queuedIn(outbox: readonly OutboxEntry[], lotId: string): number {
  let total = 0;
  for (const entry of outbox) {
    if (entry.state === "rejected" || entry.kind !== "issue_confirmation" || entry.lotOf !== lotId) continue;
    total += toThousandths(entry.quantity) ?? 0;
  }
  return total;
}

/** Thousandths queued out of a lot by entries that may still land (pending or blocked). */
export function queuedOut(outbox: readonly OutboxEntry[], lotId: string): number {
  let total = 0;
  for (const entry of outbox) {
    if (entry.state === "rejected") continue;
    const q = lotAndQuantity(entry);
    if (q === null || q.lotId !== lotId) continue;
    total += toThousandths(q.quantity) ?? 0;
  }
  return total;
}

export type HandOutCheck =
  | { readonly ok: true; readonly available: number }
  | { readonly ok: false; readonly reason: "not_confirmed" | "invalid_quantity" | "above_holding"; readonly available: number };

export function checkHandOut(input: {
  readonly confirmed: readonly Holding[];
  readonly onScreen: readonly Holding[];
  readonly outbox: readonly OutboxEntry[];
  readonly lotId: string;
  /** The quantity being handed out. Checked before it is queued, so it is not in `outbox`. */
  readonly quantity: string;
}): HandOutCheck {
  const confirmedRow = input.confirmed.find((h) => h.lot_id === input.lotId);
  const arriving = queuedIn(input.outbox, input.lotId);
  if (confirmedRow === undefined && arriving === 0) return { ok: false, reason: "not_confirmed", available: 0 };
  const confirmed = (confirmedRow === undefined ? 0 : (toThousandths(confirmedRow.quantity_on_hand) ?? 0)) + arriving;
  const fromQueue = confirmed - queuedOut(input.outbox, input.lotId);
  const screenRow = input.onScreen.find((h) => h.lot_id === input.lotId);
  const screen = screenRow === undefined ? fromQueue : (toThousandths(screenRow.quantity_on_hand) ?? 0);
  const available = Math.max(0, Math.min(fromQueue, screen));
  const asked = toThousandths(input.quantity);
  if (asked === null || asked <= 0) return { ok: false, reason: "invalid_quantity", available };
  if (asked > available) return { ok: false, reason: "above_holding", available };
  return { ok: true, available };
}
