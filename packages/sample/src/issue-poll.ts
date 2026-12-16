import type { PoolClient } from "pg";

import { ingestLocationMovements, type ErpStockMovementRow } from "./issues.js";
import { reconcileRep, stockLocations } from "./reconcile.js";

/**
 * What the issue poll needs from the ERP: the movements at a warehouse, and the movements
 * carrying a reference. A seam rather than `ErpClient` so the sample package does not
 * depend on the ACL, and so a test can hand it a fixed list.
 *
 * Both read EVERYTHING matching: the ERP's `StockMovement` is filterable by `warehouse_id`
 * and `item_id` only, and sortable by nothing (ERP follow-up F3), so there is no "since"
 * to ask for. A location receives a handful of issues a month, which is why a full read
 * per location is affordable; ADR-0005 records the point at which it would stop being.
 */
export interface StockMovementReader {
  movementsAt(tenantId: string, erpWarehouseId: string): Promise<readonly ErpStockMovementRow[]>;
  movementsByReference(tenantId: string, reference: string): Promise<readonly ErpStockMovementRow[]>;
}

export interface IssuePollReport {
  readonly locations: number;
  readonly movementsRead: number;
  readonly issuesCreated: number;
  readonly awaitingLot: number;
  /** Locations whose read failed; the others still ran. */
  readonly failed: readonly { readonly repProfileId: string; readonly error: string }[];
}

/**
 * Reads every rep location and records new issues. Runs in one tenant's context.
 *
 * Each location is its own savepoint, so one location the ERP refuses to list does not
 * lose the others; it is reported and the next run tries again.
 */
export async function pollIssues(
  tx: PoolClient,
  tenantId: string,
  reader: StockMovementReader,
  now: Date = new Date(),
): Promise<IssuePollReport> {
  const locations = await stockLocations(tx);
  let movementsRead = 0;
  let issuesCreated = 0;
  let awaitingLot = 0;
  const failed: { repProfileId: string; error: string }[] = [];
  for (const loc of locations) {
    await tx.query("SAVEPOINT issue_poll_location");
    try {
      const movements = await reader.movementsAt(tenantId, loc.erp_warehouse_id);
      movementsRead += movements.length;
      const known = await knownMovementIds(tx, movements.map((m) => m.id));
      const sources = new Map<string, string>();
      for (const m of movements) {
        if (m.movement_type !== "transfer_in" || known.has(m.id) || m.reference === null) continue;
        if (sources.has(m.reference)) continue;
        // The depot's half of the transfer: same reference, a transfer_out, another warehouse.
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
        movements,
        sources,
        now,
      });
      issuesCreated += result.recorded;
      awaitingLot += result.awaitingLot;
      await tx.query("RELEASE SAVEPOINT issue_poll_location");
    } catch (err) {
      await tx.query("ROLLBACK TO SAVEPOINT issue_poll_location");
      failed.push({ repProfileId: loc.rep_profile_id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { locations: locations.length, movementsRead, issuesCreated, awaitingLot, failed };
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
