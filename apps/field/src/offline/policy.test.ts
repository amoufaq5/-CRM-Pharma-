import { describe, expect, it } from "vitest";

import {
  DEFAULT_OFFLINE_POLICY,
  freshness,
  readStoredPolicy,
  referenceUsable,
  writeStoredPolicy,
  type OfflinePolicy,
  type PolicyStorage,
} from "./policy.js";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1);

function memory(): PolicyStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

describe("freshness", () => {
  it("defaults to 24 hours to warn and 7 days to block", () => {
    expect(DEFAULT_OFFLINE_POLICY.referenceWarnHours).toBe(24);
    expect(DEFAULT_OFFLINE_POLICY.referenceBlockHours).toBe(168);
  });

  it("is never-synced with no cache, and that refuses dependent actions", () => {
    const f = freshness(null, T0, DEFAULT_OFFLINE_POLICY);
    expect(f.level).toBe("never");
    expect(referenceUsable(f)).toBe(false);
  });

  it("is fresh, then warns at exactly the warning figure, then blocks at exactly the block", () => {
    expect(freshness(T0, T0 + 24 * H - 1, DEFAULT_OFFLINE_POLICY).level).toBe("fresh");
    expect(freshness(T0, T0 + 24 * H, DEFAULT_OFFLINE_POLICY).level).toBe("warn");
    expect(referenceUsable(freshness(T0, T0 + 167 * H, DEFAULT_OFFLINE_POLICY))).toBe(true);
    const blocked = freshness(T0, T0 + 168 * H, DEFAULT_OFFLINE_POLICY);
    expect(blocked.level).toBe("blocked");
    expect(referenceUsable(blocked)).toBe(false);
  });

  it("follows a tenant's own figures", () => {
    const tight: OfflinePolicy = { referenceWarnHours: 2, referenceBlockHours: 8, configured: true, updatedAt: null };
    expect(freshness(T0, T0 + 3 * H, tight).level).toBe("warn");
    expect(freshness(T0, T0 + 8 * H, tight).level).toBe("blocked");
  });

  it("reads a clock set backwards as zero age, not as fresher than a sync", () => {
    const f = freshness(T0, T0 - 5 * H, DEFAULT_OFFLINE_POLICY);
    expect(f.ageMs).toBe(0);
    expect(f.level).toBe("fresh");
  });
});

describe("the device's copy of the policy", () => {
  const policy: OfflinePolicy = { referenceWarnHours: 12, referenceBlockHours: 72, configured: true, updatedAt: "2026-12-01T00:00:00Z" };

  it("round-trips for the tenant it was written for", () => {
    const s = memory();
    writeStoredPolicy(s, "tenant-a", policy);
    expect(readStoredPolicy(s, "tenant-a")).toEqual(policy);
  });

  it("never applies one tenant's figures to another tenant on a shared device", () => {
    const s = memory();
    writeStoredPolicy(s, "tenant-a", policy);
    expect(readStoredPolicy(s, "tenant-b")).toEqual(DEFAULT_OFFLINE_POLICY);
  });

  it("falls back to the defaults on a corrupt or out-of-range copy", () => {
    const s = memory();
    s.setItem("crm.offline-policy", "{not json");
    expect(readStoredPolicy(s, "tenant-a")).toEqual(DEFAULT_OFFLINE_POLICY);
    s.setItem("crm.offline-policy", JSON.stringify({ tenantId: "tenant-a", policy: { ...policy, referenceBlockHours: 99999 } }));
    expect(readStoredPolicy(s, "tenant-a")).toEqual(DEFAULT_OFFLINE_POLICY);
  });

  it("answers the defaults with no storage or no tenant", () => {
    expect(readStoredPolicy(null, "tenant-a")).toEqual(DEFAULT_OFFLINE_POLICY);
    expect(readStoredPolicy(memory(), null)).toEqual(DEFAULT_OFFLINE_POLICY);
  });
});
