import type { PoolClient } from "pg";

import { raiseForSupervisors, raiseNotification } from "@crm/notify";

import { ControlledUnitsError, SampleIssueError, translateSampleError } from "./errors.js";
import { caseOnlyCollisions, caseOnlyMatch, normaliseSerial } from "./serials.js";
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
 * The ERP's `StockMovement` says what moved since its ADR-0522: `lot_number`, `expiry_date` and,
 * for a serial-tracked item, the `serial_numbers` of every unit (docs/ADR-0009). The issue takes
 * its lot from there. A movement from before that — or from an ERP that does not have it — may
 * still carry the lot in its free-text `reason`, in the one fixed shape ADR-0005 agreed,
 * `lot:<number> exp:<YYYY-MM-DD>`; that is read ONLY when the movement names no lot of its own
 * (`lot_source = 'reason'`), and it is legacy (ADR-0009 says when it can go). A movement that
 * carries neither is still recorded — the rep's location really did receive stock — but waits, as
 * `awaiting_lot`, for a manager to name the lot before anyone can receive it.
 *
 * When the warehouse issued serials, the issue keeps them, and the rep confirms THOSE units rather
 * than typing serials: a confirmation that names other units is refused, and the rep reports
 * `wrong_serials` naming what arrived instead.
 */

export type IssueStatus = "awaiting_lot" | "awaiting_receipt" | "received" | "disputed" | "resolved";
export type DiscrepancyKind = "short" | "damaged" | "wrong_lot" | "wrong_expiry" | "wrong_serials";
export type IssueResolution = "accept_reported" | "confirm_issued" | "nothing_received";

export const DISCREPANCY_KINDS: readonly DiscrepancyKind[] = ["short", "damaged", "wrong_lot", "wrong_expiry", "wrong_serials"];
export type LotSource = "movement" | "reason" | "manager";
export type SourcePairing = "link" | "reference";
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
  /** The serials the warehouse issued, from the ERP's transfer; null when it named none. */
  readonly issued_serials: readonly string[] | null;
  /** On a `wrong_serials` report: the serials that arrived instead. */
  readonly observed_serials: readonly string[] | null;
  /** How the lot was learnt; null for an issue ingested before 0105. */
  readonly lot_source: LotSource | null;
  /** How the depot was found; null when it was not. */
  readonly source_pairing: SourcePairing | null;
  /** The item's ERP tracking (`none` | `lot` | `serial`) as the product snapshot has it. */
  readonly erp_tracking: string | null;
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
  i.discovered_at, i.issued_serials, i.observed_serials, i.lot_source, i.source_pairing,
  ps.tracking AS erp_tracking`;

const ISSUE_FROM = `crm.sample_issue i
  JOIN crm.rep_profile rp ON rp.id = i.rep_profile_id
  LEFT JOIN crm.sample_lot l ON l.id = i.lot_id
  LEFT JOIN crm.product_snapshot ps ON ps.erp_item_id = i.erp_item_id`;

// ---- the reason convention -------------------------------------------------

const LOT_PATTERN = /\blot[:=]\s*([A-Za-z0-9._/-]{1,64})/i;
const EXPIRY_PATTERN = /\bexp(?:iry)?[:=]\s*(\d{4}-\d{2}-\d{2})\b/i;

/**
 * Reads the lot and expiry the issuing warehouse wrote into `StockMovement.reason`.
 *
 * LEGACY (docs/ADR-0009). The ERP's movement has carried a structured `lot_number` and
 * `expiry_date` since its ADR-0522, and this runs only for a movement that names no lot of its
 * own. It can be deleted once no `awaiting_lot` or `awaiting_receipt` issue has
 * `lot_source = 'reason'` and the ERP's oldest unreceived issue post-dates the upgrade — the query
 * is in ADR-0009.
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
  /** ADR-0522's structured fields. Optional, so a reader of an older ERP can omit them. */
  readonly lot_number?: string | null;
  readonly expiry_date?: string | null;
  readonly serial_numbers?: readonly string[] | null;
  readonly transfer_out_movement_id?: string | null;
  readonly destination_warehouse_id?: string | null;
  /** When the ERP recorded it (server-stamped); what the poll's watermark advances by. */
  readonly created_at?: string | Date | null;
}

export interface IngestResult {
  /** Arrivals that became issues. */
  readonly recorded: number;
  /** Movements of any type the CRM had not stored before. */
  readonly newMovements: number;
  /** Issues created, by the status they were created in. */
  readonly awaitingReceipt: number;
  readonly awaitingLot: number;
  /** Of the issues created, how many found their depot by the linked transfer_out, and by reference. */
  readonly pairedByLink: number;
  readonly pairedByReference: number;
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
    /** reference → depot, for the legacy pairing of a transfer_in that names no transfer_out. */
    readonly sources?: ReadonlyMap<string, string>;
    /** transfer_out movement id → its warehouse, for a transfer_in that names its transfer_out. */
    readonly linkedSources?: ReadonlyMap<string, string>;
    readonly now?: Date;
  },
): Promise<IngestResult> {
  let recorded = 0;
  let newMovements = 0;
  let awaitingReceipt = 0;
  let awaitingLot = 0;
  let pairedByLink = 0;
  let pairedByReference = 0;
  for (const m of input.movements) {
    const { rows } = await tx.query<{ inserted: boolean }>(
      `INSERT INTO crm.sample_erp_movement
         (tenant_id, erp_movement_id, erp_warehouse_id, erp_item_id, movement_type, quantity,
          reference, reason, occurred_at, lot_number, expiry_date, serial_numbers,
          transfer_out_movement_id, destination_warehouse_id, erp_created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (tenant_id, erp_movement_id) DO UPDATE
         SET last_seen_at = now(),
             -- A row first seen from an ERP that did not say these keeps learning them.
             lot_number = COALESCE(crm.sample_erp_movement.lot_number, EXCLUDED.lot_number),
             expiry_date = COALESCE(crm.sample_erp_movement.expiry_date, EXCLUDED.expiry_date),
             serial_numbers = COALESCE(crm.sample_erp_movement.serial_numbers, EXCLUDED.serial_numbers),
             transfer_out_movement_id = COALESCE(crm.sample_erp_movement.transfer_out_movement_id, EXCLUDED.transfer_out_movement_id),
             destination_warehouse_id = COALESCE(crm.sample_erp_movement.destination_warehouse_id, EXCLUDED.destination_warehouse_id),
             erp_created_at = COALESCE(crm.sample_erp_movement.erp_created_at, EXCLUDED.erp_created_at)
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
        nonEmpty(m.lot_number),
        nonEmpty(m.expiry_date)?.slice(0, 10) ?? null,
        m.serial_numbers !== undefined && m.serial_numbers !== null && m.serial_numbers.length > 0
          ? [...m.serial_numbers]
          : null,
        nonEmpty(m.transfer_out_movement_id),
        nonEmpty(m.destination_warehouse_id),
        m.created_at === undefined || m.created_at === null ? null : new Date(m.created_at),
      ],
    );
    if (rows[0]?.inserted === true) newMovements += 1;
    if (m.movement_type !== "transfer_in" || m.warehouse_id !== input.erpLocationId) continue;
    // The CRM's own mirror arriving at this location — an accepted transfer from another rep, or a
    // return the poll reads back. Its custody is already in the ledger; an issue would count it twice.
    if (m.id.startsWith(CRM_MIRROR_PREFIX)) continue;
    const exists = await tx.query("SELECT 1 FROM crm.sample_issue WHERE erp_movement_id = $1", [m.id]);
    if (exists.rowCount !== 0) continue;
    recorded += 1;
    const issue = await createIssue(tx, tenantId, input, m);
    if (issue.status === "awaiting_receipt") awaitingReceipt += 1;
    else awaitingLot += 1;
    if (issue.pairing === "link") pairedByLink += 1;
    if (issue.pairing === "reference") pairedByReference += 1;
  }
  return { recorded, newMovements, awaitingReceipt, awaitingLot, pairedByLink, pairedByReference };
}

/** Every ERP record the CRM's relay writes has an id with this prefix (`mirrorRecordId`). */
export const CRM_MIRROR_PREFIX = "crm-sm-";

function nonEmpty(v: string | null | undefined): string | null {
  return v === undefined || v === null || v.length === 0 ? null : v;
}

/** What the ERP's item says, from the product snapshot (0105). */
async function itemTracking(
  tx: PoolClient,
  itemId: string,
): Promise<{ tracking: string | null; expiryTracked: boolean | null }> {
  const { rows } = await tx.query<{ tracking: string | null; expiry_tracked: boolean | null }>(
    "SELECT tracking, expiry_tracked FROM crm.product_snapshot WHERE erp_item_id = $1",
    [itemId],
  );
  return { tracking: rows[0]?.tracking ?? null, expiryTracked: rows[0]?.expiry_tracked ?? null };
}

async function createIssue(
  tx: PoolClient,
  tenantId: string,
  input: {
    repProfileId: string;
    erpLocationId: string;
    sources?: ReadonlyMap<string, string>;
    linkedSources?: ReadonlyMap<string, string>;
    now?: Date;
  },
  m: ErpStockMovementRow,
): Promise<{ id: string; status: IssueStatus; pairing: SourcePairing | null }> {
  const qty = Number(m.quantity);
  const structuredLot = nonEmpty(m.lot_number);
  const legacy = structuredLot === null ? parseIssueReason(m.reason) : null;
  const lotNumber = structuredLot ?? legacy?.lotNumber ?? null;
  const expiryDate = structuredLot !== null ? (nonEmpty(m.expiry_date)?.slice(0, 10) ?? null) : (legacy?.expiryDate ?? null);
  const lotSource: LotSource | null = structuredLot !== null ? "movement" : legacy !== null ? "reason" : null;
  const issuedSerials =
    m.serial_numbers !== undefined && m.serial_numbers !== null && m.serial_numbers.length === qty
      ? [...new Set(m.serial_numbers)].length === qty
        ? [...m.serial_numbers]
        : null
      : null;
  const tracking = await itemTracking(tx, m.item_id);

  let lot: SampleLot | null = null;
  let note: string | null = null;
  const today = (input.now ?? new Date()).toISOString().slice(0, 10);
  if (lotNumber === null) {
    note =
      "the ERP movement names no lot (no lot_number, and no `lot:<number> exp:<YYYY-MM-DD>` in its reason)";
  } else if (expiryDate !== null && expiryDate < today) {
    note = `the ERP movement names lot ${lotNumber}, which expired on ${expiryDate}`;
  } else {
    const found = await findOrInheritLot(tx, tenantId, m.item_id, lotNumber, expiryDate, tracking.tracking);
    if (found.lot !== null) lot = found.lot;
    else note = found.note;
  }

  // The depot: the transfer_out the movement names (ADR-0522), else the one sharing its reference.
  const linked = nonEmpty(m.transfer_out_movement_id);
  const linkedSource = linked === null ? null : (input.linkedSources?.get(linked) ?? null);
  const referenceSource =
    linkedSource === null && m.reference !== null ? (input.sources?.get(m.reference) ?? null) : null;
  const source = linkedSource ?? referenceSource;
  const pairing: SourcePairing | null = linkedSource !== null ? "link" : referenceSource !== null ? "reference" : null;

  const { rows } = await tx.query<{ id: string; status: IssueStatus }>(
    `INSERT INTO crm.sample_issue
       (tenant_id, erp_movement_id, rep_profile_id, erp_location_id, erp_item_id, quantity, issued_at,
        source_erp_warehouse_id, erp_reference, erp_reason, lot_number, expiry_date, lot_id, lot_note, status,
        issued_serials, lot_source, source_pairing)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     RETURNING id, status`,
    [
      tenantId,
      m.id,
      input.repProfileId,
      input.erpLocationId,
      m.item_id,
      String(qty),
      new Date(m.occurred_at),
      source,
      m.reference,
      m.reason === null ? null : m.reason.slice(0, 200),
      lotNumber,
      expiryDate,
      lot?.id ?? null,
      note === null ? null : note.slice(0, 500),
      lot === null ? "awaiting_lot" : "awaiting_receipt",
      issuedSerials,
      lotSource,
      pairing,
    ],
  );
  const issue = rows[0]!;
  if (issue.status === "awaiting_receipt") {
    await notifyAwaitingReceipt(tx, tenantId, issue.id, input.repProfileId, String(qty), lot!);
  }
  return { ...issue, pairing };
}

/**
 * Finds the lot an issue names, or registers it when what the CRM knows says what it is.
 *
 * A new lot inherits the item's material kind and controlled flag from the lots the CRM already
 * holds for it. Two decisions are the CRM's and stay so (docs/ADR-0009):
 *
 *   - CONTROLLED is the CRM's regulatory classification — whether every unit is accountable by
 *     serial in custody — and is not derived from the ERP. The ERP's `Item.tracking = 'serial'`
 *     is what the warehouse records, which agrees with it in the normal case and is evidence
 *     where the CRM has none: when the item's existing lots DISAGREE about controlled, the ERP's
 *     tracking breaks the tie (`serial` → controlled). When they agree and the ERP says otherwise,
 *     the lot follows its siblings and the reconciliation reports `tracking_disagrees` for a
 *     manager to settle, rather than a sync silently reclassifying a controlled drug.
 *   - MATERIAL KIND (drug sample or promotional material) the ERP does not record at all, so an
 *     item the CRM has never held still waits for a manager.
 *
 * A drug sample's lot needs an expiry (0017). A movement of an item whose ERP expiry is not
 * tracked names none, so a new drug-sample lot from one waits for a manager to give its expiry.
 */
async function findOrInheritLot(
  tx: PoolClient,
  tenantId: string,
  itemId: string,
  lotNumber: string,
  expiryDate: string | null,
  tracking: string | null,
): Promise<{ lot: SampleLot | null; note: string | null }> {
  const { rows } = await tx.query<{ id: string; expiry_date: string | null }>(
    `SELECT id, expiry_date::text AS expiry_date FROM crm.sample_lot WHERE erp_item_id = $1 AND lot_number = $2`,
    [itemId, lotNumber],
  );
  if (rows[0] !== undefined) {
    if (expiryDate !== null && rows[0].expiry_date !== null && rows[0].expiry_date !== expiryDate) {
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
  let classification: { material_kind: MaterialKind; controlled: boolean } | null = null;
  if (siblings.length === 1) {
    classification = siblings[0]!;
  } else if (
    siblings.length > 1 &&
    new Set(siblings.map((r) => r.material_kind)).size === 1 &&
    (tracking === "serial" || tracking === "lot" || tracking === "none")
  ) {
    // The siblings agree on what it is and disagree only on controlled: the ERP's tracking decides.
    classification = { material_kind: siblings[0]!.material_kind, controlled: tracking === "serial" };
  }
  if (classification === null) {
    return {
      lot: null,
      note:
        siblings.length === 0
          ? `item ${itemId} has no lot in the CRM yet, so whether it is a drug sample and whether it is controlled is for a manager to say`
          : `item ${itemId}'s lots disagree about what it is, so a manager has to classify lot ${lotNumber}`,
    };
  }
  if (classification.material_kind === "drug_sample" && expiryDate === null) {
    return {
      lot: null,
      note: `the ERP movement names lot ${lotNumber} with no expiry date, and a drug sample's lot needs one — a manager gives it`,
    };
  }
  const lot = await registerLot(tx, tenantId, {
    erpItemId: itemId,
    lotNumber,
    expiryDate,
    materialKind: classification.material_kind,
    controlled: classification.controlled,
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
 * The units a confirmation receives.
 *
 * When the warehouse issued serials (the ERP's `serial_numbers`, docs/ADR-0009), confirming the
 * issue IS confirming those units: the rep does not type them, and serials the rep does send must
 * be the same set — anything else is not "it arrived as issued" and is refused with the way out,
 * a `wrong_serials` report. The database holds the same line (0105's
 * `sample_unit_movement_issued_serial`). An issue with no issued serials keeps the rep-typed
 * serials a controlled lot always needed (0083).
 */
function confirmationSerials(issue: SampleIssue, given: readonly string[] | undefined): readonly string[] | undefined {
  const issued = issue.issued_serials;
  if (issued === null || !issue.controlled) return given;
  if (given === undefined || given.length === 0) return issued;
  // Compared as typed serials are read (whitespace, NFC) and never folded to one case; the
  // issued serials are returned as the ERP stored them (docs/ADR-0016).
  const a = [...new Set(given.map(normaliseSerial))].sort();
  const b = [...issued].map(normaliseSerial).sort();
  if (a.length !== given.length || a.length !== b.length || a.some((x, i) => x !== b[i])) {
    const caseOnly = a.filter((x) => !b.includes(x)).map((x) => caseOnlyMatch(x, b)).filter((x) => x !== null);
    throw new ControlledUnitsError(
      `sample issue ${issue.id}: the serials named are not the ${b.length} the warehouse issued` +
        (caseOnly.length > 0 ? ` (${caseOnly.join(", ")} differ only in case from what was typed; serials are case-sensitive)` : "") +
        `; report the serials that arrived as a wrong_serials difference`,
    );
  }
  return issued;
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
  const serials = confirmationSerials(issue, input.serials);
  const receipt = await receiveSamples(tx, tenantId, {
    id: input.transactionId,
    lotId: issue.lot_id!,
    repProfileId: issue.rep_profile_id,
    quantity: issue.quantity,
    occurredAt: input.occurredAt,
    erpWarehouseId: issue.source_erp_warehouse_id ?? issue.erp_location_id,
    issueId: issue.id,
    ...(serials === undefined ? {} : { serials }),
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
    /** On a `wrong_serials` report: every serial that arrived, one per unit received. */
    readonly observedSerials?: readonly string[] | null;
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
  let observedSerials: string[] | null = null;
  if (input.kind === "wrong_serials") {
    if (issue.issued_serials === null) {
      throw new SampleIssueError(
        `sample issue ${issue.id}: the warehouse named no serials, so there are none to differ from; report what differs instead`,
      );
    }
    const given = (input.observedSerials ?? []).map(normaliseSerial).filter((x) => x.length > 0);
    const collision = caseOnlyCollisions(given)[0];
    if (collision !== undefined) {
      throw new ControlledUnitsError(
        `sample issue ${issue.id}: ${collision[0]} and ${collision[1]} differ only in case; serials are case-sensitive, so re-read the labels`,
      );
    }
    if (given.length === 0 || new Set(given).size !== given.length || given.length !== Number(input.receivedQuantity)) {
      throw new ControlledUnitsError(
        `sample issue ${issue.id}: a wrong_serials report names every serial that arrived, once each — ` +
          `${String(input.receivedQuantity)} received, ${given.length} named`,
      );
    }
    observedSerials = given;
  }
  try {
    await tx.query(
      `UPDATE crm.sample_issue
          SET status = 'disputed', discrepancy_id = $2, discrepancy_kind = $3,
              discrepancy_received_quantity = $4, observed_lot_number = $5, observed_expiry_date = $6,
              discrepancy_note = $7, disputed_by = $8, disputed_at = $9, observed_serials = $10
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
        observedSerials,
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
    payload: {
      kind: input.kind,
      receivedQuantity: String(input.receivedQuantity),
      ...(observedSerials === null ? {} : { observedSerials }),
    },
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
      `UPDATE crm.sample_issue SET status = 'awaiting_receipt', lot_id = $2, lot_number = $3, expiry_date = $4,
              lot_source = 'manager'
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

  // The units a resolution receives, when the warehouse named them: the issued serials when the
  // manager confirms it all arrived as issued, the reported ones when the manager accepts a
  // `wrong_serials` report. A manager may still name them explicitly.
  let serials = input.serials;
  if ((serials === undefined || serials.length === 0) && issue.controlled) {
    if (input.resolution === "confirm_issued" && issue.issued_serials !== null) serials = issue.issued_serials;
    if (input.resolution === "accept_reported" && issue.discrepancy_kind === "wrong_serials" && issue.observed_serials !== null) {
      serials = issue.observed_serials;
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
      ...(serials === undefined ? {} : { serials }),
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
