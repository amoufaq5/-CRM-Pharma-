import type { PoolClient } from "pg";

/**
 * How stale a phone's reference data may be (0091, docs/ADR-0006).
 *
 * The defaults are the recommended figures and are written in TWO places on purpose — the
 * migration's column defaults and these constants — with `offline-policy.contract.test.ts`
 * asserting they agree. The app needs them too, for a device that has never been told its
 * tenant's figures, and a third copy lives in the field app with its own test against these.
 */
export const DEFAULT_REFERENCE_WARN_HOURS = 24;
export const DEFAULT_REFERENCE_BLOCK_HOURS = 168;
/** The CHECK's ceiling: thirty days. Longer is not a policy, it is the control turned off. */
export const MAX_REFERENCE_HOURS = 720;

export interface OfflinePolicy {
  readonly referenceWarnHours: number;
  readonly referenceBlockHours: number;
  /** False while the tenant has never set it: these are the defaults, not anyone's decision. */
  readonly configured: boolean;
  readonly updatedAt: string | null;
}

export class InvalidOfflinePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidOfflinePolicyError";
  }
}

interface Row {
  readonly reference_warn_hours: number;
  readonly reference_block_hours: number;
  readonly updated_at: Date;
}

/** The tenant's policy, or the defaults. Never provisions a row: a read is not a decision. */
export async function offlinePolicy(tx: PoolClient, tenantId: string): Promise<OfflinePolicy> {
  const { rows } = await tx.query<Row>(
    `SELECT reference_warn_hours, reference_block_hours, updated_at
       FROM crm.offline_policy WHERE tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (row === undefined) {
    return {
      referenceWarnHours: DEFAULT_REFERENCE_WARN_HOURS,
      referenceBlockHours: DEFAULT_REFERENCE_BLOCK_HOURS,
      configured: false,
      updatedAt: null,
    };
  }
  return {
    referenceWarnHours: row.reference_warn_hours,
    referenceBlockHours: row.reference_block_hours,
    configured: true,
    updatedAt: row.updated_at.toISOString(),
  };
}

export interface OfflinePolicyChange {
  readonly referenceWarnHours?: number;
  readonly referenceBlockHours?: number;
}

/** What would actually move, in the database's column names — what 0062's rules are written against. */
export function offlinePolicyDelta(current: OfflinePolicy, change: OfflinePolicyChange): Record<string, number> {
  const moving: Record<string, number> = {};
  if (change.referenceWarnHours !== undefined && change.referenceWarnHours !== current.referenceWarnHours) {
    moving["reference_warn_hours"] = change.referenceWarnHours;
  }
  if (change.referenceBlockHours !== undefined && change.referenceBlockHours !== current.referenceBlockHours) {
    moving["reference_block_hours"] = change.referenceBlockHours;
  }
  return moving;
}

/**
 * Sets the policy. Must run inside an attribution block (`withAttribution`): the table is under
 * 0061, so the database refuses an unattributed write, and a four-eyed column (0062) needs an
 * approved proposal in `app.change_proposal` as well.
 *
 * The relation between the two figures is checked here as well as by the CHECK, so the refusal
 * names both values rather than a constraint.
 */
export async function setOfflinePolicy(
  tx: PoolClient,
  tenantId: string,
  change: OfflinePolicyChange,
): Promise<OfflinePolicy> {
  const current = await offlinePolicy(tx, tenantId);
  const warn = change.referenceWarnHours ?? current.referenceWarnHours;
  const block = change.referenceBlockHours ?? current.referenceBlockHours;
  for (const [name, value] of [
    ["referenceWarnHours", warn],
    ["referenceBlockHours", block],
  ] as const) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_REFERENCE_HOURS) {
      throw new InvalidOfflinePolicyError(`${name} must be a whole number of hours from 1 to ${MAX_REFERENCE_HOURS}, not ${value}`);
    }
  }
  if (warn >= block) {
    throw new InvalidOfflinePolicyError(
      `the warning (${warn}h) must come before the block (${block}h) — otherwise a rep goes from no warning straight to refused`,
    );
  }
  // THE DEFAULT ROW FIRST, then an UPDATE — never one INSERT carrying the chosen values. 0062
  // exempts a row's CREATION from four eyes (a mapping that did not exist cannot have been
  // changed), so a tenant's first write landing as an INSERT at 720 hours would lengthen the
  // block on one signature. Provisioning at the declared defaults is exempt from attribution
  // too (0061: nothing was chosen), which leaves the real change to arrive as an amendment and
  // meet both rules.
  await tx.query(`INSERT INTO crm.offline_policy (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`, [tenantId]);
  await tx.query(
    `UPDATE crm.offline_policy
        SET reference_warn_hours = $2, reference_block_hours = $3, updated_at = now()
      WHERE tenant_id = $1`,
    [tenantId, warn, block],
  );
  return offlinePolicy(tx, tenantId);
}
