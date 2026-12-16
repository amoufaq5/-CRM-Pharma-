import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

import { raiseForSupervisors } from "@crm/notify";

/**
 * Which ERP warehouse is a rep's stock location (0082, ADR-0005).
 *
 * The ERP has no notion of a rep holding stock; the convention is one warehouse per rep —
 * a `transit` or `virtual` one in the ERP's own vocabulary — that the depot transfers
 * samples into. This is the one row that says which is whose. An administrator sets it,
 * attributed (0061), because pointing a rep at the wrong location hands them another rep's
 * issues.
 */
export interface RepStockLocation {
  readonly rep_profile_id: string;
  readonly display_name: string;
  readonly erp_warehouse_id: string;
  readonly updated_at: Date;
}

export async function stockLocations(tx: PoolClient): Promise<readonly RepStockLocation[]> {
  const { rows } = await tx.query<RepStockLocation>(
    `SELECT s.rep_profile_id, rp.display_name, s.erp_warehouse_id::text AS erp_warehouse_id, s.updated_at
       FROM crm.rep_stock_location s JOIN crm.rep_profile rp ON rp.id = s.rep_profile_id
      ORDER BY rp.display_name`,
  );
  return rows;
}

export async function stockLocationOf(tx: PoolClient, repProfileId: string): Promise<string | null> {
  const { rows } = await tx.query<{ erp_warehouse_id: string }>(
    "SELECT erp_warehouse_id::text AS erp_warehouse_id FROM crm.rep_stock_location WHERE rep_profile_id = $1",
    [repProfileId],
  );
  return rows[0]?.erp_warehouse_id ?? null;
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
  /** Stock entered the bag by a manager's declaration rather than an ERP issue (recent). */
  | "declared_receipt";

export interface Finding {
  readonly kind: FindingKind;
  readonly erp_item_id: string | null;
  readonly detail: string;
  readonly erp_quantity?: string;
  readonly crm_quantity?: string;
  readonly pending_quantity?: string;
  readonly subject_id?: string;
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

const ERP_IN = ["transfer_in", "receipt", "return"];
const ERP_OUT = ["transfer_out", "issue"];

/**
 * Compares one rep's ledger with their ERP location. Pure read; `reconcileRep` records it.
 *
 * Per item: the ERP balance at the location is every arrival minus every departure the CRM
 * has seen there (an `adjustment` counts by its own sign). The CRM's side is what was
 * received against an issue minus what went back to a warehouse. Pending issues — not yet
 * confirmed, disputed, or awaiting a lot — are in the ERP's figure and not yet in the CRM's,
 * so they are subtracted before calling anything a difference: an issue in the rep's queue
 * is the system working, not a discrepancy.
 *
 * What it does NOT compare: disbursements, destructions and write-offs. The ERP never hears
 * of them (only receipts and returns cross the boundary, 0005), so a rep's ERP location keeps
 * counting stock already handed to prescribers. That is ERP follow-up F5 in ADR-0005, and
 * the reason this compares what was received and returned rather than what is held.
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
        WHERE erp_warehouse_id = $2
        GROUP BY erp_item_id),
     crm AS (
       SELECT l.erp_item_id::text AS item,
              SUM(CASE WHEN t.kind = 'receipt' AND t.issue_id IS NOT NULL THEN t.quantity
                       WHEN t.kind = 'return_to_warehouse' THEN -t.quantity
                       ELSE 0 END) AS qty
         FROM crm.sample_transaction t JOIN crm.sample_lot l ON l.id = t.lot_id
        WHERE t.rep_profile_id = $1 AND t.kind IN ('receipt', 'return_to_warehouse')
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
    [repProfileId, erpLocationId, ERP_IN, ERP_OUT],
  );
  for (const b of balances) {
    // Positive: the ERP location holds stock the CRM has neither received nor has pending.
    // Negative: the CRM accounts for (received plus pending) more than the ERP location holds.
    const erpAhead = !b.gap_qty.startsWith("-");
    const gap = erpAhead ? b.gap_qty : b.gap_qty.slice(1);
    findings.push({
      kind: "balance_differs",
      erp_item_id: b.erp_item_id,
      erp_quantity: b.erp_qty,
      crm_quantity: b.crm_qty,
      pending_quantity: b.pending_qty,
      detail:
        `the ERP location holds ${b.erp_qty} of item ${b.erp_item_id}; the CRM received ${b.crm_qty} net of returns` +
        (Number(b.pending_qty) > 0 ? ` and ${b.pending_qty} is still pending` : "") +
        (erpAhead
          ? `, so the ERP location holds ${gap} the CRM does not account for`
          : `, so the CRM accounts for ${gap} more than the ERP location holds`),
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
        detail: "no depot transfer_out carries this issue's reference in the ERP",
      });
    }
  }

  const { rows: refused } = await tx.query<{ id: string; source_id: string; dead_reason: string }>(
    `SELECT b.id, b.source_id, b.dead_reason
       FROM crm.outbox b
       JOIN crm.sample_transaction t ON t.id = b.source_id
      WHERE b.source_table = 'crm.sample_transaction' AND b.state = 'dead'
        AND t.rep_profile_id = $1 AND b.dead_reason LIKE 'stock_insufficient:%'
      ORDER BY b.dead_at`,
    [repProfileId],
  );
  for (const r of refused) {
    findings.push({
      kind: "erp_refused_stock_insufficient",
      erp_item_id: null,
      subject_id: r.id,
      detail: `the ERP refused to record movement ${r.source_id}: a warehouse would go below zero`,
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
  return findings;
}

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
    await raiseForSupervisors(tx, tenantId, repProfileId, {
      kind: "sample_reconciliation_difference",
      severity: "warning",
      subject: `${name}'s samples disagree with the ERP in ${findings.length} way(s)`,
      body: findings.map((f) => `• ${f.detail}`).join("\n").slice(0, 2000),
      dedupKey: `reconcile:${repProfileId}:${fingerprint}`,
      subjectTable: "crm.sample_reconciliation",
      subjectId: runId,
      payload: { differences: findings.length, kinds: [...new Set(findings.map((f) => f.kind))] },
    });
    notified = true;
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
