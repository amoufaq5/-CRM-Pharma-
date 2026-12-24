/**
 * The places caches the device keeps for offline (docs/ADR-0020, ADR-0022), cleared at sign-out
 * and when somebody else signs in (docs/ADR-0026).
 *
 * WHAT THEY ARE. A practice's or pharmacy's pin as the device last saw it (`crm.places.pin.*`), a
 * pharmacy's page (`crm.places.pharmacy.*`) and the pharmacies near a doctor
 * (`crm.places.nearby.*`). None holds a person's data — the pin and page caches drop the colleague's
 * name, and no doctor's name is ever on them — but each is what ONE rep's territory looked like, and
 * a phone handed to the next rep should not open the previous rep's places with no signal.
 *
 * THE RULE. Signing out clears them. Signing in as somebody other than whoever the caches were
 * kept for clears them too, which covers the cases signing out does not: a session that expired and
 * the next person signed in, or a device upgraded from before this rule with caches whose owner was
 * never recorded. The owner is the rep profile `/v1/me` answered, recorded under one key; an
 * unknown owner counts as somebody else.
 */

const PREFIXES = ["crm.places.pin.", "crm.places.pharmacy.", "crm.places.nearby."] as const;
export const PLACE_CACHE_OWNER_KEY = "crm.places.owner";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

function storage(): Store | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Removes every places cache and the owner record. Answers how many cached entries went. */
export function forgetPlaceCaches(store: Store | null = storage()): number {
  if (store === null) return 0;
  try {
    const doomed: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key !== null && PREFIXES.some((p) => key.startsWith(p))) doomed.push(key);
    }
    for (const key of doomed) store.removeItem(key);
    store.removeItem(PLACE_CACHE_OWNER_KEY);
    return doomed.length;
  } catch {
    // Blocked storage: there is nothing this device could have kept, either.
    return 0;
  }
}

/**
 * Records that the places caches belong to `repProfileId`, clearing them first when they were kept
 * for anybody else (or for nobody recorded). Answers whether it cleared them. A no-op without a rep
 * profile: until the server says who this is, nothing is claimed and nothing is cleared.
 */
export function claimPlaceCaches(repProfileId: string | null | undefined, store: Store | null = storage()): boolean {
  if (store === null || repProfileId === null || repProfileId === undefined || repProfileId === "") return false;
  try {
    const owner = store.getItem(PLACE_CACHE_OWNER_KEY);
    if (owner === repProfileId) return false;
    forgetPlaceCaches(store);
    store.setItem(PLACE_CACHE_OWNER_KEY, repProfileId);
    return true;
  } catch {
    return false;
  }
}
