import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { enqueuePlaceLink, enqueuePlacePharmacy, type OutboxEntry } from "@crm/client";

import { describeEntry } from "../../app/describe.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { detailChanges, loadPharmacyAdmin, renderPharmacyAdmin, resetPharmacyAdminForTest } from "./admin-pharmacy.js";
import { loadDoctor, renderDoctor, resetDoctorForTest } from "./doctor.js";
import { pinHistory, type Pharmacy, type Place } from "./model.js";
import { localDate, overrulableNamesake, queueLink, queuePin, renderDeviceSection, resendDistinct } from "./offline.js";
import { renderPin } from "./pin.js";

/**
 * Places captured offline and corrected by an administrator (docs/ADR-0020): what the device
 * queues and says it saw, how a refusal is shown and overruled, the pin's history, and the
 * pharmacy administration screen.
 */

const ME = "11111111-1111-4111-8111-111111111111";
const PH = "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9e01";
const AT = "2026-12-23T08:15:00.000Z";
const PERSON = { id: "rep-1", name: "Mona Adel" };

const PLACE: Place = {
  id: "pl-1",
  kind: "account",
  erpAccountId: "acct_1",
  erpContactId: null,
  pharmacyId: null,
  latitude: 30.0911,
  longitude: 31.3241,
  accuracyM: 12,
  address: null,
  source: "field_capture",
  capturedBy: PERSON,
  capturedAt: "2026-12-01T09:00:00Z",
  moved: false,
  pendingChange: null,
};

const PHARMACY: Pharmacy = {
  id: PH,
  name: "Seif Pharmacy",
  licenceNumber: "LIC-7",
  chain: null,
  phone: null,
  address: null,
  city: "Cairo",
  erpAccountId: null,
  status: "active",
  createdBy: PERSON,
  decisionReason: null,
  location: null,
  territoryCode: "T1",
  mine: false,
  canDecide: false,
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

function fakeStore(): { saved: readonly OutboxEntry[] } {
  const box = { saved: [] as readonly OutboxEntry[] };
  runtime.store = {
    readOutbox: async () => box.saved,
    replaceOutbox: async (next: readonly OutboxEntry[]) => {
      box.saved = next;
    },
    readCache: async () => null,
    writeCache: async () => undefined,
  } as unknown as typeof runtime.store;
  return box;
}

beforeEach(() => {
  setLocale("en");
  state.outbox = [];
  state.me = { repProfileId: ME, displayName: "Ada", erpEmployeeId: null, territories: [], accountCount: 1 };
  state.roles = [];
});
afterEach(() => {
  runtime.transport = null;
  runtime.store = null;
  state.me = null;
  state.online = true;
});

describe("a pin's history", () => {
  it("says a pin was captured offline when the server received it more than a minute later", () => {
    const lines = pinHistory({ ...PLACE, receivedAt: "2026-12-01T11:30:00Z", history: [] });
    expect(lines).toEqual([{ kind: "captured", by: "Mona Adel", at: "2026-12-01T09:00:00Z", receivedLater: "2026-12-01T11:30:00Z" }]);
    expect(pinHistory({ ...PLACE, receivedAt: "2026-12-01T09:00:20Z" })[0]).toMatchObject({ receivedLater: null });
  });

  it("carries an import's reason, says when an older import kept none, and lists every decided move", () => {
    const imported = { ...PLACE, source: "import" as const, importReason: "Q4 practice list from the KAM team" };
    expect(pinHistory(imported)[0]).toEqual({ kind: "imported", by: "Mona Adel", at: PLACE.capturedAt, reason: "Q4 practice list from the KAM team" });
    expect(pinHistory({ ...imported, importReason: null })[0]).toMatchObject({ reason: null });
    const moved = pinHistory({
      ...PLACE,
      history: [
        {
          id: "c1",
          latitude: 30.1,
          longitude: 31.3,
          accuracyM: null,
          address: null,
          distanceMovedM: 220,
          reason: "the clinic moved to the new tower",
          proposedBy: PERSON,
          proposedAt: "2026-12-05T09:00:00Z",
          status: "approved",
          decidedBy: { id: "m1", name: "Karim" },
          decidedAt: "2026-12-06T09:00:00Z",
          decisionReason: null,
        },
      ],
    });
    expect(moved[1]).toMatchObject({ kind: "change", status: "approved", distanceM: 220, decidedBy: "Karim", at: "2026-12-06T09:00:00Z" });
  });

  it("shows the import reason on the pin card, in both languages", () => {
    const place = { ...PLACE, source: "import" as const, importReason: "Q4 practice list from the KAM team" };
    expect(renderPin({ from: "server", place }, "p", "Practice")).toContain("Reason: Q4 practice list from the KAM team");
    setLocale("ar");
    expect(renderPin({ from: "server", place }, "p", "Practice")).toContain("سجلّ الموقع");
  });

  it("offers the form with no signal, saying what the device last saw or that it saw nothing", () => {
    const device = renderPin({ from: "device", pin: { latitude: 30.0911, longitude: 31.3241, accuracyM: 12, address: null }, at: Date.now() - 3_600_000 }, "p", "Practice");
    expect(device).toContain("As this device last saw it");
    expect(device).toContain("Propose moving it here");
    const unknown = renderPin({ from: "unknown" }, "p", "Practice");
    expect(unknown).toContain("has not seen this place");
    expect(unknown).toContain("Pin it here");
  });
});

describe("queuing a place with no signal", () => {
  it("queues a first pin as having seen none, and a move with the pin it saw and the reason", async () => {
    const box = fakeStore();
    await queuePin({ id: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f01", target: { kind: "account", accountId: "acct_1" }, location: { latitude: 30.1, longitude: 31.2 }, seen: null });
    await queuePin({
      id: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f02",
      target: { kind: "account", accountId: "acct_2" },
      location: { latitude: 30.1, longitude: 31.2 },
      seen: { latitude: 30.0, longitude: 31.0, accuracyM: null, address: null },
      reason: "the practice moved across the road",
    });
    expect(box.saved.map((e) => e.kind)).toEqual(["place_pin", "place_pin"]);
    const [first, move] = box.saved;
    expect(first?.kind === "place_pin" && first.body.seen).toBeNull();
    expect(move?.kind === "place_pin" && move.body.seen).toEqual({ latitude: 30.0, longitude: 31.0 });
    expect(move?.kind === "place_pin" && move.body.reason).toBe("the practice moved across the road");
    expect(first?.createdBy).toBe(ME);
  });

  it("dates a link from the device's own day and refuses to queue without knowing who is signed in", async () => {
    const box = fakeStore();
    await queueLink({ id: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f03", accountId: "acct_1", contactId: null, pharmacyId: PH, sharePct: 40 });
    expect(box.saved[0]?.kind === "place_link" && box.saved[0].body.validFrom).toBe(localDate());
    state.me = null;
    await queueLink({ id: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f04", accountId: "acct_1", contactId: null, pharmacyId: PH });
    expect(box.saved).toHaveLength(1);
    expect(state.message?.text).toMatch(/does not know who is signed in/);
  });
});

describe("a refusal, on the device", () => {
  const pharmacyEntry = (reason: string): OutboxEntry[] => {
    let q = enqueuePlacePharmacy([], { kind: "pharmacy", id: PH, name: "Seif Pharmacy", capturedAt: AT }, 1000, { createdBy: ME });
    q = enqueuePlaceLink(q, { kind: "link", id: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f05", accountId: "acct_1", pharmacyId: PH, validFrom: "2026-12-23", capturedAt: AT }, 1001, { createdBy: ME });
    return q.map((e) =>
      e.id === PH
        ? { ...e, state: "rejected" as const, lastReason: reason }
        : { ...e, state: "rejected" as const, lastReason: "the place_pharmacy it belongs to was refused" },
    );
  };

  it("is shown with the server's sentence, and only a namesake refusal can be overruled", () => {
    const namesake = pharmacyEntry('"Seif Pharmacy" (x) is 20 m from here — link that one, or send confirmDistinct if this is a different pharmacy');
    const html = renderDeviceSection(namesake, Date.now());
    expect(html).toContain("refused — ");
    expect(html).toContain("20 m from here");
    expect(html).toContain("It is a different pharmacy — send again");
    expect(overrulableNamesake(namesake[0]!)).toBe(true);
    const licence = pharmacyEntry('licence LIC-7 is already in the register as "Seif" — link that one instead');
    expect(overrulableNamesake(licence[0]!)).toBe(false);
    expect(renderDeviceSection(licence, Date.now())).not.toContain("send again");
  });

  it("sends a namesake again as a different pharmacy and revives what waited on it", async () => {
    const box = fakeStore();
    state.outbox = pharmacyEntry("… send confirmDistinct if this is a different pharmacy");
    await resendDistinct(PH);
    const ph = box.saved.find((e) => e.id === PH);
    expect(ph?.state).toBe("pending");
    expect(ph?.kind === "place_pharmacy" && ph.body.confirmDistinct).toBe(true);
    const ln = box.saved.find((e) => e.kind === "place_link");
    expect(ln?.state).toBe("pending");
    expect(ln?.dependsOn).toEqual([PH]);
  });

  it("names each kind in the rep's words", () => {
    const [ph, ln] = enqueuePlaceLink(
      enqueuePlacePharmacy([], { kind: "pharmacy", id: PH, name: "Seif Pharmacy", capturedAt: AT }, 1, { createdBy: ME }),
      { kind: "link", id: "01933f6e-2a8b-7c3d-8e4f-5a6b7c8d9f06", accountId: "acct_1", pharmacyId: PH, validFrom: "2026-12-23", capturedAt: AT },
      2,
      { createdBy: ME },
    );
    expect(describeEntry(ph!)).toBe("Pharmacy found in the field: Seif Pharmacy");
    expect(describeEntry(ln!)).toBe("acct_1 dispenses through a pharmacy");
  });
});

describe("the doctor's page with no signal", () => {
  beforeEach(() => resetDoctorForTest());

  it("offers the pin form and says what is kept on the device instead of an empty offline page", async () => {
    transport({});
    await loadDoctor("acct_1");
    const html = renderDoctor("acct_1", Date.now());
    expect(html).toContain("You are offline");
    expect(html).toContain("doctor-pin-save");
  });
});

describe("a pharmacy's administration", () => {
  beforeEach(() => {
    resetPharmacyAdminForTest();
    state.roles = ["administrator"];
  });

  it("sends only what changed, and an emptied field as none", () => {
    expect(detailChanges(PHARMACY, { name: "Seif Pharmacy", licenceNumber: "LIC-7", city: "", chain: "Seif", phone: "", address: "", erpAccountId: "" })).toEqual({
      city: null,
      chain: "Seif",
    });
    expect(detailChanges(PHARMACY, { name: "Seif Pharmacy", licenceNumber: "LIC-7", city: "Cairo", chain: "", phone: "", address: "", erpAccountId: "" })).toEqual({});
  });

  it("shows the territory, its assignments with their reasons, and the form to assign one", async () => {
    const calls = transport({
      [`/v1/pharmacies/${PH}`]: { kind: "ok", status: 200, body: { pharmacy: PHARMACY } },
      [`/v1/admin/pharmacies/${PH}/territory`]: {
        kind: "ok",
        status: 200,
        body: {
          territories: [{ id: "t1", code: "T1", name: "Heliopolis" }, { id: "t2", code: "T2", name: "Nasr City" }],
          assignments: [
            { id: "a1", territoryId: "t1", territoryCode: "T1", territoryName: "Heliopolis", validFrom: "2026-01-01", validTo: null, reason: "split of the Heliopolis brick", changedBy: "Admin" },
          ],
        },
      },
    });
    await loadPharmacyAdmin(PH);
    expect(calls).toEqual([
      `GET /v1/pharmacies/${PH}`,
      `GET /v1/admin/pharmacies/${PH}/territory`,
      `GET /v1/admin/pharmacies/${PH}/corrections`,
    ]);
    const html = renderPharmacyAdmin(PH);
    expect(html).toContain("Today: T1 — Heliopolis");
    expect(html).toContain("Reason: split of the Heliopolis brick");
    expect(html).toContain("places-padmin-assign");
    expect(html).toContain('value="LIC-7"');
    // No corrections route answered here: the page says the history could not be read, and the
    // forms are still offered.
    expect(html).toContain("The history of corrections could not be read just now.");
  });

  it("does not offer a territory for a pharmacy that is an ERP customer, and is for administrators only", async () => {
    transport({
      [`/v1/pharmacies/${PH}`]: { kind: "ok", status: 200, body: { pharmacy: { ...PHARMACY, erpAccountId: "acct_77" } } },
      [`/v1/admin/pharmacies/${PH}/territory`]: { kind: "ok", status: 200, body: { territories: [], assignments: [] } },
    });
    await loadPharmacyAdmin(PH);
    const html = renderPharmacyAdmin(PH);
    expect(html).toContain("ERP customer acct_77");
    expect(html).not.toContain("places-padmin-assign");
    state.roles = [];
    expect(renderPharmacyAdmin(PH)).not.toContain("places-padmin-save");
  });
});
