import type { PoolClient } from "pg";

import { raiseNotification } from "@crm/notify";

import {
  ControlledUnitsError,
  SampleCountError,
  SampleLotNotFoundError,
  translateSampleError,
} from "./errors.js";
import { caseOnlyCollisions, describeUnknownSerials, normaliseSerial, serialSpaceProblem } from "./serials.js";

/**
 * Sample and promotional-material custody.
 *
 * Every function here records a movement; none of them writes a balance. The
 * balance is a projection the database maintains in the same transaction (0018),
 * which is the single difference between this and the ERP's `StockLevel` —
 * where both exist and nothing connects them.
 *
 * Quantities are **strings**, not numbers, for the same reason money is (ADR-0001):
 * they come out of `NUMERIC` and a float cannot hold every value a NUMERIC(16,3)
 * can. A caller that wants arithmetic can parse; a caller that wants to display or
 * round-trip must not be handed a lossy value to start with.
 */

export type MaterialKind = "drug_sample" | "promo_material";
export type LotStatus = "active" | "quarantined" | "withdrawn";

/**
 * Every kind the ledger can hold. Mirrors `sample_transaction_kind_check`.
 *
 * `transfer_recall` is in this list because `ledgerFor` and `getTransaction` read the
 * whole table: leaving it out did not prevent a recall row from being returned, it only
 * made the type claim it was one of the other kinds.
 */
export type TransactionKind =
  | "receipt"
  | "transfer_in"
  | "adjustment_in"
  | "disbursement"
  | "transfer_out"
  | "transfer_recall"
  | "return_to_warehouse"
  | "destruction"
  | "expiry_writeoff"
  | "adjustment_out";

export interface SampleLot {
  readonly id: string;
  readonly erp_item_id: string;
  readonly lot_number: string;
  readonly expiry_date: string | null;
  readonly material_kind: MaterialKind;
  readonly controlled: boolean;
  readonly status: LotStatus;
  readonly status_reason: string | null;
}

export interface SampleHolding {
  readonly rep_profile_id: string;
  readonly lot_id: string;
  readonly erp_item_id: string;
  readonly lot_number: string;
  readonly expiry_date: string | null;
  readonly material_kind: MaterialKind;
  /** Counted unit by unit (0083), so every movement out of it names its serials. */
  readonly controlled: boolean;
  readonly quantity_on_hand: string;
  readonly quantity_in_transit: string;
  readonly last_movement_at: Date | null;
  readonly last_counted_at: Date | null;
  /**
   * The ERP warehouse this rep last received THIS lot from, or null.
   *
   * Here because a return has to go somewhere and the CRM models no warehouses — an
   * `erp_warehouse_id` is an opaque CHECKed text id, not a reference (ADR-0001 Q1), and
   * there is no route that lists them. The only non-fabricated answer available to a
   * device is where the material came from, which is also the overwhelmingly common
   * destination: stock goes back to the depot that sent it.
   *
   * NULL for a lot that reached this rep by TRANSFER rather than by receipt. That is a
   * real gap and the honest one: the warehouse that sent it to a colleague never sent it
   * here, and naming it anyway would attribute a return to a depot that never had it.
   * Material like that can still be written off; returning it needs a warehouse list the
   * CRM does not have.
   */
  readonly last_received_from: string | null;
}

export interface SampleTransaction {
  readonly id: string;
  readonly lot_id: string;
  readonly rep_profile_id: string;
  readonly kind: TransactionKind;
  readonly quantity: string;
  readonly erp_account_id: string | null;
  readonly erp_contact_id: string | null;
  readonly visit_id: string | null;
  readonly recipient_name: string | null;
  readonly signature_sha256: string | null;
  readonly erp_warehouse_id: string | null;
  readonly counterparty_rep_profile_id: string | null;
  readonly transfer_of: string | null;
  readonly reason: string | null;
  /** The ERP issue a receipt confirms (0082). Null for every other kind. */
  readonly issue_id: string | null;
  /** Who declared a receipt the ERP never issued — the audited exception (0082). */
  readonly declared_by: string | null;
  /** The second person at a destruction, controlled or not (0105). Null for every other kind. */
  readonly witness_rep_profile_id: string | null;
  /** The count whose difference wrote this adjustment (0056). Null for every other movement. */
  readonly count_id: string | null;
  readonly occurred_at: Date;
  readonly recorded_at: Date;
}

export interface ExpiringHolding {
  readonly rep_profile_id: string;
  readonly lot_id: string;
  readonly erp_item_id: string;
  readonly lot_number: string;
  readonly expiry_date: string;
  readonly days_remaining: number;
  readonly quantity_on_hand: string;
}

const LOT_COLUMNS =
  "id, erp_item_id::text AS erp_item_id, lot_number, expiry_date::text AS expiry_date, " +
  "material_kind, controlled, status, status_reason";

export const TX_COLUMNS =
  "id, lot_id, rep_profile_id, kind, quantity::text AS quantity, " +
  "erp_account_id::text AS erp_account_id, erp_contact_id::text AS erp_contact_id, visit_id, " +
  "recipient_name, signature_sha256, erp_warehouse_id::text AS erp_warehouse_id, " +
  "counterparty_rep_profile_id, transfer_of, reason, issue_id, declared_by, witness_rep_profile_id, " +
  "count_id, occurred_at, recorded_at";

// ---- lots -----------------------------------------------------------------

export async function registerLot(
  tx: PoolClient,
  tenantId: string,
  input: {
    erpItemId: string;
    lotNumber: string;
    materialKind: MaterialKind;
    expiryDate?: string | null;
    controlled?: boolean;
  },
): Promise<SampleLot> {
  try {
    const { rows } = await tx.query<SampleLot>(
      `INSERT INTO crm.sample_lot (tenant_id, erp_item_id, lot_number, expiry_date, material_kind, controlled)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${LOT_COLUMNS}`,
      [
        tenantId,
        input.erpItemId,
        input.lotNumber,
        input.expiryDate ?? null,
        input.materialKind,
        input.controlled ?? false,
      ],
    );
    return rows[0]!;
  } catch (err) {
    throw translateSampleError(err);
  }
}

export async function getLot(tx: PoolClient, lotId: string): Promise<SampleLot | null> {
  const { rows } = await tx.query<SampleLot>(`SELECT ${LOT_COLUMNS} FROM crm.sample_lot WHERE id = $1`, [lotId]);
  return rows[0] ?? null;
}

export async function listLots(
  tx: PoolClient,
  opts: { erpItemId?: string; status?: LotStatus } = {},
): Promise<readonly SampleLot[]> {
  const { rows } = await tx.query<SampleLot>(
    `SELECT ${LOT_COLUMNS} FROM crm.sample_lot
      WHERE ($1::text IS NULL OR erp_item_id::text = $1)
        AND ($2::text IS NULL OR status = $2)
      ORDER BY expiry_date NULLS LAST, lot_number`,
    [opts.erpItemId ?? null, opts.status ?? null],
  );
  return rows;
}

/**
 * Quarantines or withdraws a lot — the recall path.
 *
 * One row, and every rep holding it is stopped from disbursing at once. The stock
 * stays on their balance deliberately: material under recall still has to be
 * accounted for, and a quantity that vanished when the flag flipped is a quantity
 * nobody has to return.
 */
export async function setLotStatus(
  tx: PoolClient,
  lotId: string,
  status: LotStatus,
  reason: string | null,
): Promise<SampleLot> {
  try {
    const { rows } = await tx.query<SampleLot>(
      `UPDATE crm.sample_lot SET status = $2, status_reason = $3, updated_at = now()
        WHERE id = $1 RETURNING ${LOT_COLUMNS}`,
      [lotId, status, reason],
    );
    if (rows[0] === undefined) throw new SampleLotNotFoundError(lotId);
    return rows[0];
  } catch (err) {
    throw translateSampleError(err);
  }
}

// ---- movements ------------------------------------------------------------

interface MovementBase {
  /** Device-minted, like a visit id. Pass the id the device generated. */
  readonly id: string;
  readonly lotId: string;
  readonly repProfileId: string;
  readonly quantity: string | number;
  readonly occurredAt: Date;
  /**
   * The serials of the units moved, when the lot is controlled (0083).
   *
   * Required for a controlled lot on every movement a person makes, and refused here before
   * the database is asked, so the caller hears which serials rather than a commit-time
   * count mismatch. An acceptance and a recall carry the units the transfer moved by
   * construction, so they take none. Ignored for an ordinary lot.
   */
  readonly serials?: readonly string[];
}

async function lotIsControlled(tx: PoolClient, lotId: string): Promise<boolean> {
  const { rows } = await tx.query<{ controlled: boolean }>(
    "SELECT controlled FROM crm.sample_lot WHERE id = $1",
    [lotId],
  );
  return rows[0]?.controlled ?? false;
}

function checkSerials(
  row: { lotId: string; kind: TransactionKind; quantity: string | number },
  serials: readonly string[] | undefined,
): readonly string[] {
  const qty = Number(row.quantity);
  if (!Number.isInteger(qty)) {
    throw new ControlledUnitsError(`lot ${row.lotId} is controlled and is counted in whole units; ${row.quantity} is not one`);
  }
  if (serials === undefined || serials.length === 0) {
    throw new ControlledUnitsError(
      `lot ${row.lotId} is controlled: a ${row.kind} of ${qty} must name the serial of every unit`,
    );
  }
  const distinct = new Set(serials.map(normaliseSerial));
  if (distinct.size !== serials.length) {
    throw new ControlledUnitsError(`lot ${row.lotId}: a serial is named twice`);
  }
  const spaced = serialSpaceProblem([...distinct]);
  if (spaced !== null) {
    throw new ControlledUnitsError(`lot ${row.lotId}: serial "${spaced}" has a space inside it, and a serial has none; type it as printed`);
  }
  const collision = caseOnlyCollisions([...distinct])[0];
  if (collision !== undefined) {
    throw new ControlledUnitsError(
      `lot ${row.lotId}: ${collision[0]} and ${collision[1]} differ only in case. Serials are case-sensitive, so these would be ` +
        `two units; re-read the labels`,
    );
  }
  if (distinct.size !== qty) {
    throw new ControlledUnitsError(
      `lot ${row.lotId} is controlled: a ${row.kind} of ${qty} names ${distinct.size} serial(s)`,
    );
  }
  return [...distinct];
}

/**
 * Names the units a controlled movement moved. A receipt registers them first; every other
 * movement finds them on the lot. The database decides whether each move is allowed (0083).
 */
async function moveUnits(
  tx: PoolClient,
  tenantId: string,
  movement: SampleTransaction,
  serials: readonly string[],
  witness: string | null,
): Promise<void> {
  try {
    if (movement.kind === "receipt") {
      // A serial already on this lot is not re-registered: the movement trigger then
      // refuses it unless it is still unheld, which is what stops one pack being received twice.
      await tx.query(
        `INSERT INTO crm.sample_unit (tenant_id, lot_id, serial)
         SELECT $1, $2, s FROM unnest($3::text[]) AS s
         ON CONFLICT (tenant_id, lot_id, serial) DO NOTHING`,
        [tenantId, movement.lot_id, serials],
      );
    }
    const { rows } = await tx.query<{ id: string; serial: string }>(
      `SELECT id, serial FROM crm.sample_unit WHERE lot_id = $1 AND serial = ANY($2::text[])`,
      [movement.lot_id, serials],
    );
    if (rows.length !== serials.length) {
      const known = new Set(rows.map((r) => r.serial));
      const unknown = serials.filter((s) => !known.has(s));
      const { rows: lot } = await tx.query<{ serial: string }>(
        `SELECT serial FROM crm.sample_unit WHERE lot_id = $1 AND lower(serial) = ANY($2::text[])`,
        [movement.lot_id, unknown.map((s) => s.toLowerCase())],
      );
      throw new ControlledUnitsError(
        `lot ${movement.lot_id} has no unit with serial ${describeUnknownSerials(unknown, lot.map((r) => r.serial))}`,
      );
    }
    await tx.query(
      `INSERT INTO crm.sample_unit_movement
         (tenant_id, transaction_id, unit_id, from_status, to_status, accountable_rep_profile_id,
          witness_rep_profile_id)
       SELECT $1, $2, u, '', '', $3, $4 FROM unnest($5::uuid[]) AS u`,
      [tenantId, movement.id, movement.rep_profile_id, witness, rows.map((r) => r.id)],
    );
  } catch (err) {
    throw translateSampleError(err);
  }
}

/** The kinds that inherit their units from the transfer they settle (0083). */
const UNITS_FOLLOW: ReadonlySet<TransactionKind> = new Set(["transfer_in", "transfer_recall"]);

async function insertMovement(
  tx: PoolClient,
  tenantId: string,
  row: {
    id: string;
    lotId: string;
    repProfileId: string;
    kind: TransactionKind;
    quantity: string | number;
    occurredAt: Date;
    erpAccountId?: string | null;
    erpContactId?: string | null;
    visitId?: string | null;
    recipientName?: string | null;
    signatureSha256?: string | null;
    erpWarehouseId?: string | null;
    counterpartyRepProfileId?: string | null;
    transferOf?: string | null;
    reason?: string | null;
    issueId?: string | null;
    declaredBy?: string | null;
    serials?: readonly string[];
    witnessRepProfileId?: string | null;
  },
): Promise<SampleTransaction> {
  const controlled = await lotIsControlled(tx, row.lotId);
  const serials = controlled && !UNITS_FOLLOW.has(row.kind) ? checkSerials(row, row.serials) : null;
  try {
    const { rows } = await tx.query<SampleTransaction>(
      `INSERT INTO crm.sample_transaction
         (id, tenant_id, lot_id, rep_profile_id, kind, quantity, erp_account_id, erp_contact_id,
          visit_id, recipient_name, signature_sha256, erp_warehouse_id,
          counterparty_rep_profile_id, transfer_of, reason, occurred_at, issue_id, declared_by,
          witness_rep_profile_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       -- A redelivered offline movement collapses into the row already there
       -- rather than handing the samples out twice in the record. The device-minted
       -- id is what makes that possible; same guarantee the outbox relies on.
       ON CONFLICT (id) DO NOTHING
       RETURNING ${TX_COLUMNS}`,
      [
        row.id,
        tenantId,
        row.lotId,
        row.repProfileId,
        row.kind,
        String(row.quantity),
        row.erpAccountId ?? null,
        row.erpContactId ?? null,
        row.visitId ?? null,
        row.recipientName ?? null,
        row.signatureSha256 ?? null,
        row.erpWarehouseId ?? null,
        row.counterpartyRepProfileId ?? null,
        row.transferOf ?? null,
        row.reason ?? null,
        row.occurredAt,
        row.issueId ?? null,
        row.declaredBy ?? null,
        // On the ledger row for a destruction only (0105): the ERP's `destruction` needs a witness
        // on every destruction, not only a controlled lot's units. An expiry write-off is not
        // witnessed, so a witness passed for one stays on its units' movements, as before.
        row.kind === "destruction" ? (row.witnessRepProfileId ?? null) : null,
      ],
    );
    if (rows[0] !== undefined) {
      if (serials !== null) await moveUnits(tx, tenantId, rows[0], serials, row.witnessRepProfileId ?? null);
      return rows[0];
    }
    // The insert was a no-op, so the row already exists: return it. A replayed
    // sync must look like success, not like a conflict.
    const existing = await getTransaction(tx, row.id);
    if (existing === null) throw new Error(`movement ${row.id} neither inserted nor found`);
    return existing;
  } catch (err) {
    throw translateSampleError(err);
  }
}

/**
 * Material enters a rep's custody from ERP-controlled stock.
 *
 * This is the one movement that corresponds to something the ERP needs to know
 * about: stock has physically left the warehouse. The caller enqueues the mirrored
 * `StockMovement` (see `@crm/sample`'s `erpMirrorFor`) in the same transaction.
 */
export function receiveSamples(
  tx: PoolClient,
  tenantId: string,
  input: MovementBase & { erpWarehouseId: string } & ReceiptProvenance,
): Promise<SampleTransaction> {
  return insertMovement(tx, tenantId, {
    ...input,
    kind: "receipt",
    erpWarehouseId: input.erpWarehouseId,
    issueId: "issueId" in input ? input.issueId : null,
    declaredBy: "declaredBy" in input ? input.declaredBy : null,
    reason: "declaredBy" in input ? input.reason : null,
  });
}

/**
 * Where a receipt's stock came from (0082, ADR-0005). There is no third option.
 *
 * `issueId`: the rep is confirming an ERP issue the CRM saw — the only way stock normally
 * enters a bag. `declaredBy`: a manager or administrator records stock the ERP never issued,
 * with a reason, and may not be the rep receiving it. The database refuses a receipt that
 * says neither, so the rule does not depend on every caller remembering it.
 */
export type ReceiptProvenance =
  | { readonly issueId: string }
  | { readonly declaredBy: string; readonly reason: string };

/** Material is handed to a prescriber. Needs a recipient and a signature hash. */
export function disburseSamples(
  tx: PoolClient,
  tenantId: string,
  input: MovementBase & {
    erpAccountId: string;
    recipientName: string;
    signatureSha256: string;
    erpContactId?: string | null;
    visitId?: string | null;
  },
): Promise<SampleTransaction> {
  return insertMovement(tx, tenantId, { ...input, kind: "disbursement" });
}

/**
 * Sends material to another rep. It leaves the bag and enters in-transit.
 *
 * Notifies the RECEIVING rep in the same transaction, because they have no other reason to
 * expect it: an unaccepted transfer was previously visible only to whoever thought to look
 * at `GET /v1/samples/transfers`, and material nobody accepts sits in transit indefinitely.
 */
export async function transferOut(
  tx: PoolClient,
  tenantId: string,
  input: MovementBase & { toRepProfileId: string },
): Promise<SampleTransaction> {
  const movement = await insertMovement(tx, tenantId, {
    ...input,
    kind: "transfer_out",
    counterpartyRepProfileId: input.toRepProfileId,
  });

  const { rows } = await tx.query<{ lot_number: string; display_name: string }>(
    `SELECT l.lot_number, rp.display_name
       FROM crm.sample_lot l, crm.rep_profile rp
      WHERE l.id = $1 AND rp.id = $2`,
    [input.lotId, input.repProfileId],
  );
  const lotNumber = rows[0]?.lot_number ?? input.lotId;
  const sender = rows[0]?.display_name ?? "another rep";

  await raiseNotification(tx, tenantId, {
    recipientRepProfileId: input.toRepProfileId,
    kind: "sample_transfer_awaiting_acceptance",
    severity: "warning",
    subject: `${sender} sent you ${String(input.quantity)} of lot ${lotNumber}`,
    body:
      `${sender} transferred ${String(input.quantity)} unit(s) of lot ${lotNumber} to you. ` +
      `It stays on their balance as in-transit until you accept it.`,
    // Keyed on the transfer, so a replayed offline sync of the same transfer does not
    // notify twice.
    dedupKey: `transfer:${movement.id}:awaiting`,
    subjectTable: "crm.sample_transaction",
    subjectId: movement.id,
    payload: { lotNumber, quantity: String(input.quantity), fromRepProfileId: input.repProfileId },
  });

  return movement;
}

/**
 * Accepts a transfer. The receiving rep gains it and the sender's in-transit clears,
 * in one transaction, so the total across both never changes.
 *
 * Quantity and lot are read from the transfer rather than taken from the caller: an
 * acceptance that disagrees with what was sent is not an acceptance, and the
 * database refuses it anyway — this removes the chance to get it wrong.
 */
export async function acceptTransfer(
  tx: PoolClient,
  tenantId: string,
  input: { id: string; transferOf: string; repProfileId: string; occurredAt: Date },
): Promise<SampleTransaction> {
  const source = await getTransaction(tx, input.transferOf);
  if (source === null) {
    throw translateSampleError(new Error(`transfer_of ${input.transferOf} does not exist`));
  }
  return insertMovement(tx, tenantId, {
    id: input.id,
    lotId: source.lot_id,
    repProfileId: input.repProfileId,
    kind: "transfer_in",
    quantity: source.quantity,
    occurredAt: input.occurredAt,
    counterpartyRepProfileId: source.rep_profile_id,
    transferOf: input.transferOf,
  });
}

/** Material goes back into ERP stock. Mirrored to the ERP as a `receipt`. */
export function returnToWarehouse(
  tx: PoolClient,
  tenantId: string,
  input: MovementBase & { erpWarehouseId: string; reason?: string | null },
): Promise<SampleTransaction> {
  return insertMovement(tx, tenantId, { ...input, kind: "return_to_warehouse" });
}

/** Witnessed destruction, or a write-off of expired stock. Both need a reason. */
export function writeOff(
  tx: PoolClient,
  tenantId: string,
  input: MovementBase & {
    kind: "destruction" | "expiry_writeoff";
    reason: string;
    /** For a controlled lot's destruction: the second person who saw it (0083). */
    witnessRepProfileId?: string | null;
  },
): Promise<SampleTransaction> {
  return insertMovement(tx, tenantId, input);
}

/** A correction. The ledger is append-only, so this is how a mistake is fixed. */
export function adjust(
  tx: PoolClient,
  tenantId: string,
  input: MovementBase & { direction: "in" | "out"; reason: string },
): Promise<SampleTransaction> {
  return insertMovement(tx, tenantId, {
    ...input,
    kind: input.direction === "in" ? "adjustment_in" : "adjustment_out",
  });
}

// ---- reads ----------------------------------------------------------------

export async function getTransaction(tx: PoolClient, id: string): Promise<SampleTransaction | null> {
  const { rows } = await tx.query<SampleTransaction>(
    `SELECT ${TX_COLUMNS} FROM crm.sample_transaction WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function holdingsFor(
  tx: PoolClient,
  repProfileId: string,
  opts: { includeEmpty?: boolean } = {},
): Promise<readonly SampleHolding[]> {
  const { rows } = await tx.query<SampleHolding>(
    `SELECT h.rep_profile_id, h.lot_id, l.erp_item_id::text AS erp_item_id, l.lot_number,
            l.expiry_date::text AS expiry_date, l.material_kind, l.controlled,
            h.quantity_on_hand::text AS quantity_on_hand,
            h.quantity_in_transit::text AS quantity_in_transit,
            h.last_movement_at, h.last_counted_at,
            -- Where it came from, read off the ledger rather than stored on the balance:
            -- the receipt is the fact, and a column here would be a second copy of it that
            -- could disagree. The LAST receipt, because a lot can be topped up from a
            -- different depot and the most recent one is the live relationship.
            (SELECT t.erp_warehouse_id::text
               FROM crm.sample_transaction t
              WHERE t.rep_profile_id = h.rep_profile_id
                AND t.lot_id = h.lot_id
                AND t.kind = 'receipt'
                AND t.erp_warehouse_id IS NOT NULL
              ORDER BY t.occurred_at DESC, t.recorded_at DESC
              LIMIT 1) AS last_received_from
       FROM crm.sample_holding h
       JOIN crm.sample_lot l ON l.id = h.lot_id
      WHERE h.rep_profile_id = $1
        AND ($2::boolean OR h.quantity_on_hand > 0 OR h.quantity_in_transit > 0)
      ORDER BY l.expiry_date NULLS LAST, l.lot_number`,
    [repProfileId, opts.includeEmpty ?? false],
  );
  return rows;
}

/**
 * A ledger row as a person reads it: the lot by its number and both reps by name.
 *
 * Read here rather than resolved on a device, because the device can only name what it holds
 * or knows: a lot it has since handed out in full, the sender of a transfer it accepted, or —
 * on a manager's audit of a rep's ledger — anything at all, would otherwise read as an id.
 */
export interface LedgerRow extends SampleTransaction {
  readonly lot_number: string;
  readonly erp_item_id: string;
  readonly rep_name: string;
  readonly counterparty_name: string | null;
}

export async function ledgerFor(
  tx: PoolClient,
  opts: { repProfileId?: string; lotId?: string; erpAccountId?: string; limit?: number } = {},
): Promise<readonly LedgerRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const { rows } = await tx.query<LedgerRow>(
    `SELECT ${TX_COLUMNS},
            (SELECT l.lot_number FROM crm.sample_lot l WHERE l.id = t.lot_id) AS lot_number,
            (SELECT l.erp_item_id::text FROM crm.sample_lot l WHERE l.id = t.lot_id) AS erp_item_id,
            (SELECT r.display_name FROM crm.rep_profile r WHERE r.id = t.rep_profile_id) AS rep_name,
            (SELECT r.display_name FROM crm.rep_profile r WHERE r.id = t.counterparty_rep_profile_id) AS counterparty_name
       FROM crm.sample_transaction t
      WHERE ($1::uuid IS NULL OR rep_profile_id = $1 OR counterparty_rep_profile_id = $1)
        AND ($2::uuid IS NULL OR lot_id = $2)
        AND ($3::text IS NULL OR erp_account_id::text = $3)
      ORDER BY occurred_at DESC, recorded_at DESC
      LIMIT ${limit}`,
    [opts.repProfileId ?? null, opts.lotId ?? null, opts.erpAccountId ?? null],
  );
  return rows;
}

/** Transfers this rep sent that nobody has accepted. The "where is my material" query. */
export async function outstandingTransfers(
  tx: PoolClient,
  repProfileId: string,
): Promise<readonly SampleTransaction[]> {
  const { rows } = await tx.query<SampleTransaction>(
    `SELECT ${TX_COLUMNS} FROM crm.sample_transaction t
      WHERE t.kind = 'transfer_out'
        AND (t.rep_profile_id = $1 OR t.counterparty_rep_profile_id = $1)
        AND NOT EXISTS (SELECT 1 FROM crm.sample_transaction a WHERE a.transfer_of = t.id)
      ORDER BY t.occurred_at`,
    [repProfileId],
  );
  return rows;
}

export async function expiringHoldings(
  tx: PoolClient,
  opts: { repProfileId?: string | null; withinDays?: number; asOf?: string } = {},
): Promise<readonly ExpiringHolding[]> {
  const { rows } = await tx.query<ExpiringHolding>(
    `SELECT rep_profile_id, lot_id, erp_item_id, lot_number, expiry_date::text AS expiry_date,
            days_remaining, quantity_on_hand::text AS quantity_on_hand
       FROM crm.expiring_sample_holdings($1, $2, COALESCE($3::date, CURRENT_DATE))`,
    [opts.repProfileId ?? null, opts.withinDays ?? 60, opts.asOf ?? null],
  );
  return rows;
}

// ---- counts ---------------------------------------------------------------

export interface SampleCount {
  readonly id: string;
  readonly rep_profile_id: string;
  readonly counted_by: string;
  readonly status: "open" | "awaiting_approval" | "committed" | "cancelled";
  readonly counted_at: Date;
  readonly committed_at: Date | null;
  readonly note: string | null;
}

/**
 * Opens a count — with an id the caller may have minted itself.
 *
 * A count is the one custody document whose purpose is to happen away from a desk, and
 * `POST /v1/samples/counts/:id/lines` needs the id in its path. Without a device-minted id
 * a rep with no signal cannot start one at all, which is why this takes an optional `id`
 * like every other movement in this package.
 *
 * And because it does, a REPLAY has to collapse: a queue that cannot tell a lost reply from
 * a refusal will send the same open twice. `ON CONFLICT DO NOTHING` returns no row, so the
 * existing one is read back — the row that is there is the answer, whoever wrote it.
 */
export async function openCount(
  tx: PoolClient,
  tenantId: string,
  input: { id?: string; repProfileId: string; countedBy: string; countedAt: Date; note?: string | null },
): Promise<SampleCount> {
  try {
    const { rows } = await tx.query<SampleCount>(
      `INSERT INTO crm.sample_count (id, tenant_id, rep_profile_id, counted_by, counted_at, note)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING
       RETURNING id, rep_profile_id, counted_by, status, counted_at, committed_at, note`,
      [input.id ?? null, tenantId, input.repProfileId, input.countedBy, input.countedAt, input.note ?? null],
    );
    const inserted = rows[0];
    if (inserted !== undefined) return inserted;
    // The conflict path. Read back rather than reporting a duplicate: the second open of
    // one count is the same request arriving twice, and the row already there is what both
    // of them asked for.
    const existing = input.id === undefined ? null : await getCount(tx, input.id);
    if (existing === null) {
      throw new SampleCountError(`sample count ${input.id ?? "(unnamed)"} could not be opened or read back`);
    }
    return existing;
  } catch (err) {
    throw translateSampleError(err);
  }
}

/**
 * Records a counted quantity, snapshotting the balance as it stands now.
 *
 * `expected_quantity` is captured here rather than at commit time so the variance a
 * reviewer approves is the variance the counter saw. Recomputing it later would
 * silently absorb anything that moved in between — which is exactly the movement
 * worth looking at.
 */
export async function recordCountLine(
  tx: PoolClient,
  tenantId: string,
  input: {
    countId: string;
    lotId: string;
    countedQuantity: string | number;
    /**
     * What the counter was SHOWN, when the counter was a device.
     *
     * Kept beside the server's own snapshot rather than over it (0056). A count taken
     * offline snapshots a balance that is hours old by the time the line arrives, so the
     * two numbers can honestly differ — and a client allowed to overwrite the server's
     * figure could make any variance vanish from review while the ledger still wrote the
     * adjustment.
     */
    deviceExpectedQuantity?: string | number | null;
  },
): Promise<{
  readonly lot_id: string;
  readonly counted_quantity: string;
  readonly expected_quantity: string;
  readonly device_expected_quantity: string | null;
}> {
  if (await lotIsControlled(tx, input.lotId)) {
    // A number is not a finding for a controlled lot: which units were seen is (0083).
    throw new ControlledUnitsError(
      `lot ${input.lotId} is controlled: count it by naming the serials seen, not by a quantity`,
    );
  }
  try {
    const { rows } = await tx.query<{
      lot_id: string;
      counted_quantity: string;
      expected_quantity: string;
      device_expected_quantity: string | null;
    }>(
      `INSERT INTO crm.sample_count_line
         (tenant_id, count_id, lot_id, counted_quantity, expected_quantity, device_expected_quantity)
       SELECT $1, $2, $3, $4,
              COALESCE((SELECT h.quantity_on_hand FROM crm.sample_holding h
                         JOIN crm.sample_count c ON c.id = $2
                        WHERE h.rep_profile_id = c.rep_profile_id AND h.lot_id = $3), 0),
              $5
       ON CONFLICT (count_id, lot_id) DO UPDATE
         SET counted_quantity = EXCLUDED.counted_quantity,
             device_expected_quantity = EXCLUDED.device_expected_quantity
       RETURNING lot_id, counted_quantity::text AS counted_quantity,
                 expected_quantity::text AS expected_quantity,
                 device_expected_quantity::text AS device_expected_quantity`,
      [
        tenantId,
        input.countId,
        input.lotId,
        String(input.countedQuantity),
        input.deviceExpectedQuantity === undefined || input.deviceExpectedQuantity === null
          ? null
          : String(input.deviceExpectedQuantity),
      ],
    );
    return rows[0]!;
  } catch (err) {
    throw translateSampleError(err);
  }
}

/**
 * Counts a controlled lot by the units seen (0083).
 *
 * Replaces any earlier answer for the lot, because a count line is the counter's current
 * finding and a re-scan is a correction. Refuses a serial the counted rep is not
 * accountable for: a count can find a unit missing, never declare one into custody — that
 * would be the self-declared stock ADR-0005 forbids, arriving through a count instead of a
 * receipt.
 */
export async function recordCountUnits(
  tx: PoolClient,
  tenantId: string,
  input: { countId: string; lotId: string; serials: readonly string[] },
): Promise<{ readonly lot_id: string; readonly seen: number; readonly accountable: number }> {
  if (!(await lotIsControlled(tx, input.lotId))) {
    throw new ControlledUnitsError(`lot ${input.lotId} is not controlled: count it by quantity`);
  }
  const serials = [...new Set(input.serials.map(normaliseSerial))];
  const count = await getCount(tx, input.countId);
  if (count === null) throw new SampleCountError(`no sample count ${input.countId}`);
  if (count.status !== "open") throw new SampleCountError(`sample count ${input.countId} is ${count.status}, not open`);
  const { rows: units } = await tx.query<{ id: string; serial: string }>(
    `SELECT id, serial FROM crm.sample_unit
      WHERE lot_id = $1 AND holder_rep_profile_id = $2 AND status = 'held'`,
    [input.lotId, count.rep_profile_id],
  );
  const bySerial = new Map(units.map((u) => [u.serial, u.id]));
  const strangers = serials.filter((s) => !bySerial.has(s));
  if (strangers.length > 0) {
    throw new ControlledUnitsError(
      `serial ${describeUnknownSerials(strangers, bySerial.keys())} is not a unit this rep is accountable for on lot ${input.lotId}; a count cannot add a controlled unit`,
    );
  }
  try {
    await recordCountLineRow(tx, tenantId, input.countId, input.lotId, serials.length);
    await tx.query("DELETE FROM crm.sample_count_unit WHERE count_id = $1 AND unit_id IN (SELECT id FROM crm.sample_unit WHERE lot_id = $2)", [
      input.countId,
      input.lotId,
    ]);
    await tx.query(
      `INSERT INTO crm.sample_count_unit (tenant_id, count_id, unit_id)
       SELECT $1, $2, u FROM unnest($3::uuid[]) AS u`,
      [tenantId, input.countId, serials.map((s) => bySerial.get(s)!)],
    );
  } catch (err) {
    throw translateSampleError(err);
  }
  return { lot_id: input.lotId, seen: serials.length, accountable: units.length };
}

async function recordCountLineRow(
  tx: PoolClient,
  tenantId: string,
  countId: string,
  lotId: string,
  counted: number,
): Promise<void> {
  await tx.query(
    `INSERT INTO crm.sample_count_line (tenant_id, count_id, lot_id, counted_quantity, expected_quantity)
     SELECT $1, $2, $3, $4,
            COALESCE((SELECT h.quantity_on_hand FROM crm.sample_holding h
                       JOIN crm.sample_count c ON c.id = $2
                      WHERE h.rep_profile_id = c.rep_profile_id AND h.lot_id = $3), 0)
     ON CONFLICT (count_id, lot_id) DO UPDATE SET counted_quantity = EXCLUDED.counted_quantity`,
    [tenantId, countId, lotId, counted],
  );
}

/** Which units a count saw, per controlled lot. */
export async function countUnits(
  tx: PoolClient,
  countId: string,
): Promise<readonly { readonly lot_id: string; readonly serial: string }[]> {
  const { rows } = await tx.query<{ lot_id: string; serial: string }>(
    `SELECT u.lot_id, u.serial FROM crm.sample_count_unit cu JOIN crm.sample_unit u ON u.id = cu.unit_id
      WHERE cu.count_id = $1 ORDER BY u.lot_id, u.serial`,
    [countId],
  );
  return rows;
}

/**
 * Commits a count: one adjustment per discrepancy, written through the ledger.
 *
 * Returns how many adjustments it wrote. The balance afterwards still equals the sum
 * of its movements, which is the property that makes the count auditable rather than
 * a quiet correction.
 *
 * Safe to call twice (0056). A count that is already committed answers with the number of
 * adjustments it wrote the first time, read back from `count_id`, because an offline queue
 * cannot distinguish a lost reply from a refusal — and being told a committed count was
 * refused is the one failure where the screen and the ledger disagree and the rep believes
 * the screen. A CANCELLED count still refuses: that is a repeat of nothing.
 */
export async function commitCount(tx: PoolClient, countId: string): Promise<number> {
  try {
    const { rows } = await tx.query<{ written: number }>(`SELECT crm.commit_sample_count($1) AS written`, [countId]);
    return rows[0]!.written;
  } catch (err) {
    throw translateSampleError(err);
  }
}

/**
 * Abandons a count, and says so the same way however many times it is asked.
 *
 * Idempotent for the same reason the commit is (0056): an offline queue cannot tell a lost
 * reply from a refusal, and a cancel is the only way out of a count whose line was refused
 * permanently — that count stays OPEN, `uq_sample_count_one_open` refuses every later
 * count for that rep, and a rep whose exit route answered 409 on the retry would be stuck
 * for good with no action left that works.
 *
 * A COMMITTED count still refuses. Cancelling it would claim to withdraw findings that are
 * already adjustments in the ledger.
 */
export async function cancelCount(tx: PoolClient, countId: string): Promise<void> {
  const { rowCount } = await tx.query(
    // A count waiting for approval may be cancelled too; its request is withdrawn by the trigger
    // that guards the count's states (0180).
    `UPDATE crm.sample_count SET status = 'cancelled' WHERE id = $1 AND status IN ('open', 'awaiting_approval')`,
    [countId],
  );
  if ((rowCount ?? 0) > 0) return;
  const existing = await getCount(tx, countId);
  if (existing === null) throw new SampleCountError(`no sample count ${countId}`);
  // Already cancelled: the same request arriving twice, and the row already says what both
  // of them asked for.
  if (existing.status === "cancelled") return;
  throw new SampleCountError(`sample count ${countId} is ${existing.status}, not open`);
}

export async function getCount(tx: PoolClient, countId: string): Promise<SampleCount | null> {
  const { rows } = await tx.query<SampleCount>(
    `SELECT id, rep_profile_id, counted_by, status, counted_at, committed_at, note
       FROM crm.sample_count WHERE id = $1`,
    [countId],
  );
  return rows[0] ?? null;
}

export interface TeamExpiringHolding extends ExpiringHolding {
  readonly display_name: string;
}

export interface TeamExposure {
  readonly rep_profile_id: string;
  readonly display_name: string;
  readonly lots_held: number;
  readonly units_on_hand: string;
  readonly units_in_transit: string;
  readonly earliest_expiry: string | null;
  readonly expired_lots: number;
  /** Null means never counted — a stronger finding than an old date. */
  readonly last_counted_at: Date | null;
}

/** Expiring stock across a manager's team. Scoped in SQL by `crm.managed_rep_ids`. */
export async function teamExpiringHoldings(
  tx: PoolClient,
  managerRepProfileId: string,
  opts: { withinDays?: number; asOf?: string } = {},
): Promise<readonly TeamExpiringHolding[]> {
  const { rows } = await tx.query<TeamExpiringHolding>(
    `SELECT rep_profile_id, display_name, lot_id, erp_item_id, lot_number,
            expiry_date::text AS expiry_date, days_remaining,
            quantity_on_hand::text AS quantity_on_hand
       FROM crm.team_expiring_holdings($1, $2, COALESCE($3::date, CURRENT_DATE))`,
    [managerRepProfileId, opts.withinDays ?? 60, opts.asOf ?? null],
  );
  return rows;
}

/**
 * Custody exposure per rep: what they hold, what is expired, and when their bag was
 * last counted.
 *
 * Ordered by `last_counted_at` with nulls first, so whoever has never been counted is
 * at the top rather than sorted as though they were counted long ago.
 */
export async function teamExposure(
  tx: PoolClient,
  managerRepProfileId: string,
  opts: { asOf?: string } = {},
): Promise<readonly TeamExposure[]> {
  const { rows } = await tx.query<TeamExposure>(
    `SELECT rep_profile_id, display_name, lots_held,
            units_on_hand::text AS units_on_hand,
            units_in_transit::text AS units_in_transit,
            earliest_expiry::text AS earliest_expiry,
            expired_lots, last_counted_at
       FROM crm.team_sample_exposure($1, COALESCE($2::date, CURRENT_DATE))`,
    [managerRepProfileId, opts.asOf ?? null],
  );
  return rows;
}

export interface SampleCountLine {
  readonly lot_id: string;
  readonly lot_number: string;
  readonly counted_quantity: string;
  readonly expected_quantity: string;
  readonly variance: string;
  /** What the device showed the counter, null for a count taken at a desk (0056). */
  readonly device_expected_quantity: string | null;
  /**
   * Counted minus what the DEVICE showed — the variance the counter actually saw, which
   * for an offline count is a different number from `variance` and the one they could have
   * acted on at the time. Null when the device sent nothing.
   */
  readonly device_variance: string | null;
}

/**
 * A count's lines with the variance a reviewer approves, computed once in SQL.
 *
 * Two variances, not one, and the pair is the point (0056): `variance` is against the
 * balance the server snapshotted when the line arrived, `device_variance` against what the
 * counter was looking at. A count taken at a desk has them equal; a count taken in a car
 * park and synced that evening may not, and the gap between them is a real finding — it is
 * everything that moved while the count was in a bag.
 */
export async function countLines(tx: PoolClient, countId: string): Promise<readonly SampleCountLine[]> {
  const { rows } = await tx.query<SampleCountLine>(
    `SELECT cl.lot_id, l.lot_number,
            cl.counted_quantity::text AS counted_quantity,
            cl.expected_quantity::text AS expected_quantity,
            (cl.counted_quantity - cl.expected_quantity)::text AS variance,
            cl.device_expected_quantity::text AS device_expected_quantity,
            (cl.counted_quantity - cl.device_expected_quantity)::text AS device_variance
       FROM crm.sample_count_line cl
       JOIN crm.sample_lot l ON l.id = cl.lot_id
      WHERE cl.count_id = $1
      ORDER BY l.lot_number`,
    [countId],
  );
  return rows;
}

export async function listCounts(
  tx: PoolClient,
  opts: { repProfileId?: string; status?: "open" | "awaiting_approval" | "committed" | "cancelled" } = {},
): Promise<readonly SampleCount[]> {
  const { rows } = await tx.query<SampleCount>(
    `SELECT id, rep_profile_id, counted_by, status, counted_at, committed_at, note
       FROM crm.sample_count
      WHERE ($1::uuid IS NULL OR rep_profile_id = $1)
        AND ($2::text IS NULL OR status = $2)
      ORDER BY counted_at DESC`,
    [opts.repProfileId ?? null, opts.status ?? null],
  );
  return rows;
}

export interface DisposalObligation {
  readonly id: string;
  readonly rep_profile_id: string;
  readonly display_name: string;
  readonly lot_id: string;
  readonly erp_item_id: string;
  readonly lot_number: string;
  readonly material_kind: MaterialKind;
  readonly expired_on: string;
  readonly discovered_on: string;
  readonly due_by: string;
  /** Positive once past the deadline, negative while there is still time. */
  readonly days_overdue: number;
  readonly status: "open" | "overdue";
  readonly quantity_on_hand: string;
}

/** One rep's outstanding disposals, soonest deadline first. */
export async function openObligations(
  tx: PoolClient,
  repProfileId: string,
  opts: { asOf?: string } = {},
): Promise<readonly DisposalObligation[]> {
  const { rows } = await tx.query<DisposalObligation>(
    `SELECT id, rep_profile_id, display_name, lot_id, erp_item_id, lot_number, material_kind,
            expired_on::text AS expired_on, discovered_on::text AS discovered_on,
            due_by::text AS due_by, days_overdue, status,
            quantity_on_hand::text AS quantity_on_hand
       FROM crm.open_disposal_obligations($1, COALESCE($2::date, CURRENT_DATE))`,
    [repProfileId, opts.asOf ?? null],
  );
  return rows;
}

/**
 * Outstanding disposals across a manager's team.
 *
 * Scoped by `crm.managed_rep_ids` inside the query, like every other team read — not by
 * filtering a rep id afterwards.
 */
export async function teamObligations(
  tx: PoolClient,
  managerRepProfileId: string,
  opts: { asOf?: string } = {},
): Promise<readonly DisposalObligation[]> {
  const { rows } = await tx.query<DisposalObligation>(
    `SELECT o.id, o.rep_profile_id, o.display_name, o.lot_id, o.erp_item_id, o.lot_number,
            o.material_kind, o.expired_on::text AS expired_on,
            o.discovered_on::text AS discovered_on, o.due_by::text AS due_by,
            o.days_overdue, o.status, o.quantity_on_hand::text AS quantity_on_hand
       FROM crm.open_disposal_obligations(NULL, COALESCE($2::date, CURRENT_DATE)) o
      WHERE o.rep_profile_id IN (
              SELECT rep_profile_id FROM crm.managed_rep_ids($1, COALESCE($2::date, CURRENT_DATE))
            )
      ORDER BY o.due_by, o.display_name`,
    [managerRepProfileId, opts.asOf ?? null],
  );
  return rows;
}
