import { describe, expect, it } from "vitest";

import { parseAgentKeys, TenantErpCredential } from "./agent-key.js";
import { reloadAgentKeys } from "./agent-key-reload.js";
import { ServiceRoleUnavailableError, type ErpPrincipalSource, type ResolvedErpPrincipal } from "./role-source.js";

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const key = (t: string, a: string, c = "S"): string => `cea_${t}_${a}_${c.repeat(43)}`;

function principals(pins: Record<string, ResolvedErpPrincipal | "none" | "down">): ErpPrincipalSource & { invalidated: string[] } {
  const invalidated: string[] = [];
  return {
    invalidated,
    invalidate: (t?: string) => invalidated.push(t ?? "*"),
    principalFor: (tenantId: string) => {
      const pin = pins[tenantId];
      if (pin === undefined || pin === "none") return Promise.reject(new ServiceRoleUnavailableError(tenantId, "no row"));
      if (pin === "down") return Promise.reject(new Error("connection refused"));
      return Promise.resolve(pin);
    },
  } as ErpPrincipalSource & { invalidated: string[]; invalidate: (t?: string) => void };
}

const pinned = (agentId: string, nextAgentId: string | null = null): ResolvedErpPrincipal => ({
  credential: "agent_key",
  agentId,
  nextAgentId,
}) as ResolvedErpPrincipal;

function setup(initial: string, pins: Record<string, ResolvedErpPrincipal | "none" | "down">) {
  const source = principals(pins);
  const credential = new TenantErpCredential({ principals: source, agentKeys: parseAgentKeys(initial), service: null });
  let file = initial;
  return {
    source,
    credential,
    write: (s: string) => {
      file = s;
    },
    reload: () => reloadAgentKeys({ target: credential, principals: source, read: () => file, path: "/run/secrets/keys" }),
  };
}

describe("re-reading the agent key file without a restart (docs/ADR-0016)", () => {
  it("takes the next agent's key added for a rotation, and drops the old one once the pin has moved", async () => {
    const pins: Record<string, ResolvedErpPrincipal> = { [T1]: pinned(A1) };
    const s = setup(key(T1, A1), pins);
    s.write(`${key(T1, A1)}\n${key(T1, A2)}`);
    const added = await s.reload();
    expect(added).toMatchObject({ kind: "reloaded", changedTenants: [T1] });
    expect(s.credential.agentKeyIdentities()).toHaveLength(2);

    pins[T1] = pinned(A2);
    s.write(key(T1, A2));
    expect(await s.reload()).toMatchObject({ kind: "reloaded", changedTenants: [T1] });
    expect((await s.credential.authorization(T1))).toEqual({ scheme: "agent_key", key: key(T1, A2) });
  });

  it("refuses to drop the key of the pinned agent, or of the one a rotation has staged, and keeps the keys in use", async () => {
    const s = setup(`${key(T1, A1)} ${key(T1, A2)}`, { [T1]: pinned(A1, A2) });
    s.write(key(T1, A2));
    const pinnedDrop = await s.reload();
    expect(pinnedDrop.kind).toBe("refused");
    expect(pinnedDrop.kind === "refused" && pinnedDrop.reason).toContain(`pins for tenant ${T1}`);
    s.write(key(T1, A1));
    const stagedDrop = await s.reload();
    expect(stagedDrop.kind === "refused" && stagedDrop.reason).toContain("staged next");
    expect(s.credential.agentKeyIdentities()).toHaveLength(2);
    // The pin was read fresh, not from a cache a switch may have made stale.
    expect(s.source.invalidated).toContain(T1);
  });

  it("keeps the keys in use for a file that does not parse, is empty, or cannot be checked — and never quotes a key", async () => {
    const s = setup(`${key(T1, A1)} ${key(T2, A2)}`, { [T1]: pinned(A1), [T2]: "down" });
    s.write("cea_truncated-paste");
    const bad = await s.reload();
    expect(bad.kind).toBe("refused");
    expect(JSON.stringify(bad)).not.toContain("SSSS");
    s.write("   \n");
    expect((await s.reload()).kind).toBe("refused");
    s.write(key(T1, A1));
    const unchecked = await s.reload();
    expect(unchecked.kind === "refused" && unchecked.reason).toContain(`tenant ${T2}`);
    expect(s.credential.agentKeyIdentities()).toHaveLength(2);
  });

  it("drops a tenant no row pins, takes a regenerated secret for the same agent, and says when nothing changed", async () => {
    const s = setup(`${key(T1, A1)} ${key(T2, A2)}`, { [T1]: pinned(A1), [T2]: "none" });
    s.write(`${key(T1, A1, "R")}`);
    expect(await s.reload()).toMatchObject({ kind: "reloaded", changedTenants: [T1, T2] });
    expect(await s.credential.authorization(T1)).toEqual({ scheme: "agent_key", key: key(T1, A1, "R") });
    expect(await s.reload()).toEqual({ kind: "unchanged" });
  });
});
