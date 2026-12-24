import { describe, expect, it } from "vitest";

import { claimPlaceCaches, forgetPlaceCaches, PLACE_CACHE_OWNER_KEY } from "./device-caches.js";

/** The places caches go with the person they were kept for (docs/ADR-0026). */

function memoryStore(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    keys: () => [...map.keys()].sort(),
  };
}

const CACHES = {
  "crm.places.pin.practice:acct_1": "{}",
  "crm.places.pharmacy.p1": "{}",
  "crm.places.nearby.c1": "{}",
  "crm.session.lang": "ar",
  "crm.outbox.v1": "[]",
};

describe("the places caches on the device", () => {
  it("are cleared at sign-out, and nothing else is", () => {
    const store = memoryStore({ ...CACHES, [PLACE_CACHE_OWNER_KEY]: "rep-1" });
    expect(forgetPlaceCaches(store)).toBe(3);
    expect(store.keys()).toEqual(["crm.outbox.v1", "crm.session.lang"]);
  });

  it("are kept when the same person signs in again", () => {
    const store = memoryStore({ ...CACHES, [PLACE_CACHE_OWNER_KEY]: "rep-1" });
    expect(claimPlaceCaches("rep-1", store)).toBe(false);
    expect(store.getItem("crm.places.pharmacy.p1")).toBe("{}");
  });

  it("are cleared when somebody else signs in, and then belong to them", () => {
    const store = memoryStore({ ...CACHES, [PLACE_CACHE_OWNER_KEY]: "rep-1" });
    expect(claimPlaceCaches("rep-2", store)).toBe(true);
    expect(store.getItem("crm.places.pharmacy.p1")).toBeNull();
    expect(store.getItem(PLACE_CACHE_OWNER_KEY)).toBe("rep-2");
    expect(store.getItem("crm.session.lang")).toBe("ar");
  });

  it("count as somebody else's when no owner was ever recorded", () => {
    const store = memoryStore(CACHES);
    expect(claimPlaceCaches("rep-1", store)).toBe(true);
    expect(store.getItem("crm.places.nearby.c1")).toBeNull();
  });

  it("are left alone until the server says who this is, and when storage is blocked", () => {
    const store = memoryStore(CACHES);
    expect(claimPlaceCaches(null, store)).toBe(false);
    expect(claimPlaceCaches("", store)).toBe(false);
    expect(store.getItem("crm.places.pin.practice:acct_1")).toBe("{}");
    expect(forgetPlaceCaches(null)).toBe(0);
    const blocked = {
      length: 1,
      key: () => {
        throw new Error("blocked");
      },
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(forgetPlaceCaches(blocked)).toBe(0);
    expect(claimPlaceCaches("rep-1", blocked)).toBe(false);
  });
});
