import type { PoolClient } from "pg";

import { raiseForSupervisors, raiseNotification } from "@crm/notify";

import { SampleIssueError, translateSampleError } from "./errors.js";
import { getLot, getTransaction, receiveSamples, registerLot, type MaterialKind, type SampleLot, type SampleTransaction } from "./store.js";

/**
 * Stock a rep holds is stock the ERP issued to them (ADR-0005).
 *
 * The warehouse moves samples into a rep's ERP location; the CRM polls for that movement
 * (the ERP cannot push, ADR-0002) and records a pending ISSUE; the rep confirms what
 * physically arrived, or reports how it differs; a manager resolves a difference. A rep
 * never declares stock into their own bag — the database refuses a receipt that names
 * neither an issue nor a different person who declared it (0082).
 *
 * The ERP's `StockMovement` has no lot, no expiry and no serial (ADR-0005, ERP follow-up F1),
 * so the issuing warehouse writes the lot and expiry into the movement's free-text `reason`
 * in one fixed shape, `lot:<number> exp:<YYYY-MM-DD>`. A movement that does not carry them
 * is still recorded — the rep's location really did receive stock — but waits, as
 * `awaiting_lot`, for a manager to name the lot before anyone can receive it.
 */

export type IssueStatus = "awaiting_lot" | "awaiting_receipt" | "received" | "disputed" | "resolved";
export type DiscrepancyKind = "short" | "damaged" | "wrong_lot" | "wrong_expiry";
export type IssueResolution = "accept_reported" | "confirm_issued" | "nothing_received";

export const DISCREPANCY_KINDS: readonly DiscrepancyKind[] = ["short", "damaged", "wrong_lot", "wrong_expiry"];
export const ISSUE_RESOLUTIONS: readonly IssueResolution[] = ["accept_reported", "confirm_issued", "nothing_received"];

export interface SampleIssue {
  readonly id: string;
  readonly erp_movement_id: string;
  readonly rep_profile_id: string;
  readonly rep_name: string;
  readonly erp_location_id: string;
  readonly erp_item_id: string;
  readonly quantity: string;
  readonly issued_at: Date;
  readonly source_erp_warehouse_id: string | null;
  readonly erp_reference: string | null;
  readonly lot_number: string | null;
  readonly expiry_date: string | null;
  readonly lot_id: string | null;
  readonly controlled: boolean;
  /** The lot's kind, once the issue has a lot; null while a manager has still to name it. */
  readonly material_kind: string | null;
  readonly lot_note: string | null;
  readonly status: IssueStatus;
  readonly confirmed_at: Date | null;
  readonly discrepancy_kind: DiscrepancyKind | null;
  readonly discrepancy_received_quantity: string | null;
  readonly observed_lot_number: string | null;
  readonly observed_expiry_date: string | null;
  readonly discrepancy_note: string | null;
  readonly disputed_at: Date | null;
  readonly resolution: IssueResolution | null;
  readonly resolved_quantity: string | null;
  readonly resolution_note: string | null;
  readonly resolved_by: string | null;
  readonly resolved_at: Date | null;
  readonly discovered_at: Date;
}

const ISSUE_COLUMNS = `i.id, i.erp_movement_id::text AS erp_movement_id, i.rep_profile_id, rp.display_name AS rep_name,
  i.erp_location_id::text AS erp_location_id, i.erp_item_id::text AS erp_item_id, i.quantity::text AS quantity,
  i.issued_at, i.source_erp_warehouse_id::text AS source_erp_warehouse_id, i.erp_reference,
  i.lot_number, i.expiry_date::text AS expiry_date, i.lot_id, COALESCE(l.controlled, false) AS controlled,
  l.material_kind,
  i.lot_note, i.status, i.confirmed_at, i.discrepancy_kind,
  i.discrepancy_received_quantity::text AS discrepancy_received_quantity,
  i.observed_lot_number, i.observed_expiry_date::text AS observed_expiry_date, i.discrepancy_note, i.disputed_at,
  i.resolution, i.resolved_quantity::text AS resolved_quantity, i.resolution_note, i.resolved_by, i.resolved_at,
  i.discovered_at`;

const ISSUE_FROM = `crm.sample_issue i
  JOIN crm.rep_profile rp ON rp.id = i.rep_profile_id
  LEFT JOIN crm.sample_lot l ON l.id = i.lot_id`;

// ---- the reason convention -------------------------------------------------

const LOT_PATTERN = /\blot[:=]\s*([A-Za-z0-9._/-]{1,64})/i;
const EXPIRY_PATTERN = /\bexp(?:iry)?[:=]\s*(\d{4}-\d{2}-\d{2})\b/i;

/**
 * Reads the lot and expiry the issuing warehouse wrote into `StockMovement.reason`.
 *
 * Both or nothing: a lot number with no expiry cannot register a drug lot (0017 refuses a
 * drug sample with no expiry), and an expiry with no lot names nothing. A calendar date that
 * does not exist (`2027-02-30`) is refused rather than rolled over.
 */
export function parseIssueReason(reason: string | null | undefined): { lotNumber: string; expiryDate: string } | null {
  if (reason === null || reason === undefined) return null;
  const lot = LOT_PATTERN.exec(reason)?.[1];
  const exp = EXPIRY_PATTERN.exec(reason)?.[1];
  if (lot === undefined || exp === undefined) return null;
  const d = new Date(`${exp}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== exp) return null;
  return { lotNumber: lot, expiryDate: exp };
}

// ---- ingest ----------------------------------------------------------------

/** One ERP `StockMovement`, as the ACL reads it. */
export interface ErpStockMovementRow {
  readonly id: string;
  readonly warehouse_id: string;
  readonly item_id: string;
  readonly movement_type: string;
  readonly quantity: string | number;
  readonly reference: string | null;
  readonly reason: string | null;
  readonly occurred_at: string | Date;
}

export interface IngestResult {
  /** Movements the CRM had not seen before. */
  readonly recorded: number;
  /** Issues created, by the status they were created in. */
  readonly awaitingReceipt: number;
  readonly awaitingLot: number;
}

/**
 * Records what the ERP did at one rep's stock location, and turns each arrival into an issue.
 *
 * Every movement is kept (`crm.sample_erp_movement`), departures included, because the
 * reconciliation compares both directions. Only a `transfer_in` — stock arriving at the
 * rep's location — becomes an issue: that is the shape a warehouse issue takes in the ERP
 * (a `transfer_out` from the depot and a `transfer_in` to the rep, one reference), and a
 * `receipt` or `adjustment` at a rep location is somebody bypassing that, which the
 * reconciliation reports rather than this pretending it was an issue.
 *
 * `sources` maps a reference to the depot whose `transfer_out` carried it; the poller finds
 * it with a search because the ERP links the two halves of a transfer only by that text
 * (ERP follow-up F3). An issue whose source was not found is still created — the stock is
 * at the rep's location either way — and the reconciliation reports it as unpaired.
 *
 * Idempotent: a movement already recorded changes nothing, so a poll may overlap the last one.
 */
export async function ingestLocationMovements(
  tx: PoolClient,
  tenantId: string,
  input: {
    readonly repProfileId: string;
    readonly erpLocationId: string;
    readonly movements: readonly ErpStockMovementRow[];
    readonly sources?: ReadonlyMap<string, string>;
    readonly now?: Date;
  },
): Promise<IngestResult> {
  let recorded = 0;
  let awaitingReceipt = 0;
  let awaitingLot = 0;
  for (const m of input.movements) {
    const { rowCount } = await tx.query(
      `INSERT INTO crm.sample_erp_movement
         (tenant_id, erp_movement_id, erp_warehouse_id, erp_item_id, movement_type, quantity,
          reference, reason, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (tenant_id, erp_movement_id) DO UPDATE SET last_seen_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [
        tenantId,
        m.id,
        m.warehouse_id,
        m.item_id,
        m.movement_type,
        String(m.quantity),
        m.reference,
        m.reason,
        new Date(m.occurred_at),
      ],
    );
    void rowCount;
    if (m.movement_type !== "transfer_in" || m.warehouse_id !== input.erpLocationId) continue;
    const exists = await tx.query("SELECT 1 FROM crm.sample_issue WHERE erp_movement_id = $1", [m.id]);
    if (exists.rowCount !== 0) continue;
    recorded += 1;
    const issue = await createIssue(tx, tenantId, input, m);
    if (issue.status === "awaiting_receipt") awaitingReceipt += 1;
    else awaitingLot += 1;
  }
  return { recorded, awaitingReceipt, awaitingLot };
}

async function createIssue(
  tx: PoolClient,
  tenantId: string,
  input: { repProfileId: string; erpLocationId: string; sources?: ReadonlyMap<string, string>; now?: Date },
  m: ErpStockMovementRow,
): Promise<{ id: string; status: IssueStatus }> {
  const parsed = parseIssueReason(m.reason);
  let lot: SampleLot | null = null;
  let note: string | null = null;
  const today = (input.now ?? new Date()).toISOString().slice(0, 10);
  if (parsed === null) {
    note = "the ERP movement does not carry the lot and expiry (expected `lot:<number> exp:<YYYY-MM-DD>` in its reason)";
  } else if (parsed.expiryDate < today) {
    note = `the ERP movement names lot ${parsed.lotNumber}, which expired on ${parsed.expiryDate}`;
  } else {
    const found = await findOrInheritLot(tx, tenantId, m.item_id, parsed.lotNumber, parsed.expiryDate);
    if (found.lot !== null) lot = found.lot;
    else note = found.note;
  }

  const qty = Number(m.quantity);
  const { rows } = await tx.query<{ id: string; status: IssueStatus }>(
    `INSERT INTO crm.sample_issue
       (tenant_id, erp_movement_id, rep_profile_id, erp_location_id, erp_item_id, quantity, issued_at,
        source_erp_warehouse_id, erp_reference, erp_reason, lot_number, expiry_date, lot_id, lot_note, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING id, status`,
    [
      tenantId,
      m.id,
      input.repProfileId,
      input.erpLocationId,
      m.item_id,
      String(qty),
      new Date(m.occurred_at),
      m.reference === null ? null : (input.sources?.get(m.reference) ?? null),
      m.reference,
      m.reason === null ? null : m.reason.slice(0, 200),
      parsed?.lotNumber ?? null,
      parsed?.expiryDate ?? null,
      lot?.id ?? null,
      note,
      lot === null ? "awaiting_lot" : "awaiting_receipt",
    ],
  );
  const issue = rows[0]!;
  if (issue.status === "awaiting_receipt") {
    await notifyAwaitingReceipt(tx, tenantId, issue.id, input.repProfileId, String(qty), lot!);
  }
  return issue;
}

/**
 * Finds the lot an issue names, or registers it when the item's other lots say what it is.
 *
 * A new lot inherits the item's material kind and controlled flag from the lots the CRM
 * already holds for it. An item the CRM has never seen has nothing to inherit from: whether
 * it is a drug sample, and whether it is controlled, is a classification decision a person
 * makes once — `Item.tracking` in the ERP would say, and the CRM's product snapshot does not
 * carry it (ERP follow-up F4) — so the issue waits for a manager.
 */
async function findOrInheritLot(
  tx: PoolClient,
  tenantId: string,
  itemId: string,
  lotNumber: string,
  expiryDate: string,
): Promise<{ lot: SampleLot | null; note: string | null }> {
  const { rows } = await tx.query<{ id: string; expiry_date: string | null }>(
    `SELECT id, expiry_date::text AS expiry_date FROM crm.sample_lot WHERE erp_item_id = $1 AND lot_number = $2`,
    [itemId, lotNumber],
  );
  if (rows[0] !== undefined) {
    if (rows[0].expiry_date !== null && rows[0].expiry_date !== expiryDate) {
      return {
        lot: null,
        note: `the ERP says lot ${lotNumber} expires ${expiryDate}, the CRM's record of it says ${rows[0].expiry_date}`,
      };
    }
    return { lot: await getLot(tx, rows[0].id), note: null };
  }
  const { rows: siblings } = await tx.query<{ material_kind: MaterialKind; controlled: boolean }>(
    `SELECT DISTINCT material_kind, controlled FROM crm.sample_lot WHERE erp_item_id = $1`,
    [itemId],
  );
  if (siblings.length !== 1) {
    return {
      lot: null,
      note:
        siblings.length === 0
          ? `item ${itemId} has no lot in the CRM yet, so whether it is a drug sample and whether it is controlled is for a manager to say`
          : `item ${itemId}'s lots disagree about what it is, so a manager has to classify lot ${lotNumber}`,
    };
  }
  const lot = await registerLot(tx, tenantId, {
    erpItemId: itemId,
    lotNumber,
    expiryDate,
    materialKind: siblings[0]!.material_kind,
    controlled: siblings[0]!.controlled,
  });
  return { lot, note: null };
}

async function notifyAwaitingReceipt(
  tx: PoolClient,
  tenantId: string,
  issueId: string,
  repProfileId: string,
  quantity: string,
  lot: SampleLot,
): Promise<void> {
  await raiseNotification(tx, tenantId, {
    recipientRepProfileId: repProfileId,
    kind: "sample_issue_awaiting_receipt",
    severity: "info",
    subject: `The warehouse issued you ${quantity} of lot ${lot.lot_number}`,
    body:
      `The warehouse issued ${quantity} unit(s) of lot ${lot.lot_number} to you in the ERP. ` +
      `Confirm it when it arrives, or report what differs. Until then none of it can be handed out.`,
    dedupKey: `issue:${issueId}:awaiting`,
    subjectTable: "crm.sample_issue",
    subjectId: issueId,
    payload: { lotNumber: lot.lot_number, quantity },
  });
}

// ---- reads -----------------------------------------------------------------

export async function getIssue(tx: PoolClient, issueId: string): Promise<SampleIssue | null> {
  const { rows } = await tx.query<SampleIssue>(`SELECT ${ISSUE_COLUMNS} FROM ${ISSUE_FROM} WHERE i.id = $1`, [issueId]);
  return rows[0] ?? null;
}

/** A rep's issues — open ones first, then the last ninety days of settled ones. */
export async function issuesFor(
  tx: PoolClient,
  repProfileId: string,
  opts: { openOnly?: boolean } = {},
): Promise<readonly SampleIssue[]> {
  const { rows } = await tx.query<SampleIssue>(
    `SELECT ${ISSUE_COLUMNS} FROM ${ISSUE_FROM}
      WHERE i.rep_profile_id = $1
        AND (i.status IN ('awaiting_lot','awaiting_receipt','disputed')
             OR (NOT $2 AND i.issued_at > now() - interval '90 days'))
      ORDER BY (i.status IN ('awaiting_lot','awaiting_receipt','disputed')) DESC, i.issued_at DESC
      LIMIT 200`,
    [repProfileId, opts.openOnly ?? false],
  );
  return rows;
}

/** The open issues of every rep a supervisor answers for. */
export async function teamIssues(tx: PoolClient, supervisorRepProfileId: string): Promise<readonly SampleIssue[]> {
  const { rows } = await tx.query<SampleIssue>(
    `SELECT ${ISSUE_COLUMNS} FROM ${ISSUE_FROM}
      WHERE i.rep_profile_id IN (SELECT rep_profile_id FROM crm.managed_rep_ids($1, CURRENT_DATE))
        AND i.status IN ('awaiting_lot','awaiting_receipt','disputed')
      ORDER BY (i.status = 'disputed') DESC, i.issued_at
      LIMIT 500`,
    [supervisorRepProfileId],
  );
  return rows;
}

// ---- the rep's side --------------------------------------------------------

async function lockIssue(tx: PoolClient, issueId: string): Promise<SampleIssue> {
  await tx.query("SELECT 1 FROM crm.sample_issue WHERE id = $1 FOR UPDATE", [issueId]);
  const issue = await getIssue(tx, issueId);
  if (issue === null) throw new SampleIssueError(`no sample issue ${issueId}`);
  return issue;
}

async function receiptForIssue(tx: PoolClient, issueId: string): Promise<SampleTransaction | null> {
  const { rows } = await tx.query<{ id: string }>(
    "SELECT id FROM crm.sample_transaction WHERE issue_id = $1",
    [issueId],
  );
  if (rows[0] === undefined) return null;
  return getTransaction(tx, rows[0].id);
}

/**
 * The rep confirms the issue arrived as issued. The receipt is written with the issue as its
 * provenance, and only then does the stock exist in the rep's bag.
 *
 * Replay-safe: a confirmation the device sends twice — the same or a fresh receipt id —
 * answers with the receipt already there rather than refusing, because an offline queue
 * cannot tell a lost reply from a refusal.
 */
export async function confirmIssue(
  tx: PoolClient,
  tenantId: string,
  input: {
    readonly issueId: string;
    readonly repProfileId: string;
    readonly transactionId: string;
    readonly occurredAt: Date;
    readonly serials?: readonly string[];
  },
): Promise<{ readonly issue: SampleIssue; readonly receipt: SampleTransaction }> {
  const issue = await lockIssue(tx, input.issueId);
  if (issue.rep_profile_id !== input.repProfileId) {
    throw new SampleIssueError(`sample issue ${issue.id} was made to another rep`);
  }
  if (issue.status === "received") {
    const receipt = await receiptForIssue(tx, issue.id);
    if (receipt !== null) return { issue, receipt };
  }
  if (issue.status !== "awaiting_receipt") {
    throw new SampleIssueError(`sample issue ${issue.id} is ${issue.status} and cannot be confirmed`);
  }
  const receipt = await receiveSamples(tx, tenantId, {
    id: input.transactionId,
    lotId: issue.lot_id!,
    repProfileId: issue.rep_profile_id,
    quantity: issue.quantity,
    occurredAt: input.occurredAt,
    erpWarehouseId: issue.source_erp_warehouse_id ?? issue.erp_location_id,
    issueId: issue.id,
    ...(input.serials === undefined ? {} : { serials: input.serials }),
  });
  try {
    await tx.query(
      `UPDATE crm.sample_issue SET status = 'received', confirmed_by = $2, confirmed_at = $3 WHERE id = $1`,
      [issue.id, input.repProfileId, input.occurredAt],
    );
  } catch (err) {
    throw translateSampleError(err);
  }
  return { issue: (await getIssue(tx, issue.id))!, receipt };
}

/**
 * The rep reports that what arrived is not what was issued.
 *
 * Nothing enters the bag: the difference goes to the rep's supervisors, and the resolution
 * records the receipt. That is deliberately conservative — a disputed delivery is the case
 * in which "what the rep holds" is least certain, and ADR-0005's offline rule is that only
 * confirmed stock can be handed out.
 */
export async function disputeIssue(
  tx: PoolClient,
  tenantId: string,
  input: {
    readonly issueId: string;
    readonly repProfileId: string;
    readonly discrepancyId: string;
    readonly kind: DiscrepancyKind;
    readonly receivedQuantity: string | number;
    readonly observedLotNumber?: string | null;
    readonly observedExpiryDate?: string | null;
    readonly note: string;
    readonly occurredAt: Date;
  },
): Promise<SampleIssue> {
  const issue = await lockIssue(tx, input.issueId);
  if (issue.rep_profile_id !== input.repProfileId) {
    throw new SampleIssueError(`sample issue ${issue.id} was made to another rep`);
  }
  if (issue.status === "disputed" || issue.status === "resolved") {
    // The same report arriving twice is a replay; a different report is a conflict.
    const same = await tx.query("SELECT 1 FROM crm.sample_issue WHERE id = $1 AND discrepancy_id = $2", [
      issue.id,
      input.discrepancyId,
    ]);
    if (same.rowCount !== 0) return issue;
    throw new SampleIssueError(`sample issue ${issue.id} already has a discrepancy reported`);
  }
  if (issue.status !== "awaiting_receipt" && issue.status !== "awaiting_lot") {
    throw new SampleIssueError(`sample issue ${issue.id} is ${issue.status}; a received issue cannot be disputed`);
  }
  if (issue.status === "awaiting_lot") {
    throw new SampleIssueError(
      `sample issue ${issue.id} is still awaiting its lot from a manager; report the difference once it names one`,
    );
  }
  try {
    await tx.query(
      `UPDATE crm.sample_issue
          SET status = 'disputed', discrepancy_id = $2, discrepancy_kind = $3,
              discrepancy_received_quantity = $4, observed_lot_number = $5, observed_expiry_date = $6,
              discrepancy_note = $7, disputed_by = $8, disputed_at = $9
        WHERE id = $1`,
      [
        issue.id,
        input.discrepancyId,
        input.kind,
        String(input.receivedQuantity),
        input.observedLotNumber ?? null,
        input.observedExpiryDate ?? null,
        input.note,
        input.repProfileId,
        input.occurredAt,
      ],
    );
  } catch (err) {
    throw translateSampleError(err);
  }
  await raiseForSupervisors(tx, tenantId, issue.rep_profile_id, {
    kind: "sample_issue_disputed",
    severity: "warning",
    subject: `${issue.rep_name} reported a difference in a sample delivery`,
    body:
      `${issue.rep_name} reported ${input.kind.replace("_", " ")} on ${issue.quantity} unit(s) of lot ` +
      `${issue.lot_number ?? "(unnamed)"}: ${String(input.receivedQuantity)} received. ` +
      `None of it can be handed out until you resolve it.`,
    dedupKey: `issue:${issue.id}:disputed`,
    subjectTable: "crm.sample_issue",
    subjectId: issue.id,
    payload: { kind: input.kind, receivedQuantity: String(input.receivedQuantity) },
  });
  return (await getIssue(tx, issue.id))!;
}

// ---- the manager's side ----------------------------------------------------

/**
 * A manager names the lot of an issue the ERP movement did not identify.
 *
 * Registers the lot when it is new, with the classification the manager gives — the one
 * place an item's material kind and controlled status is decided by a person rather than
 * inherited from its other lots.
 */
export async function nameIssueLot(
  tx: PoolClient,
  tenantId: string,
  input: {
    readonly issueId: string;
    readonly actorRepProfileId: string;
    readonly lotNumber: string;
    readonly expiryDate: string;
    readonly materialKind: MaterialKind;
    readonly controlled: boolean;
  },
): Promise<SampleIssue> {
  const issue = await lockIssue(tx, input.issueId);
  if (issue.rep_profile_id === input.actorRepProfileId) {
    throw new SampleIssueError(`the rep an issue was made to cannot name its lot (issue ${issue.id})`);
  }
  if (issue.status !== "awaiting_lot") {
    throw new SampleIssueError(`sample issue ${issue.id} is ${issue.status}, not awaiting its lot`);
  }
  const { rows } = await tx.query<{ id: string; expiry_date: string | null }>(
    "SELECT id, expiry_date::text AS expiry_date FROM crm.sample_lot WHERE erp_item_id = $1 AND lot_number = $2",
    [issue.erp_item_id, input.lotNumber],
  );
  let lotId: string;
  if (rows[0] !== undefined) {
    if (rows[0].expiry_date !== input.expiryDate) {
      throw new SampleIssueError(
        `lot ${input.lotNumber} is already recorded with expiry ${rows[0].expiry_date ?? "none"}, not ${input.expiryDate}`,
      );
    }
    lotId = rows[0].id;
  } else {
    lotId = (
      await registerLot(tx, tenantId, {
        erpItemId: issue.erp_item_id,
        lotNumber: input.lotNumber,
        expiryDate: input.expiryDate,
        materialKind: input.materialKind,
        controlled: input.controlled,
      })
    ).id;
  }
  try {
    await tx.query(
      `UPDATE crm.sample_issue SET status = 'awaiting_receipt', lot_id = $2, lot_number = $3, expiry_date = $4
        WHERE id = $1`,
      [issue.id, lotId, input.lotNumber, input.expiryDate],
    );
  } catch (err) {
    throw translateSampleError(err);
  }
  const lot = (await getLot(tx, lotId))!;
  await notifyAwaitingReceipt(tx, tenantId, issue.id, issue.rep_profile_id, issue.quantity, lot);
  return (await getIssue(tx, issue.id))!;
}

/**
 * A manager resolves a reported difference, and the ledger records what the rep holds.
 *
 * - `accept_reported`: the rep's report stands. A receipt of what they said arrived, of the
 *   lot they said it was. The shortfall is the warehouse's to chase in the ERP, and the
 *   reconciliation keeps reporting it until the ERP agrees.
 * - `confirm_issued`: the manager establishes it all arrived as issued.
 * - `nothing_received`: nothing reached the rep; no receipt.
 *
 * The resolver may not be the rep (the database refuses it too). For a controlled lot the
 * resolution names the serials, because a controlled unit is accountable from the moment it
 * enters custody.
 */
export async function resolveIssue(
  tx: PoolClient,
  tenantId: string,
  input: {
    readonly issueId: string;
    readonly resolverRepProfileId: string;
    readonly resolution: IssueResolution;
    readonly note: string;
    readonly transactionId: string;
    readonly occurredAt: Date;
    readonly serials?: readonly string[];
  },
): Promise<{ readonly issue: SampleIssue; readonly receipt: SampleTransaction | null }> {
  const issue = await lockIssue(tx, input.issueId);
  if (issue.status === "resolved") {
    return { issue, receipt: await receiptForIssue(tx, issue.id) };
  }
  if (issue.status !== "disputed") {
    throw new SampleIssueError(`sample issue ${issue.id} is ${issue.status}; only a disputed issue is resolved`);
  }
  if (issue.rep_profile_id === input.resolverRepProfileId) {
    throw new SampleIssueError(`the rep who reported a difference cannot resolve it (issue ${issue.id})`);
  }

  let quantity = "0";
  let lotId: string | null = issue.lot_id;
  if (input.resolution === "confirm_issued") {
    quantity = issue.quantity;
  } else if (input.resolution === "accept_reported") {
    quantity = issue.discrepancy_received_quantity ?? "0";
    if (issue.discrepancy_kind === "wrong_lot" || issue.discrepancy_kind === "wrong_expiry") {
      lotId = await reportedLot(tx, tenantId, issue);
    }
  }

  let receipt: SampleTransaction | null = null;
  if (Number(quantity) > 0) {
    receipt = await receiveSamples(tx, tenantId, {
      id: input.transactionId,
      lotId: lotId!,
      repProfileId: issue.rep_profile_id,
      quantity,
      occurredAt: input.occurredAt,
      erpWarehouseId: issue.source_erp_warehouse_id ?? issue.erp_location_id,
      issueId: issue.id,
      ...(input.serials === undefined ? {} : { serials: input.serials }),
    });
  }
  try {
    await tx.query(
      `UPDATE crm.sample_issue
          SET status = 'resolved', resolution = $2, resolved_quantity = $3, resolution_note = $4,
              resolved_by = $5, resolved_at = $6
        WHERE id = $1`,
      [issue.id, input.resolution, quantity, input.note, input.resolverRepProfileId, input.occurredAt],
    );
  } catch (err) {
    throw translateSampleError(err);
  }
  return { issue: (await getIssue(tx, issue.id))!, receipt };
}

async function reportedLot(tx: PoolClient, tenantId: string, issue: SampleIssue): Promise<string> {
  const lotNumber = issue.observed_lot_number ?? issue.lot_number!;
  const expiry = issue.observed_expiry_date ?? issue.expiry_date;
  const { rows } = await tx.query<{ id: string; expiry_date: string | null }>(
    "SELECT id, expiry_date::text AS expiry_date FROM crm.sample_lot WHERE erp_item_id = $1 AND lot_number = $2",
    [issue.erp_item_id, lotNumber],
  );
  if (rows[0] !== undefined) {
    if (expiry !== null && rows[0].expiry_date !== expiry) {
      throw new SampleIssueError(
        `the rep reported lot ${lotNumber} expiring ${expiry}; the CRM records it expiring ${rows[0].expiry_date ?? "never"}. ` +
          `Correct one of them before accepting the report.`,
      );
    }
    return rows[0].id;
  }
  const issued = issue.lot_id === null ? null : await getLot(tx, issue.lot_id);
  return (
    await registerLot(tx, tenantId, {
      erpItemId: issue.erp_item_id,
      lotNumber,
      expiryDate: expiry,
      materialKind: issued?.material_kind ?? "drug_sample",
      controlled: issued?.controlled ?? false,
    })
  ).id;
}
