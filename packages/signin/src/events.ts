import type { PoolClient } from "pg";

/**
 * Sign-in activity (`crm.sign_in_event`): what an administrator reads to answer "has this rep
 * signed in, and from where did it go wrong".
 *
 * One function, called inside the caller's tenant context, so an event is written in the same
 * transaction as the fact it records — a session that exists with no `signed_in` row, or a
 * row saying a password was changed when the change rolled back, would make the activity a
 * story rather than a record.
 */
export type SignInEventMethod = "password" | "passkey" | "sso" | "refresh" | "admin";

export type SignInOutcome =
  | "signed_in"
  | "failed"
  | "locked"
  | "password_change_required"
  | "password_changed"
  | "password_issued"
  | "signed_out"
  | "refresh_reused"
  | "disabled"
  | "enabled"
  | "passkey_added"
  | "passkey_removed"
  | "sso_linked"
  | "sso_unlinked"
  | "sso_link_opened"
  | "reset_requested"
  | "refused";

export interface SignInEventInput {
  readonly tenantId: string;
  readonly repProfileId: string | null;
  readonly method: SignInEventMethod;
  readonly outcome: SignInOutcome;
  readonly reason?: string | null;
  readonly actorRepProfileId?: string | null;
}

export async function recordSignInEvent(tx: PoolClient, event: SignInEventInput): Promise<void> {
  await tx.query(
    `INSERT INTO crm.sign_in_event (tenant_id, rep_profile_id, method, outcome, reason, actor_rep_profile_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [event.tenantId, event.repProfileId, event.method, event.outcome, event.reason ?? null, event.actorRepProfileId ?? null],
  );
}

export interface SignInEventRow {
  readonly id: string;
  readonly rep_profile_id: string | null;
  readonly display_name: string | null;
  readonly method: SignInEventMethod;
  readonly outcome: SignInOutcome;
  readonly reason: string | null;
  readonly actor_rep_profile_id: string | null;
  readonly actor_display_name: string | null;
  readonly at: Date;
}

export async function listSignInEvents(
  tx: PoolClient,
  tenantId: string,
  options: { readonly repProfileId?: string | null; readonly limit?: number } = {},
): Promise<readonly SignInEventRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const { rows } = await tx.query<SignInEventRow>(
    `SELECT e.id::text AS id, e.rep_profile_id::text AS rep_profile_id, r.display_name, e.method, e.outcome,
            e.reason, e.actor_rep_profile_id::text AS actor_rep_profile_id, a.display_name AS actor_display_name, e.at
       FROM crm.sign_in_event e
       LEFT JOIN crm.rep_profile r ON r.tenant_id = e.tenant_id AND r.id = e.rep_profile_id
       LEFT JOIN crm.rep_profile a ON a.tenant_id = e.tenant_id AND a.id = e.actor_rep_profile_id
      WHERE e.tenant_id = $1 AND ($2::uuid IS NULL OR e.rep_profile_id = $2::uuid)
      ORDER BY e.at DESC, e.id
      LIMIT $3`,
    [tenantId, options.repProfileId ?? null, limit],
  );
  return rows;
}
