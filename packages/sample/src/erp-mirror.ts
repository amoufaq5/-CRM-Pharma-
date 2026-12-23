import type { PoolClient } from "pg";
import { erpDecimal } from "@crm/acl";
import { enqueueOutbox,
  type OutboxState,
} from "@crm/relay";

import { hcpReferenceFor } from "./hcp-reference.js";
import { stockLocationOf } from "./reconcile.js";
import type { SampleLot, SampleTransaction } from "./store.js";

/**
 * Mirroring sample movements into the ERP's inventory.
 *
 * ADR-0001 Q4: the CRM owns custody. Until the ERP could hold a rep's custody (its ADR-0522), only
 * the two movements that crossed the warehouse door were mirrored:
 *
 *   receipt             → stock LEAVES the warehouse  → ERP StockMovement `issue`
 *   return_to_warehouse → stock RE-ENTERS it          → ERP StockMovement `receipt`
 *
 * Now a rep's stock location is an ERP `field_custody` warehouse, and the custody exits the ERP
 * never heard of are mirrored there too (docs/ADR-0009, ADR-0005 follow-up F5):
 *
 *   return_to_warehouse → transfer pair, rep location → depot (the `-out`/`-in` halves)
 *   disbursement        → `sample_disbursement` at the rep location, with `recipient_reference`
 *   destruction         → `destruction` at the rep location, responsible and witness employees
 *   transfer_in         → transfer pair, sender's location → receiver's location (an accepted
 *                         transfer between reps, mirrored once it is accepted)
 *   expiry_writeoff     → for PROMOTIONAL MATERIAL only, a negative `adjustment` at the rep location
 *                         (docs/ADR-0019): a leaflet past its campaign date carries no custody
 *                         obligation and no witness, and the ERP's adjustment is its type for a
 *                         quantity that is simply no longer there. A drug sample's write-off is not
 *                         mirrored (see `enqueueErpMirror`).
 *
 * Every mirror says what moved in the ERP's own fields — `lot_number`, `expiry_date`,
 * `serial_numbers` — as far as the item's ERP tracking requires and permits, and still carries the
 * human-readable sentence in `reason`. A movement that cannot be mirrored (no location, an
 * unwitnessed destruction, a person not linked to an ERP employee) is recorded in
 * `crm.sample_movement_unmirrored` with why, and the reconciliation says so.
 *
 * NOTE THE INVERSION, because it is exactly the kind of thing that gets written backwards once and
 * then disagrees forever: the CRM's `receipt` is the ERP's `issue`. They are the same event seen
 * from opposite sides of the warehouse door.
 */

/** The CRM kinds that cross the ERP stock boundary, and what the ERP calls them. */
const ERP_MOVEMENT_TYPE: Readonly<Record<string, "issue" | "receipt">> = {
  receipt: "issue",
  return_to_warehouse: "receipt",
};

export interface ErpStockMirror {
  readonly entity: "StockMovement";
  readonly operation: "create";
  readonly targetRecordId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * The deterministic ERP record id for a mirrored movement.
 *
 * Derived from the CRM transaction's own id, so a redelivery addresses the same ERP
 * record and collapses into a unique violation on `(tenant_id, entity, record_id)` —
 * the durable guarantee, not the gateway's in-memory idempotency store (report R6).
 */
export function mirrorRecordId(transactionId: string): string {
  return `crm-sm-${transactionId}`;
}

/**
 * What the ERP's item says a movement of it must name (ADR-0522), and which units moved.
 *
 * `tracking` is the item's ERP `tracking` from the product snapshot: `none`, `lot` or `serial`,
 * or null when the snapshot does not know (an ERP from before ADR-0522, or an item not synced). A
 * mirror of an item whose tracking is not known names NO lot or serials — the ERP refuses a lot on
 * an untracked item (`stock_tracking_not_declared`) exactly as it refuses a tracked item without
 * one, and the CRM has no way to tell which it would be — so it sends what it sent before this
 * change and the sentence in `reason` still names the lot.
 */
export interface TraceFacts {
  readonly tracking: string | null;
  readonly expiryTracked: boolean | null;
  /** The serials of the units this movement moved, for a controlled lot; null otherwise. */
  readonly serials: readonly string[] | null;
}

export const UNKNOWN_TRACE: TraceFacts = { tracking: null, expiryTracked: null, serials: null };

/**
 * The tracking fields of one mirror, as the item's ERP tracking requires and permits.
 *
 *   tracking `lot`    → `lot_number`
 *   tracking `serial` → `lot_number` (optional to the ERP, sent when the CRM knows it) and
 *                       `serial_numbers` when the CRM counted the units; without them the ERP
 *                       refuses the movement, which is the honest outcome — the CRM cannot say
 *                       which units a quantity-counted lot moved
 *   expiry_tracked    → `expiry_date`, and never otherwise (the ERP refuses an expiry it does not
 *                       track)
 *   `none` or unknown → nothing
 */
export function traceFieldsFor(lot: SampleLot, trace: TraceFacts): Record<string, unknown> {
  if (trace.tracking !== "lot" && trace.tracking !== "serial") return {};
  const out: Record<string, unknown> = { lot_number: lot.lot_number };
  if (trace.expiryTracked === true && lot.expiry_date !== null) out["expiry_date"] = lot.expiry_date;
  if (trace.tracking === "serial" && trace.serials !== null && trace.serials.length > 0) {
    out["serial_numbers"] = [...trace.serials].sort();
  }
  return out;
}

/**
 * Builds the warehouse-door mirror for a movement, or null when the movement does not cross it.
 *
 * Pure, so the mapping can be asserted without a database — and the mapping is the part worth
 * asserting. Used for a receipt the ERP never issued, and for a return from a rep with no custody
 * location.
 */
export function erpMirrorFor(
  transaction: SampleTransaction,
  lot: SampleLot,
  trace: TraceFacts = UNKNOWN_TRACE,
): ErpStockMirror | null {
  const movementType = ERP_MOVEMENT_TYPE[transaction.kind];
  if (movementType === undefined) return null;
  if (transaction.erp_warehouse_id === null) return null;
  // A receipt that CONFIRMS an ERP issue mirrors nothing (ADR-0005). The ERP moved the stock
  // itself — the issue is the ERP's own movement the CRM read — so writing an `issue` back
  // would take it out of the depot a second time.
  if (transaction.kind === "receipt" && transaction.issue_id !== null) return null;

  return {
    entity: "StockMovement",
    operation: "create",
    targetRecordId: mirrorRecordId(transaction.id),
    payload: {
      item_id: lot.erp_item_id,
      warehouse_id: transaction.erp_warehouse_id,
      movement_type: movementType,
      // A NUMBER. node-postgres hands this over as text (`quantity::text` in the store,
      // because `NUMERIC` is arbitrary precision), and sending that text put the string
      // "12.000" into a field the ERP's own schema calls a decimal — which it accepts and
      // stores uncoerced, so it is correct only while that validator stays lenient. See
      // `erpDecimal`.
      quantity: erpDecimal("quantity", transaction.quantity),
      occurred_at: transaction.occurred_at.toISOString(),
      reference: transaction.id,
      ...traceFieldsFor(lot, trace),
      reason: reasonFor(transaction.kind, lot),
    },
  };
}

function reasonFor(kind: string, lot: SampleLot): string {
  return truncate(
    `CRM sample ${kind}: lot ${lot.lot_number}` +
      (lot.expiry_date !== null ? ` exp ${lot.expiry_date}` : "") +
      ` (${lot.material_kind})`,
    200,
  );
}

/**
 * Stock moving from one ERP warehouse to another, as the ERP's own pair of transfer movements.
 *
 * The `-out` half names where it is going (`destination_warehouse_id`) and the `-in` half names the
 * `-out` it receives (`transfer_out_movement_id`), which is how the ERP pairs them since its
 * ADR-0522 — the shared `reference` was the only link before, and stays for a reader. Both halves
 * carry the same trace fields, because the ERP refuses a pair that differs in lot, expiry or
 * serials. The `-in` half waits for the `-out` to land: until it has, the ERP answers
 * `reference_not_found` on `transfer_out_movement_id`, which the relay retries as ordering.
 */
export function erpTransferMirrors(
  transaction: SampleTransaction,
  lot: SampleLot,
  from: string,
  to: string,
  trace: TraceFacts = UNKNOWN_TRACE,
  label = "transfer",
): readonly ErpStockMirror[] {
  const outId = `${mirrorRecordId(transaction.id)}-out`;
  const base = {
    item_id: lot.erp_item_id,
    quantity: erpDecimal("quantity", transaction.quantity),
    occurred_at: transaction.occurred_at.toISOString(),
    reference: transaction.id,
    ...traceFieldsFor(lot, trace),
    reason: truncate(
      `CRM sample ${label}: lot:${lot.lot_number}` + (lot.expiry_date !== null ? ` exp:${lot.expiry_date}` : ""),
      200,
    ),
  };
  return [
    {
      entity: "StockMovement",
      operation: "create",
      targetRecordId: outId,
      payload: { ...base, warehouse_id: from, movement_type: "transfer_out", destination_warehouse_id: to },
    },
    {
      entity: "StockMovement",
      operation: "create",
      targetRecordId: `${mirrorRecordId(transaction.id)}-in`,
      payload: { ...base, warehouse_id: to, movement_type: "transfer_in", transfer_out_movement_id: outId },
    },
  ];
}

/**
 * A return from a rep who has an ERP stock location: the stock leaves THAT location and arrives
 * back at the depot (ADR-0005), as a linked transfer pair.
 *
 * A bare `receipt` at the depot — the mirror before 0082 — would be right only if the ERP never
 * knew the rep had the stock. Once issues are ERP transfers into the rep's location, that receipt
 * would leave the location's stock standing and count the returned units twice.
 */
export function erpReturnMirrorsAtLocation(
  transaction: SampleTransaction,
  lot: SampleLot,
  repLocationId: string,
  trace: TraceFacts = UNKNOWN_TRACE,
): readonly ErpStockMirror[] {
  if (transaction.kind !== "return_to_warehouse" || transaction.erp_warehouse_id === null) return [];
  return erpTransferMirrors(transaction, lot, repLocationId, transaction.erp_warehouse_id, trace, "return");
}

/**
 * A hand-over to a healthcare professional, at the rep's custody location (ADR-0522's
 * `sample_disbursement`). `recipientReference` is the CRM's pseudonym (`crm:hcp:<id>`, see
 * `hcp-reference.ts`), never a name. `responsibleEmployeeId` is the rep's ERP employee, sent when
 * the rep is linked to one: optional to the ERP, and refused by it when the employee is not active.
 */
export function erpDisbursementMirror(
  transaction: SampleTransaction,
  lot: SampleLot,
  repLocationId: string,
  recipientReference: string,
  responsibleEmployeeId: string | null,
  trace: TraceFacts = UNKNOWN_TRACE,
): ErpStockMirror {
  return {
    entity: "StockMovement",
    operation: "create",
    targetRecordId: mirrorRecordId(transaction.id),
    payload: {
      item_id: lot.erp_item_id,
      warehouse_id: repLocationId,
      movement_type: "sample_disbursement",
      quantity: erpDecimal("quantity", transaction.quantity),
      occurred_at: transaction.occurred_at.toISOString(),
      reference: transaction.id,
      recipient_reference: recipientReference,
      ...(responsibleEmployeeId === null ? {} : { responsible_employee_id: responsibleEmployeeId }),
      ...traceFieldsFor(lot, trace),
      reason: reasonFor("disbursement", lot),
    },
  };
}

/** A witnessed destruction at the rep's custody location (ADR-0522's `destruction`). */
export function erpDestructionMirror(
  transaction: SampleTransaction,
  lot: SampleLot,
  repLocationId: string,
  responsibleEmployeeId: string,
  witnessEmployeeId: string,
  trace: TraceFacts = UNKNOWN_TRACE,
): ErpStockMirror {
  return {
    entity: "StockMovement",
    operation: "create",
    targetRecordId: mirrorRecordId(transaction.id),
    payload: {
      item_id: lot.erp_item_id,
      warehouse_id: repLocationId,
      movement_type: "destruction",
      quantity: erpDecimal("quantity", transaction.quantity),
      occurred_at: transaction.occurred_at.toISOString(),
      reference: transaction.id,
      responsible_employee_id: responsibleEmployeeId,
      witness_employee_id: witnessEmployeeId,
      ...traceFieldsFor(lot, trace),
      reason: truncate(`${reasonFor("destruction", lot)}${transaction.reason !== null ? `: ${transaction.reason}` : ""}`, 200),
    },
  };
}

/**
 * An expiry write-off of promotional material, at the rep's custody location, as the ERP's
 * `adjustment` with a NEGATIVE quantity (docs/ADR-0019 §4).
 *
 * Not a `destruction`: the ERP requires a witness for that (its ADR-0522), and promotional material
 * has none and needs none. An `adjustment` is the ERP's signed quantity correction, posted against
 * the variance account at standard cost, which for a leaflet is the right place. The ERP's
 * type-specific field rules permit none of the transfer, recipient or witness fields on one, but its
 * tracking rules still apply: an item tracked by lot or serial needs its lot (and serials) on every
 * movement, so they travel here exactly as on the count adjustment, and the lot is also in `reason`.
 */
export function erpPromoWriteOffMirror(
  transaction: SampleTransaction,
  lot: SampleLot,
  repLocationId: string,
  trace: TraceFacts = UNKNOWN_TRACE,
): ErpStockMirror {
  return {
    entity: "StockMovement",
    operation: "create",
    targetRecordId: mirrorRecordId(transaction.id),
    payload: {
      item_id: lot.erp_item_id,
      warehouse_id: repLocationId,
      movement_type: "adjustment",
      quantity: -erpDecimal("quantity", transaction.quantity),
      occurred_at: transaction.occurred_at.toISOString(),
      reference: transaction.id,
      ...traceFieldsFor(lot, trace),
      reason: truncate(`${reasonFor("expiry write-off", lot)}: promotional material past its date`, 200),
    },
  };
}

/**
 * A stock count's adjustment at the rep's custody location (docs/ADR-0018): the ERP's
 * `adjustment`, whose quantity is SIGNED — up for a count that found more, down for one that found
 * less. Mirrored once the adjustment is in the ledger, which for a difference that needed a manager
 * is only after they approved it, so the ERP never hears of a difference nobody approved.
 */
export function erpCountAdjustmentMirror(
  transaction: SampleTransaction,
  lot: SampleLot,
  repLocationId: string,
  trace: TraceFacts = UNKNOWN_TRACE,
): ErpStockMirror {
  const sign = transaction.kind === "adjustment_out" ? "-" : "";
  return {
    entity: "StockMovement",
    operation: "create",
    targetRecordId: mirrorRecordId(transaction.id),
    payload: {
      item_id: lot.erp_item_id,
      warehouse_id: repLocationId,
      movement_type: "adjustment",
      quantity: erpDecimal("quantity", `${sign}${transaction.quantity}`),
      occurred_at: transaction.occurred_at.toISOString(),
      reference: transaction.id,
      ...traceFieldsFor(lot, trace),
      reason: truncate(`${reasonFor("count adjustment", lot)}${transaction.reason !== null ? `: ${transaction.reason}` : ""}`, 200),
    },
  };
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * The four states `crm.outbox.state` admits.
 *
 * An alias for `@crm/relay`'s own `OutboxState` rather than a second hand-written copy of
 * the four values, which is a list that can fall behind the CHECK constraint without
 * anything failing. It used to be spelled `Awaited<ReturnType<typeof enqueueOutbox>>["state"]`
 * because the relay's barrel did not export the type; it does now.
 */
export type ErpMirrorOutboxState = OutboxState;

/**
 * What enqueuing a mirror did, in enough detail to answer the rep honestly.
 *
 * `enqueued` is the old boolean and means exactly what it used to: THIS call wrote the
 * row. Everything else is what `enqueueOutbox`'s state made askable.
 */
export interface ErpMirrorResult {
  /**
   * False when there was nothing to mirror: seven of the nine movement kinds never cross
   * the ERP stock boundary, and a receipt or return carrying no `erp_warehouse_id` has no
   * warehouse to name. `erpMirrorFor` is the one that decides.
   */
  readonly applicable: boolean;
  /** True only when this call wrote the outbox row. */
  readonly enqueued: boolean;
  /** Null when there was nothing to mirror. */
  readonly outboxId: string | null;
  /** The state of the row this movement's mirror is, or collapsed onto. */
  readonly state: ErpMirrorOutboxState | null;
  /**
   * The ERP will never hear about this movement without a person.
   *
   * The one outcome a caller must not read as a harmless duplicate. See
   * `enqueueErpMirror`.
   */
  readonly deadLettered: boolean;
  /** Why the ERP refused it, when it did. */
  readonly deadReason: string | null;
  /**
   * Why the movement was NOT mirrored although it is the kind that is (0105): the rep or the other
   * rep has no custody location, a destruction had no witness, a person is not linked to an ERP
   * employee. Recorded in `crm.sample_movement_unmirrored` too, so the reconciliation can say so.
   */
  readonly unmirroredReason: UnmirroredReason | null;
}

export type UnmirroredReason =
  | "no_custody_location"
  | "counterparty_no_custody_location"
  | "no_witness"
  | "rep_not_linked"
  | "witness_not_linked"
  /** An expiry write-off: unwitnessed, so it is not the ERP's `destruction` (docs/ADR-0016). */
  | "unwitnessed_write_off";

const NOT_APPLICABLE: ErpMirrorResult = {
  applicable: false,
  enqueued: false,
  outboxId: null,
  state: null,
  deadLettered: false,
  deadReason: null,
  unmirroredReason: null,
};

/**
 * Enqueues the mirror in the same transaction that recorded the movement.
 *
 * One transaction is the whole reason the outbox exists: a movement that committed
 * without its mirror would leave the ERP's warehouse balance permanently overstated,
 * and a mirror that committed without its movement would understate it.
 *
 * WHY THIS NO LONGER RETURNS A BARE BOOLEAN. A movement id is device-minted, and
 * `insertMovement` collapses a redelivered offline movement onto the row already there —
 * so a replayed receipt reaches here a second time and `enqueueOutbox` collapses onto the
 * outbox row already there too. That is the designed path and `enqueued: false` is the
 * honest answer for it, while the queued write is still alive. It is NOT the honest answer
 * when that row is `dead`: the relay stopped retrying it, the warehouse balance at the ERP
 * is overstated and will stay overstated, and the rep has now recorded the same hand-over
 * twice and been told `201 Created` twice. `deadLettered` is that case, and it is the only
 * new thing a caller has to do anything about.
 *
 * NOTHING IS NOTIFIED FROM HERE, deliberately. `raiseDeadLetterAlarm` already told the rep
 * (urgently — they believe that write landed) and their supervisors the moment the row
 * died, keyed on `revive_count` so a second death is news and a second mention of the same
 * death is not. Raising another signal for the same dead row on every replay is precisely
 * the noise that key exists to prevent. The way back is unchanged:
 * `GET /v1/erp-writes/failed` then `POST /v1/erp-writes/{id}/retry`.
 */
export async function enqueueErpMirror(
  tx: PoolClient,
  tenantId: string,
  transaction: SampleTransaction,
  lot: SampleLot,
  opts: { readonly repLocationId?: string | null } = {},
): Promise<ErpMirrorResult> {
  const locationOf = async (repProfileId: string): Promise<string | null> =>
    repProfileId === transaction.rep_profile_id && opts.repLocationId !== undefined
      ? opts.repLocationId
      : stockLocationOf(tx, repProfileId);

  switch (transaction.kind) {
    case "receipt": {
      const mirror = erpMirrorFor(transaction, lot, await traceFactsFor(tx, transaction, lot));
      return mirror === null ? NOT_APPLICABLE : enqueueOne(tx, tenantId, transaction, mirror);
    }
    case "return_to_warehouse": {
      const trace = await traceFactsFor(tx, transaction, lot);
      const location = await locationOf(transaction.rep_profile_id);
      if (location === null) {
        const mirror = erpMirrorFor(transaction, lot, trace);
        return mirror === null ? NOT_APPLICABLE : enqueueOne(tx, tenantId, transaction, mirror);
      }
      return enqueuePair(tx, tenantId, transaction, erpReturnMirrorsAtLocation(transaction, lot, location, trace));
    }
    case "disbursement": {
      if (!(await freshOrKnown(tx, transaction))) return NOT_APPLICABLE;
      const location = await locationOf(transaction.rep_profile_id);
      // A rep with no custody location never held this stock in the ERP: nothing to mirror, and
      // nothing to report — the ERP's books stopped at the warehouse door for this rep.
      if (location === null || transaction.erp_account_id === null) return NOT_APPLICABLE;
      const reference = await hcpReferenceFor(tx, tenantId, {
        erpAccountId: transaction.erp_account_id,
        erpContactId: transaction.erp_contact_id,
        recipientName: transaction.recipient_name,
      });
      const employee = await employeeOf(tx, transaction.rep_profile_id);
      const mirror = erpDisbursementMirror(
        transaction,
        lot,
        location,
        reference,
        employee,
        await traceFactsFor(tx, transaction, lot),
      );
      return enqueueOne(tx, tenantId, transaction, mirror);
    }
    case "destruction": {
      if (!(await freshOrKnown(tx, transaction))) return NOT_APPLICABLE;
      const location = await locationOf(transaction.rep_profile_id);
      if (location === null) return NOT_APPLICABLE;
      if (transaction.witness_rep_profile_id === null) return unmirrored(tx, tenantId, transaction, "no_witness");
      const responsible = await employeeOf(tx, transaction.rep_profile_id);
      if (responsible === null) return unmirrored(tx, tenantId, transaction, "rep_not_linked");
      const witness = await employeeOf(tx, transaction.witness_rep_profile_id);
      if (witness === null) return unmirrored(tx, tenantId, transaction, "witness_not_linked");
      const mirror = erpDestructionMirror(
        transaction,
        lot,
        location,
        responsible,
        witness,
        await traceFactsFor(tx, transaction, lot),
      );
      return enqueueOne(tx, tenantId, transaction, mirror);
    }
    case "expiry_writeoff": {
      if (!(await freshOrKnown(tx, transaction))) return NOT_APPLICABLE;
      const location = await locationOf(transaction.rep_profile_id);
      if (location === null) return NOT_APPLICABLE;
      // docs/ADR-0019. Promotional material written off — by the nightly sweep under the tenant's
      // policy, or by a person — goes to the ERP as a negative adjustment at the rep's location, so
      // the ERP stops counting a leaflet the CRM no longer does.
      if (lot.material_kind === "promo_material") {
        return enqueueOne(tx, tenantId, transaction, erpPromoWriteOffMirror(transaction, lot, location, await traceFactsFor(tx, transaction, lot)));
      }
      // docs/ADR-0016. A DRUG SAMPLE is different: the ERP's `destruction` (its ADR-0522) is the type
      // for regulated stock leaving a custody location as destroyed, and it requires a witness — a
      // different, active employee. A write-off has none, so mirroring it as a destruction would put
      // a witness on the ERP's record that nobody was, and an adjustment would make a regulated
      // disposal look like a miscount. It is named instead, so the reconciliation says why the ERP
      // still counts the stock; the way off the ERP's books is a witnessed destruction or a return.
      return unmirrored(tx, tenantId, transaction, "unwitnessed_write_off");
    }
    case "adjustment_in":
    case "adjustment_out": {
      // docs/ADR-0018: only a COUNT's adjustment is mirrored — the count is the one evidence that
      // the bag holds a different quantity, and when the difference needed a manager it is in the
      // ledger only because they approved it. A rep with no custody location never held this
      // stock in the ERP, so there is nothing to adjust there.
      if (transaction.count_id === null) return NOT_APPLICABLE;
      if (!(await freshOrKnown(tx, transaction))) return NOT_APPLICABLE;
      const location = await locationOf(transaction.rep_profile_id);
      if (location === null) return NOT_APPLICABLE;
      const mirror = erpCountAdjustmentMirror(transaction, lot, location, await traceFactsFor(tx, transaction, lot));
      return enqueueOne(tx, tenantId, transaction, mirror);
    }
    case "transfer_in": {
      // An accepted transfer between reps. Mirrored at acceptance and not at sending: until the
      // receiver accepts, the stock is in transit on the SENDER's balance (0083), and a recall
      // brings it back without the ERP ever having to hear of it.
      if (transaction.counterparty_rep_profile_id === null) return NOT_APPLICABLE;
      if (!(await freshOrKnown(tx, transaction))) return NOT_APPLICABLE;
      const to = await locationOf(transaction.rep_profile_id);
      const from = await locationOf(transaction.counterparty_rep_profile_id);
      if (to === null && from === null) return NOT_APPLICABLE;
      if (to === null) return unmirrored(tx, tenantId, transaction, "no_custody_location");
      if (from === null) return unmirrored(tx, tenantId, transaction, "counterparty_no_custody_location");
      if (to === from) return NOT_APPLICABLE;
      const trace = await traceFactsFor(tx, transaction, lot);
      return enqueuePair(tx, tenantId, transaction, erpTransferMirrors(transaction, lot, from, to, trace));
    }
    default:
      return NOT_APPLICABLE;
  }
}

/**
 * Whether a custody exit is one this mirror should speak for: recorded in this very transaction,
 * or already mirrored (or already recorded as unmirrorable) on an earlier call.
 *
 * A device replays its offline queue, and `insertMovement` answers a replay with the row already
 * there. A disbursement recorded BEFORE the CRM mirrored disbursements (docs/ADR-0009) would
 * otherwise be mirrored the first time its replay arrived, taking from the rep's ERP location
 * stock the ERP was never told had reached it. A replay of one that WAS mirrored still reaches the
 * outbox, which is how a replay learns its mirror is dead.
 */
async function freshOrKnown(tx: PoolClient, transaction: SampleTransaction): Promise<boolean> {
  const { rows } = await tx.query<{ ok: boolean }>(
    `SELECT (t.recorded_at = now()
             OR EXISTS (SELECT 1 FROM crm.outbox o WHERE o.source_table = 'crm.sample_transaction' AND o.source_id = t.id)
             OR EXISTS (SELECT 1 FROM crm.sample_movement_unmirrored u WHERE u.transaction_id = t.id)) AS ok
       FROM crm.sample_transaction t WHERE t.id = $1`,
    [transaction.id],
  );
  return rows[0]?.ok === true;
}

async function enqueuePair(
  tx: PoolClient,
  tenantId: string,
  transaction: SampleTransaction,
  halves: readonly ErpStockMirror[],
): Promise<ErpMirrorResult> {
  if (halves.length === 0) return NOT_APPLICABLE;
  let result: ErpMirrorResult = NOT_APPLICABLE;
  for (const half of halves) {
    const one = await enqueueOne(tx, tenantId, transaction, half);
    // The first half answers for the pair unless the second is the one that died: a pair
    // the ERP refused half of is a dead mirror, and must be reported as one.
    if (result === NOT_APPLICABLE || one.deadLettered) result = one;
  }
  return result;
}

async function unmirrored(
  tx: PoolClient,
  tenantId: string,
  transaction: SampleTransaction,
  reason: UnmirroredReason,
): Promise<ErpMirrorResult> {
  await tx.query(
    `INSERT INTO crm.sample_movement_unmirrored (tenant_id, transaction_id, reason)
     VALUES ($1, $2, $3) ON CONFLICT (tenant_id, transaction_id) DO NOTHING`,
    [tenantId, transaction.id, reason],
  );
  return { ...NOT_APPLICABLE, applicable: true, unmirroredReason: reason };
}

/** A rep's ERP employee, or null when the rep is not linked to one (0003's `erp_employee_id`). */
async function employeeOf(tx: PoolClient, repProfileId: string): Promise<string | null> {
  const { rows } = await tx.query<{ erp_employee_id: string | null }>(
    "SELECT erp_employee_id::text AS erp_employee_id FROM crm.rep_profile WHERE id = $1",
    [repProfileId],
  );
  return rows[0]?.erp_employee_id ?? null;
}

/** The item's ERP tracking from the snapshot, and the serials of the units the movement moved. */
export async function traceFactsFor(
  tx: PoolClient,
  transaction: SampleTransaction,
  lot: SampleLot,
): Promise<TraceFacts> {
  const { rows } = await tx.query<{ tracking: string | null; expiry_tracked: boolean | null }>(
    "SELECT tracking, expiry_tracked FROM crm.product_snapshot WHERE erp_item_id = $1",
    [lot.erp_item_id],
  );
  let serials: string[] | null = null;
  if (lot.controlled) {
    const { rows: units } = await tx.query<{ serial: string }>(
      `SELECT u.serial FROM crm.sample_unit_movement m JOIN crm.sample_unit u ON u.id = m.unit_id
        WHERE m.transaction_id = $1 ORDER BY u.serial`,
      [transaction.id],
    );
    serials = units.length > 0 ? units.map((u) => u.serial) : null;
  }
  return { tracking: rows[0]?.tracking ?? null, expiryTracked: rows[0]?.expiry_tracked ?? null, serials };
}

async function enqueueOne(
  tx: PoolClient,
  tenantId: string,
  transaction: SampleTransaction,
  mirror: ErpStockMirror,
): Promise<ErpMirrorResult> {

  const { enqueued, id, state } = await enqueueOutbox(tx, tenantId, {
    entity: mirror.entity,
    operation: mirror.operation,
    payload: { ...mirror.payload },
    targetRecordId: mirror.targetRecordId,
    sourceTable: "crm.sample_transaction",
    sourceId: transaction.id,
  });

  if (state !== "dead") {
    return {
      applicable: true,
      enqueued,
      outboxId: id,
      state,
      deadLettered: false,
      deadReason: null,
      unmirroredReason: null,
    };
  }

  // Only on the dead path, where one more round trip is free and the reason is the thing
  // somebody acts on.
  const { rows } = await tx.query<{ dead_reason: string | null }>(
    `SELECT dead_reason FROM crm.outbox WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  return {
    applicable: true,
    enqueued,
    outboxId: id,
    state,
    deadLettered: true,
    deadReason: rows[0]?.dead_reason ?? null,
    unmirroredReason: null,
  };
}
