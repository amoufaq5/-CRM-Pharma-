import type { PoolClient } from "pg";

import { CRM_MIRROR_PREFIX, ingestLocationMovements, type ErpStockMovementRow } from "./issues.js";
import { reconcileRep, stockLocations } from "./reconcile.js";

/**
 * What the issue poll needs from the ERP. A seam rather than `ErpClient` so the sample package
 * does not depend on the ACL, and so a test can hand it a fixed list.
 *
 * Since the ERP's ADR-0522 the list filters and sorts on `created_at`, which the server stamps, so
 * `movementsAt` is asked only for what was recorded since the location's watermark (docs/ADR-0009).
 * A reader that cannot — an older ERP, or a test handing back a fixed list — returns a plain array,
 * and the poll treats that as a full read: every movement is stored idempotently either way, so a
 * full read is only slower, never wrong.
 *
 * `movement` reads one movement by id: the depot's transfer_out a transfer_in names. Optional, for
 * the same reason; without it the poll falls back to the reference search.
 */
export interface StockMovementReader {
  movementsAt(
    tenantId: string,
    erpWarehouseId: string,
    createdSince?: Date | null,
  ): Promise<readonly ErpStockMovementRow[] | MovementRead>;
  movement?(tenantId: string, id: string): Promise<ErpStockMovementRow | null>;
  movementsByReference(tenantId: string, reference: string): Promise<readonly ErpStockMovementRow[]>;
}

export interface MovementRead {
  readonly rows: readonly ErpStockMovementRow[];
  /** True when the read asked only for what was recorded since `createdSince`. */
  readonly incremental: boolean;
}

export interface IssuePollReport {
  readonly locations: number;
  /** Movements the ERP handed back, across every location. */
  readonly movementsRead: number;
  /** Of those, movements the CRM had not stored before. */
  readonly newMovements: number;
  /** Locations read incrementally, and locations read in full. */
  readonly incrementalReads: number;
  readonly fullReads: number;
  readonly issuesCreated: number;
  readonly awaitingLot: number;
  /** Arrivals whose depot was found by the transfer_out they name, and by the legacy reference match. */
  readonly pairedByLink: number;
  readonly pairedByReference: number;
  /** Locations whose read failed; the others still ran. */
  readonly failed: readonly { readonly repProfileId: string; readonly error: string }[];
}

/**
 * How far behind the watermark each poll starts reading.
 *
 * The ERP stamps `created_at` when the write runs, not when it commits, so a slow transaction can
 * become visible after a faster one stamped later — and a poll between the two would move its
 * watermark past the slow one and never see it. Ten minutes is longer than the ERP lets a statement
 * or an idle transaction run, so anything stamped before the overlap's start has committed or never
 * will. The rows re-read inside the overlap are de-duplicated by movement id.
 */
export const WATERMARK_OVERLAP_MS = 10 * 60_000;

/**
 * Reads every rep location and records new issues. Runs in one tenant's context.
 *
 * Each location is its own savepoint, so one location the ERP refuses to list does not lose the
 * others; it is reported, its watermark does not move, and the next run tries again.
 */
export async function pollIssues(
  tx: PoolClient,
  tenantId: string,
  reader: StockMovementReader,
  now: Date = new Date(),
): Promise<IssuePollReport> {
  const locations = await stockLocations(tx);
  let movementsRead = 0;
  let newMovements = 0;
  let incrementalReads = 0;
  let fullReads = 0;
  let issuesCreated = 0;
  let awaitingLot = 0;
  let pairedByLink = 0;
  let pairedByReference = 0;
  const failed: { repProfileId: string; error: string }[] = [];
  for (const loc of locations) {
    await tx.query("SAVEPOINT issue_poll_location");
    try {
      const watermark = await watermarkOf(tx, loc.erp_warehouse_id);
      const since = watermark === null ? null : new Date(watermark.getTime() - WATERMARK_OVERLAP_MS);
      const read = await reader.movementsAt(tenantId, loc.erp_warehouse_id, since);
      const rows = Array.isArray(read) ? (read as readonly ErpStockMovementRow[]) : (read as MovementRead).rows;
      const incremental = !Array.isArray(read) && (read as MovementRead).incremental;
      if (incremental) incrementalReads += 1;
      else fullReads += 1;
      movementsRead += rows.length;

      const known = await knownMovementIds(tx, rows.map((m) => m.id));
      const linkedSources = new Map<string, string>();
      const sources = new Map<string, string>();
      for (const m of rows) {
        if (m.movement_type !== "transfer_in" || known.has(m.id) || m.id.startsWith(CRM_MIRROR_PREFIX)) continue;
        if (m.warehouse_id !== loc.erp_warehouse_id) continue;
        // ADR-0522: the arrival names the departure it received. Exact, and one read.
        const outId = m.transfer_out_movement_id ?? null;
        if (outId !== null && reader.movement !== undefined) {
          const out = await reader.movement(tenantId, outId);
          if (out !== null && out.movement_type === "transfer_out" && out.warehouse_id !== loc.erp_warehouse_id) {
            linkedSources.set(outId, out.warehouse_id);
            continue;
          }
        }
        // Legacy: a movement from before the ERP linked transfers. The depot's half shares the
        // reference text — the first transfer_out found with it wins, which is why ADR-0005 called
        // this a heuristic and why a linked arrival never comes here.
        if (m.reference === null || sources.has(m.reference)) continue;
        const pair = (await reader.movementsByReference(tenantId, m.reference)).find(
          (p) =>
            p.movement_type === "transfer_out" &&
            p.reference === m.reference &&
            p.warehouse_id !== loc.erp_warehouse_id &&
            p.item_id === m.item_id,
        );
        if (pair !== undefined) sources.set(m.reference, pair.warehouse_id);
      }
      const result = await ingestLocationMovements(tx, tenantId, {
        repProfileId: loc.rep_profile_id,
        erpLocationId: loc.erp_warehouse_id,
        movements: rows,
        sources,
        linkedSources,
        now,
      });
      issuesCreated += result.recorded;
      awaitingLot += result.awaitingLot;
      newMovements += result.newMovements;
      pairedByLink += result.pairedByLink;
      pairedByReference += result.pairedByReference;

      await advanceWatermark(tx, tenantId, loc.erp_warehouse_id, watermark, rows, incremental, now);
      await tx.query("RELEASE SAVEPOINT issue_poll_location");
    } catch (err) {
      await tx.query("ROLLBACK TO SAVEPOINT issue_poll_location");
      failed.push({ repProfileId: loc.rep_profile_id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return {
    locations: locations.length,
    movementsRead,
    newMovements,
    incrementalReads,
    fullReads,
    issuesCreated,
    awaitingLot,
    pairedByLink,
    pairedByReference,
    failed,
  };
}

async function watermarkOf(tx: PoolClient, erpWarehouseId: string): Promise<Date | null> {
  const { rows } = await tx.query<{ created_at_watermark: Date | null }>(
    "SELECT created_at_watermark FROM crm.sample_poll_watermark WHERE erp_warehouse_id = $1",
    [erpWarehouseId],
  );
  return rows[0]?.created_at_watermark ?? null;
}

/**
 * Moves the location's watermark to the newest `created_at` the read returned, never backwards.
 * A read whose rows carry no `created_at` (an ERP from before ADR-0522) leaves it null, so every
 * poll of that location stays a full read until the ERP can say.
 */
async function advanceWatermark(
  tx: PoolClient,
  tenantId: string,
  erpWarehouseId: string,
  previous: Date | null,
  rows: readonly ErpStockMovementRow[],
  incremental: boolean,
  now: Date,
): Promise<void> {
  let newest = previous;
  for (const r of rows) {
    if (r.created_at === undefined || r.created_at === null) continue;
    const at = new Date(r.created_at);
    if (Number.isNaN(at.getTime())) continue;
    if (newest === null || at > newest) newest = at;
  }
  await tx.query(
    `INSERT INTO crm.sample_poll_watermark
       (tenant_id, erp_warehouse_id, created_at_watermark, last_mode, last_read, last_polled_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, erp_warehouse_id) DO UPDATE
       SET created_at_watermark = GREATEST(crm.sample_poll_watermark.created_at_watermark, EXCLUDED.created_at_watermark),
           last_mode = EXCLUDED.last_mode, last_read = EXCLUDED.last_read, last_polled_at = EXCLUDED.last_polled_at`,
    [tenantId, erpWarehouseId, newest, incremental ? "incremental" : "full", rows.length, now],
  );
}

async function knownMovementIds(tx: PoolClient, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await tx.query<{ id: string }>(
    "SELECT erp_movement_id::text AS id FROM crm.sample_issue WHERE erp_movement_id = ANY($1::text[])",
    [ids],
  );
  return new Set(rows.map((r) => r.id));
}

/** Reconciles every rep with a location. Runs in one tenant's context. */
export async function reconcileAll(
  tx: PoolClient,
  tenantId: string,
  now: Date = new Date(),
): Promise<{ readonly reps: number; readonly withDifferences: number; readonly notified: number }> {
  const locations = await stockLocations(tx);
  let withDifferences = 0;
  let notified = 0;
  for (const loc of locations) {
    const r = await reconcileRep(tx, tenantId, loc.rep_profile_id, loc.erp_warehouse_id, now);
    if (r.differences > 0) withDifferences += 1;
    if (r.notified) notified += 1;
  }
  return { reps: locations.length, withDifferences, notified };
}
