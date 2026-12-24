import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { enqueuePlaceLink, redirectDuplicatePharmacyLinks, enqueuePlacePharmacy } from "@crm/client";

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { renderCorrections } from "./admin-pharmacy.js";
import { redirectLine } from "./doctor.js";
import { moveTimes, type Link, type Pharmacy } from "./model.js";
import { cachedPharmacyPage, renderDeviceSection } from "./offline.js";
import { moveTimesLine } from "./pin.js";
import { loadPharmacy, renderPharmacy, resetRegisterForTest } from "./register.js";

/**
 * The places follow-ups of docs/ADR-0022 on the device: a move's capture time beside its arrival,
 * a pharmacy's page kept for offline use, a link moved to the pharmacy a duplicate named, and the
 * history of a pharmacy's corrections with their reasons.
 */

const ME = "11111111-1111-4111-8111-111111111111";
const PH = "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9e01";
const PH2 = "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9e02";

const PHARMACY: Pharmacy = {
  id: PH,
  name: "Seif Pharmacy",
  licenceNumber: "LIC-7",
  chain: null,
  phone: "+20 2 2418 0000",
  address: null,
  city: "Cairo",
  erpAccountId: null,
  status: "active",
  createdBy: { id: "rep-2", name: "Mona Adel" },
  decisionReason: null,
  location: null,
  territoryCode: "T1",
  mine: false,
  canDecide: true,
};

type Reply = { kind: string; status?: number; body?: unknown; detail?: string };

function transport(replies: Record<string, Reply>): string[] {
  const calls: string[] = [];
  runtime.transport = {
    request: (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      const key = Object.keys(replies)
        .filter((k) => path.startsWith(k))
        .sort((a, b) => b.length - a.length)[0];
      return Promise.resolve(key === undefined ? { kind: "network" } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

/** A device's storage, in memory, for a runtime that has none. */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k: string) => m.get(k) ?? null,
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => void m.delete(k),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
  };
}

const realStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

beforeEach(() => {
  setLocale("en");
  Object.defineProperty(globalThis, "localStorage", { value: memoryStorage(), configurable: true, writable: true });
  state.outbox = [];
  state.online = true;
  state.roles = ["administrator"];
  state.me = { repProfileId: ME, displayName: "Ada", erpEmployeeId: null, territories: [], accountCount: 1 };
  resetRegisterForTest();
});
afterEach(() => {
  runtime.transport = null;
  state.me = null;
  state.roles = [];
  if (realStorage !== undefined) Object.defineProperty(globalThis, "localStorage", realStorage);
  else delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe("a move's capture time", () => {
  it("says when the point was captured, and when it arrived if it waited on the device", () => {
    const queued = { proposedAt: "2026-12-23T11:30:00Z", capturedAt: "2026-12-23T08:15:00Z" };
    expect(moveTimes(queued)).toEqual({ capturedAt: "2026-12-23T08:15:00Z", receivedLater: "2026-12-23T11:30:00Z" });
    expect(moveTimesLine(queued)).toContain("captured offline; reached the server");
    // Sent at once, or from a server older than 0226 that kept no capture time: one time only.
    expect(moveTimes({ proposedAt: "2026-12-23T08:15:20Z", capturedAt: "2026-12-23T08:15:00Z" }).receivedLater).toBeNull();
    expect(moveTimes({ proposedAt: "2026-12-23T08:15:00Z" })).toEqual({ capturedAt: "2026-12-23T08:15:00Z", receivedLater: null });
    expect(moveTimesLine({ proposedAt: "2026-12-23T08:15:00Z" })).not.toContain("captured offline");
  });
});

describe("a pharmacy's page with no signal", () => {
  const page = {
    pharmacy: PHARMACY,
    place: null,
    doctors: [{ id: "lnk-1", erpAccountId: "acct_1", accountName: "Heliopolis Clinic", sharePct: 60 }],
  };

  it("keeps the page it opened online, without the colleague's name, and opens it offline saying so", async () => {
    transport({ [`/v1/pharmacies/${PH}`]: { kind: "ok", status: 200, body: page } });
    await loadPharmacy(PH);
    const live = renderPharmacy(PH);
    expect(live).toContain("places-pharmacy-decide");
    expect(live).not.toContain("Saved on this device");

    const saved = cachedPharmacyPage(PH);
    expect(saved?.pharmacy.name).toBe("Seif Pharmacy");
    expect(saved?.pharmacy.createdBy.name).toBe("");
    expect(saved?.pharmacy.canDecide).toBe(false);
    expect(JSON.stringify(saved)).not.toContain("Mona Adel");

    // No signal: the device's copy, with what cannot be done from it said and not offered.
    resetRegisterForTest();
    transport({});
    state.online = false;
    await loadPharmacy(PH);
    const offline = renderPharmacy(PH, Date.now());
    expect(offline).toContain("Seif Pharmacy");
    expect(offline).toContain("+20 2 2418 0000");
    expect(offline).toContain("Heliopolis Clinic");
    expect(offline).toContain("Saved on this device");
    expect(offline).not.toContain("places-pharmacy-decide");
    expect(offline).not.toContain("#/places/pharmacies/" + PH + "/admin");
    setLocale("ar");
    expect(renderPharmacy(PH, Date.now())).toContain("محفوظة على هذا الجهاز");
  });

  it("does not stand a saved copy in for a refusal from the server, nor invent a page never opened", async () => {
    transport({ [`/v1/pharmacies/${PH}`]: { kind: "ok", status: 200, body: page } });
    await loadPharmacy(PH);
    resetRegisterForTest();
    transport({ [`/v1/pharmacies/${PH}`]: { kind: "status", status: 404, detail: "no such pharmacy" } });
    await loadPharmacy(PH);
    expect(renderPharmacy(PH)).not.toContain("Saved on this device");

    resetRegisterForTest();
    transport({});
    state.online = false;
    await loadPharmacy(PH2);
    expect(renderPharmacy(PH2)).not.toContain("Seif Pharmacy");
  });
});

describe("a link moved to the pharmacy a duplicate named", () => {
  it("says on the device why it went to another pharmacy", () => {
    let q = enqueuePlacePharmacy([], { kind: "pharmacy", id: PH, name: "Seif Pharmacy", location: { latitude: 30, longitude: 31 }, capturedAt: "2026-12-23T08:15:00Z" }, 1000, { createdBy: ME });
    q = enqueuePlaceLink(q, { kind: "link", id: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f02", accountId: "acct_1", pharmacyId: PH, validFrom: "2026-12-23", capturedAt: "2026-12-23T08:15:00Z" }, 1001, { createdBy: ME });
    q = q.map((e) => (e.id === PH ? { ...e, state: "rejected" as const, lastReason: "Seif Pharmacy is already in the register 20 m from here" } : e));
    const moved = redirectDuplicatePharmacyLinks(q, new Map([[PH, PH2]])).entries.filter((e) => e.kind === "place_link");
    const html = renderDeviceSection(moved, Date.now());
    expect(html).toContain("so it was linked to that one instead");
    expect(html).toContain("Seif Pharmacy is already in the register 20 m from here");
  });

  it("carries the refused pharmacy's name and the reason in the link, for the doctor's page (docs/ADR-0026)", () => {
    let q = enqueuePlacePharmacy([], { kind: "pharmacy", id: PH, name: "Seif Pharmacy", location: { latitude: 30, longitude: 31 }, capturedAt: "2026-12-23T08:15:00Z" }, 1000, { createdBy: ME });
    q = enqueuePlaceLink(q, { kind: "link", id: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f03", accountId: "acct_1", pharmacyId: PH, validFrom: "2026-12-23", capturedAt: "2026-12-23T08:15:00Z" }, 1001, { createdBy: ME });
    q = q.map((e) => (e.id === PH ? { ...e, state: "rejected" as const, lastReason: "Seif Pharmacy is already in the register 20 m from here" } : e));
    const moved = redirectDuplicatePharmacyLinks(q, new Map([[PH, PH2]])).entries.find((e) => e.kind === "place_link");
    expect(moved?.body).toMatchObject({ pharmacyId: PH2, redirectedFrom: { pharmacyId: PH, pharmacyName: "Seif Pharmacy", reason: "Seif Pharmacy is already in the register 20 m from here" } });
  });

  it("says on the doctor's page that a link was moved, and says nothing for an ordinary one", () => {
    const link: Link = {
      id: "l1",
      erpAccountId: "acct_1",
      erpContactId: "c1",
      accountName: null,
      pharmacy: { id: PH2, name: "Seif Pharmacy (Heliopolis)", status: "active", city: null },
      sharePct: null,
      note: null,
      validFrom: "2026-12-23",
      validTo: null,
      redirectedFrom: { pharmacyId: PH, pharmacyName: "Seif <Pharmacy>", reason: "already in the register 20 m from here" },
    };
    const [line] = redirectLine(link);
    expect(line).toContain("Queued offline with “Seif &lt;Pharmacy&gt;”, which was refused as a duplicate");
    expect(line).toContain("already in the register 20 m from here");
    expect(redirectLine({ ...link, redirectedFrom: null })).toEqual([]);
    const { redirectedFrom: _r, ...old } = link;
    expect(redirectLine(old)).toEqual([]);
    setLocale("ar");
    expect(redirectLine(link)[0]).toContain("Seif &lt;Pharmacy&gt;");
    setLocale("en");
  });
});

describe("a pharmacy's corrections", () => {
  it("lists who corrected what and why, newest first, and says when the history cannot be read", () => {
    const html = renderCorrections([
      {
        changedAt: "2026-12-20T09:00:00Z",
        changedBy: { id: "a1", name: "Karim Admin" },
        reason: "the owner renamed the shop after the move",
        changes: [
          { field: "name", from: "Seif Pharmacy", to: "Seif Pharmacy (Korba)" },
          { field: "phone", from: null, to: "+20 2 2418 0000" },
        ],
      },
    ]);
    expect(html).toContain("Corrected by Karim Admin");
    expect(html).toContain("the owner renamed the shop after the move");
    expect(html).toContain("Seif Pharmacy → Seif Pharmacy (Korba)");
    expect(renderCorrections([])).toContain("No correction has been recorded.");
    expect(renderCorrections(null)).toContain("could not be read");
  });
});
