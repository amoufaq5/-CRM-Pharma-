import { z } from "zod";

/**
 * How stale a phone's reference data may be before it warns, and before it refuses (ADR-0006).
 *
 * The figures are the tenant's (`GET /v1/offline-policy`, set by compliance, the block
 * four-eyed), and the device keeps the last answer it was given so it can enforce them with no
 * network — which is the only time they matter. Before the first answer the defaults apply,
 * which are the server's defaults too: a device that has never been told is held to the same
 * 24 h / 7 d a tenant that never chose would be.
 *
 * "Reference data" is everything `refreshReference` writes to the cache: products, price and
 * holdings are its dependants. Its age is the age of the cache, `state.cachedAt`.
 */
export const DEFAULT_REFERENCE_WARN_HOURS = 24;
export const DEFAULT_REFERENCE_BLOCK_HOURS = 168;

export const OfflinePolicy = z.object({
  referenceWarnHours: z.number().int().min(1).max(720),
  referenceBlockHours: z.number().int().min(1).max(720),
  configured: z.boolean(),
  updatedAt: z.string().nullable(),
});
export type OfflinePolicy = z.infer<typeof OfflinePolicy>;

export const DEFAULT_OFFLINE_POLICY: OfflinePolicy = {
  referenceWarnHours: DEFAULT_REFERENCE_WARN_HOURS,
  referenceBlockHours: DEFAULT_REFERENCE_BLOCK_HOURS,
  configured: false,
  updatedAt: null,
};

const HOUR = 3_600_000;

/**
 * - `never`: this device has no reference data at all — nothing to warn about, and nothing a
 *   dependent action could be checked against either, so it is refused like `blocked`;
 * - `fresh`, `warn`, `blocked`: the cache's age against the two figures.
 */
export type FreshnessLevel = "never" | "fresh" | "warn" | "blocked";

export interface Freshness {
  readonly level: FreshnessLevel;
  /** Milliseconds since the last successful sync, or null when there has been none. */
  readonly ageMs: number | null;
  /** When the warning starts / the block starts, epoch ms; null with no sync. */
  readonly warnAt: number | null;
  readonly blockAt: number | null;
}

export function freshness(cachedAt: number | null, now: number, policy: OfflinePolicy): Freshness {
  if (cachedAt === null) return { level: "never", ageMs: null, warnAt: null, blockAt: null };
  // A clock that moved backwards (a phone with its date set by hand) must not read as fresher
  // than "just synced"; it reads as zero age.
  const ageMs = Math.max(0, now - cachedAt);
  const warnAt = cachedAt + policy.referenceWarnHours * HOUR;
  const blockAt = cachedAt + policy.referenceBlockHours * HOUR;
  const level: FreshnessLevel = now >= blockAt ? "blocked" : now >= warnAt ? "warn" : "fresh";
  return { level, ageMs, warnAt, blockAt };
}

/** Whether an action that depends on reference data (prices, products, stock) may proceed. */
export function referenceUsable(f: Freshness): boolean {
  return f.level === "fresh" || f.level === "warn";
}

// ---- the device's copy ------------------------------------------------------------------------

export interface PolicyStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY = "crm.offline-policy";

const Stored = z.object({ tenantId: z.string(), policy: OfflinePolicy });

/**
 * The last policy this device was told, for THIS tenant. A device is shared and a tenant's
 * figures are its own: another tenant's seven days must not be held against this one.
 */
export function readStoredPolicy(storage: PolicyStorage | null, tenantId: string | null): OfflinePolicy {
  if (storage === null || tenantId === null) return DEFAULT_OFFLINE_POLICY;
  try {
    const raw = storage.getItem(KEY);
    if (raw === null) return DEFAULT_OFFLINE_POLICY;
    const parsed = Stored.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.tenantId === tenantId ? parsed.data.policy : DEFAULT_OFFLINE_POLICY;
  } catch {
    return DEFAULT_OFFLINE_POLICY;
  }
}

export function writeStoredPolicy(storage: PolicyStorage | null, tenantId: string, policy: OfflinePolicy): void {
  if (storage === null) return;
  try {
    storage.setItem(KEY, JSON.stringify({ tenantId, policy }));
  } catch {
    /* storage full or blocked: the in-memory copy still applies for this session */
  }
}

export function browserStorage(): PolicyStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
