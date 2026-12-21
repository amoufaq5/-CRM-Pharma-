/**
 * Where a record stands against a transition the CRM asked for, read from the record itself
 * (docs/ADR-0016).
 *
 * WHY THIS EXISTS. A transition the CRM files reaches the ERP as an agent proposal a person
 * approves (docs/ADR-0002). Between the CRM asking and the person approving, somebody can move
 * the record by hand in the ERP's own screens — submit the expense themselves, approve it, reject
 * it. The CRM's proposal then runs against a record that is no longer where it expected, and the
 * ERP refuses it `invalid_transition`; until ADR-0016 that dead-lettered with a hint to "check the
 * record", which sent a manager to read an ERP record to learn something the relay could have read
 * for them.
 *
 * So, on a terminal answer to a transition's proposal, the relay reads the record back and asks
 * this module one question: is the record already where this transition takes it? Three answers:
 *
 *   - `reached`  — the record is at the transition's target, or past it on the entity's ordinary
 *                  path. What the CRM wanted happened, by somebody else's hand; the row is settled
 *                  `read_back` (the relay saw the record, not a decision), and the chain behind it
 *                  continues on its own.
 *   - `moved`    — the record is somewhere neither this transition starts from nor reaches: it was
 *                  moved outside the CRM, most often rejected. The row dies, and the reason names
 *                  the state with a marker (`ERP_STATE_MARKER`) the expense progression reads.
 *   - `expected` — the record is where this transition starts from; the refusal was about
 *                  something else (a person's "no", segregation of duties) and is reported as before.
 *
 * WHY A TABLE HERE and not the ERP's schema at run time: the relay holds no schema, and the only
 * entity the CRM ever transitions is `Expense`. The table is checked against the captured ERP
 * schema (`packages/acl/schema/baseline.json`) by `transition-reach.test.ts`, so a renamed state
 * fails a test rather than silently reading as `moved`.
 */

export interface TransitionShape {
  /** The states this transition fires from. */
  readonly from: readonly string[];
  /** The state it leaves the record in. */
  readonly to: string;
}

export interface EntityLifecycle {
  /** The record field holding the state. */
  readonly stateField: string;
  /**
   * The ordinary path, in order. A state later on it has passed through every earlier one, so a
   * transition whose target is earlier is already done. States off the path (`rejected`) reach
   * nothing.
   */
  readonly path: readonly string[];
  readonly transitions: Readonly<Record<string, TransitionShape>>;
}

/** The lifecycles of the ERP entities the CRM transitions. Checked against the captured schema. */
export const ERP_LIFECYCLES: Readonly<Record<string, EntityLifecycle>> = {
  Expense: {
    stateField: "state",
    path: ["draft", "submitted", "approved", "reimbursed"],
    transitions: {
      submit: { from: ["draft"], to: "submitted" },
      approve: { from: ["submitted"], to: "approved" },
      reimburse: { from: ["approved"], to: "reimbursed" },
      reject: { from: ["submitted", "approved"], to: "rejected" },
    },
  },
};

export type TransitionReach =
  | { readonly kind: "reached"; readonly state: string }
  | { readonly kind: "moved"; readonly state: string }
  | { readonly kind: "expected"; readonly state: string }
  /** No lifecycle known for the entity or transition, or the record carries no readable state. */
  | { readonly kind: "unknown" };

/** Reads one record against one transition. Pure. */
export function transitionReach(
  entity: string,
  transition: string,
  record: Readonly<Record<string, unknown>>,
): TransitionReach {
  const lifecycle = ERP_LIFECYCLES[entity];
  const shape = lifecycle?.transitions[transition];
  if (lifecycle === undefined || shape === undefined) return { kind: "unknown" };
  const raw = record[lifecycle.stateField];
  if (typeof raw !== "string" || raw === "") return { kind: "unknown" };
  const state = raw;
  if (state === shape.to) return { kind: "reached", state };
  const at = lifecycle.path.indexOf(state);
  const target = lifecycle.path.indexOf(shape.to);
  if (at >= 0 && target >= 0 && at > target) return { kind: "reached", state };
  if (shape.from.includes(state)) return { kind: "expected", state };
  return { kind: "moved", state };
}

/**
 * The marker a dead reason carries when the record was found moved outside the CRM. Parsed by
 * `movedStateOf`; stable, because the expense progression reads it from stored rows.
 */
export const ERP_STATE_MARKER = "[erp-state:";

export function movedMarker(state: string): string {
  return `${ERP_STATE_MARKER}${state}]`;
}

/** The state a dead reason says the record was moved to, or null. */
export function movedStateOf(reason: string | null): string | null {
  if (reason === null) return null;
  const at = reason.lastIndexOf(ERP_STATE_MARKER);
  if (at < 0) return null;
  const end = reason.indexOf("]", at);
  if (end < 0) return null;
  const state = reason.slice(at + ERP_STATE_MARKER.length, end);
  return /^[a-z][a-z0-9_]{0,63}$/.test(state) ? state : null;
}
