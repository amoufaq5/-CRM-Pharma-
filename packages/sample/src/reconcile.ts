import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

import { noticeText, raiseForSupervisors } from "@crm/notify";
import { shortfallOf, type StockShortfall } from "@crm/relay";

/**
 * Which ERP warehouse is a rep's stock location (0082, ADR-0005; ADR-0009).
 *
 * The ERP now says so itself (its ADR-0522): a `field_custody` warehouse names the employee
 * whose custody it is, `custodian_employee_id`, and one employee holds at most one active one.
 * The CRM reads that from its warehouse snapshot and joins it to the rep through the rep's ERP
 * employee id — the link 0003 already keeps on `crm.rep_profile`, which the rep sync confirms by
 * employee number. That is the default answer and needs no administrator.
 *
 * `crm.rep_stock_location` remains, as an OVERRIDE: an administrator can still point a rep at a
 * warehouse by hand (attributed, 0061), and the hand-set row wins. It is kept because a
 * deployment whose ERP models reps' stock as plain `transit` warehouses — the convention before
 * the ERP had custody locations — has nothing else to go on, and because a rep can be moved
 * before the ERP's custody record is. When both exist and disagree, the reconciliation says so
 * every night (`location_disagrees`): the override is a decision, not a silent divergence.
 */
export interface RepStockLocation {
  readonly rep_profile_id: string;
  readonly display_name: string;
  /** The location the CRM uses: the override when there is one, else the ERP's. */
  readonly erp_warehouse_id: string;
  readonly source: "override" | "erp";
  /** The rep's custody location according to the ERP, whatever the override says. */
  readonly erp_resolved_id: string | null;
  /** The hand-set override, when there is one. */
  readonly override_id: string | null;
  /** When the override was set; null for a location the ERP resolved. */
  readonly updated_at: Date | null;
}

/**
 * Every rep's ERP custody location as the warehouse snapshot says: an active `field_custody`
 * warehouse whose custodian is the rep's ERP employee. One row per rep at most — the ERP refuses a
 * second active custody location for one employee, and `DISTINCT ON` keeps the newest should a
 * snapshot ever hold two.
 */
const ERP_CUSTODY = `
  SELECT DISTINCT ON (rp.id) rp.id AS rep_profile_id, w.erp_warehouse_id::text AS erp_warehouse_id
    FROM crm.rep_profile rp
    JOIN crm.warehouse_snapshot w
      ON w.custodian_employee_id = rp.erp_employee_id
     AND w.warehouse_type = 'field_custody'
     AND w.status = 'active'
   WHERE rp.erp_employee_id IS NOT NULL
   ORDER BY rp.id, w.erp_updated_at DESC NULLS LAST`;

const LOCATION_SELECT = `
  WITH erp AS (${ERP_CUSTODY})
  SELECT rp.id AS rep_profile_id, rp.display_name,
         COALESCE(o.erp_warehouse_id::text, erp.erp_warehouse_id) AS erp_warehouse_id,
         CASE WHEN o.rep_profile_id IS NOT NULL THEN 'override' ELSE 'erp' END AS source,
         erp.erp_warehouse_id AS erp_resolved_id,
         o.erp_warehouse_id::text AS override_id,
         o.updated_at
    FROM crm.rep_profile rp
    LEFT JOIN crm.rep_stock_location o ON o.rep_profile_id = rp.id
    LEFT JOIN erp ON erp.rep_profile_id = rp.id
   WHERE (o.rep_profile_id IS NOT NULL OR erp.erp_warehouse_id IS NOT NULL)`;

export async function stockLocations(tx: PoolClient): Promise<readonly RepStockLocation[]> {
  const { rows } = await tx.query<RepStockLocation>(`${LOCATION_SELECT} ORDER BY rp.display_name`);
  return rows;
}

/** One rep's location, or null when neither the ERP nor an override names one. */
export async function stockLocationFor(tx: PoolClient, repProfileId: string): Promise<RepStockLocation | null> {
  const { rows } = await tx.query<RepStockLocation>(`${LOCATION_SELECT} AND rp.id = $1`, [repProfileId]);
  return rows[0] ?? null;
}

export async function stockLocationOf(tx: PoolClient, repProfileId: string): Promise<string | null> {
  return (await stockLocationFor(tx, repProfileId))?.erp_warehouse_id ?? null;
}

/** Sets a rep's location. The caller wraps it in `withAttribution` — the table refuses otherwise. */
export async function setStockLocation(
  tx: PoolClient,
  tenantId: string,
  repProfileId: string,
  erpWarehouseId: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO crm.rep_stock_location (tenant_id, rep_profile_id, erp_warehouse_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, rep_profile_id) DO UPDATE
       SET erp_warehouse_id = EXCLUDED.erp_warehouse_id, updated_at = now()`,
    [tenantId, repProfileId, erpWarehouseId],
  );
}

// ---- the comparison --------------------------------------------------------

export type FindingKind =
  /** The ERP location and the CRM ledger disagree about an item, beyond what is pending. */
  | "balance_differs"
  /** Issued in the ERP and not confirmed by the rep within the grace period. */
  | "issue_unconfirmed"
  /** The ERP movement named no usable lot, and no manager has named one. */
  | "issue_awaiting_lot"
  /** The rep reported a difference and nobody has resolved it. */
  | "issue_disputed"
  /** The depot's half of the issue was not found in the ERP. */
  | "issue_unpaired"
  /** The ERP refused a mirror of this rep's movement because a warehouse would go negative. */
  | "erp_refused_stock_insufficient"
  /** The ERP refused a mirror of this rep's movement for another stock reason (ADR-0522's refusals). */
  | "erp_refused_stock_movement"
  /** Stock entered the bag by a manager's declaration rather than an ERP issue (recent). */
  | "declared_receipt"
  /** What the ERP records disbursed at the location differs from what the CRM mirrored there. */
  | "disbursement_differs"
  /** What the ERP records destroyed at the location differs from what the CRM mirrored there. */
  | "destruction_differs"
  /**
   * What the ERP records written off at the location — the CRM's own negative adjustments for
   * promotional material past its date (docs/ADR-0019) — differs from what the CRM wrote off there.
   */
  | "write_off_differs"
  /**
   * The net of the approved stock-count adjustments the CRM mirrored at the location differs from
   * what the ERP recorded for them (docs/ADR-0023 §3).
   */
  | "count_adjustment_differs"
  /**
   * A stock-count adjustment the CRM sent to the ERP and the ERP never accepted: the outbox gave up
   * on it. Its own line, so the difference it leaves is named rather than left to look like drift
   * (docs/ADR-0023 §3).
   */
  | "count_adjustment_not_delivered"
  /** A disbursement, destruction or accepted transfer the CRM could not tell the ERP about. */
  | "exit_not_mirrored"
  /** An administrator's override names one location and the ERP's custody record another. */
  | "location_disagrees"
  /** A lot's CRM `controlled` flag and its item's ERP tracking disagree. */
  | "tracking_disagrees";

/** The ERP's account of a stock shortfall (its ADR-0522), as the reconciliation carries it. */
export type FindingShortfall = StockShortfall;

export interface Finding {
  readonly kind: FindingKind;
  readonly erp_item_id: string | null;
  readonly detail: string;
  readonly erp_quantity?: string;
  readonly crm_quantity?: string;
  readonly pending_quantity?: string;
  readonly subject_id?: string;
  /** `erp_refused_stock_insufficient`: what the ERP said was short, when it said so in fields. */
  readonly shortfall?: FindingShortfall;
  /** `erp_refused_stock_movement` and `count_adjustment_not_delivered`: the ERP's refusal code, when it gave one. */
  readonly refusal_code?: string;
  /** `count_adjustment_not_delivered`: the CRM movement whose mirror was dead-lettered. */
  readonly transaction_id?: string;
  /** `exit_not_mirrored`: why. */
  readonly unmirrored_reason?: string;
  /** `location_disagrees`: the two locations. */
  readonly override_location_id?: string;
  readonly erp_location_id?: string;
  /** `tracking_disagrees`: the lot and what each side says. */
  readonly lot_number?: string;
  readonly erp_tracking?: string;
  readonly controlled?: boolean;
}

export interface ReconciliationRun {
  readonly id: string;
  readonly rep_profile_id: string;
  readonly display_name: string;
  readonly erp_location_id: string;
  readonly run_at: Date;
  readonly difference_count: number;
  readonly findings: readonly Finding[];
}

const UNCONFIRMED_AFTER_DAYS = 3;
const DECLARED_WINDOW_DAYS = 30;
/** How long a mirrored exit may be on its way to the ERP before the reconciliation stops waiting. */
const MIRROR_GRACE_DAYS = 3;
const UNMIRRORED_WINDOW_DAYS = 30;

const ERP_IN = ["transfer_in", "receipt", "return"];
const ERP_OUT = ["transfer_out", "issue"];
const MIRROR_PREFIX = "crm-sm-";

/**
 * The custody exits the CRM mirrors at a rep's location since the ERP's ADR-0522 (F5), and the
 * write-off of promotional material since docs/ADR-0019.
 *
 * `erpSign` turns the ERP's stored quantity into units LEAVING the location: a disbursement and a
 * destruction are stored positive, an adjustment is signed and the write-off's is negative.
 * `crmMirrorsOnly` narrows the ERP side to the CRM's own mirrors OF THIS KIND: an adjustment at a
 * custody location the ERP made itself is already in the balance comparison above, and counting it
 * again here would report one fact twice. "Of this kind" matters because an approved stock-count
 * adjustment is mirrored as an `adjustment` too (0180): before docs/ADR-0023 a count that found
 * units missing reached the ERP as a negative adjustment and was counted on the ERP side of
 * `write_off_differs`, so every approved count showed up as a write-off nobody made. Count
 * adjustments have their own comparison below.
 */
const EXITS = [
  { crmKind: "disbursement", erpType: "sample_disbursement", finding: "disbursement_differs", word: "disbursed", erpSign: 1, crmMirrorsOnly: false },
  { crmKind: "destruction", erpType: "destruction", finding: "destruction_differs", word: "destroyed", erpSign: 1, crmMirrorsOnly: false },
  { crmKind: "expiry_writeoff", erpType: "adjustment", finding: "write_off_differs", word: "written off", erpSign: -1, crmMirrorsOnly: true },
] as const;

/**
 * Compares one rep's ledger with their ERP location. Pure read; `reconcileRep` records it.
 *
 * THE BALANCE compares what the ERP put at the location with what the rep received. The ERP side is
 * every arrival minus every departure the CRM has seen there that the ERP made itself — the CRM's
 * own mirrors (ids starting `crm-sm-`) are left out, because they are the CRM's ledger written back
 * and would make the comparison circular. The CRM side is what was received against an issue.
 * Pending issues are subtracted first: an issue in the rep's queue is the system working.
 *
 * THE EXITS (ADR-0005 F5, closed by the ERP's ADR-0522): disbursements and destructions are now
 * mirrored at the rep's location, so each is compared on its own — what the ERP records at the
 * location against what the CRM mirrored there, with mirrors still on their way (enqueued within
 * three days, not yet read back) held aside. A difference is an exit the ERP has that the CRM did
 * not make, or one the CRM made whose mirror never arrived.
 *
 * And the things that explain a difference before anyone goes looking: what the ERP refused and
 * why (with its shortfall when it said one), what the CRM could not mirror at all, a location an
 * administrator set by hand that the ERP's custody record contradicts, and a lot whose CRM
 * `controlled` flag disagrees with its item's ERP tracking.
 */
export async function compareRep(
  tx: PoolClient,
  repProfileId: string,
  erpLocationId: string,
  now: Date = new Date(),
): Promise<Finding[]> {
  const findings: Finding[] = [];

  const { rows: balances } = await tx.query<{
    erp_item_id: string;
    erp_qty: string;
    crm_qty: string;
    pending_qty: string;
    gap_qty: string;
  }>(
    `WITH erp AS (
       SELECT erp_item_id::text AS item,
              SUM(CASE WHEN movement_type = ANY($3::text[]) THEN quantity
                       WHEN movement_type = ANY($4::text[]) THEN -quantity
                       WHEN movement_type = 'adjustment' THEN quantity
                       ELSE 0 END) AS qty
         FROM crm.sample_erp_movement
        WHERE erp_warehouse_id = $2 AND erp_movement_id NOT LIKE $5 || '%'
        GROUP BY erp_item_id),
     crm AS (
       SELECT l.erp_item_id::text AS item, SUM(t.quantity) AS qty
         FROM crm.sample_transaction t JOIN crm.sample_lot l ON l.id = t.lot_id
        WHERE t.rep_profile_id = $1 AND t.kind = 'receipt' AND t.issue_id IS NOT NULL
        GROUP BY l.erp_item_id),
     pending AS (
       SELECT erp_item_id::text AS item, SUM(quantity) AS qty
         FROM crm.sample_issue
        WHERE rep_profile_id = $1 AND status IN ('awaiting_lot', 'awaiting_receipt', 'disputed')
        GROUP BY erp_item_id),
     items AS (SELECT item FROM erp UNION SELECT item FROM crm UNION SELECT item FROM pending)
     SELECT i.item AS erp_item_id,
            COALESCE(erp.qty, 0)::text AS erp_qty,
            COALESCE(crm.qty, 0)::text AS crm_qty,
            COALESCE(pending.qty, 0)::text AS pending_qty,
            -- In SQL, so a decimal quantity is subtracted exactly rather than as a JS double.
            (COALESCE(erp.qty, 0) - COALESCE(pending.qty, 0) - COALESCE(crm.qty, 0))::text AS gap_qty
       FROM items i
       LEFT JOIN erp ON erp.item = i.item
       LEFT JOIN crm ON crm.item = i.item
       LEFT JOIN pending ON pending.item = i.item
      WHERE COALESCE(erp.qty, 0) - COALESCE(pending.qty, 0) <> COALESCE(crm.qty, 0)
      ORDER BY i.item`,
    [repProfileId, erpLocationId, ERP_IN, ERP_OUT, MIRROR_PREFIX],
  );
  for (const b of balances) {
    // Positive: the ERP put stock at the location the CRM has neither received nor has pending.
    // Negative: the CRM received (plus pending) more than the ERP put there.
    const erpAhead = !b.gap_qty.startsWith("-");
    const gap = erpAhead ? b.gap_qty : b.gap_qty.slice(1);
    findings.push({
      kind: "balance_differs",
      erp_item_id: b.erp_item_id,
      erp_quantity: b.erp_qty,
      crm_quantity: b.crm_qty,
      pending_quantity: b.pending_qty,
      detail:
        `the ERP put ${b.erp_qty} of item ${b.erp_item_id} at the location; the CRM received ${b.crm_qty}` +
        (Number(b.pending_qty) > 0 ? ` and ${b.pending_qty} is still pending` : "") +
        (erpAhead
          ? `, so the ERP location holds ${gap} the CRM does not account for`
          : `, so the CRM accounts for ${gap} more than the ERP put there`),
    });
  }

  for (const exit of EXITS) {
    const { rows } = await tx.query<{ erp_item_id: string; erp_qty: string; crm_qty: string; pending_qty: string }>(
      `WITH erp AS (
         SELECT erp_item_id::text AS item, SUM(quantity * $8::int) AS qty
           FROM crm.sample_erp_movement
          WHERE erp_warehouse_id = $2 AND movement_type = $3
            AND (NOT $9::boolean OR (erp_movement_id LIKE $7 || '%' AND quantity * $8::int > 0
                 AND EXISTS (SELECT 1 FROM crm.sample_transaction x
                              WHERE $7 || x.id::text = erp_movement_id AND x.kind = $4)))
          GROUP BY erp_item_id),
       crm AS (
         SELECT l.erp_item_id::text AS item, SUM(t.quantity) AS qty,
                COALESCE(SUM(t.quantity) FILTER (
                  WHERE m.erp_movement_id IS NULL AND o.created_at > $5::timestamptz - make_interval(days => $6)), 0) AS pending
           FROM crm.sample_transaction t
           JOIN crm.sample_lot l ON l.id = t.lot_id
           JOIN crm.outbox o ON o.source_table = 'crm.sample_transaction' AND o.source_id = t.id
                            AND o.target_record_id = $7 || t.id::text AND o.state <> 'dead'
           LEFT JOIN crm.sample_erp_movement m ON m.erp_movement_id = o.target_record_id
          WHERE t.rep_profile_id = $1 AND t.kind = $4
          GROUP BY l.erp_item_id),
       items AS (SELECT item FROM erp UNION SELECT item FROM crm)
       SELECT i.item AS erp_item_id, COALESCE(erp.qty, 0)::text AS erp_qty, COALESCE(crm.qty, 0)::text AS crm_qty,
              COALESCE(crm.pending, 0)::text AS pending_qty
         FROM items i LEFT JOIN erp ON erp.item = i.item LEFT JOIN crm ON crm.item = i.item
        WHERE COALESCE(erp.qty, 0) <> COALESCE(crm.qty, 0) - COALESCE(crm.pending, 0)
        ORDER BY i.item`,
      [repProfileId, erpLocationId, exit.erpType, exit.crmKind, now, MIRROR_GRACE_DAYS, MIRROR_PREFIX, exit.erpSign, exit.crmMirrorsOnly],
    );
    for (const r of rows) {
      findings.push({
        kind: exit.finding,
        erp_item_id: r.erp_item_id,
        erp_quantity: r.erp_qty,
        crm_quantity: r.crm_qty,
        pending_quantity: r.pending_qty,
        detail:
          `the ERP records ${r.erp_qty} of item ${r.erp_item_id} ${exit.word} at the location; ` +
          `the CRM mirrored ${r.crm_qty}` +
          (Number(r.pending_qty) > 0 ? `, ${r.pending_qty} of it still on its way` : ""),
      });
    }
  }

  // THE COUNT ADJUSTMENTS (docs/ADR-0023 §3). An approved count's adjustments are mirrored at the
  // rep's location as signed `adjustment` movements (0180). Compared net per item: what the ERP
  // recorded for the CRM's count mirrors against what the CRM applied, mirrors on their way held
  // aside exactly as for the exits. A mirror the outbox gave up on is left out of the CRM side and
  // reported on its own line below — that is a known, named fact, not a difference to hunt for.
  const { rows: counted } = await tx.query<{ erp_item_id: string; erp_qty: string; crm_qty: string; pending_qty: string }>(
    `WITH mirrors AS (
       SELECT t.id, l.erp_item_id::text AS item,
              CASE t.kind WHEN 'adjustment_in' THEN t.quantity ELSE -t.quantity END AS qty
         FROM crm.sample_transaction t
         JOIN crm.sample_lot l ON l.id = t.lot_id
        WHERE t.rep_profile_id = $1 AND t.count_id IS NOT NULL AND t.kind IN ('adjustment_in', 'adjustment_out')),
     erp AS (
       SELECT m.item, SUM(e.quantity) AS qty
         FROM mirrors m
         JOIN crm.sample_erp_movement e ON e.erp_movement_id = $3 || m.id::text
        WHERE e.erp_warehouse_id = $2 AND e.movement_type = 'adjustment'
        GROUP BY m.item),
     crm AS (
       SELECT m.item, SUM(m.qty) AS qty,
              COALESCE(SUM(m.qty) FILTER (
                WHERE e.erp_movement_id IS NULL AND o.created_at > $4::timestamptz - make_interval(days => $5)), 0) AS pending
         FROM mirrors m
         JOIN crm.outbox o ON o.source_table = 'crm.sample_transaction' AND o.source_id = m.id
                          AND o.target_record_id = $3 || m.id::text AND o.state <> 'dead'
                          -- Sent to THIS location: a rep whose location changed has older count
                          -- mirrors at the old one, which this location's ERP side never holds.
                          AND o.payload ->> 'warehouse_id' = $2
         LEFT JOIN crm.sample_erp_movement e ON e.erp_movement_id = o.target_record_id
        GROUP BY m.item),
     items AS (SELECT item FROM erp UNION SELECT item FROM crm)
     SELECT i.item AS erp_item_id, COALESCE(erp.qty, 0)::text AS erp_qty, COALESCE(crm.qty, 0)::text AS crm_qty,
            COALESCE(crm.pending, 0)::text AS pending_qty
       FROM items i LEFT JOIN erp ON erp.item = i.item LEFT JOIN crm ON crm.item = i.item
      WHERE COALESCE(erp.qty, 0) <> COALESCE(crm.qty, 0) - COALESCE(crm.pending, 0)
      ORDER BY i.item`,
    [repProfileId, erpLocationId, MIRROR_PREFIX, now, MIRROR_GRACE_DAYS],
  );
  for (const r of counted) {
    findings.push({
      kind: "count_adjustment_differs",
      erp_item_id: r.erp_item_id,
      erp_quantity: r.erp_qty,
      crm_quantity: r.crm_qty,
      pending_quantity: r.pending_qty,
      detail:
        `the ERP records a net ${r.erp_qty} of item ${r.erp_item_id} adjusted by the CRM's approved stock counts at the location; ` +
        `the CRM applied ${r.crm_qty}` +
        (Number(r.pending_qty) !== 0 ? `, ${r.pending_qty} of it still on its way` : ""),
    });
  }

  const { rows: undelivered } = await tx.query<{
    id: string;
    source_id: string;
    dead_reason: string | null;
    dead_facts: unknown;
    erp_item_id: string;
    kind: string;
    quantity: string;
  }>(
    `SELECT b.id, b.source_id, b.dead_reason, b.dead_facts, l.erp_item_id::text AS erp_item_id,
            t.kind, t.quantity::text AS quantity
       FROM crm.outbox b
       JOIN crm.sample_transaction t ON t.id = b.source_id
       JOIN crm.sample_lot l ON l.id = t.lot_id
      WHERE b.source_table = 'crm.sample_transaction' AND b.state = 'dead'
        AND t.rep_profile_id = $1 AND t.count_id IS NOT NULL AND t.kind IN ('adjustment_in', 'adjustment_out')
      ORDER BY b.dead_at, b.id`,
    [repProfileId],
  );
  for (const u of undelivered) {
    const reason = u.dead_reason ?? "";
    const colon = reason.indexOf(":");
    const code = /^[a-z_]+:/.test(reason) ? reason.slice(0, colon) : null;
    const shortfall = code === "stock_insufficient" ? shortfallOf(u.dead_facts) : null;
    const direction = u.kind === "adjustment_in" ? "found" : "missing";
    findings.push({
      kind: "count_adjustment_not_delivered",
      erp_item_id: u.erp_item_id,
      subject_id: u.id,
      transaction_id: u.source_id,
      ...(code === null ? {} : { refusal_code: code }),
      ...(shortfall === null ? {} : { shortfall }),
      detail:
        `an approved stock count's adjustment (${u.quantity} ${direction}) never reached the ERP` +
        (reason === "" ? "" : `: ${(code === null ? reason : reason.slice(colon + 1)).trim()}`).slice(0, 400) +
        "; until it is sent again the ERP's balance for this item differs by that much",
    });
  }

  const { rows: issues } = await tx.query<{
    id: string;
    erp_item_id: string;
    status: string;
    quantity: string;
    source: string | null;
    issued_at: Date;
    lot_note: string | null;
  }>(
    `SELECT id, erp_item_id::text AS erp_item_id, status, quantity::text AS quantity,
            source_erp_warehouse_id::text AS source, issued_at, lot_note
       FROM crm.sample_issue
      WHERE rep_profile_id = $1 AND status IN ('awaiting_lot', 'awaiting_receipt', 'disputed')
      ORDER BY issued_at`,
    [repProfileId],
  );
  const graceMs = UNCONFIRMED_AFTER_DAYS * 86_400_000;
  for (const i of issues) {
    if (i.status === "awaiting_receipt" && now.getTime() - i.issued_at.getTime() > graceMs) {
      findings.push({
        kind: "issue_unconfirmed",
        erp_item_id: i.erp_item_id,
        subject_id: i.id,
        detail: `issued ${i.quantity} on ${i.issued_at.toISOString().slice(0, 10)} and not confirmed after ${UNCONFIRMED_AFTER_DAYS} days`,
      });
    } else if (i.status === "awaiting_lot") {
      findings.push({
        kind: "issue_awaiting_lot",
        erp_item_id: i.erp_item_id,
        subject_id: i.id,
        detail: `issued ${i.quantity} and waiting for a manager to name the lot: ${i.lot_note ?? ""}`.trim(),
      });
    } else if (i.status === "disputed") {
      findings.push({
        kind: "issue_disputed",
        erp_item_id: i.erp_item_id,
        subject_id: i.id,
        detail: `the rep reported a difference against an issue of ${i.quantity}; it is unresolved`,
      });
    }
    if (i.source === null) {
      findings.push({
        kind: "issue_unpaired",
        erp_item_id: i.erp_item_id,
        subject_id: i.id,
        detail: "the depot's transfer_out for this issue was not found in the ERP, by its link or by its reference",
      });
    }
  }

  const { rows: refused } = await tx.query<{
    id: string;
    source_id: string;
    dead_reason: string;
    dead_facts: unknown;
    erp_item_id: string;
  }>(
    `SELECT b.id, b.source_id, b.dead_reason, b.dead_facts, l.erp_item_id::text AS erp_item_id
       FROM crm.outbox b
       JOIN crm.sample_transaction t ON t.id = b.source_id
       JOIN crm.sample_lot l ON l.id = t.lot_id
      WHERE b.source_table = 'crm.sample_transaction' AND b.state = 'dead'
        AND t.rep_profile_id = $1 AND b.dead_reason ~ '^stock_[a-z_]+:'
        -- A count adjustment's dead mirror has its own line above, with the shortfall when the
        -- ERP named one; listing it here too would report one fact twice.
        AND NOT (t.count_id IS NOT NULL AND t.kind IN ('adjustment_in', 'adjustment_out'))
      ORDER BY b.dead_at, b.id`,
    [repProfileId],
  );
  for (const r of refused) {
    const code = r.dead_reason.slice(0, r.dead_reason.indexOf(":"));
    if (code === "stock_insufficient") {
      const shortfall = shortfallOf(r.dead_facts);
      findings.push({
        kind: "erp_refused_stock_insufficient",
        erp_item_id: shortfall?.itemId ?? r.erp_item_id,
        subject_id: r.id,
        ...(shortfall === null ? {} : { shortfall }),
        detail:
          shortfall === null
            ? `the ERP refused to record movement ${r.source_id}: a warehouse would go below zero`
            : `the ERP refused to record movement ${r.source_id}: ${shortfall.warehouseCode ?? shortfall.warehouseId} ` +
              `holds ${shortfall.available} of ${shortfall.sku ?? shortfall.itemId}` +
              (shortfall.lotNumber !== null ? ` (lot ${shortfall.lotNumber})` : "") +
              ` and the movement takes ${shortfall.requested}`,
      });
    } else {
      findings.push({
        kind: "erp_refused_stock_movement",
        erp_item_id: r.erp_item_id,
        subject_id: r.id,
        refusal_code: code,
        detail: `the ERP refused to record movement ${r.source_id}: ${r.dead_reason.slice(code.length + 1).trim()}`.slice(0, 500),
      });
    }
  }

  const { rows: unmirrored } = await tx.query<{ transaction_id: string; reason: string; erp_item_id: string; kind: string; quantity: string }>(
    `SELECT u.transaction_id, u.reason, l.erp_item_id::text AS erp_item_id, t.kind, t.quantity::text AS quantity
       FROM crm.sample_movement_unmirrored u
       JOIN crm.sample_transaction t ON t.id = u.transaction_id
       JOIN crm.sample_lot l ON l.id = t.lot_id
      WHERE t.rep_profile_id = $1 AND u.recorded_at > $2::timestamptz - make_interval(days => $3)
      ORDER BY u.recorded_at, u.transaction_id`,
    [repProfileId, now, UNMIRRORED_WINDOW_DAYS],
  );
  for (const u of unmirrored) {
    findings.push({
      kind: "exit_not_mirrored",
      erp_item_id: u.erp_item_id,
      subject_id: u.transaction_id,
      unmirrored_reason: u.reason,
      detail: `a ${u.kind} of ${u.quantity} was not sent to the ERP: ${UNMIRRORED_SENTENCE[u.reason] ?? u.reason}`,
    });
  }

  const { rows: declared } = await tx.query<{ id: string; erp_item_id: string; quantity: string; reason: string }>(
    `SELECT t.id, l.erp_item_id::text AS erp_item_id, t.quantity::text AS quantity, t.reason
       FROM crm.sample_transaction t JOIN crm.sample_lot l ON l.id = t.lot_id
      WHERE t.rep_profile_id = $1 AND t.kind = 'receipt' AND t.declared_by IS NOT NULL
        AND t.recorded_at > $2::timestamptz - make_interval(days => $3)
      ORDER BY t.recorded_at`,
    [repProfileId, now, DECLARED_WINDOW_DAYS],
  );
  for (const d of declared) {
    findings.push({
      kind: "declared_receipt",
      erp_item_id: d.erp_item_id,
      subject_id: d.id,
      detail: `${d.quantity} declared into the bag without an ERP issue: ${d.reason}`,
    });
  }

  const location = await stockLocationFor(tx, repProfileId);
  if (
    location !== null &&
    location.override_id !== null &&
    location.erp_resolved_id !== null &&
    location.override_id !== location.erp_resolved_id
  ) {
    findings.push({
      kind: "location_disagrees",
      erp_item_id: null,
      override_location_id: location.override_id,
      erp_location_id: location.erp_resolved_id,
      detail:
        `an administrator set this rep's stock location to ${location.override_id}, and the ERP's custody record ` +
        `says ${location.erp_resolved_id}; the CRM is using the administrator's`,
    });
  }

  const { rows: tracking } = await tx.query<{
    lot_id: string;
    lot_number: string;
    erp_item_id: string;
    controlled: boolean;
    tracking: string;
  }>(
    `SELECT DISTINCT l.id AS lot_id, l.lot_number, l.erp_item_id::text AS erp_item_id, l.controlled, ps.tracking
       FROM crm.sample_lot l
       JOIN crm.product_snapshot ps ON ps.erp_item_id = l.erp_item_id
      WHERE l.id IN (SELECT lot_id FROM crm.sample_holding
                      WHERE rep_profile_id = $1 AND (quantity_on_hand > 0 OR quantity_in_transit > 0)
                     UNION
                     SELECT lot_id FROM crm.sample_issue
                      WHERE rep_profile_id = $1 AND lot_id IS NOT NULL
                        AND status IN ('awaiting_receipt', 'disputed'))
        AND ((l.controlled AND ps.tracking IN ('none', 'lot'))
             OR (NOT l.controlled AND ps.tracking = 'serial'))
      ORDER BY l.lot_number, l.id`,
    [repProfileId],
  );
  for (const t of tracking) {
    findings.push({
      kind: "tracking_disagrees",
      erp_item_id: t.erp_item_id,
      subject_id: t.lot_id,
      lot_number: t.lot_number,
      erp_tracking: t.tracking,
      controlled: t.controlled,
      detail: t.controlled
        ? `lot ${t.lot_number} is controlled in the CRM, but the ERP tracks its item by ${t.tracking}, so the ERP holds no serials for it`
        : `the ERP tracks lot ${t.lot_number}'s item by serial, but the CRM counts the lot by quantity, not unit by unit`,
    });
  }
  return findings;
}

const UNMIRRORED_SENTENCE: Readonly<Record<string, string>> = {
  no_custody_location: "the rep has no stock location in the ERP",
  counterparty_no_custody_location: "the other rep has no stock location in the ERP",
  no_witness: "the destruction had no witness, and the ERP records a destruction only with one",
  rep_not_linked: "the rep is not linked to an ERP employee",
  witness_not_linked: "the witness is not linked to an ERP employee",
  unwitnessed_write_off:
    "a drug sample's expiry write-off has no witness, and the ERP records regulated stock destroyed only with one; destroy it witnessed or return it to the warehouse",
};

export function findingsFingerprint(findings: readonly Finding[]): string {
  // Detail text names dates and counts, which is what makes a repeat run "the same" or not.
  const canonical = JSON.stringify(findings.map((f) => [f.kind, f.erp_item_id, f.subject_id ?? null, f.detail]));
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Compares one rep and records the run. Notifies the rep's supervisors only when the
 * findings CHANGED since the last run, so a standing difference is said once and a nightly
 * job does not become a nightly nag; the notice closes when a run comes back clean.
 */
export async function reconcileRep(
  tx: PoolClient,
  tenantId: string,
  repProfileId: string,
  erpLocationId: string,
  now: Date = new Date(),
): Promise<{ readonly runId: string; readonly differences: number; readonly notified: boolean }> {
  const findings = await compareRep(tx, repProfileId, erpLocationId, now);
  const fingerprint = findingsFingerprint(findings);
  const { rows: last } = await tx.query<{ fingerprint: string }>(
    `SELECT fingerprint FROM crm.sample_reconciliation WHERE rep_profile_id = $1 ORDER BY seq DESC LIMIT 1`,
    [repProfileId],
  );
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO crm.sample_reconciliation
       (tenant_id, run_at, rep_profile_id, erp_location_id, difference_count, fingerprint, findings)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING id`,
    [tenantId, now, repProfileId, erpLocationId, findings.length, fingerprint, JSON.stringify(findings)],
  );
  const runId = rows[0]!.id;
  let notified = false;
  if (findings.length > 0 && last[0]?.fingerprint !== fingerprint) {
    const { rows: rep } = await tx.query<{ display_name: string }>(
      "SELECT display_name FROM crm.rep_profile WHERE id = $1",
      [repProfileId],
    );
    const name = rep[0]?.display_name ?? "a rep";
    // "Notified" means somebody was told: a rep with no supervisor on file raises nothing, and
    // counting that run as notified made the scheduler's log line claim a notice nobody got.
    const raised = await raiseForSupervisors(tx, tenantId, repProfileId, {
      kind: "sample_reconciliation_difference",
      severity: "warning",
      text: noticeText("sample_reconciliation_difference", {
        repName: name,
        findings: findings.map((f) => ({ kind: f.kind, detail: f.detail, itemId: f.erp_item_id })),
      }),
      dedupKey: `reconcile:${repProfileId}:${fingerprint}`,
      subjectTable: "crm.sample_reconciliation",
      subjectId: runId,
      payload: { differences: findings.length, kinds: [...new Set(findings.map((f) => f.kind))] },
    });
    notified = raised.some((r) => r.created);
  }
  return { runId, differences: findings.length, notified };
}

/** The newest run for each rep a supervisor answers for. */
export async function teamReconciliation(
  tx: PoolClient,
  supervisorRepProfileId: string,
): Promise<readonly ReconciliationRun[]> {
  const { rows } = await tx.query<ReconciliationRun>(
    `SELECT DISTINCT ON (r.rep_profile_id)
            r.id, r.rep_profile_id, rp.display_name, r.erp_location_id::text AS erp_location_id, r.run_at,
            r.difference_count, r.findings
       FROM crm.sample_reconciliation r JOIN crm.rep_profile rp ON rp.id = r.rep_profile_id
      WHERE r.rep_profile_id IN (SELECT rep_profile_id FROM crm.managed_rep_ids($1, CURRENT_DATE))
      ORDER BY r.rep_profile_id, r.seq DESC`,
    [supervisorRepProfileId],
  );
  return [...rows].sort((a, b) => b.difference_count - a.difference_count || a.display_name.localeCompare(b.display_name));
}
