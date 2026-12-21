import { unwatchFile, watchFile } from "node:fs";

import type { AgentKeyIdentity } from "@crm/acl";

import { changedTenants, parseAgentKeys, type AgentKeyRing } from "./agent-key.js";
import { ServiceRoleUnavailableError, type ErpPrincipalSource } from "./role-source.js";

/**
 * Re-reading the agent key file without restarting the process (docs/ADR-0016, closing
 * ADR-0008's open item).
 *
 * A rotation (docs/ADR-0008) asks the operator to ADD the next agent's key, let the scheduler
 * verify and switch, then REMOVE the old one. Each of those used to need a restart. Now the file
 * `ERP_AGENT_KEYS_FILE` names is read again when it changes (or on SIGHUP), and the new list
 * replaces the old one whole — but only if it is safe, because a bad file must never cost a
 * tenant the key it is using:
 *
 *   - a file that does not parse, or holds no key at all, is refused and the old keys stay: an
 *     editor's half-written save looks exactly like that;
 *   - a file that drops the key of the agent `crm.erp_service_principal` pins for a tenant, or
 *     the agent a rotation has staged next, is refused by name: removing it would turn every
 *     ERP call for that tenant into a 401 (or strand the rotation), and the fix is to finish the
 *     rotation first, which the ADR-0008 runbook already orders;
 *   - a key whose secret changed for the SAME agent is taken: that is the ERP's own
 *     regenerate, and the old secret is already revoked there.
 *
 * Nothing here quotes a key. A refusal names tenants and agents by id and entries by position.
 */
export type AgentKeyReloadOutcome =
  | { readonly kind: "unchanged" }
  | { readonly kind: "reloaded"; readonly changedTenants: readonly string[]; readonly agentKeys: readonly AgentKeyIdentity[] }
  | { readonly kind: "refused"; readonly reason: string };

/** The part of `TenantErpCredential` a reload needs. */
export interface AgentKeyReloadTarget {
  currentAgentKeys(): AgentKeyRing;
  replaceAgentKeys(next: AgentKeyRing): readonly string[];
  agentKeyIdentities(): readonly AgentKeyIdentity[];
}

export interface ReloadAgentKeysOptions {
  readonly target: AgentKeyReloadTarget;
  readonly principals: ErpPrincipalSource & { invalidate?: (tenantId?: string) => void };
  /** Reads the file's current content; throws if it cannot. */
  readonly read: () => string;
  /** For messages only. */
  readonly path: string;
}

export async function reloadAgentKeys(opts: ReloadAgentKeysOptions): Promise<AgentKeyReloadOutcome> {
  let raw: string;
  try {
    raw = opts.read();
  } catch (err) {
    return { kind: "refused", reason: `ERP_AGENT_KEYS_FILE ${opts.path} could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  let next: AgentKeyRing;
  try {
    next = parseAgentKeys(raw);
  } catch (err) {
    // `parseAgentKeys` names entries by position and never quotes one.
    return { kind: "refused", reason: err instanceof Error ? err.message : String(err) };
  }
  if (next.size === 0) {
    return {
      kind: "refused",
      reason: `ERP_AGENT_KEYS_FILE ${opts.path} now holds no key; keeping the keys in use (an emptied file is more often a save in progress than an intent)`,
    };
  }
  const before = opts.target.currentAgentKeys();
  const changed = changedTenants(before, next);
  if (changed.length === 0) return { kind: "unchanged" };

  for (const tenantId of changed) {
    const kept = new Set((next.get(tenantId) ?? []).map((e) => e.agentId));
    const dropped = (before.get(tenantId) ?? []).map((e) => e.agentId).filter((a) => !kept.has(a));
    if (dropped.length === 0) continue;
    // The pin may have moved since it was cached — a switch is exactly when a key is dropped.
    opts.principals.invalidate?.(tenantId);
    let principal;
    try {
      principal = await opts.principals.principalFor(tenantId);
    } catch (err) {
      // No row (or a disabled one) pins nothing, so dropping its key strands nothing.
      if (err instanceof ServiceRoleUnavailableError) continue;
      return {
        kind: "refused",
        reason: `could not read crm.erp_service_principal for tenant ${tenantId} to check the keys the file drops; keeping the keys in use`,
      };
    }
    if (principal.credential !== "agent_key") continue;
    for (const agentId of dropped) {
      if (agentId === principal.agentId) {
        return {
          kind: "refused",
          reason:
            `the file drops the key of agent ${agentId}, which crm.erp_service_principal pins for tenant ${tenantId}; ` +
            `every ERP call for that tenant would fail. Finish the rotation (switch to the next agent) before removing it`,
        };
      }
      if (agentId === principal.nextAgentId) {
        return {
          kind: "refused",
          reason:
            `the file drops the key of agent ${agentId}, which tenant ${tenantId}'s rotation has staged next; ` +
            `withdraw the staged rotation first, or keep the key`,
        };
      }
    }
  }
  const replaced = opts.target.replaceAgentKeys(next);
  return { kind: "reloaded", changedTenants: replaced, agentKeys: opts.target.agentKeyIdentities() };
}

/**
 * Calls `onChange` when the file's modification time or size changes. Polling, not
 * `fs.watch`: a mounted secret (a Kubernetes or Docker secret) is replaced by a symlink swap
 * that an inotify watch on the old inode never sees. Returns the function that stops it.
 */
export function watchAgentKeyFile(path: string, onChange: () => void, intervalMs = 5_000): () => void {
  const listener = (curr: { mtimeMs: number; size: number }, prev: { mtimeMs: number; size: number }): void => {
    if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size) onChange();
  };
  watchFile(path, { interval: intervalMs, persistent: false }, listener);
  return () => unwatchFile(path, listener);
}
