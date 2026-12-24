import { VisitBody } from "@crm/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { contactParam } from "../places/model.js";
import { loadDoctor, nearbyKey, renderDoctor, resetDoctorForTest } from "../places/doctor.js";
import { visitBodyFrom } from "../visits/model.js";
import { marketingQuery } from "../visits/visit-detail.js";
import { recordParams, renderDoctorControl } from "../visits/visit-record.js";
import {
  doctorLabel,
  doctorLabelHtml,
  ensureDoctorNames,
  ensureDoctorsAt,
  knownDoctorsAt,
  rememberDoctors,
  resetDoctorDirectoryForTest,
} from "./directory.js";
import { doctorName, doctorQuery, doctorsPath, filtersFrom, filtersQuery, freshnessLine, lookupChunks, type Doctor, type Freshness } from "./model.js";
import { doctorLinks, doctorRow, loadDetail, loadList, renderDetail, renderList, resetDoctorScreensForTest } from "./screens.js";

/**
 * The doctors area (docs/ADR-0017) against a scripted server: the list and search, one doctor's
 * page, the names other screens borrow, and the links that carry a doctor to the visit form and
 * the practice pin — in both languages.
 */
type Reply = { kind: string; status?: number; body?: unknown; detail?: string };

function transport(replies: Record<string, Reply>) {
  const calls: string[] = [];
  runtime.transport = {
    request: (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      const key = Object.keys(replies)
        .filter((k) => path.startsWith(k))
        .sort((a, b) => b.length - a.length)[0];
      return Promise.resolve(key === undefined ? { kind: "status", status: 404 } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

const FRESH: Freshness = { level: "fresh", lastSuccessAt: new Date(Date.now() - 5 * 60_000).toISOString(), ageSeconds: 300, lastError: null };
const NEVER: Freshness = { level: "never_synced", lastSuccessAt: null, ageSeconds: null, lastError: null };

const doctor = (over: Partial<Doctor>): Doctor => ({
  contactId: "ct_hana",
  accountId: "acct_helio",
  accountName: "Heliopolis Clinic",
  givenName: "Hana",
  familyName: "Saleh",
  nameWithheld: false,
  title: "Cardiologist",
  isPrimary: true,
  syncedFrom: "2026-12-20T09:00:00Z",
  ...over,
});

const HANA = doctor({});
const AHMED = doctor({ contactId: "ct_ahmed", givenName: "أحمد", familyName: "الشامي", title: null, isPrimary: false });
const HIDDEN = doctor({ contactId: "ct_hidden", givenName: null, familyName: null, nameWithheld: true, title: null, isPrimary: null });

const ctx = (path: string, query = ""): { params: Record<string, string>; query: URLSearchParams; path: string; now: number } => ({
  params: {},
  query: new URLSearchParams(query),
  path,
  now: Date.now(),
});

beforeEach(() => {
  resetDoctorDirectoryForTest();
  resetDoctorScreensForTest();
  resetDoctorForTest();
  setLocale("en");
  state.online = true;
  state.accounts = [];
});
afterEach(() => {
  runtime.transport = null;
});

describe("the pure layer", () => {
  it("names a doctor given name first, and never with an empty string", () => {
    expect(doctorName(HANA)).toBe("Hana Saleh");
    expect(doctorName(AHMED)).toBe("أحمد الشامي");
    expect(doctorName(HIDDEN)).toBeNull();
    expect(doctorName(doctor({ givenName: "  ", familyName: null }))).toBeNull();
    // Withheld wins even if a stale name were somehow present.
    expect(doctorName(doctor({ nameWithheld: true }))).toBeNull();
  });

  it("says how fresh the mirror is in the words a rep acts on", () => {
    expect(freshnessLine(NEVER)).toEqual({ tone: "warn", key: "neverSynced", at: null });
    expect(freshnessLine(FRESH).key).toBe("syncedFresh");
    expect(freshnessLine({ ...FRESH, level: "warn" }).tone).toBe("warn");
    expect(freshnessLine({ ...FRESH, level: "block" }).tone).toBe("error");
  });

  it("reads filters from the route and sends only the ones set, Arabic encoded", () => {
    const f = filtersFrom(new URLSearchParams("q=%D8%A3%D8%AD%D9%85%D8%AF&territory=t1&junk=x"));
    expect(f).toEqual({ q: "أحمد", territory: "t1", account: "", specialty: "" });
    expect(doctorsPath(f)).toBe(`/v1/doctors?q=${encodeURIComponent("أحمد")}&territory=t1&limit=50`);
    expect(doctorsPath({ q: "", territory: "", account: "" }, 50)).toBe("/v1/doctors?limit=50&offset=50");
    expect(filtersQuery(f)).toEqual({ q: "أحمد", territory: "t1" });
  });

  it("chunks lookups to what the API takes and drops ids it would refuse", () => {
    const ids = Array.from({ length: 450 }, (_, i) => `ct_${i}`);
    const chunks = lookupChunks([...ids, "ct_1", null, undefined, "", "bad id", "x".repeat(201)]);
    expect(chunks.map((c) => c.length)).toEqual([200, 200, 50]);
    expect(chunks.flat()).not.toContain("bad id");
  });

  it("carries the doctor, the account and the name — or no name when withheld", () => {
    expect(doctorQuery(HANA)).toEqual({ account: "acct_helio", contact: "ct_hana", name: "Hana Saleh" });
    expect(doctorQuery(HIDDEN)).toEqual({ account: "acct_helio", contact: "ct_hidden" });
  });
});

describe("the names other screens borrow", () => {
  it("looks up only unknown ids, in one request, and remembers what the server could not see", async () => {
    const calls = transport({
      "/v1/doctors?ids=": { kind: "ok", status: 200, body: { data: [HANA], missing: ["ct_gone"], freshness: FRESH } },
    });
    await ensureDoctorNames(["ct_hana", "ct_gone", "ct_hana", null]);
    expect(calls).toEqual(["GET /v1/doctors?ids=ct_hana,ct_gone"]);
    // Asked again: nothing to ask.
    await ensureDoctorNames(["ct_hana", "ct_gone"]);
    expect(calls).toHaveLength(1);
    expect(doctorLabel("ct_hana")).toBe("Hana Saleh");
    expect(doctorLabelHtml("ct_gone")).toContain("Not among the ERP");
    expect(doctorLabelHtml("ct_gone")).toContain("ct_gone");
  });

  it("shows the id — not a verdict — before the mirror has ever synced, or offline", async () => {
    transport({ "/v1/doctors?ids=": { kind: "ok", status: 200, body: { data: [], missing: ["ct_x"], freshness: NEVER } } });
    await ensureDoctorNames(["ct_x"]);
    expect(doctorLabelHtml("ct_x")).not.toContain("Not among");
    runtime.transport = null;
    await ensureDoctorNames(["ct_y"]);
    expect(doctorLabel("ct_y")).toBe("ct_y");
    expect(doctorLabel("ct_y", "Dr Typed")).toBe("Dr Typed");
  });

  it("labels a withheld name as withheld, beside the id", () => {
    rememberDoctors([HIDDEN], FRESH);
    expect(doctorLabelHtml("ct_hidden")).toContain("Name withheld");
    expect(doctorLabelHtml("ct_hidden")).toContain("ct_hidden");
    setLocale("ar");
    expect(doctorLabelHtml("ct_hidden")).toMatch(/[\u0600-\u06FF]/);
  });

  it("loads the doctors at an account once, for a form's picker", async () => {
    const calls = transport({ "/v1/doctors?account=": { kind: "ok", status: 200, body: { data: [HANA, AHMED], nextOffset: null, territories: [], freshness: FRESH } } });
    await ensureDoctorsAt("acct_helio");
    await ensureDoctorsAt("acct_helio");
    expect(calls).toEqual(["GET /v1/doctors?account=acct_helio&limit=200"]);
    expect(knownDoctorsAt("acct_helio").map((d) => d.contactId).sort()).toEqual(["ct_ahmed", "ct_hana"]);
  });
});

describe("the doctor list", () => {
  it("searches by name in English and in Arabic, and says how fresh the list is", async () => {
    const calls = transport({
      "/v1/doctors?q=hana": { kind: "ok", status: 200, body: { data: [HANA], nextOffset: null, territories: [], freshness: FRESH } },
      [`/v1/doctors?q=${encodeURIComponent("احمد")}`]: { kind: "ok", status: 200, body: { data: [AHMED], nextOffset: null, territories: [], freshness: FRESH } },
    });
    await loadList(ctx("/doctors", "q=hana"));
    let html = renderList(ctx("/doctors", "q=hana"));
    expect(html).toContain("Hana Saleh");
    expect(html).toContain("Cardiologist");
    expect(html).toContain("#/doctors/ct_hana");
    expect(html).toContain("Contacts as of 5m ago");

    setLocale("ar");
    await loadList(ctx("/doctors", `q=${encodeURIComponent("احمد")}`));
    html = renderList(ctx("/doctors", `q=${encodeURIComponent("احمد")}`));
    expect(html).toContain("أحمد الشامي");
    expect(calls).toContain(`GET /v1/doctors?q=${encodeURIComponent("احمد")}&limit=50`);
  });

  it("warns that a never-synced mirror cannot list anyone", async () => {
    transport({ "/v1/doctors": { kind: "ok", status: 200, body: { data: [], nextOffset: null, territories: [], freshness: NEVER } } });
    await loadList(ctx("/doctors"));
    expect(renderList(ctx("/doctors"))).toContain("has not read the ERP's contacts yet");
  });

  it("offers a territory filter when the caller covers more than one", async () => {
    transport({
      "/v1/doctors": {
        kind: "ok",
        status: 200,
        body: { data: [HANA], nextOffset: 50, territories: [{ id: "t1", code: "H", name: "Heliopolis" }, { id: "t2", code: "M", name: "Maadi" }], freshness: FRESH },
      },
    });
    await loadList(ctx("/doctors"));
    const html = renderList(ctx("/doctors"));
    expect(html).toContain("Heliopolis");
    expect(html).toContain("Maadi");
    expect(html).toContain("Show more");
  });

  it("draws a withheld name as withheld in a row", () => {
    expect(doctorRow(HIDDEN)).toContain("Name withheld");
    expect(doctorRow(HANA)).toContain("Primary contact");
  });
});

describe("one doctor", () => {
  it("shows the doctor, their territories and the caller's own visits", async () => {
    transport({
      "/v1/doctors/ct_hana": {
        kind: "ok",
        status: 200,
        body: {
          doctor: HANA,
          territories: [{ id: "t1", code: "H", name: "Heliopolis" }],
          visits: [{ id: "v-1", status: "completed", visitType: "detailing", occurredAt: "2026-12-20T09:00:00Z", plannedFor: null, outcome: "successful" }],
          freshness: FRESH,
        },
      },
    });
    await loadDetail("ct_hana");
    const html = renderDetail("ct_hana", Date.now());
    expect(html).toContain("Hana Saleh");
    expect(html).toContain("Heliopolis");
    expect(html).toContain("#/visits/v-1");
    expect(html).toContain("#/visits/new?account=acct_helio&amp;contact=ct_hana&amp;name=Hana+Saleh");
  });

  it("says a doctor the caller cannot see is not found", async () => {
    transport({ "/v1/doctors/ct_other": { kind: "status", status: 404, detail: "no doctor ct_other among the contacts you can see" } });
    await loadDetail("ct_other");
    expect(renderDetail("ct_other", Date.now())).toContain("no doctor ct_other");
  });

  it("links to the visit form, the marketing page and the doctor's own practice pin", () => {
    const l = doctorLinks(HANA);
    expect(l.recordVisit).toBe("#/visits/new?account=acct_helio&contact=ct_hana&name=Hana+Saleh");
    expect(l.planVisit).toContain("mode=planned");
    expect(l.marketing).toBe("#/doctors/acct_helio/ct_hana?name=Hana+Saleh");
    expect(l.contactPin).toBe("#/places/accounts/acct_helio?contact=ct_hana");
    expect(l.accountPin).toBe("#/places/accounts/acct_helio");
  });
});

describe("a visit carries the doctor", () => {
  it("reads the doctor from the link and refuses an id the API would refuse", () => {
    expect(recordParams(new URLSearchParams("account=acct_helio&contact=ct_hana&name=Hana%20Saleh"))).toMatchObject({
      accountId: "acct_helio",
      contactId: "ct_hana",
      contactName: "Hana Saleh",
    });
    expect(recordParams(new URLSearchParams("account=a&contact=bad%20id")).contactId).toBeNull();
  });

  it("names a carried doctor in the form instead of asking, and offers a picker otherwise", () => {
    const carried = renderDoctorControl("acct_helio", "ct_hana", "Hana Saleh");
    expect(carried).toContain('name="erpContactId" value="ct_hana"');
    expect(carried).toContain("Hana Saleh");
    expect(carried).not.toContain("<select");

    expect(renderDoctorControl("acct_helio", null, null)).toBe("");
    rememberDoctors([HANA, AHMED], FRESH);
    const picker = renderDoctorControl("acct_helio", null, null);
    expect(picker).toContain('<select name="erpContactId">');
    expect(picker).toContain("No particular doctor");
    expect(picker).toContain("أحمد الشامي");
  });

  it("sends the doctor in the body, which the API's schema accepts, and nothing when none", () => {
    const base = {
      id: "0d3c7e2a-1b2c-4d5e-8f90-123456789abc",
      accountId: "acct_helio",
      mode: "completed" as const,
      plannedFor: null,
      visitType: "detailing",
      outcome: "successful",
      minutes: "15",
      notes: "",
      products: [],
      occurredAt: "2026-12-20T09:00:00.000Z",
      checkin: null,
    };
    const body = visitBodyFrom({ ...base, contactId: "ct_hana" });
    expect(body["erpContactId"]).toBe("ct_hana");
    expect(VisitBody.safeParse(body).success).toBe(true);
    expect("erpContactId" in visitBodyFrom({ ...base, contactId: "" })).toBe(false);
    expect(visitBodyFrom({ ...base, mode: "planned", plannedFor: "2026-12-21", contactId: "ct_hana" })["erpContactId"]).toBe("ct_hana");
  });

  it("carries the visit's doctor to the marketing request, named when known", () => {
    expect(marketingQuery({ id: "v-1", accountId: "acct_helio", contactId: null })).toEqual({ visit: "v-1", account: "acct_helio" });
    expect(marketingQuery({ id: "v-1", accountId: "acct_helio", contactId: "ct_hana" })).toEqual({ visit: "v-1", account: "acct_helio", contact: "ct_hana" });
    rememberDoctors([HANA], FRESH);
    expect(marketingQuery({ id: "v-1", accountId: "acct_helio", contactId: "ct_hana" })["name"]).toBe("Hana Saleh");
  });
});

describe("a doctor's own practice pin", () => {
  it("reads the doctor from the route and keeps their nearby list apart from the account's", () => {
    expect(contactParam(new URLSearchParams("contact=ct_hana"))).toBe("ct_hana");
    expect(contactParam(new URLSearchParams("contact=a%20b"))).toBeNull();
    expect(nearbyKey("acct_helio", null)).toBe("acct_helio");
    expect(nearbyKey("acct_helio", "ct_hana")).toBe("acct_helio:ct_hana");
  });

  it("asks for the doctor's pin, links and nearby pharmacies, and heads the screen with the name", async () => {
    rememberDoctors([HANA], FRESH);
    const calls = transport({
      "/v1/places/accounts/acct_helio": { kind: "ok", status: 200, body: { place: null } },
      "/v1/accounts/acct_helio/pharmacy-links": { kind: "ok", status: 200, body: { data: [] } },
    });
    await loadDoctor("acct_helio", "ct_hana");
    expect(calls).toEqual(["GET /v1/places/accounts/acct_helio?contact=ct_hana", "GET /v1/accounts/acct_helio/pharmacy-links?history=true&contactId=ct_hana"]);
    const html = renderDoctor("acct_helio", Date.now(), "ct_hana");
    expect(html).toContain("Hana Saleh");
    expect(html).toContain("own practice location");
    // The account's screen is a different screen.
    expect(renderDoctor("acct_helio", Date.now(), null)).not.toContain("Hana Saleh");
  });
});
