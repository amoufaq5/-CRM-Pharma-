import { DecimalQuantity } from "./api.js";
import type { OutboxEntry } from "./outbox.js";

/**
 * The offline rule for custody, as pure functions of what the device holds.
 *
 * The owner's decision is that a rep does not create or adjust stock: the warehouse issues it
 * in the ERP and the rep confirms what arrived. So a rep with no signal may hand samples to a
 * prescriber ONLY against stock already confirmed — confirmed on the server (it is in the
 * cached holdings), or confirmed on this device and still queued — and NEVER more than that.
 * An issue the rep has not confirmed is not stock they hold, however long it has been in
 * their bag; a disputed one is not stock they hold until a manager says how much is.
 *
 * Lives here rather than in the screen because it is the rule, and the rule is tested
 * without a browser like the rest of the outbox.
 */

/** Thousandths, as an integer: the column is numeric(16,3) and a float cannot hold 0.1. */
export function thousandths(quantity: string): number | null {
  if (!DecimalQuantity.safeParse(quantity).success) return null;
  const [whole, frac = ""] = quantity.split(".");
  return Number(whole) * 1000 + Number(frac.padEnd(3, "0"));
}

function live(entry: OutboxEntry): boolean {
  return entry.state === "pending" || entry.state === "blocked";
}

/**
 * Receipt confirmations queued on this device for one lot — what a hand-over of that lot has
 * to wait for. A REFUSED confirmation is not here: the stock it would have confirmed is not
 * held, and a hand-over must not be allowed to wait for something that will never land.
 */
export function confirmationsForLot(entries: readonly OutboxEntry[], lotId: string): readonly string[] {
  return entries.filter((e) => e.kind === "issue_confirmation" && e.lotOf === lotId && live(e)).map((e) => e.id);
}

/** What this device has queued for an issue: a confirmation, a report, or nothing. */
export function queuedForIssue(
  entries: readonly OutboxEntry[],
  issueId: string,
): "confirmation" | "discrepancy" | null {
  const entry = entries.find(
    (e) => (e.kind === "issue_confirmation" || e.kind === "issue_discrepancy") && e.issueOf === issueId && live(e),
  );
  if (entry === undefined) return null;
  return entry.kind === "issue_confirmation" ? "confirmation" : "discrepancy";
}

/**
 * Rows queued on this device that depend on a confirmation of this issue.
 *
 * A rep who confirmed an issue offline and then handed some of it out cannot turn the
 * confirmation into a dispute before either leaves: the hand-over would then wait for
 * nothing and be sent against stock the server never heard of. They have to discard the
 * hand-over first, which is a decision the screen makes them take rather than one the queue
 * takes for them.
 */
export function dependentsOfIssue(entries: readonly OutboxEntry[], issueId: string): readonly string[] {
  const confirmations = new Set(
    entries.filter((e) => e.kind === "issue_confirmation" && e.issueOf === issueId).map((e) => e.id),
  );
  if (confirmations.size === 0) return [];
  return entries.filter((e) => (e.dependsOn ?? []).some((id) => confirmations.has(id))).map((e) => e.id);
}

export type HandOutRefusal =
  /** Not a decimal with at most three places, or not more than zero. */
  | "bad_quantity"
  /** Nothing confirmed of this lot on this device: an unconfirmed issue is not stock held. */
  | "not_held"
  /** More than the device knows is held. */
  | "more_than_held"
  /** A controlled lot is counted by unit: the serials must number the quantity, once each. */
  | "serials_mismatch"
  /** A serial picked that this rep does not hold. */
  | "serial_not_held";

/**
 * Whether a hand-over may be recorded, offline or not.
 *
 * `held` is what the device shows as on hand — the server's figure, less what is queued to
 * leave, plus what is queued to arrive by confirmation — or null when the lot is not held at
 * all. `heldSerials` is the controlled lot's units this rep answers for.
 */
export function checkHandOut(input: {
  readonly quantity: string;
  readonly held: string | null;
  readonly controlled: boolean;
  readonly serials?: readonly string[];
  readonly heldSerials?: readonly string[];
}): HandOutRefusal | null {
  const asked = thousandths(input.quantity);
  if (asked === null || asked <= 0) return "bad_quantity";
  if (input.held === null) return "not_held";
  const held = thousandths(input.held);
  if (held === null || held <= 0) return "not_held";
  if (asked > held) return "more_than_held";
  if (input.controlled) {
    const serials = input.serials ?? [];
    if (asked % 1000 !== 0 || serials.length * 1000 !== asked || new Set(serials).size !== serials.length) {
      return "serials_mismatch";
    }
    const mine = new Set(input.heldSerials ?? []);
    if (serials.some((s) => !mine.has(s))) return "serial_not_held";
  }
  return null;
}
