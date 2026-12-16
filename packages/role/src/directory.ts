/**
 * The tenant's people, as an administrator needs to see them: who they are, whether they are
 * active, which roles they hold today, and where their notifications are emailed.
 *
 * WHY A DIRECTORY AND NOT TWO MORE COLUMNS ON AN EXISTING LIST. Two administrative acts had no
 * list to start from:
 *
 *   - granting a role names a rep by id, and the only tenant-wide rep list a client could reach
 *     (`/v1/samples/transfer-peers`) leaves out the caller and anybody suspended — so an
 *     administrator could not see the person they were about to appoint next to the roles that
 *     person already holds;
 *   - `DELETE /v1/admin/reps/:id/notify-address` stops emailing a rep, and
 *     `GET /v1/admin/notify-addresses` lists only the reps with NO address. The reps an
 *     administrator could stop emailing were the one set nothing listed.
 *
 * One read answers both, because both are "who is in this tenant and what is set on them".
 *
 * THE ADDRESS IS A CURRENT SETTING, NOT A SUGGESTION. `work_email_hint` is deliberately absent:
 * 0003 declares it a reconciliation hint that must never be load-bearing, and putting it in a
 * column beside the real address is how a screen ends up offering to stop mailing somebody
 * who was never mailed.
 *
 * ROLES ARE AS OF TODAY, through `crm.rep_roles`, which is the predicate authorisation uses —
 * so a suspended rep's grants read as none here, exactly as the API treats them, rather than
 * a second opinion counting rows in `crm.rep_role`.
 */
import type { PoolClient } from "pg";

export interface DirectoryEntry {
  readonly rep_profile_id: string;
  readonly display_name: string;
  readonly employee_number: string;
  readonly status: string;
  /** Roles in force today, sorted, through `crm.rep_roles`. Empty for a suspended rep. */
  readonly roles: readonly string[];
  /** Where this rep's notifications are emailed; null for never set and for withdrawn alike. */
  readonly notify_address: string | null;
  /** When the address row last changed (set or withdrawn); null when there was never a row. */
  readonly notify_address_updated_at: string | null;
}

export interface DirectoryOptions {
  /** Default false: active reps only, which is the set a grant or an address is about. */
  readonly includeInactive?: boolean;
}

/**
 * Every rep in the tenant, by name.
 *
 * The tenant is matched in SQL as well as by RLS, for the reason `listGrants` gives: a
 * connection whose role bypasses the policy must still not reach across.
 */
export async function repDirectory(
  tx: PoolClient,
  tenantId: string,
  options: DirectoryOptions = {},
): Promise<readonly DirectoryEntry[]> {
  const { rows } = await tx.query<DirectoryEntry>(
    `SELECT r.id                                  AS rep_profile_id,
            r.display_name,
            r.employee_number,
            r.status,
            crm.rep_roles(r.id, CURRENT_DATE)     AS roles,
            a.address                             AS notify_address,
            CASE WHEN a.updated_at IS NULL THEN NULL
                 ELSE to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            END                                   AS notify_address_updated_at
       FROM crm.rep_profile r
       LEFT JOIN crm.rep_notify_address a
              ON a.tenant_id = r.tenant_id AND a.rep_profile_id = r.id
      WHERE r.tenant_id = $1
        AND ($2::boolean OR r.status = 'active')
      ORDER BY r.display_name, r.id`,
    [tenantId, options.includeInactive ?? false],
  );
  return rows;
}
