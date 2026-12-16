import {
  AGENT_KEY_PREFIX,
  parseAgentKey,
  type AgentKeyIdentity,
  type AuthorizingTenantCredential,
  type BearerTenantCredential,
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
 *   - two keys for one tenant — which one is live would decide which ERP identity acts, and the
 *     only symptom of the wrong choice is the audit trail naming the wrong agent.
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
 * Parses an `ERP_AGENT_KEYS` value: keys separated by whitespace or commas.
 *
 * An error names the entry by POSITION and never quotes it, because the entry is a secret and an
 * error message is the most likely thing to reach a log.
 */
export function parseAgentKeys(raw: string): ReadonlyMap<string, AgentKeyEntry> {
  const entries = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const out = new Map<string, AgentKeyEntry>();
  entries.forEach((key, i) => {
    const named = parseAgentKey(key);
    if (named === null) {
      throw new AgentKeyConfigError(
        `ERP_AGENT_KEYS entry ${String(i + 1)} is not an ERP agent key ` +
          `(expected ${AGENT_KEY_PREFIX}<tenant uuid>_<agent uuid>_<43-char secret>, as /v1/admin/agents returns it once)`,
      );
    }
    if (out.has(named.tenantId)) {
      throw new AgentKeyConfigError(
        `ERP_AGENT_KEYS holds two keys for tenant ${named.tenantId} ` +
          `(agents ${out.get(named.tenantId)!.agentId} and ${named.agentId}); keep exactly one per tenant`,
      );
    }
    out.set(named.tenantId, { ...named, key });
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
  readonly agentKeys: ReadonlyMap<string, AgentKeyEntry>;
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
export class TenantErpCredential implements AuthorizingTenantCredential, BearerTenantCredential {
  constructor(private readonly opts: TenantErpCredentialOptions) {}

  async authorization(tenantId: string): Promise<ErpAuthorization> {
    const principal = await this.opts.principals.principalFor(tenantId);
    if (principal.credential === "agent_key") {
      const entry = this.opts.agentKeys.get(tenantId.toLowerCase());
      if (entry === undefined) {
        throw new AgentKeyUnavailableError(
          tenantId,
          `crm.erp_service_principal says agent_key (agent ${principal.agentId}) but ERP_AGENT_KEYS holds no key for this tenant`,
        );
      }
      if (entry.agentId !== principal.agentId) {
        throw new AgentKeyUnavailableError(
          tenantId,
          `the configured key belongs to ERP agent ${entry.agentId}, but crm.erp_service_principal pins agent ` +
            `${principal.agentId}; a different agent is a different ERP identity, so it is not used`,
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

  /** The tenants holding a key, by id only — for the boot log. */
  agentKeyIdentities(): readonly AgentKeyIdentity[] {
    return [...this.opts.agentKeys.values()].map(({ tenantId, agentId }) => ({ tenantId, agentId }));
  }
}
