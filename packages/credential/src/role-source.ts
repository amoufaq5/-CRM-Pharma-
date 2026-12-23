import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "@crm/db";

/**
 * Which ERP role a tenant's CRM service principal holds, and under what subject.
 *
 * An interface because the Postgres implementation is not the only sensible one —
 * a single-tenant deployment can configure it statically — and because the tests
 * for the minter should not need a database.
 */
export interface ServiceRoleSource {
  roleFor(tenantId: string): Promise<ResolvedServiceRole>;
}

export interface ResolvedServiceRole {
  readonly role: string;
  /** Further roles the token carries after `role` (0211). Absent means none. */
  readonly secondaryRoles?: readonly string[];
  /** Null means "use the minter's default subject for this tenant". */
  readonly subject: string | null;
}

/**
 * Which credential a tenant's ERP calls carry, from `crm.erp_service_principal` (0077).
 *
 * `agent_key` is the default for a shipped ERP: the CRM presents an ERP agent's token, the
 * agent's roles live in the ERP, and the row pins WHICH agent so a key for another agent of the
 * same tenant is refused. `service_token` is the CRM-minted Ed25519 JWT, for an ERP that trusts
 * the CRM's JWKS (`--jwks-url`/`--jwks-key`, which the shipped `--credential-login` excludes).
 */
export type ResolvedErpPrincipal =
  | {
      readonly credential: "agent_key";
      readonly agentId: string;
      /** The agent a key rotation is moving to (0092), or null. Never used for a record request. */
      readonly nextAgentId: string | null;
    }
  | {
      readonly credential: "service_token";
      readonly role: string;
      readonly secondaryRoles: readonly string[];
      readonly subject: string | null;
    };

/** Resolves a tenant's ERP principal, whichever credential it uses. */
export interface ErpPrincipalSource {
  principalFor(tenantId: string): Promise<ResolvedErpPrincipal>;
}

/**
 * No role is configured for this tenant, or it has been disabled.
 *
 * A distinct error type because the relay must treat it as a configuration fault
 * and not as a transient ERP failure: retrying it on a backoff curve forever
 * would hide the fact that someone has to add a row.
 */
export class ServiceRoleUnavailableError extends Error {
  readonly tenantId: string;
  constructor(tenantId: string, reason: string) {
    super(
      `no usable ERP service role for tenant ${tenantId}: ${reason}. ` +
        `Insert a row into crm.erp_service_principal — there is deliberately no default, ` +
        `because defaulting an unconfigured tenant to a privileged role would work.`,
    );
    this.name = "ServiceRoleUnavailableError";
    this.tenantId = tenantId;
  }
}

/** Fixed mapping, for a single-tenant deployment and for tests. Service-token tenants only. */
export class StaticServiceRoleSource implements ServiceRoleSource, ErpPrincipalSource {
  private readonly byTenant: Map<string, ResolvedServiceRole>;

  constructor(entries: Readonly<Record<string, string | ResolvedServiceRole>>) {
    this.byTenant = new Map(
      Object.entries(entries).map(([tenantId, v]) => [
        tenantId.toLowerCase(),
        typeof v === "string" ? { role: v, subject: null } : v,
      ]),
    );
  }

  roleFor(tenantId: string): Promise<ResolvedServiceRole> {
    const found = this.byTenant.get(tenantId.toLowerCase());
    if (found === undefined) {
      return Promise.reject(new ServiceRoleUnavailableError(tenantId, "not in the static role map"));
    }
    return Promise.resolve(found);
  }

  async principalFor(tenantId: string): Promise<ResolvedErpPrincipal> {
    const r = await this.roleFor(tenantId);
    return { credential: "service_token", role: r.role, secondaryRoles: r.secondaryRoles ?? [], subject: r.subject };
  }
}

/** A fixed agent mapping (tenant → pinned agent id), for a single-tenant deployment and tests. */
export class StaticAgentPrincipalSource implements ErpPrincipalSource {
  private readonly byTenant: Map<string, string>;
  constructor(entries: Readonly<Record<string, string>>) {
    this.byTenant = new Map(Object.entries(entries).map(([t, a]) => [t.toLowerCase(), a.toLowerCase()]));
  }
  principalFor(tenantId: string): Promise<ResolvedErpPrincipal> {
    const agentId = this.byTenant.get(tenantId.toLowerCase());
    if (agentId === undefined) {
      return Promise.reject(new ServiceRoleUnavailableError(tenantId, "not in the static agent map"));
    }
    return Promise.resolve({ credential: "agent_key", agentId, nextAgentId: null });
  }
}

export interface PostgresServiceRoleSourceOptions {
  readonly pool: Pool;
  /** How long a resolved role is reused. Default 5 minutes. */
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Reads `crm.erp_service_principal`.
 *
 * Cached, because a token mint would otherwise cost a round trip per ERP call on
 * the first request of every refresh window. Only SUCCESSES are cached: a missing
 * or disabled row is re-read every time, so enabling a tenant takes effect at once
 * rather than after a TTL — the asymmetry is on purpose, since the cost of a
 * stale "no" is a tenant that stays broken after someone fixed it.
 */
export class PostgresServiceRoleSource implements ServiceRoleSource, ErpPrincipalSource {
  private readonly opts: PostgresServiceRoleSourceOptions;
  private readonly ttl: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { readonly value: ResolvedErpPrincipal; readonly expiresAt: number }>();

  constructor(opts: PostgresServiceRoleSourceOptions) {
    this.opts = opts;
    this.ttl = opts.cacheTtlMs ?? 300_000;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * The tenant's ERP principal, whichever credential it uses. The cache and its asymmetry are
   * `roleFor`'s, unchanged: only a success is cached, so enabling a tenant bites at once.
   */
  async principalFor(tenantId: string): Promise<ResolvedErpPrincipal> {
    const key = tenantId.toLowerCase();
    const hit = this.cache.get(key);
    if (hit !== undefined && hit.expiresAt > this.now()) return hit.value;

    type Row = {
      credential: string;
      erp_role: string | null;
      erp_secondary_roles: string[];
      subject: string | null;
      agent_id: string | null;
      next_agent_id: string | null;
      enabled: boolean;
    };
    const client = await this.opts.pool.connect();
    let row: Row | undefined;
    try {
      row = await withTenantContext(client, tenantId, async (tx: PoolClient) => {
        const { rows } = await tx.query<Row>(
          `SELECT credential, erp_role, erp_secondary_roles, subject, agent_id::text AS agent_id,
                  next_agent_id::text AS next_agent_id, enabled
             FROM crm.erp_service_principal WHERE tenant_id = $1`,
          [tenantId],
        );
        return rows[0];
      });
    } finally {
      client.release();
    }

    if (row === undefined) throw new ServiceRoleUnavailableError(tenantId, "no crm.erp_service_principal row");
    if (!row.enabled) throw new ServiceRoleUnavailableError(tenantId, "the row is disabled");

    // The CHECK in 0077 pairs each credential with its columns, so a row of either kind is
    // complete; the guards below are what a reader of THIS code can see without the schema.
    let value: ResolvedErpPrincipal;
    if (row.credential === "agent_key" && row.agent_id !== null) {
      value = {
        credential: "agent_key",
        agentId: row.agent_id.toLowerCase(),
        nextAgentId: row.next_agent_id === null ? null : row.next_agent_id.toLowerCase(),
      };
    } else if (row.credential === "service_token" && row.erp_role !== null) {
      value = {
        credential: "service_token",
        role: row.erp_role,
        secondaryRoles: row.erp_secondary_roles,
        subject: row.subject,
      };
    } else {
      throw new ServiceRoleUnavailableError(tenantId, `the row's credential ${JSON.stringify(row.credential)} is incomplete`);
    }
    this.cache.set(key, { value, expiresAt: this.now() + this.ttl });
    return value;
  }

  /**
   * The service-token role. Refused for an agent-key tenant: such a tenant has no CRM-chosen
   * role — its roles are the ERP agent's — and minting a JWT for it would be answering a
   * question its row deliberately does not.
   */
  async roleFor(tenantId: string): Promise<ResolvedServiceRole> {
    const p = await this.principalFor(tenantId);
    if (p.credential !== "service_token") {
      throw new ServiceRoleUnavailableError(
        tenantId,
        "this tenant reaches the ERP with an agent key (credential = 'agent_key'), so it has no service-token role",
      );
    }
    return { role: p.role, secondaryRoles: p.secondaryRoles, subject: p.subject };
  }

  /** Drops the cache, so a role change takes effect without a restart. */
  invalidate(tenantId?: string): void {
    if (tenantId === undefined) this.cache.clear();
    else this.cache.delete(tenantId.toLowerCase());
  }
}
