/**
 * Typed forms of the refusals in 0017/0018/0025.
 *
 * The rules live in the database so that the interactive path and the offline-sync
 * path cannot enforce different ones. These classes exist so a caller can tell an
 * expired lot from an empty bag without matching on message text, and so the API
 * can map each to the right status code.
 */

export class SampleLotNotFoundError extends Error {
  constructor(id: string) {
    super(`no sample lot ${id}`);
    this.name = "SampleLotNotFoundError";
  }
}

/** Not enough on hand. The balance is authoritative; the ledger refused. */
export class InsufficientHoldingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InsufficientHoldingError";
  }
}

/** The lot was out of date on the day of the hand-over. */
export class LotExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LotExpiredError";
  }
}

/** The lot is quarantined or withdrawn — the recall path. */
export class LotNotReleasedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LotNotReleasedError";
  }
}

/** The rep did not cover that account on the day. Same rule as a visit. */
export class OutsideTerritoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutsideTerritoryError";
  }
}

/** A transfer acceptance that does not match the transfer, or is already accepted. */
export class TransferMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransferMismatchError";
  }
}

/**
 * The transfer already has its one terminal event: it was accepted, or recalled.
 *
 * A subclass of TransferMismatchError so `instanceof` still groups the transfer
 * refusals, but with its OWN `name`: the API maps by name, and these two want different
 * answers — "too late" is a 409 and "not yours" is a 403. It carried the parent's name
 * when it was written, which was the safe choice before the mapping existed; now that
 * `problems.ts` has a case for each, the name is the useful thing.
 */
export class TransferAlreadySettledError extends TransferMismatchError {
  override readonly name = "TransferAlreadySettledError";
}

/**
 * Someone other than the sender tried to take the material back.
 *
 * Only the sender can: it is their `quantity_in_transit` the recall draws down. A
 * receiver who does not want it is refusing, which is a different act and is not built.
 */
export class TransferNotSenderError extends TransferMismatchError {
  override readonly name = "TransferNotSenderError";
}

/** A disbursement with no recipient name or signature, or a write-off with no reason. */
export class IncompleteRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteRecordError";
  }
}

/** An attempt to edit the ledger or write a balance directly. */
export class LedgerImmutableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerImmutableError";
  }
}

/**
 * A receipt or a return naming a warehouse the CRM's list does not have.
 *
 * The caller's mistake, and answerable: the list is at `GET /v1/samples/warehouses`. Before
 * 0058 there was no list, so any id of the right SHAPE was accepted and the ERP refused the
 * mirrored movement hours later from inside the relay queue — or accepted it against a real
 * warehouse belonging to another site, which is worse because nothing refuses it at all.
 */
export class UnknownWarehouseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnknownWarehouseError";
  }
}

/** A known depot that is not open. Well-formed request, refused by the warehouse's state. */
export class WarehouseInactiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WarehouseInactiveError";
  }
}

/**
 * The warehouse list has never synced for this tenant, so nothing can be validated against it.
 *
 * An INTEGRATION state rather than the caller's error, and kept separate for that reason:
 * answering 422 here would tell a rep their warehouse id is wrong when the truth is that
 * the CRM has not fetched the list yet, and they would go looking for a typo that is not
 * there. Fails closed deliberately — the alternative, accepting any id while the list is
 * empty, is validation that stops validating exactly when the integration is unhealthy.
 */
export class WarehouseListUnsyncedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WarehouseListUnsyncedError";
  }
}

/**
 * A change to the disposal SOP parameters that the database refuses (0059).
 *
 * Its own class rather than `SampleCountError`'s generality, because the two refusals it
 * carries want the same HTTP answer for a reason worth stating: both are well-formed
 * requests that the policy's current state refuses — a change to the value already in
 * force, and a direct UPDATE of a row that is a projection of the change log. Neither is
 * the caller mistyping something.
 */
export class DisposalPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DisposalPolicyError";
  }
}

/**
 * A decision on a count's difference that the rules refuse (0180, docs/ADR-0018).
 *
 * `code` names which rule, so the API can tell "you counted this, someone else decides"
 * (four_eyes, 403) from "it has already been decided" (decided, 409) without reading prose.
 */
export type CountAdjustmentCode = "not_found" | "decided" | "four_eyes" | "not_approver" | "reason" | "decision" | "frozen";

export class CountAdjustmentError extends Error {
  readonly code: CountAdjustmentCode;
  constructor(code: CountAdjustmentCode, message: string) {
    super(message);
    this.name = "CountAdjustmentError";
    this.code = code;
  }
}

/**
 * A hand-over refused because the prescriber holds no valid licence that day, or a licence
 * write the register refuses (0181, docs/ADR-0018). `code` is the named reason.
 */
export type HcpLicenceCode =
  | "prescriber_unnamed"
  | "absent"
  | "expired"
  | "not_yet_valid"
  | "revoked"
  | "identity"
  | "contact"
  | "revoke_instead"
  | "history"
  | "reason";

export class HcpLicenceError extends Error {
  readonly code: HcpLicenceCode;
  constructor(code: HcpLicenceCode, message: string) {
    super(message);
    this.name = "HcpLicenceError";
    this.code = code;
  }
}

/** True for the refusals that are about the prescriber's standing on a hand-over, not about editing the register. */
export function isLicenceStandingRefusal(code: HcpLicenceCode): boolean {
  return code === "prescriber_unnamed" || code === "absent" || code === "expired" || code === "not_yet_valid" || code === "revoked";
}

const LICENCE_CODES: Readonly<Record<string, HcpLicenceCode>> = {
  "hcp-licence-prescriber-unnamed": "prescriber_unnamed",
  "hcp-licence-absent": "absent",
  "hcp-licence-expired": "expired",
  "hcp-licence-not-yet-valid": "not_yet_valid",
  "hcp-licence-revoked": "revoked",
  "hcp-licence-identity": "identity",
  "hcp-licence-contact": "contact",
  "hcp-licence-revoke-instead": "revoke_instead",
  "hcp-licence-history": "history",
};

const ADJUSTMENT_CODES: Readonly<Record<string, CountAdjustmentCode>> = {
  "count-adjustment-not-found": "not_found",
  "count-adjustment-decided": "decided",
  "count-adjustment-four-eyes": "four_eyes",
  "count-adjustment-not-approver": "not_approver",
  "count-adjustment-reason": "reason",
  "count-adjustment-decision": "decision",
  "count-adjustment-frozen": "frozen",
};

/**
 * An absence the calendar refuses (0230, docs/ADR-0023). `code` names which rule, so the API can
 * tell "you may not record somebody else's absence" (403) from "it overlaps another" (409).
 */
export type RepAbsenceCode =
  | "not_allowed"
  | "delegate_inactive"
  | "overlap"
  | "frozen"
  | "cancelled"
  | "born_cancelled"
  | "dates"
  | "too_long"
  | "own_delegate"
  | "reason"
  | "unknown_person"
  | "time_zone"
  | "kind"
  | "not_found";

export class RepAbsenceError extends Error {
  readonly code: RepAbsenceCode;
  constructor(code: RepAbsenceCode, message: string) {
    super(message);
    this.name = "RepAbsenceError";
    this.code = code;
  }
}

const ABSENCE_CODES: Readonly<Record<string, RepAbsenceCode>> = {
  "rep-absence-not-allowed": "not_allowed",
  "rep-absence-delegate-inactive": "delegate_inactive",
  "rep-absence-overlap": "overlap",
  "rep-absence-frozen": "frozen",
  "rep-absence-cancelled": "cancelled",
  "rep-absence-born-cancelled": "born_cancelled",
  // 0250 (docs/ADR-0025): both ends, in days or in times, and the end after the start.
  "rep-absence-times": "dates",
  "company-calendar-zone": "time_zone",
  // 0280 (docs/ADR-0028): a kind left with nobody, and a person's own time zone.
  "rep-absence-kind": "kind",
  "rep-absence-kind-named-and-nobody": "kind",
  "rep-calendar-zone": "time_zone",
  "rep-calendar-not-allowed": "not_allowed",
};

const ABSENCE_CONSTRAINTS: Readonly<Record<string, { code: RepAbsenceCode; message: string }>> = {
  rep_absence_dates: { code: "dates", message: "an absence ends on or after the day it starts" },
  rep_absence_at_most_a_year: { code: "too_long", message: "an absence is at most a year; somebody away longer has left" },
  rep_absence_not_own_delegate: { code: "own_delegate", message: "a person cannot take over their own approvals while they are away" },
  rep_absence_reason_check: { code: "reason", message: "an absence says why, in 3 to 500 characters" },
  rep_absence_cancel_reason_check: { code: "reason", message: "a cancellation says why, in 3 to 500 characters" },
  rep_absence_rep_profile_id_fkey: { code: "unknown_person", message: "there is no such person in this company" },
  rep_absence_delegate_rep_profile_id_fkey: { code: "unknown_person", message: "the person named to take over is not in this company" },
  // 0250 (docs/ADR-0025): the instants, and a delegate per kind of approval.
  rep_absence_instants: { code: "dates", message: "an absence ends after it starts" },
  rep_absence_instants_at_most_a_year: { code: "too_long", message: "an absence is at most a year; somebody away longer has left" },
  rep_absence_not_own_stock_count_delegate: { code: "own_delegate", message: "a person cannot take over their own approvals while they are away" },
  rep_absence_not_own_marketing_delegate: { code: "own_delegate", message: "a person cannot take over their own approvals while they are away" },
  rep_absence_not_own_four_eyes_delegate: { code: "own_delegate", message: "a person cannot take over their own approvals while they are away" },
  rep_absence_delegate_stock_count_rep_profile_id_fkey: { code: "unknown_person", message: "the person named to take over stock counts is not in this company" },
  rep_absence_delegate_marketing_rep_profile_id_fkey: { code: "unknown_person", message: "the person named to take over marketing requests is not in this company" },
  rep_absence_delegate_four_eyes_rep_profile_id_fkey: { code: "unknown_person", message: "the person named to take over four-eyes proposals is not in this company" },
  // 0280 (docs/ADR-0028): expense claims, and a kind left with nobody.
  rep_absence_not_own_expense_delegate: { code: "own_delegate", message: "a person cannot take over their own approvals while they are away" },
  rep_absence_delegate_expense_rep_profile_id_fkey: { code: "unknown_person", message: "the person named to take over expense claims is not in this company" },
  rep_absence_no_delegate_kinds_known: { code: "kind", message: "only a kind of approval can be left with nobody" },
  rep_absence_kind_named_and_nobody: { code: "kind", message: "a kind of approval is given to a person or to nobody, not both" },
  rep_calendar_rep_profile_id_fkey: { code: "unknown_person", message: "there is no such person in this company" },
  rep_calendar_time_zone_check: { code: "time_zone", message: "a time zone is an IANA name of 1 to 64 characters" },
};

/** The prefix before the first colon, when it is one of ours. Prefixes are matched whole, never by substring. */
function prefixed<T>(message: string, table: Readonly<Record<string, T>>): { code: T; rest: string } | null {
  const colon = message.indexOf(":");
  if (colon < 0) return null;
  const code = table[message.slice(0, colon)];
  return code === undefined ? null : { code, rest: message.slice(colon + 1).trim() };
}

export class SampleCountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SampleCountError";
  }
}

/**
 * A controlled lot's movement that does not name its units, or names units it may not move
 * (0083). Its own class because the remedy is specific: name the serials, or name different ones.
 */
export class ControlledUnitsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlledUnitsError";
  }
}

/**
 * An ERP issue that cannot be received, disputed or resolved in the state it is in (0082).
 *
 * Covers a confirmation of somebody else's issue, of a quantity other than the one issued,
 * and a resolution of an issue nobody disputed — each a conflict with what the CRM saw the
 * ERP do, not a typo.
 */
export class SampleIssueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SampleIssueError";
  }
}

interface PgErrorShape {
  readonly code?: string;
  readonly constraint?: string;
  readonly message?: string;
  readonly detail?: string;
}

const CONSTRAINT_MESSAGES: Readonly<Record<string, string>> = {
  sample_tx_disbursement_fields:
    "a disbursement must name the account, the recipient and carry a signature hash — handing a drug sample to a prescriber without an acknowledgement is not recordable",
  sample_tx_warehouse_fields: "a receipt or return must name the ERP warehouse it came from or went back to",
  sample_tx_transfer_out_fields: "a transfer must name another rep to send to, and cannot reference a transfer itself",
  sample_tx_transfer_in_fields: "an acceptance must name the sending rep and the transfer_out it accepts",
  sample_tx_transfer_recall_fields:
    "a recall must name the rep the material was sent to and the transfer_out it takes back",
  sample_tx_reason_required: "an adjustment, destruction or write-off must carry a reason",
  sample_tx_receipt_provenance:
    "a receipt must either confirm an ERP issue or be declared, with a reason, by somebody other than the rep receiving it (ADR-0005)",
  sample_tx_declaration_fields:
    "a declared receipt must be declared by somebody other than the rep receiving it, and must say why",
  sample_lot_controlled_is_a_drug: "only a drug sample lot can be controlled",
  sample_tx_recipient_only_on_disbursement:
    "a recipient, signature or visit may only appear on a disbursement",
  sample_lot_drug_needs_expiry:
    "a drug sample lot must have an expiry date — lot tracking exists to answer whether it was in date",
  sample_lot_status_reason: "a quarantined or withdrawn lot must say why",
  // 0059. The route validates all three before the database sees them, so these are the
  // backstop under a caller that is not the route — and the readable sentence matters most
  // exactly there, at a psql prompt.
  disposal_policy_change_reason_check:
    "a change to the disposal policy must say why, in at least ten characters — it is the authority a regulated deadline is set under",
  disposal_policy_change_is_a_change: "a disposal policy change must actually change something",
  disposal_policy_change_grace_days_to_check: "a grace period must be between 0 and 365 days",
  disposal_policy_change_grace_days_from_check: "a grace period must be between 0 and 365 days",
};

/** Recognises the database's refusals. Anything unrecognised passes through unchanged. */
export function translateSampleError(err: unknown): Error {
  const e = err as PgErrorShape;
  const message = e?.message ?? "";

  // 0180/0181 (docs/ADR-0018) first: the licence refusal's sentence mentions a date a
  // lot-expiry match below would otherwise claim.
  const licence = prefixed(message, LICENCE_CODES);
  if (licence !== null) return new HcpLicenceError(licence.code, licence.rest);
  const adjustment = prefixed(message, ADJUSTMENT_CODES);
  if (adjustment !== null) return new CountAdjustmentError(adjustment.code, adjustment.rest);
  const absence = prefixed(message, ABSENCE_CODES);
  if (absence !== null) return new RepAbsenceError(absence.code, absence.rest);
  if (e?.constraint !== undefined && e.constraint in ABSENCE_CONSTRAINTS) {
    const known = ABSENCE_CONSTRAINTS[e.constraint]!;
    return new RepAbsenceError(known.code, known.message);
  }

  if (message.startsWith("sample-unit-serial-case:")) {
    return new ControlledUnitsError(message.slice("sample-unit-serial-case:".length).trim());
  }
  if (e?.constraint !== undefined && e.constraint in CONSTRAINT_MESSAGES) {
    return new IncompleteRecordError(`${CONSTRAINT_MESSAGES[e.constraint]!} (${e.constraint})`);
  }
  // The structural backstop under the readable check in the apply trigger. Reached
  // only if a future code path bypasses that check, which is exactly when the
  // clearer error matters least and the guarantee matters most.
  if (e?.constraint === "sample_holding_quantity_on_hand_check") {
    return new InsufficientHoldingError(`that movement would drive a holding negative: ${message}`);
  }
  // The index is the backstop under the readable check in the validate trigger: it is
  // reached only when two terminal events race, so it cannot say WHICH one won. Since
  // 0025 there are two of them, and claiming an acceptance here would be a guess.
  if (e?.constraint === "uq_sample_tx_transfer_accepted" || message.includes("uq_sample_tx_transfer_accepted")) {
    return new TransferAlreadySettledError("that transfer already has a terminal event recorded against it");
  }
  if (message.includes("already been accepted") || message.includes("already been recalled")) {
    return new TransferAlreadySettledError(message);
  }
  /**
   * "transfer X already has a Y recorded against it" — 0025's ELSE branch, for a terminal
   * event of a kind the trigger does not recognise.
   *
   * It was matched below as a `TransferMismatchError` (409 conflict), which is the wrong
   * verdict: the sentence says the transfer is SETTLED, by something, and that is
   * `TransferAlreadySettledError`. Matched here instead, above the mismatch group, because
   * the group's `already has a` substring would otherwise claim it first.
   *
   * 0029's `sample_tx_transfer_of_only_settles` makes the branch unreachable in practice —
   * it forbids any kind but `transfer_in`/`transfer_recall` from carrying a `transfer_of`,
   * and it was added VALIDATED, so no pre-existing row can reach it either. The branch and
   * this arm stay anyway: the trigger must not assume a CHECK beside it is still there, and
   * a refusal that fires after someone drops the CHECK should name the right thing.
   */
  if (message.includes("already has a") && message.includes("recorded against it")) {
    return new TransferAlreadySettledError(message);
  }
  if (message.includes("only the sender can take material back")) {
    return new TransferNotSenderError(message);
  }

  if (
    message.includes("cannot move it") ||
    message.includes("every unit must be named") ||
    message.includes("is accountable for") ||
    message.includes("needs a witness") ||
    message.includes("counted in whole units") ||
    message.includes("is of another lot than movement") ||
    message.includes("controlled unit")
  ) {
    return new ControlledUnitsError(message);
  }
  if (
    message.includes("sample issue") ||
    message.includes("cannot be received by") ||
    message.includes("is more than was issued") ||
    message.includes("receives exactly what was issued") ||
    message.includes("cannot be received now") ||
    message.includes("what the ERP issued") ||
    message.includes("already names its lot")
  ) {
    return new SampleIssueError(message);
  }
  if (message.includes("cannot record a")) return new InsufficientHoldingError(message);
  if (message.includes("expired on")) return new LotExpiredError(message);
  if (message.includes("and cannot be disbursed")) return new LotNotReleasedError(message);
  if (message.includes("did not cover account")) return new OutsideTerritoryError(message);
  if (message.includes("is not this rep's visit")) return new TransferMismatchError(message);
  if (
    message.includes("acceptance must match") ||
    message.includes("must take back exactly what was sent") ||
    message.includes("cannot accept it from") ||
    message.includes("must name the rep it was sent to") ||
    (message.includes("is a ") && message.includes("not a transfer_out")) ||
    message.includes("transfer_of")
  ) {
    return new TransferMismatchError(message);
  }
  if (message.includes("append-only") || message.includes("cannot be written directly")) {
    return new LedgerImmutableError(message);
  }
  if (message.includes("sample count")) return new SampleCountError(message);
  // 0059, and ABOVE nothing in particular — but below the `append-only` arm, deliberately:
  // an attempt to edit the history is `LedgerImmutableError` like every other append-only
  // refusal in this schema, and only the policy's own two refusals belong here.
  if (
    message.includes("disposal policy change changes nothing") ||
    message.includes("crm.disposal_policy is derived from") ||
    message.includes("a disposal policy is created at the defaults")
  ) {
    return new DisposalPolicyError(message);
  }

  return err instanceof Error ? err : new Error(String(err));
}
