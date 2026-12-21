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

/** The vocabularies the activity can be filtered by — 0100's CHECKs, restated for the route's parser. */
export const SIGN_IN_EVENT_METHODS: readonly SignInEventMethod[] = ["password", "passkey", "sso", "refresh", "admin"];
export const SIGN_IN_OUTCOMES: readonly SignInOutcome[] = [
  "signed_in", "failed", "locked", "password_change_required", "password_changed", "password_issued",
  "signed_out", "refresh_reused", "disabled", "enabled", "passkey_added", "passkey_removed", "sso_linked",
  "sso_unlinked", "sso_link_opened", "reset_requested", "refused",
];

/** The most rows one export carries (docs/ADR-0016). A screen shows at most 500. */
export const SIGN_IN_EVENTS_EXPORT_MAX = 10_000;

/** What an administrator narrows the activity to (docs/ADR-0016). Every field optional. */
export interface SignInEventFilter {
  readonly repProfileId?: string | null;
  readonly outcomes?: readonly SignInOutcome[] | null;
  readonly method?: SignInEventMethod | null;
  /** Inclusive lower bound on `at`. */
  readonly from?: Date | null;
  /** Exclusive upper bound on `at`. */
  readonly to?: Date | null;
  readonly limit?: number;
  /** The cap `limit` is clamped to: 500 for a screen, `SIGN_IN_EVENTS_EXPORT_MAX` for an export. */
  readonly maxLimit?: number;
}

export async function listSignInEvents(
  tx: PoolClient,
  tenantId: string,
  options: SignInEventFilter = {},
): Promise<readonly SignInEventRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), options.maxLimit ?? 500);
  const outcomes = options.outcomes != null && options.outcomes.length > 0 ? [...options.outcomes] : null;
  const { rows } = await tx.query<SignInEventRow>(
    `SELECT e.id::text AS id, e.rep_profile_id::text AS rep_profile_id, r.display_name, e.method, e.outcome,
            e.reason, e.actor_rep_profile_id::text AS actor_rep_profile_id, a.display_name AS actor_display_name, e.at
       FROM crm.sign_in_event e
       LEFT JOIN crm.rep_profile r ON r.tenant_id = e.tenant_id AND r.id = e.rep_profile_id
       LEFT JOIN crm.rep_profile a ON a.tenant_id = e.tenant_id AND a.id = e.actor_rep_profile_id
      WHERE e.tenant_id = $1 AND ($2::uuid IS NULL OR e.rep_profile_id = $2::uuid)
        AND ($4::text[] IS NULL OR e.outcome = ANY ($4::text[]))
        AND ($5::text IS NULL OR e.method = $5)
        AND ($6::timestamptz IS NULL OR e.at >= $6)
        AND ($7::timestamptz IS NULL OR e.at < $7)
      ORDER BY e.at DESC, e.id
      LIMIT $3`,
    [tenantId, options.repProfileId ?? null, limit, outcomes, options.method ?? null, options.from ?? null, options.to ?? null],
  );
  return rows;
}

/**
 * The activity as CSV (RFC 4180), for an administrator to file or hand to an auditor
 * (docs/ADR-0016). A cell that a spreadsheet would read as a formula (`=`, `+`, `-`, `@`, tab,
 * carriage return) is prefixed with `'`, because a display name is typed by an administrator and a
 * file opened in a spreadsheet must not run what somebody typed (OWASP's CSV injection guidance).
 */
export function signInEventsCsv(rows: readonly SignInEventRow[]): string {
  const header = ["at", "rep_profile_id", "display_name", "method", "outcome", "reason", "actor_rep_profile_id", "actor_display_name"];
  const lines = [header.join(",")];
  for (const e of rows) {
    lines.push(
      [
        e.at.toISOString(),
        e.rep_profile_id,
        e.display_name,
        e.method,
        e.outcome,
        e.reason,
        e.actor_rep_profile_id,
        e.actor_display_name,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

function csvCell(value: string | null): string {
  if (value === null) return "";
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
