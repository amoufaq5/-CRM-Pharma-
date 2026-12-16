import { withTenantContext } from "@crm/db";
import { rolesNow, type Role } from "@crm/role";
import type { PoolClient } from "pg";
import { forbidden, tenantDeleted, unauthenticated } from "./problems.js";
import type { JwtClaims } from "./jwt.js";

export interface Principal {
  readonly tenantId: string;
  readonly repProfileId: string;
  readonly subject: string;
  readonly displayName: string;
  /** The rep's own ERP Employee id, when the mapping has been reconciled. */
  readonly erpEmployeeId: string | null;
  /**
   * The administrative roles this rep holds RIGHT NOW (0023). Sorted; usually empty.
   *
   * Resolved once per request, with the principal, under the same tenant context — so
   * an administrative route costs no extra round trip and cannot read a role from a
   * connection whose tenant GUC was set by something else.
   *
   * As-of today, never as-of a query parameter. `?on=` scopes what a READ returns and
   * several routes honour it; letting it reach an authorisation decision would let a
   * caller pick the date on which they were an administrator.
   */
  readonly roles: readonly Role[];
  /**
   * The CRM session this request rides on, when the token is one the CRM minted itself
   * (docs/ADR-0007). Absent for a token from an external identity provider, which has no
   * session here to revoke. Checked live on every request, in the same query as the profile, so
   * a sign-out, a password change or a disabled rep takes effect at the next request.
   */
  readonly session?: {
    readonly id: string;
    readonly method: "password" | "passkey" | "sso";
    readonly authenticatedAt: Date;
  };
}

/** What `resolvePrincipal` is told about a CRM-minted token's session. */
export interface SessionClaim {
  readonly id: string;
  readonly method: "password" | "passkey" | "sso";
  readonly authenticatedAt: Date;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves a verified token into a CRM principal.
 *
 * The mapping is `crm.rep_profile.subject`, the table ADR-0001 Q3 exists for:
 * nothing in the ERP links a login to an Employee, so the CRM owns that link.
 *
 * The tenant comes from the token's `tenant` claim when the IdP issues one, and
 * otherwise must be supplied by the caller (a header) — but EITHER WAY the
 * (tenant, subject) pair must resolve to a rep_profile row. A subject that does
 * not is refused, so a valid token from the right IdP for a person who is not a
 * rep in that tenant gets nothing. That is the whole point of authorising here
 * rather than at the ERP, which cannot scope a read at all (report R2).
 *
 * A suspended or departed rep is refused too. Their token stays cryptographically
 * valid until it expires, so "still has a token" must not mean "still has access".
 */
export async function resolvePrincipal(
  client: PoolClient,
  claims: JwtClaims,
  tenantHint: string | null,
  session: SessionClaim | null = null,
): Promise<Principal> {
  const tenantId = typeof claims.tenant === "string" ? claims.tenant : tenantHint;
  if (tenantId === null || !UUID_RE.test(tenantId)) {
    throw unauthenticated(
      "no tenant could be determined — the token carries no `tenant` claim and no valid x-tenant-id header was sent",
    );
  }

  const resolved = await withTenantContext(client, tenantId, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      display_name: string;
      status: string;
      erp_employee_id: string | null;
      tenant_status: string | null;
      session_live: boolean | null;
    }>(
      // `crm.tenant` joined here rather than read separately, and LEFT rather than INNER.
      //
      // It is the deliberately RLS-exempt registry, so joining it inside the tenant context
      // is free and costs no second round trip on a path every request takes.
      //
      // LEFT rather than INNER, and since 0075 the two are EQUIVALENT here — which is worth
      // saying because the comment this replaces argued at length for the difference.
      //
      // It said `tenant_status IS NULL` meaning "not listed" must not refuse, because
      // `crm.tenant` was "the SCHEDULER's list of whose background work to do, not an
      // authorisation list: it is empty in every test database and a deployment may never have
      // populated it while serving the API perfectly well", and that "refusing unregistered
      // tenants would be a different and much larger change — a real one, and arguably right —
      // but making it a side effect of adding a deletion signal would lock out every such
      // deployment on upgrade".
      //
      // 0075 made that change, deliberately and on its own: every tenant-scoped table
      // references `crm.tenant (tenant_id)`, so a tenant with a REP has a registry row by
      // construction, and the migration BACKFILLED the rows that existed rather than refusing
      // to apply — which is what stops an upgrade locking anybody out. `r.tenant_id` here comes
      // from a row that could not exist without one.
      //
      // The join stays LEFT because an INNER one would make this query's correctness depend on
      // a key rather than state it, and a `tenant_status` of NULL would then be indistinguishable
      // from no rep at all. What this still refuses is exactly one thing: an EXPLICIT
      // `erp_deleted`, which 0050 lets nothing write without a tombstone in hand.
      //
      // The session join (0100) is LEFT and only asked when the token names one, so a token from
      // an external identity provider costs nothing extra. `session_live` is NULL for no session
      // asked, false for one that was revoked, expired, or belongs to somebody else.
      `SELECT r.id, r.display_name, r.status, r.erp_employee_id, t.status AS tenant_status,
              CASE WHEN $3::uuid IS NULL THEN NULL
                   ELSE (s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at > now() AND s.idle_expires_at > now())
              END AS session_live
         FROM crm.rep_profile r
         LEFT JOIN crm.tenant t ON t.tenant_id = r.tenant_id
         LEFT JOIN crm.rep_session s ON s.tenant_id = r.tenant_id AND s.id = $3::uuid AND s.rep_profile_id = r.id
        WHERE r.tenant_id = $1 AND r.subject = $2`,
      [tenantId, claims.sub, session?.id ?? null],
    );
    const found = rows[0];
    if (found === undefined) return null;
    // In the same tenant context as the profile lookup, deliberately: a role read on a
    // connection whose GUC had drifted would be answered by RLS for another tenant.
    return { row: found, roles: await rolesNow(tx, found.id) };
  });

  if (resolved === null) {
    // Deliberately the same shape as a wrong tenant: distinguishing "no such rep
    // here" from "wrong tenant" would let a caller enumerate which tenants a
    // subject belongs to.
    throw forbidden("this identity is not a rep in that tenant");
  }
  const { row, roles } = resolved;

  // Asked BEFORE the rep's own status, because it is the stronger fact and the better-aimed
  // sentence: a rep of a deleted tenant is not a suspended rep, and telling them their
  // profile is inactive would send them to an administrator who no longer exists.
  if (row.tenant_status === "erp_deleted") {
    throw tenantDeleted(tenantId);
  }
  // 401 and not 403: the remedy is to sign in again (or refresh), which is what a client does
  // with a 401, and a session that ended is not a refusal of who the caller is. Before the
  // rep's status, because disabling a rep ENDS their sessions: the phone should drop to the
  // sign-in screen, where the refusal it then meets says why.
  if (session !== null && row.session_live !== true) {
    throw unauthenticated("this session has ended — sign in again");
  }
  if (row.status !== "active") {
    throw forbidden(`this rep profile is ${row.status}`);
  }

  return {
    tenantId,
    repProfileId: row.id,
    subject: claims.sub,
    displayName: row.display_name,
    erpEmployeeId: row.erp_employee_id,
    roles,
    ...(session !== null ? { session } : {}),
  };
}

/**
 * Refuses a caller who does not hold the role an administrative route requires.
 *
 * 403, NOT the 404 the supervision helpers return. The two refusals protect different
 * things: `requireSupervision` hides whether a rep exists, because the id itself is
 * information a rep should not be able to probe for. An administrative route guards
 * the tenant's OWN configuration, whose existence is no secret to a member of that
 * tenant — several of these resources are already readable by every rep. A 404 there
 * would only mislead an administrator who had lost their grant into hunting for a
 * typo in the URL.
 */
export function requireRole(p: Principal, role: Role): void {
  if (!p.roles.includes(role)) {
    throw forbidden(`this action requires the ${role} role`);
  }
}

/**
 * The same, for a route either grant may reach.
 *
 * One route rather than two, and the refusal names both so an operator can see which they
 * would need. 0062's approval queue is the case: a proposal about the disposal policy answers
 * to `compliance` and one about the expense account map to `administrator`, and the LIST of
 * what is waiting has to be readable by both — an administrator who cannot see that an SOP
 * change is stuck has no way to know a second compliance officer needs appointing, which is
 * the one administrative act that unblocks it.
 */
export function requireAnyRole(p: Principal, roles: readonly Role[]): void {
  if (!roles.some((role) => p.roles.includes(role))) {
    throw forbidden(`this action requires one of these roles: ${[...roles].sort().join(", ")}`);
  }
}
