import type {
  AcceptBody,
  IssueConfirmBody,
  IssueDiscrepancyBody,
  CountBody,
  CountLineBody,
  ReturnBody,
  WriteOffBody,
  DisbursementBody,
  RecallBody,
  SignatureBody,
  TransferBody,
  VisitBody,
} from "./api.js";
import { SYNC_BATCH_MAX } from "./api.js";
import type { PresentationBody } from "./content.js";
import type { ExpenseBody, ExpenseReceiptBody } from "./expenses.js";
import type { PlaceLinkBody, PlacePharmacyBody, PlacePinBody } from "./places.js";
import { classifyRowOutcome, type Disposition, type RowOutcome } from "./outcome.js";

/**
 * The outbox, as a pure function of its entries.
 *
 * A rep records a visit in a lift with no signal; the row has to survive the app being
 * killed, the device rebooting, and a fortnight of no network, and then has to land
 * exactly once. Every bit of that is state, and state in a UI is where offline clients
 * go wrong — so the transitions live here, with no storage and no clock of their own, and
 * the IndexedDB adapter is reduced to "save these entries".
 *
 * The entry id IS the record id, which is the device-minted visit id. One queue slot per
 * visit, so editing an unsent visit replaces its body rather than enqueuing a second
 * write — and a replay collapses onto the same server row either way.
 */
export const OUTBOX_STATES = ["pending", "rejected", "blocked"] as const;
export type OutboxState = (typeof OUTBOX_STATES)[number];

/**
 * The kinds, in the order they must be SENT.
 *
 * Not alphabetical and not arbitrary: a signature's upload route 404s until its
 * disbursement exists, so signatures go last — and in the same pass, because a
 * disbursement accepted at the top of a drain leaves the queue and unblocks its signature
 * before the loop reaches it. A rep who signed at a clinic desk with no signal gets both
 * halves in one reconnection rather than two.
 *
 * A recall comes after a transfer for the same reason, and it is the only other pair with
 * a dependency: `POST /v1/samples/transfers/:id/recall` cannot find a transfer the server
 * has not been told about. An ACCEPTANCE has no dependency at all, because the transfer it
 * settles was sent from somebody else's device and is already on the server by the time
 * this rep can see it — which is why an acceptance carries the transfer's id without
 * waiting for it.
 */
export const OUTBOX_KINDS = [
  "visit",
  // Receipt confirmations come before anything that spends stock: a hand-over recorded
  // against a confirmation queued offline depends on it, and sending the confirmation first
  // lands both on one reconnection. A discrepancy waits for nothing and nothing waits for it.
  "issue_confirmation",
  "issue_discrepancy",
  "disbursement",
  "signature",
  "transfer",
  "acceptance",
  "recall",
  "count",
  "count_line",
  "count_commit",
  "count_cancel",
  "write_off",
  "return_to_warehouse",
  // An expense claim, its receipt photos, and the submit that hands it to a manager — in that
  // order, and the dependencies enforce it: a receipt for a claim the server has never heard of
  // is a 404, and a claim submitted before its receipt arrived reaches the approver without its
  // evidence (and a first receipt may still be added while submitted, but a replacement may not).
  "expense",
  "expense_receipt",
  "expense_submit",
  // What approved material a rep showed at a visit (docs/ADR-0014). Waits for its visit only
  // when the visit is itself still queued here; nothing waits for it.
  "presentation",
  // Places captured offline (docs/ADR-0020): a pharmacy found in the field, then pins, then
  // links. A pin on a pharmacy queued here waits for it, and so does a link to it; the server
  // decides each against the register as it is when it arrives.
  "place_pharmacy",
  "place_pin",
  "place_link",
] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

interface OutboxEntryBase {
  readonly id: string;
  readonly state: OutboxState;
  /** How many times this row has been SENT, not how many batches it rode in. */
  readonly attempts: number;
  /** Epoch ms. A pending entry is due when this is in the past. */
  readonly nextAttemptAt: number;
  readonly queuedAt: number;
  readonly lastReason?: string;
  readonly lastType?: string;
  /**
   * Entry ids that must all be ACCEPTED before this one can be sent.
   *
   * "Accepted" is read as "no longer in the queue", which is the only definition that
   * survives a restart: the queue is the whole of this device's memory, so a row that left
   * it is a row the server took.
   *
   * A LIST because a count made it one. A signature waits for its disbursement and a
   * recall for its transfer — one parent each — but a count's COMMIT must wait for the
   * count and for every line in it, or it commits a document with some of its findings
   * missing: adjustments written for the lots that arrived, and the rest never reconciled.
   * Order alone cannot express that, because a line that fails and backs off leaves the
   * kind's pass empty and the commit would sail past it.
   */
  readonly dependsOn?: readonly string[];
  /**
   * The rep this row was recorded by, from `/v1/me` at the moment it was queued.
   *
   * THE QUEUE IS PER DEVICE AND THE RECORD IS PER PERSON, and those are not the same
   * thing. Every write route attributes the record to the CALLER — the rep in the token,
   * never anything in the body — so a second rep signing in on a shared device would have
   * sent the first rep's unsent visits and sample disbursements under their own name. For
   * a drug-sample hand-over that is a false custody record with a real person's name on
   * it, and nothing downstream could ever tell.
   *
   * So a row names its author and the engine sends only rows whose author is signed in.
   * Rows belonging to anybody else are HELD — not sent, not deleted, and visible — because
   * the two safe-looking alternatives are both wrong: sending them misattributes somebody's
   * work, and dropping them destroys a record a regulator may ask for.
   *
   * Optional only because a row written before this field existed has none, and such a row
   * is held for the same reason: a device that cannot say whose a record is must not guess.
   */
  readonly createdBy?: string;
}

export interface VisitEntry extends OutboxEntryBase {
  readonly kind: "visit";
  readonly body: VisitBody;
}

export interface DisbursementEntry extends OutboxEntryBase {
  readonly kind: "disbursement";
  readonly body: DisbursementBody;
}

export interface SignatureEntry extends OutboxEntryBase {
  readonly kind: "signature";
  readonly body: SignatureBody;
  /**
   * The disbursement this signature belongs to — the id in the route's PATH.
   *
   * Its own field rather than a second use of `dependsOn`, which is what it was. The two
   * happened to be the same id and so the dependency doubled as the path parameter; that
   * is an accident, not a reason, and the accident only held because every dependent had
   * exactly one parent. A count's commit has several.
   */
  readonly disbursementOf: string;
  /** Always set, to the disbursement: the upload route 404s until that row exists. */
  readonly dependsOn: readonly string[];
}

/**
 * "It arrived, all of it" — a rep confirming stock the warehouse issued in the ERP (0082).
 *
 * The ONLY way stock enters a rep's custody from their own device. The owner's rule is that
 * a rep never creates or adjusts stock; they confirm what was issued to them, and the
 * server writes the receipt from the ISSUE's lot and quantity, not from anything here.
 *
 * `lotOf` and `quantity` are copies of the issue's, kept on the row so the device can say
 * what a queued confirmation will put in the bag — and so a hand-over recorded against it
 * offline can name it as a dependency. They are never sent: the route takes neither.
 */
export interface IssueConfirmationEntry extends OutboxEntryBase {
  readonly kind: "issue_confirmation";
  readonly body: IssueConfirmBody;
  /** The issue — the id in the route's path. It is on the server already: that is how this device heard of it. */
  readonly issueOf: string;
  readonly lotOf: string;
  readonly quantity: string;
}

/**
 * "This is not what came" — writes nothing to the ledger; a manager decides (0082).
 *
 * No dependency, like an acceptance: the issue it disputes reached this device FROM the
 * server. Queued in the same slot-per-issue sense as everything else, keyed by its own id.
 */
export interface IssueDiscrepancyEntry extends OutboxEntryBase {
  readonly kind: "issue_discrepancy";
  readonly body: IssueDiscrepancyBody;
  readonly issueOf: string;
}

export interface TransferEntry extends OutboxEntryBase {
  readonly kind: "transfer";
  readonly body: TransferBody;
}

/**
 * An acceptance of a transfer somebody else sent.
 *
 * `transferOf` is the path parameter, and it is NOT `dependsOn`: the transfer was recorded
 * on the sender's device and reached this one through `GET /v1/samples/transfers/incoming`,
 * so it already exists on the server. Making it a dependency would have been a lie this
 * queue could never satisfy — nothing in this device's outbox will ever land it.
 */
export interface AcceptanceEntry extends OutboxEntryBase {
  readonly kind: "acceptance";
  readonly body: AcceptBody;
  readonly transferOf: string;
}

/**
 * A recall of a transfer this rep sent.
 *
 * Carries the id as `transferOf` like an acceptance, and MAY also carry it as `dependsOn` —
 * when the transfer is still in this device's own queue, because it was sent offline and
 * recalled before it ever reached the server. The screen prefers discarding an unsent
 * transfer outright in that case, which is cheaper and leaves no ledger rows at all; the
 * dependency is here so that a recall queued behind an unsent transfer waits for it rather
 * than drawing a 404 that is only ever about timing.
 */
export interface RecallEntry extends OutboxEntryBase {
  readonly kind: "recall";
  readonly body: RecallBody;
  readonly transferOf: string;
}

/**
 * A count: the document, its lines, and the commit that closes it.
 *
 * Three kinds for one act, because the server is three routes — and that is the right
 * shape rather than an awkward one: the open establishes the id the lines are addressed
 * to, each line is independently refusable (a lot that has since been written off), and
 * the commit is the moment the ledger moves. What the device adds is that all three are
 * recorded at once, where the stock is, and drain in order whenever a signal returns.
 */
export interface CountEntry extends OutboxEntryBase {
  readonly kind: "count";
  readonly body: CountBody;
}

export interface CountLineEntry extends OutboxEntryBase {
  readonly kind: "count_line";
  readonly body: CountLineBody;
  /** The count this line belongs to — the id in the route's path. */
  readonly countOf: string;
  /** The count itself: a line for a count the server has never heard of is refused. */
  readonly dependsOn: readonly string[];
}

export interface CountCommitEntry extends OutboxEntryBase {
  readonly kind: "count_commit";
  /** The route takes no body: which count to commit is in the path. */
  readonly body: Record<string, never>;
  readonly countOf: string;
  /** The count AND every line in it. This is why `dependsOn` is a list. */
  readonly dependsOn: readonly string[];
}

/**
 * Abandoning a count, which is a rep's only way out of one.
 *
 * It exists because a count whose LINE was refused permanently stays open on the server,
 * and `uq_sample_count_one_open` then refuses every count that rep tries afterwards.
 * Without a cancel that works offline, a rep in that state has no action left that does:
 * the commit will not go (its line is refused), a new count will not open, and the only
 * screen that could fix it is one they may not reach for days.
 *
 * Depends on the count only when the count is still unsent here — the same rule as a
 * recall's — because a cancel of a count the server has never seen is a 404 about timing.
 */
export interface CountCancelEntry extends OutboxEntryBase {
  readonly kind: "count_cancel";
  readonly body: Record<string, never>;
  readonly countOf: string;
}

/**
 * Material leaving custody for good: destroyed, or written off because it expired.
 *
 * No dependency and no second half. It is the simplest kind in this queue and the most
 * consequential: a row that says regulated material no longer exists, carrying the only
 * record of why. The server's `reason` is required for that reason, and the form refuses an
 * empty one at the keyboard rather than queueing something the server must reject.
 */
export interface WriteOffEntry extends OutboxEntryBase {
  readonly kind: "write_off";
  readonly body: WriteOffBody;
}

/**
 * Material going back to the warehouse it came from.
 *
 * The one kind in this queue whose landing is not the end of the story: the route records
 * the movement AND enqueues a mirror to the ERP, and the mirror can die on its own. A 201
 * here means the CRM ledger is right, not that the warehouse has been told — which is why
 * the app reads the failed-writes list after a drain rather than treating acceptance as
 * completion.
 */
export interface ReturnEntry extends OutboxEntryBase {
  readonly kind: "return_to_warehouse";
  readonly body: ReturnBody;
}

/** An expense claim, keyed by its device-minted id; the server replays a resend onto the same row. */
export interface ExpenseEntry extends OutboxEntryBase {
  readonly kind: "expense";
  readonly body: ExpenseBody;
}

/**
 * A receipt photo for a claim. `claimOf` is the path parameter; `dependsOn` names the claim only
 * when the claim is itself still unsent here, because a receipt for a claim the server already
 * holds has nothing to wait for.
 */
export interface ExpenseReceiptEntry extends OutboxEntryBase {
  readonly kind: "expense_receipt";
  readonly body: ExpenseReceiptBody;
  readonly claimOf: string;
}

/**
 * Submitting a claim. Waits for the claim and for every receipt queued for it, so a manager never
 * opens a claim whose photo is still on the rep's phone.
 */
export interface ExpenseSubmitEntry extends OutboxEntryBase {
  readonly kind: "expense_submit";
  readonly body: Record<string, never>;
  readonly claimOf: string;
}

/**
 * A detailing record: the approved material shown at a visit, page by page (docs/ADR-0014).
 * `dependsOn` names the visit only when the visit is itself still unsent on this device.
 */
export interface PresentationEntry extends OutboxEntryBase {
  readonly kind: "presentation";
  readonly body: PresentationBody;
}

/**
 * A pharmacy a rep found in the field, queued with no signal (docs/ADR-0020). Nothing it needs is
 * on this device: the duplicate rules are decided by the server against the register as it is
 * when it arrives, and a refusal names the pharmacy that was already there.
 */
export interface PlacePharmacyEntry extends OutboxEntryBase {
  readonly kind: "place_pharmacy";
  readonly body: PlacePharmacyBody;
}

/**
 * A practice or pharmacy pinned (or a move proposed) with no signal. Waits for its pharmacy when
 * the pharmacy is itself still queued here.
 */
export interface PlacePinEntry extends OutboxEntryBase {
  readonly kind: "place_pin";
  readonly body: PlacePinBody;
}

/** A doctor linked to a pharmacy with no signal. Waits for the pharmacy when it is still queued here. */
export interface PlaceLinkEntry extends OutboxEntryBase {
  readonly kind: "place_link";
  readonly body: PlaceLinkBody;
  /**
   * Set when this link was queued with a pharmacy the server refused as a duplicate, and the
   * device re-pointed it at the pharmacy already in the register (docs/ADR-0022): the queued
   * pharmacy's id, and the server's sentence about it, so the screen can say what happened.
   */
  readonly redirectedFrom?: { readonly pharmacyId: string; readonly reason: string };
}

export type OutboxEntry =
  | PlacePharmacyEntry
  | PlacePinEntry
  | PlaceLinkEntry
  | PresentationEntry
  | VisitEntry
  | IssueConfirmationEntry
  | IssueDiscrepancyEntry
  | DisbursementEntry
  | SignatureEntry
  | TransferEntry
  | AcceptanceEntry
  | RecallEntry
  | CountEntry
  | CountLineEntry
  | CountCommitEntry
  | CountCancelEntry
  | WriteOffEntry
  | ReturnEntry
  | ExpenseEntry
  | ExpenseReceiptEntry
  | ExpenseSubmitEntry;

export interface BackoffPolicy {
  /** First delay, doubled per attempt. */
  readonly baseMs: number;
  readonly maxMs: number;
  /** 0 to 1; the fraction of the delay that is randomised. */
  readonly jitter: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 15_000, maxMs: 30 * 60_000, jitter: 0.2 };

/**
 * Exponential with jitter, and the jitter is not decoration: a van of reps regaining
 * signal in the same tunnel would otherwise retry in lockstep forever. `random` is
 * injected so a test can see the bare curve.
 */
export function backoffMs(attempts: number, policy: BackoffPolicy, random: () => number): number {
  const raw = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, attempts - 1));
  const spread = raw * policy.jitter;
  return Math.round(raw - spread / 2 + random() * spread);
}

/**
 * Queue one record, keyed by its own id.
 *
 * One slot per record, whatever the kind: the entry id IS the record id, the server
 * upserts by it, and editing something unsent replaces its body rather than queuing a
 * second write of the same thing.
 */
export function enqueue(
  entries: readonly OutboxEntry[],
  next: NewOutboxEntry,
  now: number,
): readonly OutboxEntry[] {
  const existing = entries.find((e) => e.id === next.id);
  const entry = {
    ...next,
    state: "pending" as const,
    // A re-queued row starts its backoff over: the body changed, so the previous refusal
    // was about something that no longer exists.
    attempts: 0,
    nextAttemptAt: now,
    queuedAt: existing?.queuedAt ?? now,
  } as OutboxEntry;
  return existing === undefined ? [...entries, entry] : entries.map((e) => (e.id === next.id ? entry : e));
}

/** The fields `enqueue` sets itself, so a caller supplies only the record. */
type OutboxEntryStatus = Pick<OutboxEntryBase, "state" | "attempts" | "nextAttemptAt" | "queuedAt">;

export type NewOutboxEntry =
  | Omit<PlacePharmacyEntry, keyof OutboxEntryStatus>
  | Omit<PlacePinEntry, keyof OutboxEntryStatus>
  | Omit<PlaceLinkEntry, keyof OutboxEntryStatus>
  | Omit<PresentationEntry, keyof OutboxEntryStatus>
  | Omit<VisitEntry, keyof OutboxEntryStatus>
  | Omit<IssueConfirmationEntry, keyof OutboxEntryStatus>
  | Omit<IssueDiscrepancyEntry, keyof OutboxEntryStatus>
  | Omit<DisbursementEntry, keyof OutboxEntryStatus>
  | Omit<SignatureEntry, keyof OutboxEntryStatus>
  | Omit<TransferEntry, keyof OutboxEntryStatus>
  | Omit<AcceptanceEntry, keyof OutboxEntryStatus>
  | Omit<RecallEntry, keyof OutboxEntryStatus>
  | Omit<CountEntry, keyof OutboxEntryStatus>
  | Omit<CountLineEntry, keyof OutboxEntryStatus>
  | Omit<CountCommitEntry, keyof OutboxEntryStatus>
  | Omit<CountCancelEntry, keyof OutboxEntryStatus>
  | Omit<WriteOffEntry, keyof OutboxEntryStatus>
  | Omit<ReturnEntry, keyof OutboxEntryStatus>
  | Omit<ExpenseEntry, keyof OutboxEntryStatus>
  | Omit<ExpenseReceiptEntry, keyof OutboxEntryStatus>
  | Omit<ExpenseSubmitEntry, keyof OutboxEntryStatus>;

/**
 * Every helper takes the rep, and takes it as a REQUIRED option rather than an optional
 * field, so that adding a kind cannot quietly produce rows nobody can attribute. The
 * compiler is the thing enforcing it: a new call site that forgets does not build.
 */
export interface Attribution {
  /** `/v1/me`'s `repProfileId` for the signed-in rep. */
  readonly createdBy: string;
}

/**
 * Queue what was shown at a visit. Waits for the visit when the visit is still in this queue —
 * the server answers 404 for a presentation at a visit it has never heard of — and for nothing
 * otherwise.
 */
export function enqueuePresentation(
  entries: readonly OutboxEntry[],
  body: PresentationBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  const visitQueued = entries.some((e) => e.kind === "visit" && e.id === body.visitId);
  return enqueue(
    entries,
    { id: body.id, kind: "presentation", body, createdBy: opts.createdBy, ...(visitQueued ? { dependsOn: [body.visitId] } : {}) },
    now,
  );
}

/** The pharmacy a place item depends on when that pharmacy is still unsent on this device. */
function pharmacyDependency(entries: readonly OutboxEntry[], pharmacyId: string | undefined): { dependsOn?: readonly string[] } {
  if (pharmacyId === undefined) return {};
  return entries.some((e) => e.kind === "place_pharmacy" && e.id === pharmacyId) ? { dependsOn: [pharmacyId] } : {};
}

/** Queue a pharmacy found in the field (docs/ADR-0020). Re-queuing the same id replaces it. */
export function enqueuePlacePharmacy(
  entries: readonly OutboxEntry[],
  body: PlacePharmacyBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  return enqueue(entries, { id: body.id, kind: "place_pharmacy", body, createdBy: opts.createdBy }, now);
}

/**
 * Queue a pin, or a proposed move, captured with no signal. One slot per PLACE: pinning the same
 * practice twice before the signal returns replaces the first capture rather than sending two
 * pins of one place, the second of which could only ever be refused as "pinned meanwhile".
 */
export function enqueuePlacePin(
  entries: readonly OutboxEntry[],
  body: PlacePinBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  const sameTarget = (e: OutboxEntry): boolean =>
    e.kind === "place_pin" && e.id !== body.id && placeTargetKey(e.body) === placeTargetKey(body);
  const withoutEarlier = entries.filter((e) => !(sameTarget(e) && e.state === "pending"));
  const pharmacyId = body.target.kind === "pharmacy" ? body.target.pharmacyId : undefined;
  return enqueue(
    withoutEarlier,
    { id: body.id, kind: "place_pin", body, createdBy: opts.createdBy, ...pharmacyDependency(withoutEarlier, pharmacyId) },
    now,
  );
}

/** One text key per place, the server's `place_key`: an account (and contact) or a pharmacy. */
export function placeTargetKey(body: PlacePinBody): string {
  return body.target.kind === "account"
    ? `account:${body.target.accountId}:${body.target.contactId ?? ""}`
    : `pharmacy:${body.target.pharmacyId}`;
}

/** Queue a doctor ↔ pharmacy link recorded with no signal. Waits for a pharmacy still queued here. */
export function enqueuePlaceLink(
  entries: readonly OutboxEntry[],
  body: PlaceLinkBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  return enqueue(
    entries,
    { id: body.id, kind: "place_link", body, createdBy: opts.createdBy, ...pharmacyDependency(entries, body.pharmacyId) },
    now,
  );
}

export function enqueueVisit(
  entries: readonly OutboxEntry[],
  body: VisitBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  return enqueue(entries, { id: body.id, kind: "visit", body, createdBy: opts.createdBy }, now);
}

export function enqueueDisbursement(
  entries: readonly OutboxEntry[],
  body: DisbursementBody,
  now: number,
  opts: Attribution & {
    /**
     * Receipt confirmations still queued on this device that put the stock being handed over
     * into the bag (`confirmationsForLot`). The server refuses a hand-over of stock it does
     * not know the rep holds, and a confirmation recorded in the same lift as the hand-over
     * is the case: without the dependency an order the server cannot see would decide it.
     */
    readonly dependsOn?: readonly string[];
  },
): readonly OutboxEntry[] {
  const deps = opts.dependsOn ?? [];
  return enqueue(
    entries,
    { id: body.id, kind: "disbursement", body, createdBy: opts.createdBy, ...(deps.length > 0 ? { dependsOn: deps } : {}) },
    now,
  );
}

/**
 * A rep confirming an issue the ERP sent them.
 *
 * One slot per ISSUE rather than per confirmation id: confirming the same issue twice on one
 * device replaces the first row instead of queueing a second receipt — which the server
 * would refuse anyway, but as a refusal hours later rather than as nothing.
 */
export function enqueueIssueConfirmation(
  entries: readonly OutboxEntry[],
  body: IssueConfirmBody,
  now: number,
  opts: Attribution & { readonly issueOf: string; readonly lotOf: string; readonly quantity: string },
): readonly OutboxEntry[] {
  const withoutEarlier = entries.filter((e) => !(e.kind === "issue_confirmation" && e.issueOf === opts.issueOf && e.id !== body.id));
  return enqueue(
    withoutEarlier,
    {
      id: body.id,
      kind: "issue_confirmation",
      body,
      issueOf: opts.issueOf,
      lotOf: opts.lotOf,
      quantity: opts.quantity,
      createdBy: opts.createdBy,
    },
    now,
  );
}

/** A rep reporting that an issue did not arrive as the ERP says it was sent. */
export function enqueueIssueDiscrepancy(
  entries: readonly OutboxEntry[],
  body: IssueDiscrepancyBody,
  now: number,
  opts: Attribution & { readonly issueOf: string },
): readonly OutboxEntry[] {
  // A report replaces a confirmation of the same issue still waiting on this device: the rep
  // changed their mind before it left, and sending both would be the second refused.
  const withoutConfirmation = entries.filter(
    (e) => !((e.kind === "issue_confirmation" || e.kind === "issue_discrepancy") && e.issueOf === opts.issueOf),
  );
  return enqueue(
    withoutConfirmation,
    { id: body.id, kind: "issue_discrepancy", body, issueOf: opts.issueOf, createdBy: opts.createdBy },
    now,
  );
}

/**
 * A signature, which cannot be sent until its disbursement has been.
 *
 * `dependsOn` is the disbursement's id rather than a flag, because the ORDER is the
 * contract: `POST /v1/samples/disbursements/:id/signature` answers 404 while that row does
 * not exist, and a 404 is permanent — a signature sent too early would be refused forever
 * for a reason that was only ever about timing.
 */
export function enqueueSignature(
  entries: readonly OutboxEntry[],
  body: SignatureBody,
  now: number,
  opts: Attribution & { readonly disbursementId: string },
): readonly OutboxEntry[] {
  return enqueue(
    entries,
    {
      id: body.id,
      kind: "signature",
      body,
      disbursementOf: opts.disbursementId,
      dependsOn: [opts.disbursementId],
      createdBy: opts.createdBy,
    },
    now,
  );
}

/** Material leaving this rep. Nothing depends on it until a recall does. */
export function enqueueTransfer(
  entries: readonly OutboxEntry[],
  body: TransferBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  return enqueue(entries, { id: body.id, kind: "transfer", body, createdBy: opts.createdBy }, now);
}

/**
 * Accepting material somebody else sent.
 *
 * No `dependsOn`: the transfer is already on the server — it is how this device heard of
 * it — so waiting would be waiting for a row that will never be in this queue.
 */
export function enqueueAcceptance(
  entries: readonly OutboxEntry[],
  body: AcceptBody,
  now: number,
  opts: Attribution & { readonly transferOf: string },
): readonly OutboxEntry[] {
  return enqueue(
    entries,
    { id: body.id, kind: "acceptance", body, transferOf: opts.transferOf, createdBy: opts.createdBy },
    now,
  );
}

/**
 * Taking back material nobody accepted.
 *
 * `dependsOn` is set only when the transfer is still unsent on this device, which is the
 * one case where the recall would otherwise race its own prerequisite and draw a permanent
 * 404 for a reason that was only ever about order.
 */
export function enqueueRecall(
  entries: readonly OutboxEntry[],
  body: RecallBody,
  now: number,
  opts: Attribution & { readonly transferOf: string; readonly transferUnsent?: boolean },
): readonly OutboxEntry[] {
  return enqueue(
    entries,
    {
      id: body.id,
      kind: "recall",
      body,
      transferOf: opts.transferOf,
      createdBy: opts.createdBy,
      ...(opts.transferUnsent === true ? { dependsOn: [opts.transferOf] } : {}),
    },
    now,
  );
}

/**
 * The key a count line is stored under: one slot per (count, lot).
 *
 * Deliberately not a fresh uuid. The server's line has no id of its own — its identity is
 * `(count_id, lot_id)`, a UNIQUE constraint and an upsert — so a rep who recounts a lot
 * must REPLACE the figure rather than queue a second line for the same shelf. Keying the
 * queue the way the server keys the row is what makes that automatic.
 */
export function countLineKey(countId: string, lotId: string): string {
  return `${countId}:${lotId}`;
}

/** The count document itself. Its lines and its commit both wait for this. */
export function enqueueCount(
  entries: readonly OutboxEntry[],
  body: CountBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  return enqueue(entries, { id: body.id, kind: "count", body, createdBy: opts.createdBy }, now);
}

export function enqueueCountLine(
  entries: readonly OutboxEntry[],
  body: CountLineBody,
  now: number,
  opts: Attribution & { readonly countOf: string },
): readonly OutboxEntry[] {
  return enqueue(
    entries,
    {
      id: countLineKey(opts.countOf, body.lotId),
      kind: "count_line",
      body,
      countOf: opts.countOf,
      dependsOn: [opts.countOf],
      createdBy: opts.createdBy,
    },
    now,
  );
}

/**
 * The commit, which waits for the count and for every line.
 *
 * `lineIds` is taken from the caller rather than derived from the queue, because the queue
 * at commit time is the only moment the document is complete: the rep has finished
 * counting, and nothing else will be added. Deriving it later — from whatever happens to
 * be queued when the commit becomes due — would let a line refused in the meantime
 * silently drop out of the wait.
 */
export function enqueueCountCommit(
  entries: readonly OutboxEntry[],
  now: number,
  opts: Attribution & { readonly id: string; readonly countOf: string; readonly lineIds: readonly string[] },
): readonly OutboxEntry[] {
  return enqueue(
    entries,
    {
      id: opts.id,
      kind: "count_commit",
      body: {},
      countOf: opts.countOf,
      dependsOn: [opts.countOf, ...opts.lineIds],
      createdBy: opts.createdBy,
    },
    now,
  );
}

/** Material back to the warehouse it came from. */
export function enqueueReturn(
  entries: readonly OutboxEntry[],
  body: ReturnBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  return enqueue(entries, { id: body.id, kind: "return_to_warehouse", body, createdBy: opts.createdBy }, now);
}

/** Material out of custody. Keyed by its own id, like every other movement. */
export function enqueueWriteOff(
  entries: readonly OutboxEntry[],
  body: WriteOffBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  return enqueue(entries, { id: body.id, kind: "write_off", body, createdBy: opts.createdBy }, now);
}

/** An expense claim, written offline or on. Editing an unsent claim replaces its body. */
export function enqueueExpense(
  entries: readonly OutboxEntry[],
  body: ExpenseBody,
  now: number,
  opts: Attribution,
): readonly OutboxEntry[] {
  return enqueue(entries, { id: body.id, kind: "expense", body, createdBy: opts.createdBy }, now);
}

/**
 * A receipt photo for a claim.
 *
 * At most ONE unsent receipt per claim: retaking the photo before it was sent replaces the queued
 * one rather than queueing two, because the server would otherwise record the first as the
 * receipt and refuse the second as a replacement of a submitted claim's evidence.
 */
export function enqueueExpenseReceipt(
  entries: readonly OutboxEntry[],
  body: ExpenseReceiptBody,
  now: number,
  opts: Attribution & { readonly claimOf: string },
): readonly OutboxEntry[] {
  const claimUnsent = entries.some((e) => e.id === opts.claimOf && e.kind === "expense");
  const withoutEarlier = entries.filter(
    (e) => !(e.kind === "expense_receipt" && e.claimOf === opts.claimOf && e.state === "pending"),
  );
  const next = enqueue(
    withoutEarlier,
    {
      id: body.id,
      kind: "expense_receipt",
      body,
      claimOf: opts.claimOf,
      createdBy: opts.createdBy,
      ...(claimUnsent ? { dependsOn: [opts.claimOf] } : {}),
    },
    now,
  );
  // A submit already queued must now wait for this receipt too.
  return next.map((e) =>
    e.kind === "expense_submit" && e.claimOf === opts.claimOf
      ? { ...e, dependsOn: submitDependencies(next, opts.claimOf) }
      : e,
  );
}

/** The queue key of a claim's submit: one per claim, like a count line's one per (count, lot). */
export function expenseSubmitKey(claimId: string): string {
  return `${claimId}:submit`;
}

function submitDependencies(entries: readonly OutboxEntry[], claimId: string): readonly string[] {
  return entries
    .filter(
      (e) =>
        (e.id === claimId && e.kind === "expense") ||
        (e.kind === "expense_receipt" && e.claimOf === claimId && e.state === "pending"),
    )
    .map((e) => e.id);
}

/** Submit a claim once it, and every receipt queued for it, has landed. */
export function enqueueExpenseSubmit(
  entries: readonly OutboxEntry[],
  now: number,
  opts: Attribution & { readonly claimOf: string },
): readonly OutboxEntry[] {
  const deps = submitDependencies(entries, opts.claimOf);
  return enqueue(
    entries,
    {
      id: expenseSubmitKey(opts.claimOf),
      kind: "expense_submit",
      body: {},
      claimOf: opts.claimOf,
      createdBy: opts.createdBy,
      ...(deps.length > 0 ? { dependsOn: deps } : {}),
    },
    now,
  );
}

/** Everything this device still holds for one claim: the claim, its receipts, its submit. */
export function partsOfExpense(entries: readonly OutboxEntry[], claimId: string): readonly OutboxEntry[] {
  return entries.filter(
    (e) => (e.id === claimId && e.kind === "expense") || ((e.kind === "expense_receipt" || e.kind === "expense_submit") && e.claimOf === claimId),
  );
}

/** Drop a claim that never left this device, with its receipts and its submit. */
export function discardExpense(entries: readonly OutboxEntry[], claimId: string): readonly OutboxEntry[] {
  const parts = new Set(partsOfExpense(entries, claimId).map((e) => e.id));
  return entries.filter((e) => !parts.has(e.id));
}

/**
 * Everything this device still holds for one count: the document, its lines, its commit.
 *
 * Used by both ways out of a count, which are deliberately different things. A count that
 * never left this device is DISCARDED — the server has never heard of it, so there is
 * nothing to cancel and no ledger rows either way. A count the server already holds open
 * is CANCELLED, which is a real request, and whatever is still queued for it is moot the
 * moment that request is made.
 */
export function partsOfCount(entries: readonly OutboxEntry[], countId: string): readonly OutboxEntry[] {
  return entries.filter((e) => e.id === countId || ("countOf" in e && e.countOf === countId));
}

/** Drop a count that never left this device, with its lines and its commit. */
export function discardCount(entries: readonly OutboxEntry[], countId: string): readonly OutboxEntry[] {
  const parts = new Set(partsOfCount(entries, countId).map((e) => e.id));
  return entries.filter((e) => !parts.has(e.id));
}

/**
 * Abandon a count the SERVER holds open, dropping anything still queued for it.
 *
 * No dependency: a cancel only makes sense for a count that has already landed, which is
 * what distinguishes it from the discard above.
 */
export function enqueueCountCancel(
  entries: readonly OutboxEntry[],
  now: number,
  opts: Attribution & { readonly id: string; readonly countOf: string },
): readonly OutboxEntry[] {
  return enqueue(
    discardCount(entries, opts.countOf),
    { id: opts.id, kind: "count_cancel", body: {}, countOf: opts.countOf, createdBy: opts.createdBy },
    now,
  );
}

/**
 * The next batch to send: pending, due, oldest first, capped.
 *
 * The cap is the server's (`z.array(VisitBody).max(200)`), and respecting it here is what
 * stops a long-offline queue from deadlocking — a 201-row body is refused whole, so a
 * client that sent everything it had would never drain.
 *
 * `blocked` and `rejected` entries are never due. Blocked means the tenant is gone;
 * rejected means a human has to look.
 */
export function dueEntries(
  entries: readonly OutboxEntry[],
  now: number,
  limit: number = SYNC_BATCH_MAX,
  kind?: OutboxKind,
): readonly OutboxEntry[] {
  // "In the queue" is the whole test for an unsatisfied dependency. A row that has left
  // it was accepted — the queue is this device's entire memory of what is unsent, so
  // absence is acceptance, and that reading survives a restart where a flag would not.
  const present = new Set(entries.map((e) => e.id));
  return entries
    .filter(
      (e) =>
        e.state === "pending" &&
        e.nextAttemptAt <= now &&
        (kind === undefined || e.kind === kind) &&
        // EVERY dependency, not the first: a count's commit waits for the count and for
        // each of its lines, and a commit that went early would write adjustments for the
        // lots that happened to arrive and leave the rest unreconciled.
        (e.dependsOn ?? []).every((id) => !present.has(id)),
    )
    .slice()
    .sort((a, b) => a.queuedAt - b.queuedAt || (a.id < b.id ? -1 : 1))
    .slice(0, Math.max(0, Math.min(limit, SYNC_BATCH_MAX)));
}

/**
 * Split the queue by who recorded it: what the signed-in rep may send, and what is held.
 *
 * This is the other half of "may this row be sent", and it is not a filter in the engine
 * by accident — it is here, pure and testable, because the failure it prevents is silent.
 * Every write route attributes a record to the caller in the token, so sending another
 * rep's queued row files their visit, or their drug-sample hand-over, under the name of
 * whoever happens to be signed in. Nothing downstream can detect it afterwards: the row
 * is perfectly well-formed and names a real person who did not do it.
 *
 * Held rows are left exactly as they are — pending, with their attempt counts and their
 * backoff intact — so that the rep they belong to can sign back in and send them. Nothing
 * is deleted, because a record of a controlled hand-over is not this app's to throw away,
 * and nothing is rejected, because there is nothing wrong with the row.
 */
export function splitByAuthor(
  entries: readonly OutboxEntry[],
  repProfileId: string,
): { readonly mine: readonly OutboxEntry[]; readonly held: readonly OutboxEntry[] } {
  const mine: OutboxEntry[] = [];
  const held: OutboxEntry[] = [];
  for (const entry of entries) {
    // An unattributed row (written before `createdBy` existed) is held rather than
    // claimed. A device that cannot say whose a record is must not guess, and guessing
    // "the person in front of it" is exactly the mistake this function exists to stop.
    (entry.createdBy === repProfileId ? mine : held).push(entry);
  }
  return { mine, held };
}

/** How many rows are held for somebody else, for a screen that has to say so. */
export function heldForOthers(entries: readonly OutboxEntry[], repProfileId: string): number {
  return splitByAuthor(entries, repProfileId).held.filter((e) => e.state === "pending").length;
}

/**
 * A row whose prerequisite will never land cannot land either, so it is refused now.
 *
 * The alternative is the immortal-row failure in another costume: a signature waiting on a
 * disbursement the server refused would sit pending forever, never sent (its dependency
 * is still in the queue), never reported, and counted as "waiting to send" on a screen
 * that says a rep's day has not gone in yet. One refusal propagates, naming the row it
 * came from, because "your signature could not be filed because the disbursement was
 * refused" is the sentence a person can act on.
 */
export function rejectOrphanedDependents(
  entries: readonly OutboxEntry[],
): { readonly entries: readonly OutboxEntry[]; readonly refused: readonly { readonly id: string; readonly reason: string }[] } {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const refused: { id: string; reason: string }[] = [];
  const next = entries.map((entry) => {
    if (entry.state !== "pending") return entry;
    // The FIRST dependency that is in the queue and no longer pending. One is enough to
    // condemn this row, and naming one gives the rep a sentence; listing all of them would
    // give them a paragraph about a document they cannot repair either way.
    const parent = (entry.dependsOn ?? [])
      .map((id) => byId.get(id))
      .find((p) => p !== undefined && p.state !== "pending");
    if (parent === undefined) return entry;
    const reason = `the ${parent.kind} it belongs to was ${parent.state === "blocked" ? "blocked" : "refused"}: ${parent.lastReason ?? "no reason given"}`;
    refused.push({ id: entry.id, reason });
    return { ...entry, state: parent.state, lastReason: reason };
  });
  return { entries: next, refused };
}

/**
 * Re-points links queued with a pharmacy the server refused as a duplicate (docs/ADR-0022).
 *
 * `duplicates` maps a refused `place_pharmacy` entry's id to the pharmacy the server says it
 * duplicates — sent only when that match is unambiguous and the rep may link the existing one. A
 * pending `place_link` that waited on the refused pharmacy and names it is re-pointed at the
 * existing pharmacy and stops waiting, so the cascade that would refuse it with its pharmacy finds
 * nothing to refuse and the link goes in the same reconnection. Nothing else is moved: a pin of the
 * refused pharmacy is a fact about the pharmacy the rep thought was new, and goes with it.
 */
export function redirectDuplicatePharmacyLinks(
  entries: readonly OutboxEntry[],
  duplicates: ReadonlyMap<string, string>,
): { readonly entries: readonly OutboxEntry[]; readonly redirected: readonly string[] } {
  if (duplicates.size === 0) return { entries, redirected: [] };
  const byId = new Map(entries.map((e) => [e.id, e]));
  const redirected: string[] = [];
  const next = entries.map((entry) => {
    if (entry.kind !== "place_link" || entry.state !== "pending") return entry;
    const from = entry.body.pharmacyId;
    const to = duplicates.get(from);
    if (to === undefined || to === from || !(entry.dependsOn ?? []).includes(from)) return entry;
    const refused = byId.get(from);
    if (refused === undefined || refused.kind !== "place_pharmacy" || refused.state !== "rejected") return entry;
    redirected.push(entry.id);
    const rest = (entry.dependsOn ?? []).filter((id) => id !== from);
    const { dependsOn: _d, ...withoutDeps } = entry;
    // The body carries the move to the server (ADR-0026), which records it with the link and tells
    // the rep once it lands: the name the rep gave the refused pharmacy and the server's sentence.
    const reason = (refused.lastReason ?? "").trim();
    return {
      ...withoutDeps,
      ...(rest.length > 0 ? { dependsOn: rest } : {}),
      body: {
        ...entry.body,
        pharmacyId: to,
        redirectedFrom: {
          pharmacyId: from,
          pharmacyName: refused.body.name.trim().slice(0, 200),
          reason: (reason === "" ? "refused as already in the register" : reason).slice(0, 1000),
        },
      },
      redirectedFrom: { pharmacyId: from, reason: refused.lastReason ?? "" },
    } satisfies PlaceLinkEntry;
  });
  return { entries: next, redirected };
}

/**
 * How long a row held by the company's billing waits before it is offered again (0120). Flat, not
 * backed off: the answer cannot change until somebody pays, and when they do the app revives the
 * queue at once from the billing status rather than waiting this out.
 */
export const BILLING_HOLD_MS = 5 * 60 * 1000;

/** Every pending row waits at least until `until`; nothing else about it changes. */
function holdPending(entries: readonly OutboxEntry[], until: number, reason: string): readonly OutboxEntry[] {
  return entries.map((e) =>
    e.state === "pending" && e.nextAttemptAt < until ? { ...e, nextAttemptAt: until, lastReason: reason } : e,
  );
}

export interface ApplyResult {
  readonly entries: readonly OutboxEntry[];
  readonly accepted: readonly string[];
  readonly rejected: readonly { readonly id: string; readonly reason: string }[];
  readonly retrying: readonly string[];
  /** Set when the tenant is gone: every pending row is blocked and sending must stop. */
  readonly stopped: { readonly reason: string } | null;
  readonly reauthenticate: boolean;
  /**
   * Set when the company's subscription refused the write (0120): nothing was rejected, nothing
   * counted an attempt, and every pending row now waits — the queue is held, not condemned.
   */
  readonly held: { readonly reason: string } | null;
}

/**
 * Fold one batch's per-row verdicts back into the queue.
 *
 * A row the response does not mention stays exactly as it was — pending, same attempt
 * count. The server answers every row it was sent, so a missing id means the response was
 * truncated or the client sent something it did not record, and in both cases keeping the
 * row is the safe half of the choice.
 */
export function applySyncResults(
  entries: readonly OutboxEntry[],
  sent: readonly OutboxEntry[],
  results: readonly { readonly id: string; readonly ok: boolean; readonly type?: string | undefined; readonly error?: string | undefined }[],
  now: number,
  policy: BackoffPolicy = DEFAULT_BACKOFF,
  random: () => number = Math.random,
): ApplyResult {
  const byId = new Map(results.map((r) => [r.id, r]));
  const sentIds = new Set(sent.map((e) => e.id));

  const accepted: string[] = [];
  const rejected: { id: string; reason: string }[] = [];
  const retrying: string[] = [];
  let stopped: { reason: string } | null = null;
  let reauthenticate = false;
  let held: { reason: string } | null = null;

  const next: OutboxEntry[] = [];
  for (const entry of entries) {
    const result = byId.get(entry.id);
    if (result === undefined || !sentIds.has(entry.id)) {
      next.push(entry);
      continue;
    }
    const outcome: RowOutcome = classifyRowOutcome(result);
    const attempts = entry.attempts + 1;
    switch (outcome.disposition satisfies Disposition) {
      case "accepted":
        accepted.push(entry.id);
        continue; // leaves the queue
      case "permanent":
        rejected.push({ id: entry.id, reason: outcome.reason });
        next.push({ ...entry, state: "rejected", attempts, lastReason: outcome.reason, ...(result.type !== undefined ? { lastType: result.type } : {}) });
        continue;
      case "retry":
        retrying.push(entry.id);
        next.push({
          ...entry,
          attempts,
          nextAttemptAt: now + backoffMs(attempts, policy, random),
          lastReason: outcome.reason,
          ...(result.type !== undefined ? { lastType: result.type } : {}),
        });
        continue;
      case "reauthenticate":
        // The row is innocent: a 401 is about the session, so it keeps its attempt count
        // and becomes due immediately — once there is a token again.
        reauthenticate = true;
        next.push({ ...entry, nextAttemptAt: now, lastReason: outcome.reason });
        continue;
      case "stop":
        stopped = { reason: outcome.reason };
        next.push({ ...entry, state: "blocked", attempts, lastReason: outcome.reason });
        continue;
      case "hold":
        // Like a 401, the row is innocent and keeps its attempt count.
        held = { reason: outcome.reason };
        next.push({ ...entry, nextAttemptAt: now + BILLING_HOLD_MS, lastReason: outcome.reason, ...(result.type !== undefined ? { lastType: result.type } : {}) });
        continue;
    }
  }

  // One refusal naming the tenant condemns the whole queue, not just the row that drew
  // it: every other pending row is going to the same dead tenant, and spinning on them
  // is exactly what `tenant_deleted` exists to prevent.
  const entriesOut =
    stopped === null
      ? next
      : next.map((e) =>
          e.state === "pending" ? { ...e, state: "blocked" as const, lastReason: stopped?.reason ?? "tenant deleted" } : e,
        );
  // A held company holds the whole queue: every other row is going to the same refusal.
  const heldReason = (held as { reason: string } | null)?.reason;
  const finalEntries = stopped === null && heldReason !== undefined ? holdPending(entriesOut, now + BILLING_HOLD_MS, heldReason) : entriesOut;

  return { entries: finalEntries, accepted, rejected, retrying, stopped, reauthenticate, held: stopped === null ? held : null };
}

/** A whole-batch failure: nobody is accepted, nobody is rejected, everyone waits. */
export function applyBatchFailure(
  entries: readonly OutboxEntry[],
  sent: readonly OutboxEntry[],
  outcome: RowOutcome,
  now: number,
  policy: BackoffPolicy = DEFAULT_BACKOFF,
  random: () => number = Math.random,
): ApplyResult {
  const sentIds = new Set(sent.map((e) => e.id));
  const retrying: string[] = [];
  const rejected: { id: string; reason: string }[] = [];

  const next = entries.map((entry) => {
    if (!sentIds.has(entry.id) || entry.state !== "pending") return entry;
    const attempts = entry.attempts + 1;
    if (outcome.disposition === "stop") {
      return { ...entry, state: "blocked" as const, attempts, lastReason: outcome.reason };
    }
    if (outcome.disposition === "permanent") {
      // The BATCH was refused, not this row's content — but re-sending the identical
      // envelope cannot work either, so it waits for a person rather than looping.
      rejected.push({ id: entry.id, reason: outcome.reason });
      return { ...entry, state: "rejected" as const, attempts, lastReason: outcome.reason };
    }
    if (outcome.disposition === "reauthenticate") {
      return { ...entry, lastReason: outcome.reason };
    }
    if (outcome.disposition === "hold") {
      return { ...entry, nextAttemptAt: now + BILLING_HOLD_MS, lastReason: outcome.reason };
    }
    retrying.push(entry.id);
    return { ...entry, attempts, nextAttemptAt: now + backoffMs(attempts, policy, random), lastReason: outcome.reason };
  });

  return {
    entries:
      outcome.disposition === "stop"
        ? next.map((e) => (e.state === "pending" ? { ...e, state: "blocked" as const, lastReason: outcome.reason } : e))
        : outcome.disposition === "hold"
          ? holdPending(next, now + BILLING_HOLD_MS, outcome.reason)
          : next,
    accepted: [],
    rejected,
    retrying,
    stopped: outcome.disposition === "stop" ? { reason: outcome.reason } : null,
    reauthenticate: outcome.disposition === "reauthenticate",
    held: outcome.disposition === "hold" ? { reason: outcome.reason } : null,
  };
}

/**
 * Make every pending row due now, because the reason it was waiting has changed.
 *
 * FOUND BY THE LIVE RUN, and it was a real defect rather than a test artefact. A failed
 * attempt pushes a row 15 seconds out, doubling to half an hour. The rep then regains
 * signal, sees "online", presses Sync now — and NOTHING HAPPENS, silently, for up to
 * thirty minutes, because `dueEntries` correctly answers that nothing is due. A button
 * that does nothing is worse than no button.
 *
 * The backoff answers "the server or the network is unwell, stop hammering it". Both
 * events that call this are new information that the condition has gone: the browser
 * fired `online`, or a person explicitly asked. So the wait is void, and only for rows
 * that are actually waiting on it — `rejected` and `blocked` rows are not backing off,
 * they are refused, and reviving them would be the loop this file exists to prevent.
 *
 * Attempt counts are kept: they are the row's history, not its timer, and clearing them
 * would hide a row that has failed forty times behind a fresh-looking queue.
 */
export function reviveDue(entries: readonly OutboxEntry[], now: number): readonly OutboxEntry[] {
  return entries.map((entry) =>
    entry.state === "pending" && entry.nextAttemptAt > now ? { ...entry, nextAttemptAt: now } : entry,
  );
}

/**
 * An entry whose key is not its own visit id can never be reconciled, so it is refused
 * rather than sent.
 *
 * `enqueueVisit` makes the two the same by construction — the entry id IS the record id —
 * so nothing in this app can produce the mismatch. A store written by an older build, a
 * hand-edited database, or a future entry kind that forgets the rule can: and the failure
 * is the worst-shaped one available. The server echoes the id it was SENT (the body's),
 * `applySyncResults` matches on the entry's key, the two never meet, and the row stays
 * pending forever — sent on every drain, never accepted, never rejected, never reported.
 * An immortal row that costs a request a minute and shows up nowhere.
 *
 * Found by a fixture that made exactly that mistake while testing something else.
 */
export function rejectUnreconcilable(
  entries: readonly OutboxEntry[],
): { readonly entries: readonly OutboxEntry[]; readonly refused: readonly string[] } {
  const refused: string[] = [];
  const next = entries.map((entry) => {
    // Only a body that CARRIES an id can disagree with its key. A count line has none —
    // its identity on the server is (count, lot), which is exactly how this queue keys it —
    // and a commit has no body at all; both are reconciled by the entry's own id, because
    // their routes answer about the one row they were sent.
    const bodyId = "id" in entry.body ? entry.body.id : undefined;
    if (entry.state !== "pending" || bodyId === undefined || bodyId === entry.id) return entry;
    refused.push(entry.id);
    return {
      ...entry,
      state: "rejected" as const,
      lastReason: `this device stored a queue entry keyed ${entry.id} holding a ${entry.kind} with id ${String(bodyId)}; the two must match or the server's answer can never be matched to it`,
    };
  });
  return { entries: next, refused };
}

export interface OutboxSummary {
  readonly pending: number;
  readonly rejected: number;
  readonly blocked: number;
  readonly dueNow: number;
  readonly oldestQueuedAt: number | null;
}

/** What the screen says when a rep asks "has my day gone in yet?". */
export function summariseOutbox(entries: readonly OutboxEntry[], now: number): OutboxSummary {
  const pending = entries.filter((e) => e.state === "pending");
  const oldest = entries.reduce<number | null>((min, e) => (min === null || e.queuedAt < min ? e.queuedAt : min), null);
  return {
    pending: pending.length,
    rejected: entries.filter((e) => e.state === "rejected").length,
    blocked: entries.filter((e) => e.state === "blocked").length,
    dueNow: pending.filter((e) => e.nextAttemptAt <= now).length,
    oldestQueuedAt: oldest,
  };
}

/**
 * Bring a row stored by an older build into the current shape.
 *
 * `dependsOn` used to be a single id, and a signature used it as the route's path
 * parameter as well. A queue written before that changed would otherwise break in two
 * silent ways: `dependsOn.every` is not a function on a string, so every row would look
 * undue forever, and a signature's `disbursementOf` would be undefined, so its upload
 * would go to `/v1/samples/disbursements/undefined/signature`.
 *
 * Applied where the store is read, once, rather than defended against at every use. It is
 * deliberately a named function with a date attached to its reason: when there are no
 * devices left holding a pre-`0056` queue it can be deleted outright, and the way to tell
 * is that this function stops finding anything.
 */
export function normalizeStoredEntry(entry: OutboxEntry): OutboxEntry {
  const raw = entry as OutboxEntry & { dependsOn?: unknown; disbursementOf?: unknown };
  const deps =
    typeof raw.dependsOn === "string"
      ? [raw.dependsOn]
      : Array.isArray(raw.dependsOn)
        ? (raw.dependsOn as readonly string[])
        : undefined;

  if (entry.kind === "signature") {
    const path = typeof raw.disbursementOf === "string" ? raw.disbursementOf : deps?.[0];
    if (path === undefined) return entry;
    return { ...entry, disbursementOf: path, dependsOn: deps ?? [path] };
  }
  if (deps === undefined) {
    // No dependency at all, which is most rows. `dependsOn` is left ABSENT rather than set
    // to an empty array: these are stored as JSON and a key that is not there is cheaper
    // to read back than one holding nothing.
    return entry;
  }
  return { ...entry, dependsOn: deps };
}

/** Every row, normalized. What a store's read hands to the engine. */
export function normalizeStoredOutbox(entries: readonly OutboxEntry[]): readonly OutboxEntry[] {
  return entries.map(normalizeStoredEntry);
}
