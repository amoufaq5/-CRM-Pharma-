import type { PoolClient } from "pg";

/**
 * Reads over controlled units (0083). Writes go through the ledger in `store.ts`: a unit
 * moves only because a custody movement named it, so there is no "move a unit" call here.
 */

export type UnitStatus =
  | "registered"
  | "held"
  | "in_transit"
  | "disbursed"
  | "returned"
  | "destroyed"
  | "written_off"
  | "missing";

export interface SampleUnit {
  readonly id: string;
  readonly lot_id: string;
  readonly lot_number: string;
  readonly serial: string;
  readonly status: UnitStatus;
  readonly holder_rep_profile_id: string | null;
  readonly holder_name: string | null;
  readonly updated_at: Date;
}

export interface UnitMovement {
  readonly transaction_id: string;
  readonly kind: string;
  readonly from_status: string;
  readonly to_status: string;
  readonly accountable_rep_profile_id: string;
  readonly accountable_name: string;
  readonly witness_rep_profile_id: string | null;
  readonly witness_name: string | null;
  readonly erp_account_id: string | null;
  readonly recipient_name: string | null;
  readonly occurred_at: Date;
}

const UNIT_COLUMNS = `u.id, u.lot_id, l.lot_number, u.serial, u.status, u.holder_rep_profile_id,
  rp.display_name AS holder_name, u.updated_at`;

/** The controlled units a rep answers for, optionally of one lot or in one state. */
export async function unitsFor(
  tx: PoolClient,
  opts: { repProfileId?: string; lotId?: string; status?: UnitStatus } = {},
): Promise<readonly SampleUnit[]> {
  const { rows } = await tx.query<SampleUnit>(
    `SELECT ${UNIT_COLUMNS}
       FROM crm.sample_unit u
       JOIN crm.sample_lot l ON l.id = u.lot_id
       LEFT JOIN crm.rep_profile rp ON rp.id = u.holder_rep_profile_id
      WHERE ($1::uuid IS NULL OR u.holder_rep_profile_id = $1)
        AND ($2::uuid IS NULL OR u.lot_id = $2)
        AND ($3::text IS NULL OR u.status = $3)
      ORDER BY l.lot_number, u.serial
      LIMIT 1000`,
    [opts.repProfileId ?? null, opts.lotId ?? null, opts.status ?? null],
  );
  return rows;
}

export async function getUnit(tx: PoolClient, unitId: string): Promise<SampleUnit | null> {
  const { rows } = await tx.query<SampleUnit>(
    `SELECT ${UNIT_COLUMNS}
       FROM crm.sample_unit u
       JOIN crm.sample_lot l ON l.id = u.lot_id
       LEFT JOIN crm.rep_profile rp ON rp.id = u.holder_rep_profile_id
      WHERE u.id = $1`,
    [unitId],
  );
  return rows[0] ?? null;
}

/**
 * Where one unit has been, in order — the answer an inspector asks for by serial.
 *
 * Each step names the person accountable after it and, for a destruction, the witness. A
 * hand-over names the prescriber's account and the recipient the signature belongs to.
 */
export async function unitHistory(tx: PoolClient, unitId: string): Promise<readonly UnitMovement[]> {
  const { rows } = await tx.query<UnitMovement>(
    `SELECT m.transaction_id, t.kind, m.from_status, m.to_status,
            m.accountable_rep_profile_id, a.display_name AS accountable_name,
            m.witness_rep_profile_id, w.display_name AS witness_name,
            t.erp_account_id::text AS erp_account_id, t.recipient_name, t.occurred_at
       FROM crm.sample_unit_movement m
       JOIN crm.sample_transaction t ON t.id = m.transaction_id
       JOIN crm.rep_profile a ON a.id = m.accountable_rep_profile_id
       LEFT JOIN crm.rep_profile w ON w.id = m.witness_rep_profile_id
      WHERE m.unit_id = $1
      ORDER BY t.occurred_at, m.recorded_at`,
    [unitId],
  );
  return rows;
}

/** The units one movement moved. */
export async function unitsOfMovement(
  tx: PoolClient,
  transactionId: string,
): Promise<readonly { readonly unit_id: string; readonly serial: string; readonly to_status: string }[]> {
  const { rows } = await tx.query<{ unit_id: string; serial: string; to_status: string }>(
    `SELECT m.unit_id, u.serial, m.to_status
       FROM crm.sample_unit_movement m JOIN crm.sample_unit u ON u.id = m.unit_id
      WHERE m.transaction_id = $1 ORDER BY u.serial`,
    [transactionId],
  );
  return rows;
}
