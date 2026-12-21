import { AGENT_REFUSAL, ErpError } from "@crm/acl";

import {
  ApprovalRefusedError,
  TransitionReachedError,
  ApprovalUnresolvedError,
  ApprovedByPersonError,
  AwaitingApprovalError,
  ProposalFilingRefusedError,
} from "./approval.js";

/**
 * What the relay should do with an outbox row after one dispatch attempt.
 *
 * `retry_ordering` and `retry_period` are distinguished from `retry_transient`
 * because they wait on entirely different things — a sibling row landing, versus
 * an accountant opening next month — and collapsing them into one backoff curve
 * would either hammer the ERP or park an order for a day.
 */
export type OutcomeKind =
  | "delivered"
  | "already_delivered"
  | "retry_transient"
  | "retry_ordering"
  | "retry_period"
  /** A person in the ERP must approve the agent's proposal first (docs/ADR-0002). */
  | "retry_approval"
  | "dead";

/**
 * WHICH MECHANISM settled a delivery (0076), recorded on the row so it can be counted.
 *
 * The idempotency guarantee used to rest on the ERP leaking a node-postgres message to
 * clients, and the probe below closed that — but the regex is still here as the fallback for
 * when the probe cannot answer, and nothing said whether it was still load-bearing. A
 * deployment settling every redelivery by that sentence looked identical to one settling none
 * that way. Now `SELECT settled_by, count(*) FROM crm.outbox WHERE state = 'delivered'` answers
 * it, and a non-zero `duplicate_key_text` is the dependency being exercised today.
 *
 * `unrecorded` exists for rows delivered before the column did. It is not minted here — only
 * migration 0076 writes it — and it is in the union so a reader of this type sees the whole
 * vocabulary the column admits rather than a subset.
 */
export const SETTLED_BY = [
  "accepted",
  "read_back",
  "conflict_status",
  "duplicate_key_text",
  "unrecorded",
  /**
   * The ERP refused the CRM's agent this write, the relay filed it as a proposal, and a person
   * in the ERP approved it — so the ERP ran it as that person (0077, docs/ADR-0002).
   */
  "person_approved",
] as const;
export type SettledBy = (typeof SETTLED_BY)[number];

/**
 * A UNION rather than one interface with an optional field, so the compiler carries the
 * database's pairing.
 *
 * `outbox_delivered_records_its_mechanism` pairs `state = 'delivered'` with a non-null
 * `settled_by`, and the first version of this type made `settledBy` optional — which left the
 * relay writing `outcome.settledBy ?? "duplicate_key_text"`, a default that would have
 * MISREPORTED the mechanism for any future branch that forgot to set it. That is the exact
 * shape of lie this column exists to stop, reintroduced one layer up. A union makes the
 * omission a type error instead.
 */
export type Outcome =
  | {
      readonly kind: "delivered" | "already_delivered";
      readonly reason: string;
      readonly settledBy: SettledBy;
    }
  | {
      readonly kind: "retry_transient" | "retry_ordering" | "retry_period" | "retry_approval" | "dead";
      readonly reason: string;
      /**
       * The structured half of a refusal the ERP explained in fields as well as words (0105,
       * ADR-0009): `{shortfall}` for `stock_insufficient`, `{mismatch}` for a transfer pair that
       * does not match. Stored beside the reason so a manager screen can show the SKU, the
       * warehouse and the two quantities without parsing a sentence.
       */
      readonly facts?: Readonly<Record<string, unknown>>;
    };

/**
 * ERP write-guard codes. All of these arrive as HTTP **422** carrying the
 * handler's bare `{error, detail}` body, so the status alone cannot tell them
 * apart — `period_locked` (wait and retry) and `unbalanced_journal_entry` (our
 * bug, never retry) are the same status. Classification is therefore on the
 * CODE, and that is the single most important thing in this file.
 *
 * Sources: `operate-runtime/src/write-guards.ts`.
 */
const GUARD_PERIOD_LOCKED = "period_locked";
/** The ERP's refusal of a stock movement that would drive a warehouse negative. Exported for the sample reconciliation. */
export const STOCK_INSUFFICIENT = "stock_insufficient";
const GUARD_FATAL = new Set([
  "unbalanced_journal_entry", // debits != credits — we built the entry wrong
  "empty_journal_entry", // no lines — we built the entry wrong
  "document_locked", // posted-entry immutability; will never re-open
  "document_locked_lines",
  "validation_failed", // schema rejection; the payload is wrong, not late
]);

/**
 * Postgres/ERP signals that the record already exists — a replay, not a failure.
 *
 * KEPT, and deliberately. The live server answers a duplicate record id
 * `500 {"error":"write_failed","detail":"duplicate key value violates unique
 * constraint …"}` because `operate-runtime/src/handlers.ts` forwards the driver's
 * message verbatim, so today this regex alone settles a redelivery, for free and
 * without a second request. What it is NOT is evidence: it reads a sentence the
 * platform never promised to keep, and it cannot tell a collision on OUR id from a
 * collision on some other unique column — a duplicate `invoice_number` would match
 * this and mean the write never landed.
 *
 * So it is now the fallback, not the mechanism: it answers only when the probe
 * could not (see `TargetConfirmedAbsentError`), and for the operations the probe
 * cannot speak for at all.
 */
const ALREADY_EXISTS = /duplicate key|already exists|unique constraint|idempotenc/i;

/**
 * A dispatch read the target record back and the ERP HOLDS it: a previous attempt
 * landed and its response was lost.
 *
 * Minted by `dispatch`, never by the ERP. The ERP's own duplicate-key answer is a
 * 500 that says nothing about the record; this says something about the record,
 * which is why it exists as a distinct type rather than as a synthesised 409 —
 * nothing here should pretend the platform answered something it did not.
 *
 * PACKAGE-PRIVATE, and absent from the barrel on purpose: it and
 * `TargetConfirmedAbsentError` are minted by `dispatch` and consumed by `classify` in this
 * file, and neither is ever thrown past the relay's edge. So neither has a problem mapping,
 * and `problems.test.ts` asserts they stay unexported rather than merely noticing they are
 * — exporting one would force the mapping decision instead of silently becoming a 500.
 */
export class TargetAlreadyPresentError extends Error {
  constructor(
    readonly recordId: string,
    readonly writeError: unknown,
  ) {
    super(`the ERP holds ${recordId}: an earlier attempt landed and its response was lost`);
    this.name = "TargetAlreadyPresentError";
  }
}

/**
 * A dispatch read the target record back and the ERP does NOT hold it: whatever
 * the write error said, the write did not land.
 *
 * Carries the original failure, which is what actually gets classified — the
 * absence only decides that no existence GUESS may override it.
 */
export class TargetConfirmedAbsentError extends Error {
  constructor(
    readonly recordId: string,
    readonly writeError: unknown,
  ) {
    super(`the ERP does not hold ${recordId}: the write did not land`);
    this.name = "TargetConfirmedAbsentError";
  }
}

/**
 * Whether a write failure leaves it unknown what happened to the record.
 *
 * The line is drawn on whether we were TOLD an outcome, not on a list of ERP
 * codes. Below 500 the ERP made a decision and reported it: 401, 403, 404, 409,
 * 422 and 429 each state what happened, and reading the record back could only
 * confirm what we already have. At 500 and above the server failed to describe its
 * own outcome — `write_failed` is emitted by a `catch` around the write unit
 * itself, which is as close to "I do not know" as a server gets. And a failure
 * that is not an `ErpError` at all — a reset mid-flight, the client-side timeout
 * before any body was read — says least of all: the write may have been executed
 * and the answer lost.
 *
 * Enumerating codes instead would be the same defect one layer up from the one
 * this closes. The leak dependency exists because a classification was built on
 * knowledge of the platform's internals that the platform never promised; a
 * hand-maintained list of its 5xx codes would break the same way, silently, in the
 * same expensive direction.
 */
export function isAmbiguousWriteFailure(error: unknown): boolean {
  if (!(error instanceof ErpError)) return true;
  return error.status >= 500;
}

/**
 * The ERP's code for "that transition cannot fire from this state".
 *
 * Named rather than inlined because it is the one 409 that must NOT be read as a
 * delivered write — see the branch that uses it.
 */
const INVALID_TRANSITION = "invalid_transition";

export interface ClassifyInput {
  readonly error: unknown;
  /** True when this row drives a lifecycle transition rather than a create. */
  readonly isTransition: boolean;
  /**
   * The ERP record id this row writes. Read by one refusal only: a transfer-in the ERP refuses as
   * already received is OUR write having landed only when the receiving movement it names is
   * this one (`stock_transfer_already_received`).
   */
  readonly targetRecordId?: string;
}

/**
 * The stock-movement refusals the ERP's ADR-0522 added, and what each means to a manager.
 *
 * Every one is a disagreement about a fact — what the item is tracked by, what the lot's expiry is,
 * who is still employed — and no retry changes a fact, so each dies with a sentence a manager can
 * act on. The code stays at the front of the reason, as `stock_insufficient` does, because the
 * sample reconciliation reads it from there (`erp_refused_stock_movement`). Two are 409s and must be
 * read here, before the generic conflict branch below would call them a delivered write.
 */
export const STOCK_REFUSALS: Readonly<Record<string, string>> = {
  stock_tracking_not_declared:
    "the ERP does not track this item by lot or serial, so it refused the lot or serials the CRM named — the item's tracking in the ERP and the CRM's copy of it disagree",
  stock_lot_required: "the ERP tracks this item by lot and the movement named no lot",
  stock_expiry_required: "the ERP requires an expiry date on this item's movements and the movement had none",
  stock_serials_required: "the ERP tracks this item by serial number and the movement named no serials",
  stock_serials_too_many: "the movement named more serial numbers than the ERP accepts in one movement",
  stock_serials_count_mismatch: "the number of serial numbers is not the quantity moved",
  stock_serials_duplicated: "a serial number is named twice in the movement",
  stock_lot_expiry_conflict:
    "the ERP already records this lot with a different expiry date; correct the lot's expiry on one side",
  stock_movement_field_not_applicable: "the movement carried a field the ERP does not accept on this movement type",
  stock_movement_field_required: "the movement lacked a field the ERP requires on this movement type",
  stock_destruction_witness_is_responsible:
    "the destruction names the same employee as responsible and as witness; the ERP requires two people",
  stock_movement_person_not_active:
    "an employee named on the movement (the rep or the witness) is not active in the ERP",
  stock_transfer_pair_mismatch:
    "the two halves of a transfer do not agree in the ERP (item, quantity, lot, expiry, serials or warehouse)",
  stock_transfer_already_received: "the ERP has already received this transfer with another movement",
};

/** The fields of a refusal body worth keeping beside the reason, by code. */
const STOCK_REFUSAL_FACTS: Readonly<Record<string, readonly string[]>> = {
  stock_insufficient: ["shortfall"],
  stock_transfer_pair_mismatch: ["mismatch", "transferOutMovementId"],
  stock_transfer_already_received: ["transferOutMovementId", "transferInMovementId"],
  stock_movement_field_not_applicable: ["field"],
  stock_movement_field_required: ["field"],
  stock_movement_person_not_active: ["field"],
  stock_destruction_witness_is_responsible: ["field"],
};

function refusalFacts(err: ErpError): Readonly<Record<string, unknown>> | undefined {
  const keys = STOCK_REFUSAL_FACTS[err.code];
  if (keys === undefined || typeof err.raw !== "object" || err.raw === null) return undefined;
  const body = err.raw as Record<string, unknown>;
  const facts: Record<string, unknown> = {};
  for (const k of keys) if (body[k] !== undefined) facts[k] = body[k];
  return Object.keys(facts).length === 0 ? undefined : facts;
}

/**
 * Classifies one dispatch failure.
 *
 * The bias throughout is that an ambiguous failure retries rather than dies:
 * a dead-lettered write is invisible until someone reads a dashboard, while a
 * retried one costs a request. The exceptions are failures we know cannot fix
 * themselves — a malformed payload, a permission we do not hold, an immutable
 * document — where retrying forever only hides the problem.
 */
export function classify(input: ClassifyInput): Outcome {
  const approval = classifyApproval(input.error);
  if (approval !== null) return approval;

  if (input.error instanceof TargetAlreadyPresentError) {
    return {
      kind: "already_delivered",
      reason:
        `the ERP already holds ${input.error.recordId} — read back from the ERP, ` +
        `not inferred from the error text`,
      settledBy: "read_back",
    };
  }

  if (input.error instanceof TargetConfirmedAbsentError) {
    // The probe outranks the regex, and this is where that happens. Without the
    // suppression the override would be inert: the error a probe runs on is usually
    // the very duplicate-key sentence `ALREADY_EXISTS` matches, so classifying the
    // inner failure normally would hand back `already_delivered` for a record the
    // ERP demonstrably does not have. An answer beats a guess; a guess that
    // contradicts an answer is simply wrong.
    const inner = classifyFailure(input.error.writeError, input.isTransition, true, input.targetRecordId);
    // The suppression is what makes this narrowing sound rather than hopeful: with
    // `targetConfirmedAbsent` on, the only branch that can return a delivered kind is skipped,
    // because the ERP has just said it does not hold the record. A delivered kind here would
    // mean the probe and the classifier disagree about a fact, which is a bug and not a state.
    if (inner.kind === "delivered" || inner.kind === "already_delivered") {
      return {
        kind: "retry_transient",
        reason:
          `the classifier called this ${inner.kind} while the ERP says it does not hold ` +
          `${input.error.recordId} — refusing to settle on a contradiction (${inner.reason})`,
      };
    }
    return {
      kind: inner.kind,
      reason: `${inner.reason} — and the ERP does not hold ${input.error.recordId}, so the write did not land`,
    };
  }

  return classifyFailure(input.error, input.isTransition, false, input.targetRecordId);
}

/** The answers `approval.ts` raises, read here so the relay has one place that maps errors to outcomes. */
function classifyApproval(error: unknown): Outcome | null {
  if (error instanceof AwaitingApprovalError) {
    return {
      kind: "retry_approval",
      reason: `${error.message}; a person approves or rejects it at /agent-requests in the ERP`,
    };
  }
  if (error instanceof ApprovedByPersonError) {
    return {
      kind: "already_delivered",
      reason: `${error.message}${error.recordId !== null ? ` (record ${error.recordId})` : ""}`,
      settledBy: "person_approved",
    };
  }
  if (error instanceof TransitionReachedError) {
    return { kind: "already_delivered", reason: error.message, settledBy: "read_back" };
  }
  if (error instanceof ApprovalRefusedError) {
    return { kind: "dead", reason: error.message };
  }
  if (error instanceof ProposalFilingRefusedError) {
    return { kind: error.retryable ? "retry_transient" : "dead", reason: error.message };
  }
  if (error instanceof ApprovalUnresolvedError) {
    return { kind: "retry_transient", reason: error.message };
  }
  return null;
}

function classifyFailure(
  error: unknown,
  isTransition: boolean,
  targetConfirmedAbsent: boolean,
  targetRecordId?: string,
): Outcome {
  const err = error;

  if (!(err instanceof ErpError)) {
    // A socket reset, a DNS blip, a bug in our own dispatch code. Retrying a
    // network fault is right; retrying our bug is merely wasteful, and the
    // attempt cap ends it.
    return { kind: "retry_transient", reason: `non-ERP error: ${String(err).slice(0, 200)}` };
  }

  if (err.code === GUARD_PERIOD_LOCKED) {
    // ADR-0001 item 11. A late claim against a closed month is ROUTINE, not an
    // error: the entry is correct and the period simply is not open yet. Dead-
    // lettering it would silently drop legitimate spend, so it waits.
    return { kind: "retry_period", reason: err.detail ?? "fiscal period locked" };
  }

  // The ERP refuses a stock movement that would take a warehouse below zero (`applyStockDelta`
  // in the ERP's inventory postings). For a sample mirror it means the ERP and the CRM disagree
  // about what a rep's stock location holds — a return of stock the ERP never issued there, or
  // an issue the CRM recorded that the ERP reversed. No retry fixes a disagreement about facts,
  // so it dies; the code is kept at the front of the reason because the sample reconciliation
  // (ADR-0005) reads it from there to tell a manager which difference this is.
  if (err.code === STOCK_INSUFFICIENT) {
    const facts = refusalFacts(err);
    return {
      kind: "dead",
      reason: `${STOCK_INSUFFICIENT}: ${err.detail ?? "the ERP warehouse would go below zero"}`,
      ...(facts === undefined ? {} : { facts }),
    };
  }

  // A transfer-in the ERP says has already been received. Ours, when the receiving movement it
  // names is the record this row writes: an earlier attempt landed and its answer was lost. Anyone
  // else's, and the CRM's half is a second receipt of one transfer — a disagreement, so it dies.
  if (err.code === "stock_transfer_already_received") {
    const facts = refusalFacts(err);
    if (targetRecordId !== undefined && facts?.["transferInMovementId"] === targetRecordId) {
      return { kind: "already_delivered", reason: "the ERP already received this transfer with this movement", settledBy: "conflict_status" };
    }
    return {
      kind: "dead",
      reason: `stock_transfer_already_received: ${STOCK_REFUSALS["stock_transfer_already_received"]}`,
      ...(facts === undefined ? {} : { facts }),
    };
  }

  const stockRefusal = STOCK_REFUSALS[err.code];
  if (stockRefusal !== undefined) {
    const facts = refusalFacts(err);
    return {
      kind: "dead",
      reason: `${err.code}: ${stockRefusal}${err.detail !== undefined ? ` (${err.detail})` : ""}`,
      ...(facts === undefined ? {} : { facts }),
    };
  }

  // A transfer-in names its transfer-out by id (ADR-0522), and the CRM writes the two halves as
  // two outbox rows. When the ERP answers that the named transfer-out does not exist, the CRM's
  // own transfer-out has not landed yet: ordering, exactly as a transition waiting on its create.
  if (
    err.code === "reference_not_found" &&
    typeof err.raw === "object" &&
    err.raw !== null &&
    (err.raw as Record<string, unknown>)["field"] === "transfer_out_movement_id"
  ) {
    return {
      kind: "retry_ordering",
      reason: "the transfer-out this transfer-in names has not landed at the ERP yet",
    };
  }

  if (GUARD_FATAL.has(err.code)) {
    return { kind: "dead", reason: `${err.code}: ${err.detail ?? "write guard refused"}` };
  }

  // A 409 FROM A TRANSITION IS NOT A SUCCESS, and reading it as one was a real defect
  // here until an expense-posting chain made it matter.
  //
  // The ERP answers 409 for at least two different things. One is the duplicate target
  // id below, which genuinely means the write landed. The other is
  // `invalid_transition` — `'approve' cannot fire from 'draft'`
  // (operate-runtime/src/handlers.ts) — which means the write did NOT land and never
  // touched the record. Classifying that as `already_delivered` marked the outbox row
  // delivered and dropped the transition silently, with the ERP and the CRM left
  // disagreeing about a record's state and nothing anywhere saying so.
  //
  // Treated as ordering for the same reason a 404 on a transition is: the sibling row
  // that moves the record into the right state is very likely still queued behind this
  // one. If the state is genuinely unreachable — somebody moved the record in the ERP's
  // own UI — the attempt cap ends it and the dead-letter alarm puts it in front of a
  // human, which is the correct destination for a disagreement no retry can settle.
  if (err.code === INVALID_TRANSITION) {
    if (isTransition) {
      return {
        kind: "retry_ordering",
        reason: `the ERP refused this transition from the record's current state (${
          err.detail ?? "no detail"
        }) — a sibling write may not have landed yet`,
      };
    }
    // Not reachable from a create today: only the transition handler emits this code.
    // Dead rather than retried, because a create cannot be waiting on an ordering it
    // does not participate in.
    return { kind: "dead", reason: `invalid_transition on a non-transition write: ${err.detail ?? ""}` };
  }

  if (!targetConfirmedAbsent && (err.kind === "conflict" || ALREADY_EXISTS.test(err.detail ?? ""))) {
    // The deterministic target id already exists at the ERP, so a previous
    // attempt DID land and we never saw the response. The unique constraint on
    // (tenant_id, entity, record_id) is what makes this safe to call success —
    // not the Idempotency-Key header, whose store is in-memory in the deployed
    // binary and dies on restart (report R6).
    //
    // Reached only when nothing better is available: a `create` whose failure was
    // ambiguous has been read back from the ERP first, and lands here only if that
    // read could not answer. `targetConfirmedAbsent` is the case where it answered
    // NO, and an inference from a sentence must not overturn it.
    // THE DISTINCTION THAT MAKES THE COLUMN WORTH HAVING. A real 409 is the ERP STATING that
    // the record is there; the regex is a sentence it never promised to keep. Recording which
    // of the two settled this row is what turns "the guarantee may be resting on a leak" from
    // a worry in an ADR into a number somebody can read off the queue.
    return {
      kind: "already_delivered",
      reason: `already at the ERP: ${err.code}`,
      settledBy: err.kind === "conflict" ? "conflict_status" : "duplicate_key_text",
    };
  }

  if (err.kind === "not_found") {
    if (isTransition) {
      // Very likely ordering: the create that this transition acts on has not
      // landed yet. Retrying lets the sibling row catch up. The attempt cap
      // stops it if the record genuinely does not exist.
      return { kind: "retry_ordering", reason: "target record not found (create may not have landed yet)" };
    }
    // A 404 on a create means the ROUTE is wrong — a slug we got from a stale
    // schema, or an entity this tenant is not served. Retrying cannot fix that.
    return { kind: "dead", reason: "route not found — stale slug or entity not served to this tenant" };
  }

  // The ERP's agent gate (docs/ADR-0002), when the relay could not answer it with a proposal —
  // a client with no proposal routes, or a refusal body that did not name the operation. Named
  // rather than left to the generic 403 below, whose hint ("lacks the required role") sends a
  // reader to the wrong fix: no role makes an agent's transition automatic.
  if (err.code === AGENT_REFUSAL.approvalRequired) {
    return {
      kind: "dead",
      reason: `the ERP will not let the CRM's agent do this alone and no proposal could be filed: ${err.detail ?? err.code}`,
    };
  }
  if (err.code === AGENT_REFUSAL.personOnly) {
    return {
      kind: "dead",
      reason: `only a person may do this in the ERP; no agent key can (${err.detail ?? err.code})`,
    };
  }

  if (err.kind === "forbidden") {
    // RBAC will not change on its own. A missing `controller` role on the
    // service credential (needed to post the expense journal entry) lands here,
    // and it wants a human, not a backoff curve.
    return { kind: "dead", reason: `forbidden: ${err.detail ?? "the service credential lacks the required role"}` };
  }

  if (err.kind === "validation_failed") {
    return { kind: "dead", reason: `rejected: ${err.detail ?? err.code}` };
  }

  if (err.retryable || err.kind === "unauthenticated") {
    // 401 is retryable on purpose: the service token is short-lived, so an
    // expired one is a refresh away rather than a misconfiguration.
    return { kind: "retry_transient", reason: `${err.code}: ${err.detail ?? "transient"}` };
  }

  // Unrecognised. Retry rather than dead-letter — a new ERP error code should
  // not silently drop a rep's order — and let the attempt cap end it.
  return { kind: "retry_transient", reason: `unclassified ${err.status} ${err.code}` };
}

/** Whether a kind means "stop trying" (terminal) or "come back later". */
export function isTerminal(kind: OutcomeKind): boolean {
  return kind === "delivered" || kind === "already_delivered" || kind === "dead";
}
