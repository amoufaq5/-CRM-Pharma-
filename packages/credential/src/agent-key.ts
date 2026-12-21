import {
  AGENT_KEY_PREFIX,
  parseAgentKey,
  type AgentKeyIdentity,
  type AuthorizingTenantCredential,
  type BearerTenantCredential,
  type CandidateTenantCredential,
  type ErpAuthorization,
} from "@crm/acl";

import type { ServiceCredential } from "./credential.js";
import { ServiceRoleUnavailableError, type ErpPrincipalSource } from "./role-source.js";

/**
 * ERP agent keys, one per tenant (docs/ADR-0002).
 *
 * WHERE THE KEYS COME FROM. The environment and nowhere else — `ERP_AGENT_KEYS` (a list) or
 * `ERP_AGENT_KEYS_FILE` (a mounted file holding the same list) — the rule the signing key and
 * every notification secret already follow: nothing secret is written to the database. An agent
 * key names its own tenant and agent (`cea_<tenant>_<agent>_<secret>`), so a list of them needs
 * no per-tenant variable name and no mapping table: each key says where it belongs.
 *
 * WHAT IS REFUSED AT BOOT, and why each is a refusal rather than a guess:
 *   - a malformed entry — a truncated paste is otherwise a 401 on the first ERP call, which
 *     reads as an ERP fault;
 *   - more than two keys for one tenant, or two for one agent — see `parseAgentKeys`. Two keys
 *     for two agents are the rotation overlap (0092), and `crm.erp_service_principal` decides
 *     which one acts, so file order never does.
 */
export class AgentKeyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentKeyConfigError";
  }
}

export interface AgentKeyEntry extends AgentKeyIdentity {
  /** The whole token. Held in memory only; nothing in this package logs it. */
  readonly key: string;
}

/**
 * The keys loaded for one tenant: one, or two during a rotation (docs/ADR-0008).
 *
 * Which of them is used is NOT decided here. `crm.erp_service_principal` pins the current agent
 * and, during a rotation, names the next one; this ring only answers "is there a key for agent X".
 */
export type AgentKeyRing = ReadonlyMap<string, readonly AgentKeyEntry[]>;

/** The most keys one tenant may hold: the agent in use and the agent a rotation moves to. */
export const MAX_AGENT_KEYS_PER_TENANT = 2;

/**
 * Parses an `ERP_AGENT_KEYS` value: keys separated by whitespace or commas.
 *
 * TWO KEYS FOR ONE TENANT ARE ALLOWED SINCE 0092, and only when they belong to two different
 * agents. That is the overlap a rotation needs: the ERP revokes an agent's old token the instant
 * it rotates it, so the only way to have two working keys at once is two agents, and the CRM holds
 * both until it has switched and confirmed. Refused, each by name:
 *
 *   - two keys for the SAME agent — one of them is a rotated-away token that can only ever answer
 *     401, and keeping it would make which one is presented an accident of file order;
 *   - three keys for one tenant — there is one agent in use and at most one being moved to.
 *
 * An error names the entry by POSITION and never quotes it, because the entry is a secret and an
 * error message is the most likely thing to reach a log.
 */
export function parseAgentKeys(raw: string): AgentKeyRing {
  const entries = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const out = new Map<string, AgentKeyEntry[]>();
  entries.forEach((key, i) => {
    const named = parseAgentKey(key);
    if (named === null) {
      throw new AgentKeyConfigError(
        `ERP_AGENT_KEYS entry ${String(i + 1)} is not an ERP agent key ` +
          `(expected ${AGENT_KEY_PREFIX}<tenant uuid>_<agent uuid>_<43-char secret>, as /v1/admin/agents returns it once)`,
      );
    }
    const held = out.get(named.tenantId) ?? [];
    const same = held.find((e) => e.agentId === named.agentId);
    if (same !== undefined) {
      throw new AgentKeyConfigError(
        `ERP_AGENT_KEYS holds two keys for agent ${named.agentId} of tenant ${named.tenantId}; ` +
          `the ERP revokes an agent's old token when it rotates it, so keep only the newer one`,
      );
    }
    if (held.length >= MAX_AGENT_KEYS_PER_TENANT) {
      throw new AgentKeyConfigError(
        `ERP_AGENT_KEYS holds more than ${String(MAX_AGENT_KEYS_PER_TENANT)} keys for tenant ${named.tenantId} ` +
          `(agents ${[...held.map((e) => e.agentId), named.agentId].join(", ")}); keep the agent in use and at most one it is rotating to`,
      );
    }
    out.set(named.tenantId, [...held, { ...named, key }]);
  });
  return out;
}

/**
 * This tenant's ERP calls are configured for an agent key the process cannot present.
 *
 * A distinct type for `ServiceRoleUnavailableError`'s reason: the relay must read it as a
 * configuration fault somebody has to fix, not as weather.
 */
export class AgentKeyUnavailableError extends Error {
  readonly tenantId: string;
  constructor(tenantId: string, reason: string) {
    super(`no usable ERP agent key for tenant ${tenantId}: ${reason}`);
    this.name = "AgentKeyUnavailableError";
    this.tenantId = tenantId;
  }
}

export interface TenantErpCredentialOptions {
  readonly principals: ErpPrincipalSource;
  readonly agentKeys: AgentKeyRing;
  /** Null when this process holds no signing key; a `service_token` tenant then refuses. */
  readonly service: ServiceCredential | null;
}

/**
 * The CRM's ERP credential, decided per tenant by `crm.erp_service_principal.credential`.
 *
 * Satisfies both halves of `TenantCredential`. `ErpClient` asks `authorization()`, which is the
 * one that can answer for an agent-key tenant; `token()` exists for callers that only ever spoke
 * bearer, and it REFUSES an agent-key tenant rather than handing back the key — a `cea_` value
 * in an `Authorization` header would not authenticate, and returning it from a method named
 * `token` invites exactly that.
 */
export class TenantErpCredential
  implements AuthorizingTenantCredential, BearerTenantCredential, CandidateTenantCredential
{
  /** The ring in use; replaced whole by `replaceAgentKeys`, never edited in place. */
  private ring: AgentKeyRing;

  constructor(private readonly opts: TenantErpCredentialOptions) {
    this.ring = opts.agentKeys;
  }

  private keyFor(tenantId: string, agentId: string): AgentKeyEntry | undefined {
    return this.ring.get(tenantId.toLowerCase())?.find((e) => e.agentId === agentId.toLowerCase());
  }

  /** The keys in use now, for `reloadAgentKeys` to compare a new file against. */
  currentAgentKeys(): AgentKeyRing {
    return this.ring;
  }

  /**
   * Swaps the whole ring in one assignment (docs/ADR-0016). A call already past `keyFor` keeps
   * the key it read; the next call reads the new ring. Answers the tenants whose keys changed,
   * so the caller can drop what it cached about their agent. Deciding WHETHER a new ring is safe
   * is `reloadAgentKeys`'s job, not this method's.
   */
  replaceAgentKeys(next: AgentKeyRing): readonly string[] {
    const changed = changedTenants(this.ring, next);
    this.ring = next;
    for (const tenantId of changed) this.invalidate(tenantId);
    return changed;
  }

  async authorization(tenantId: string): Promise<ErpAuthorization> {
    const principal = await this.opts.principals.principalFor(tenantId);
    if (principal.credential === "agent_key") {
      const held = this.ring.get(tenantId.toLowerCase()) ?? [];
      if (held.length === 0) {
        throw new AgentKeyUnavailableError(
          tenantId,
          `crm.erp_service_principal says agent_key (agent ${principal.agentId}) but ERP_AGENT_KEYS holds no key for this tenant`,
        );
      }
      const entry = this.keyFor(tenantId, principal.agentId);
      if (entry === undefined) {
        throw new AgentKeyUnavailableError(
          tenantId,
          `the configured key(s) belong to ERP agent(s) ${held.map((e) => e.agentId).join(", ")}, but ` +
            `crm.erp_service_principal pins agent ${principal.agentId}; a different agent is a different ERP ` +
            `identity, so it is not used`,
        );
      }
      return { scheme: "agent_key", key: entry.key };
    }
    if (this.opts.service === null) {
      throw new ServiceRoleUnavailableError(
        tenantId,
        "the row says service_token, but this process holds no CRM signing key (CRM_SIGNING_KEY_PEM/FILE)",
      );
    }
    return { scheme: "bearer", token: await this.opts.service.token(tenantId) };
  }

  async token(tenantId: string): Promise<string> {
    const auth = await this.authorization(tenantId);
    if (auth.scheme !== "bearer") {
      throw new AgentKeyUnavailableError(tenantId, "this tenant uses an agent key, which is not a bearer token");
    }
    return auth.token;
  }

  /**
   * The key of the agent a rotation is moving to, for `ErpClient.verifyNextAgent` and nothing else
   * (docs/ADR-0008). `null` when no rotation is staged or the tenant is not an agent tenant;
   * `{agentId, key: null}` when one is staged and this process holds no key for it.
   */
  async candidateAuthorization(
    tenantId: string,
  ): Promise<{ readonly agentId: string; readonly key: string | null } | null> {
    const principal = await this.opts.principals.principalFor(tenantId);
    if (principal.credential !== "agent_key" || principal.nextAgentId === null) return null;
    return { agentId: principal.nextAgentId, key: this.keyFor(tenantId, principal.nextAgentId)?.key ?? null };
  }

  /** Drops whatever the principal source cached for a tenant, so a switch bites on the next call. */
  invalidate(tenantId?: string): void {
    const source = this.opts.principals as ErpPrincipalSource & { invalidate?: (t?: string) => void };
    source.invalidate?.(tenantId);
  }

  /** The tenants holding a key, by id only — for the boot log. Two entries per tenant mid-rotation. */
  agentKeyIdentities(): readonly AgentKeyIdentity[] {
    return [...this.ring.values()].flat().map(({ tenantId, agentId }) => ({ tenantId, agentId }));
  }
}

/** The tenants whose set of (agent, key) differs between two rings, sorted. */
export function changedTenants(before: AgentKeyRing, after: AgentKeyRing): readonly string[] {
  const out: string[] = [];
  for (const tenantId of new Set([...before.keys(), ...after.keys()])) {
    const a = (before.get(tenantId) ?? []).map((e) => `${e.agentId}:${e.key}`).sort();
    const b = (after.get(tenantId) ?? []).map((e) => `${e.agentId}:${e.key}`).sort();
    if (a.length !== b.length || a.some((v, i) => v !== b[i])) out.push(tenantId);
  }
  return out.sort();
}
