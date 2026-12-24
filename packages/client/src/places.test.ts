import { describe, expect, it } from "vitest";

import {
  enqueuePlaceLink,
  enqueuePlacePharmacy,
  enqueuePlacePin,
  enqueueVisit,
  placeTargetKey,
  redirectDuplicatePharmacyLinks,
  rejectOrphanedDependents,
  type OutboxEntry,
} from "./outbox.js";
import { PlaceLinkBody, PlacePharmacyBody, PlacePinBody } from "./places.js";
import type { CachedReference, ClientStore } from "./store.js";
import { SEND_PLANS, syncOnce, type SyncTransport, type TransportResult } from "./sync.js";

/**
 * Places captured offline (docs/ADR-0020): the bodies the device queues, the queue's rules for
 * them, and the engine sending them to `/v1/sync/places` in the order a reconnection needs.
 */

const REP = "11111111-1111-4111-8111-111111111111";
const MINE = { createdBy: REP } as const;
const PH = "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9e01";
const PH2 = "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9e02";
const AT = "2026-12-23T08:15:00.000Z";

const pharmacy = (id = PH): PlacePharmacyBody =>
  PlacePharmacyBody.parse({ kind: "pharmacy", id, name: "Seif Pharmacy", location: { latitude: 30.05, longitude: 31.24 }, capturedAt: AT });
const pin = (id: string, target: PlacePinBody["target"], seen: PlacePinBody["seen"] = null): PlacePinBody =>
  PlacePinBody.parse({ kind: "pin", id, target, location: { latitude: 30.0911, longitude: 31.3241, accuracyM: 9 }, capturedAt: AT, seen });
const link = (id: string, pharmacyId = PH): PlaceLinkBody =>
  PlaceLinkBody.parse({ kind: "link", id, accountId: "acct_1", pharmacyId, validFrom: "2026-12-23", capturedAt: AT });

const ID = (n: number): string => `01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f${String(n).padStart(2, "0")}`;

function memoryStore(entries: readonly OutboxEntry[]): ClientStore & { entries: readonly OutboxEntry[] } {
  const s = {
    entries,
    readOutbox: async (): Promise<readonly OutboxEntry[]> => s.entries,
    replaceOutbox: async (next: readonly OutboxEntry[]): Promise<void> => {
      s.entries = next;
    },
    readCache: async (): Promise<CachedReference | null> => null,
    writeCache: async (): Promise<void> => undefined,
  };
  return s;
}

describe("the bodies", () => {
  it("refuse a pin with no capture time, and record a first pin as having seen none", () => {
    expect(PlacePinBody.safeParse({ kind: "pin", id: ID(1), target: { kind: "account", accountId: "acct_1" }, location: { latitude: 1, longitude: 2 }, seen: null }).success).toBe(false);
    expect(pin(ID(1), { kind: "account", accountId: "acct_1" }).seen).toBeNull();
  });

  it("refuse a coordinate out of range and a capture time without an offset", () => {
    expect(PlacePinBody.safeParse({ ...pin(ID(1), { kind: "pharmacy", pharmacyId: PH }), location: { latitude: 91, longitude: 0 } }).success).toBe(false);
    expect(PlaceLinkBody.safeParse({ ...link(ID(2)), capturedAt: "2026-12-23 08:15" }).success).toBe(false);
  });

  it("key a place the way the server's place_key does", () => {
    expect(placeTargetKey(pin(ID(1), { kind: "account", accountId: "acct_1" }))).toBe("account:acct_1:");
    expect(placeTargetKey(pin(ID(1), { kind: "account", accountId: "acct_1", contactId: "ct_9" }))).toBe("account:acct_1:ct_9");
    expect(placeTargetKey(pin(ID(1), { kind: "pharmacy", pharmacyId: PH }))).toBe(`pharmacy:${PH}`);
  });
});

describe("queuing places", () => {
  it("keeps one pending capture per place: pinning the practice twice offline replaces the first", () => {
    let q = enqueuePlacePin([], pin(ID(1), { kind: "account", accountId: "acct_1" }), 1000, MINE);
    q = enqueuePlacePin(q, pin(ID(2), { kind: "account", accountId: "acct_2" }), 1001, MINE);
    q = enqueuePlacePin(q, pin(ID(3), { kind: "account", accountId: "acct_1" }), 1002, MINE);
    expect(q.map((e) => e.id)).toEqual([ID(2), ID(3)]);
  });

  it("makes a pin and a link wait for a pharmacy still queued here, and nothing else", () => {
    let q = enqueuePlacePharmacy([], pharmacy(), 1000, MINE);
    q = enqueuePlacePin(q, pin(ID(1), { kind: "pharmacy", pharmacyId: PH }), 1001, MINE);
    q = enqueuePlaceLink(q, link(ID(2)), 1002, MINE);
    q = enqueuePlaceLink(q, link(ID(3), PH2), 1003, MINE);
    expect(q.find((e) => e.id === ID(1))?.dependsOn).toEqual([PH]);
    expect(q.find((e) => e.id === ID(2))?.dependsOn).toEqual([PH]);
    expect(q.find((e) => e.id === ID(3))?.dependsOn).toBeUndefined();
  });

  it("refuses a link whose pharmacy was refused, with the pharmacy's reason", () => {
    let q = enqueuePlacePharmacy([], pharmacy(), 1000, MINE);
    q = enqueuePlaceLink(q, link(ID(2)), 1001, MINE);
    q = q.map((e) => (e.id === PH ? { ...e, state: "rejected" as const, lastReason: "licence LIC-1 is already in the register" } : e));
    const out = rejectOrphanedDependents(q);
    expect(out.refused).toEqual([{ id: ID(2), reason: "the place_pharmacy it belongs to was refused: licence LIC-1 is already in the register" }]);
  });
});

describe("a pharmacy refused as a duplicate (docs/ADR-0022)", () => {
  const refusedAsDuplicate = (q: readonly OutboxEntry[]): readonly OutboxEntry[] =>
    q.map((e) => (e.id === PH ? { ...e, state: "rejected" as const, lastReason: "Seif Pharmacy is already in the register 20 m from here" } : e));

  it("moves a queued link to the existing pharmacy, and leaves the pin and other links alone", () => {
    let q = enqueuePlacePharmacy([], pharmacy(), 1000, MINE);
    q = enqueuePlacePin(q, pin(ID(1), { kind: "pharmacy", pharmacyId: PH }), 1001, MINE);
    q = enqueuePlaceLink(q, link(ID(2)), 1002, MINE);
    q = enqueuePlaceLink(q, link(ID(3), PH2), 1003, MINE);
    const out = redirectDuplicatePharmacyLinks(refusedAsDuplicate(q), new Map([[PH, PH2]]));
    expect(out.redirected).toEqual([ID(2)]);
    const moved = out.entries.find((e) => e.id === ID(2));
    expect(moved?.kind === "place_link" && moved.body.pharmacyId).toBe(PH2);
    expect(moved?.dependsOn).toBeUndefined();
    expect(moved?.kind === "place_link" && moved.redirectedFrom).toEqual({ pharmacyId: PH, reason: "Seif Pharmacy is already in the register 20 m from here" });
    // The pin was a fact about the pharmacy the rep thought was new: it goes with it.
    expect(out.entries.find((e) => e.id === ID(1))?.dependsOn).toEqual([PH]);
    expect(rejectOrphanedDependents(out.entries).refused.map((r) => r.id)).toEqual([ID(1)]);
  });

  it("moves nothing with no named pharmacy, or while the pharmacy is still waiting", () => {
    let q = enqueuePlacePharmacy([], pharmacy(), 1000, MINE);
    q = enqueuePlaceLink(q, link(ID(2)), 1001, MINE);
    expect(redirectDuplicatePharmacyLinks(refusedAsDuplicate(q), new Map()).redirected).toEqual([]);
    expect(redirectDuplicatePharmacyLinks(q, new Map([[PH, PH2]])).redirected).toEqual([]);
  });
});

describe("sending places", () => {
  it("has a per-row plan for each place kind", () => {
    expect(SEND_PLANS.place_pharmacy.reply).toBe("per_row");
    expect(SEND_PLANS.place_pin.reply).toBe("per_row");
    expect(SEND_PLANS.place_link.reply).toBe("per_row");
  });

  it("sends the pharmacy, then its pin and link, in one reconnection, and keeps a refused item with its reason", async () => {
    let q: readonly OutboxEntry[] = enqueueVisit([], { id: ID(9), erpAccountId: "acct_1" }, 999, MINE);
    q = enqueuePlaceLink(q, link(ID(2)), 1000, MINE);
    q = enqueuePlacePharmacy(q, pharmacy(), 1001, MINE);
    q = enqueuePlacePin(q, pin(ID(3), { kind: "account", accountId: "acct_1" }), 1002, MINE);
    const store = memoryStore(q);
    const calls: string[] = [];
    const answer = (results: { id: string; ok: boolean; type?: string; error?: string }[]): TransportResult => ({
      kind: "ok",
      status: 200,
      body: { accepted: results.filter((r) => r.ok).length, rejected: results.filter((r) => !r.ok).length, results },
    });
    const transport = {
      postVisits: async () => {
        calls.push("visits");
        return answer([{ id: ID(9), ok: true }]);
      },
      postPlaces: async (items: readonly { kind: string; id: string }[]) => {
        calls.push(items.map((i) => `${i.kind}:${i.id}`).join(","));
        if (items[0]?.kind === "pin") {
          return answer([{ id: ID(3), ok: false, type: "conflict", error: "while this waited on your device, Ali pinned it on 2026-12-22, 640 m from the point you captured" }]);
        }
        return answer(items.map((i) => ({ id: i.id, ok: true })));
      },
    } as unknown as SyncTransport;
    const report = await syncOnce({ store, transport, now: () => 5000, repProfileId: REP });
    expect(calls).toEqual(["visits", `pharmacy:${PH}`, `pin:${ID(3)}`, `link:${ID(2)}`]);
    expect(report.accepted).toEqual([ID(9), PH, ID(2)]);
    expect(store.entries.map((e) => [e.id, e.state])).toEqual([[ID(3), "rejected"]]);
    expect(store.entries[0]?.lastReason).toMatch(/Ali pinned it on 2026-12-22, 640 m/);
  });

  it("sends a link to the existing pharmacy in the same reconnection when its own was a duplicate", async () => {
    let q: readonly OutboxEntry[] = enqueuePlacePharmacy([], pharmacy(), 1000, MINE);
    q = enqueuePlacePin(q, pin(ID(3), { kind: "pharmacy", pharmacyId: PH }), 1001, MINE);
    q = enqueuePlaceLink(q, link(ID(2)), 1002, MINE);
    const store = memoryStore(q);
    const sent: string[] = [];
    const transport = {
      postPlaces: async (items: readonly { kind: string; id: string; pharmacyId?: string }[]) => {
        sent.push(items.map((i) => `${i.kind}:${i.id}${i.pharmacyId !== undefined ? `>${i.pharmacyId}` : ""}`).join(","));
        const results = items.map((i) =>
          i.kind === "pharmacy"
            ? { id: i.id, ok: false, type: "conflict", error: "Seif Pharmacy is already in the register 20 m from here", duplicateOf: PH2 }
            : { id: i.id, ok: true },
        );
        return {
          kind: "ok",
          status: 200,
          body: { accepted: results.filter((r) => r.ok).length, rejected: results.filter((r) => !r.ok).length, results },
        } satisfies TransportResult;
      },
    } as unknown as SyncTransport;
    const report = await syncOnce({ store, transport, now: () => 5000, repProfileId: REP });
    // The pin never left: it waited on a pharmacy that was refused, and was refused with it.
    expect(sent).toEqual([`pharmacy:${PH}`, `link:${ID(2)}>${PH2}`]);
    expect(report.accepted).toEqual([ID(2)]);
    expect(store.entries.map((e) => [e.id, e.state]).sort()).toEqual([[PH, "rejected"], [ID(3), "rejected"]].sort());
  });
});
