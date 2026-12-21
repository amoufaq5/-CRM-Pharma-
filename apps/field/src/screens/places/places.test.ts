import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { loadDoctor, renderDoctor, resetDoctorForTest } from "./doctor.js";
import { countOutcomes, daysBefore, distanceParts, mapsUrl, widerRadius, type VisitCheck } from "./model.js";
import { loadRegister, renderRegister, resetRegisterForTest } from "./register.js";
import { checkLines, loadVisitPlaceCheck, renderVisitPlaceCheck, resetReviewForTest } from "./review.js";

/**
 * The places screens against a scripted server: what they ask for and what they draw, in both
 * languages; and the pure helpers they lean on.
 */
type Reply = { kind: string; status?: number; body?: unknown; detail?: string };

function transport(replies: Record<string, Reply>) {
  const calls: string[] = [];
  runtime.transport = {
    request: (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      // Longest matching prefix wins, so `/v1/pharmacies/nearby` is not answered as a list.
      const key = Object.keys(replies)
        .filter((k) => path.startsWith(k))
        .sort((a, b) => b.length - a.length)[0];
      return Promise.resolve(key === undefined ? { kind: "status", status: 404 } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

const PERSON = { id: "rep-1", name: "Mona Adel" };
const PLACE = {
  id: "pl-1",
  kind: "account",
  erpAccountId: "acct_1",
  erpContactId: null,
  pharmacyId: null,
  latitude: 30.0911,
  longitude: 31.3241,
  accuracyM: 12,
  address: "12 Baghdad St",
  source: "field_capture",
  capturedBy: PERSON,
  capturedAt: "2026-12-01T09:00:00Z",
  moved: false,
  pendingChange: null,
};
const PHARMACY = {
  id: "ph-1",
  name: "El Ezaby Heliopolis",
  licenceNumber: "LIC-1",
  chain: "El Ezaby",
  phone: null,
  address: null,
  city: "Cairo",
  erpAccountId: null,
  status: "active",
  createdBy: PERSON,
  decidedAt: null,
  decisionReason: null,
  location: { latitude: 30.092, longitude: 31.325 },
  territoryCode: "P1",
  mine: true,
  canDecide: false,
};

describe("the helpers", () => {
  it("writes a distance in metres under a kilometre and kilometres above", () => {
    expect(distanceParts(87.4)).toEqual({ value: 87, unit: "m" });
    expect(distanceParts(1430)).toEqual({ value: 1.4, unit: "km" });
    expect(distanceParts(23_600)).toEqual({ value: 24, unit: "km" });
    expect(distanceParts(-5)).toEqual({ value: 0, unit: "m" });
  });

  it("links a point to OpenStreetMap", () => {
    expect(mapsUrl(30.0911, 31.3241)).toBe("https://www.openstreetmap.org/?mlat=30.091100&mlon=31.324100#map=17/30.091100/31.324100");
  });

  it("widens a search in steps and stops at the server's ceiling", () => {
    expect(widerRadius(2)).toBe(5);
    expect(widerRadius(25)).toBe(50);
    expect(widerRadius(50)).toBeNull();
  });

  it("counts import outcomes in the order they first appear", () => {
    expect(countOutcomes([{ row: 2, outcome: "added" }, { row: 3, outcome: "matched" }, { row: 4, outcome: "added" }])).toEqual([
      ["added", 2],
      ["matched", 1],
    ]);
  });

  it("counts back days across a month boundary", () => {
    expect(daysBefore("2026-03-01", 1)).toBe("2026-02-28");
  });
});

describe("the doctor's page", () => {
  beforeEach(() => {
    resetDoctorForTest();
    setLocale("en");
    state.online = true;
    globalThis.localStorage?.clear();
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("reads the pin, the links and the pharmacies near the pin, and marks the linked one", async () => {
    const calls = transport({
      "/v1/places/accounts/acct_1": { kind: "ok", status: 200, body: { place: PLACE } },
      "/v1/accounts/acct_1/pharmacy-links": { kind: "ok", status: 200, body: { data: [] } },
      "/v1/pharmacies/nearby": { kind: "ok", status: 200, body: { data: [{ ...PHARMACY, distanceM: 140, linked: true }] } },
    });
    await loadDoctor("acct_1");
    expect(calls).toEqual([
      "GET /v1/places/accounts/acct_1",
      "GET /v1/accounts/acct_1/pharmacy-links?history=true",
      "GET /v1/pharmacies/nearby?accountId=acct_1&radiusKm=2",
    ]);
    const html = renderDoctor("acct_1", Date.now());
    expect(html).toContain("12 Baghdad St");
    expect(html).toContain("Pinned by Mona Adel");
    expect(html).toContain("openstreetmap.org");
    expect(html).toContain("El Ezaby Heliopolis");
    expect(html).toContain("140 m");
    expect(html).toContain("linked");
    // A pinned practice is moved by a proposal: the button says so and a reason is asked for.
    expect(html).toContain("Propose moving it here");
    expect(html).toContain('name="doctor-pin-reason"');
  });

  it("offers a first pin without a reason, and no nearby list until there is one", async () => {
    transport({
      "/v1/places/accounts/acct_2": { kind: "ok", status: 200, body: { place: null } },
      "/v1/accounts/acct_2/pharmacy-links": { kind: "ok", status: 200, body: { data: [] } },
    });
    await loadDoctor("acct_2");
    const html = renderDoctor("acct_2", Date.now());
    expect(html).toContain("Pin it here");
    expect(html).not.toContain('name="doctor-pin-reason"');
    expect(html).toContain("Pin the practice first");
  });

  it("says a doctor is not covered rather than showing an error", async () => {
    transport({ "/v1/places/accounts/acct_x": { kind: "status", status: 403, detail: "not yours" } });
    await loadDoctor("acct_x");
    expect(renderDoctor("acct_x", Date.now())).toContain("not one you cover");
  });

  it("says it in Arabic", async () => {
    setLocale("ar");
    transport({
      "/v1/places/accounts/acct_2": { kind: "ok", status: 200, body: { place: null } },
      "/v1/accounts/acct_2/pharmacy-links": { kind: "ok", status: 200, body: { data: [] } },
    });
    await loadDoctor("acct_2");
    const html = renderDoctor("acct_2", Date.now());
    expect(html).toContain("تحديد الموقع هنا");
    expect(html).toContain("الصيدليات القريبة");
  });
});

describe("the register", () => {
  beforeEach(() => {
    resetRegisterForTest();
    setLocale("en");
    state.online = true;
    state.roles = [];
  });
  afterEach(() => {
    runtime.transport = null;
  });

  it("lists the company's pharmacies, marks a pending one, and tells a rep an addition waits", async () => {
    const calls = transport({
      "/v1/pharmacies": {
        kind: "ok",
        status: 200,
        body: { data: [PHARMACY, { ...PHARMACY, id: "ph-2", name: "Seif", status: "pending", mine: false }] },
      },
    });
    await loadRegister();
    expect(calls).toEqual(["GET /v1/pharmacies?limit=200"]);
    const html = renderRegister();
    expect(html).toContain("El Ezaby Heliopolis");
    expect(html).toContain("in your territory");
    expect(html).toContain("Seif");
    expect(html).toContain("waiting for confirmation");
    expect(html).toContain("waits for your manager to confirm it");
    expect(html).not.toContain("#/places/admin");
  });

  it("shows an administrator the way to the imports", async () => {
    state.roles = ["administrator"];
    transport({ "/v1/pharmacies": { kind: "ok", status: 200, body: { data: [] } } });
    await loadRegister();
    const html = renderRegister();
    expect(html).toContain("/places/admin");
    expect(html).not.toContain("waits for your manager");
  });
});

describe("the check-in verdict on a visit", () => {
  beforeEach(() => {
    resetReviewForTest();
    setLocale("en");
    state.online = true;
  });
  afterEach(() => {
    runtime.transport = null;
  });

  const CHECK: VisitCheck = {
    visitId: "v-1",
    repProfileId: "rep-1",
    repName: "Mona Adel",
    erpAccountId: "acct_1",
    accountName: "Heliopolis clinic",
    occurredAt: "2026-12-02T10:00:00Z",
    verdict: "far_from_place",
    distanceM: 2350,
    checkinAccuracyM: 20,
    farThresholdM: 300,
    maxAccuracyM: 150,
    place: { latitude: 30.0911, longitude: 31.3241 },
    frozen: true,
  };

  it("says how far, against what, and that it is a flag and not a refusal", async () => {
    transport({ "/v1/visits/v-1/place-check": { kind: "ok", status: 200, body: { check: CHECK } } });
    await loadVisitPlaceCheck("v-1");
    const html = renderVisitPlaceCheck("v-1");
    expect(html).toContain("Far from the practice");
    expect(html).toContain("2.4 km from the practice (allowed: 300 m)");
    expect(html).toContain("accurate to 20 m (allowed: 150 m)");
    expect(html).toContain("the visit is recorded either way");
  });

  it("shows nothing when the server could not be asked", async () => {
    transport({});
    await loadVisitPlaceCheck("v-2");
    expect(renderVisitPlaceCheck("v-2")).toBe("");
  });

  it("names every verdict in both languages", () => {
    for (const verdict of ["near", "far_from_place", "low_accuracy", "no_checkin", "no_place"] as const) {
      setLocale("en");
      const [en] = checkLines({ ...CHECK, verdict, distanceM: null, checkinAccuracyM: null });
      setLocale("ar");
      const [ar] = checkLines({ ...CHECK, verdict, distanceM: null, checkinAccuracyM: null });
      expect(en).not.toContain("verdict_");
      expect(ar).not.toBe(en);
    }
  });
});
