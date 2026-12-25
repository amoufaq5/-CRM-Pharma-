import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { resetDoctorDirectoryForTest } from "./directory.js";
import type { Doctor, Freshness, Specialty } from "./model.js";
import { doctorRow, loadDetail, loadList, renderDetail, renderList, resetDoctorScreensForTest } from "./screens.js";
import { importAnswerHtml, loadSpecialties, renderSpecialties, resetSpecialtiesForTest } from "./specialties.js";

/**
 * A doctor's specialty on the device (docs/ADR-0022): on the list in the screen's language, the
 * title when none is recorded, the filter, the doctor's page with who recorded it and why, the form
 * only for the people who keep the register, and the company's list.
 */
type Reply = { kind: string; status?: number; body?: unknown; detail?: string };

function transport(replies: Record<string, Reply>): string[] {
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
const CARDIO: Specialty = { id: "sp-cardio", code: "CARDIO", nameEn: "Cardiology", nameAr: "أمراض القلب", active: true };
const DERM: Specialty = { id: "sp-derm", code: "DERM", nameEn: "Dermatology", nameAr: "الأمراض الجلدية", active: false };

const doctor = (over: Partial<Doctor>): Doctor => ({
  contactId: "ct_hana",
  accountId: "acct_helio",
  accountName: "Heliopolis Clinic",
  givenName: "Hana",
  familyName: "Saleh",
  nameWithheld: false,
  title: "Consultant",
  isPrimary: true,
  syncedFrom: "2026-12-20T09:00:00Z",
  specialty: CARDIO,
  ...over,
});

const ctx = (path: string, query = ""): { params: Record<string, string>; query: URLSearchParams; path: string; now: number } => ({
  params: {},
  query: new URLSearchParams(query),
  path,
  now: Date.now(),
});

beforeEach(() => {
  resetDoctorDirectoryForTest();
  resetDoctorScreensForTest();
  resetSpecialtiesForTest();
  setLocale("en");
  state.online = true;
  state.accounts = [];
  state.roles = [];
});
afterEach(() => {
  runtime.transport = null;
  state.roles = [];
});

describe("the doctor list", () => {
  it("shows the specialty in the screen's language, and the title when none is recorded", () => {
    expect(doctorRow(doctor({}))).toContain("Cardiology");
    expect(doctorRow(doctor({}))).not.toContain("Consultant");
    expect(doctorRow(doctor({ specialty: null }))).toContain("Consultant");
    // A server older than 0226 sends no specialty at all: the title, as before.
    const { specialty: _s, ...old } = doctor({});
    expect(doctorRow(old as Doctor)).toContain("Consultant");
    setLocale("ar");
    expect(doctorRow(doctor({}))).toContain("أمراض القلب");
  });

  it("offers the filter from the company's list, sends it, and keeps a retired one only when chosen", async () => {
    const calls = transport({
      "/v1/specialties": { kind: "ok", status: 200, body: { data: [CARDIO, DERM] } },
      "/v1/doctors": { kind: "ok", status: 200, body: { data: [doctor({})], nextOffset: null, territories: [], freshness: FRESH } },
    });
    await loadList(ctx("/doctors", "specialty=sp-cardio"));
    expect(calls).toContain("GET /v1/doctors?specialty=sp-cardio&limit=50");
    const html = renderList(ctx("/doctors", "specialty=sp-cardio"));
    expect(html).toContain('name="specialty"');
    expect(html).toContain('value="sp-cardio" selected');
    expect(html).toContain('value="none"');
    expect(html).not.toContain('value="sp-derm"');
    expect(renderList(ctx("/doctors", "specialty=sp-derm"))).toContain('value="sp-derm"');
  });
});

describe("one doctor's specialty", () => {
  const detail = (canSetSpecialty: boolean, specialty: unknown = { ...CARDIO, setAt: "2026-12-20T09:00:00Z", setBy: "Nour Compliance", reason: "board certificate seen at the visit" }) => ({
    "/v1/specialties": { kind: "ok", status: 200, body: { data: [CARDIO, DERM] } },
    "/v1/doctors/ct_hana": {
      kind: "ok",
      status: 200,
      body: { doctor: doctor({}), territories: [], visits: [], freshness: FRESH, specialty, canSetSpecialty },
    },
  });

  it("says who recorded it and why, and offers the form only to the people who keep the register", async () => {
    transport(detail(false));
    await loadDetail("ct_hana");
    let html = renderDetail("ct_hana", Date.now());
    expect(html).toContain("Cardiology");
    expect(html).toContain("Recorded by Nour Compliance");
    expect(html).toContain("Reason: board certificate seen at the visit");
    expect(html).not.toContain("doctor-specialty-form");

    resetDoctorScreensForTest();
    transport(detail(true));
    await loadDetail("ct_hana");
    html = renderDetail("ct_hana", Date.now());
    expect(html).toContain("doctor-specialty-form");
    expect(html).toContain('value="sp-cardio" selected');
    // A retired entry cannot be chosen for a doctor.
    expect(html).not.toContain('value="sp-derm"');
  });

  it("says none is recorded when the doctor has none", async () => {
    transport(detail(false, null));
    await loadDetail("ct_hana");
    expect(renderDetail("ct_hana", Date.now())).toContain("No specialty recorded in the CRM");
  });
});

describe("the company's list", () => {
  it("shows both languages and the retired ones, and the editing controls only to an administrator", async () => {
    transport({ "/v1/specialties": { kind: "ok", status: 200, body: { data: [CARDIO, DERM] } } });
    await loadSpecialties();
    let html = renderSpecialties();
    expect(html).toContain("Cardiology");
    expect(html).toContain("أمراض القلب");
    expect(html).toContain("taken off the list");
    expect(html).not.toContain("specialty-add-form");

    state.roles = ["administrator"];
    html = renderSpecialties();
    expect(html).toContain("specialty-add-form");
    expect(html).toContain("specialty-admin-reason");
    expect(html).toContain('data-specialty-toggle="sp-derm:restore"');
  });
});

describe("filing doctors from a file (docs/ADR-0026)", () => {
  const IMPORTS = {
    data: [
      {
        id: "imp-1",
        importedAt: "2026-12-22T10:00:00Z",
        importedBy: "Mona Compliance",
        reason: "the medical directory's December list",
        sha256: "a".repeat(64),
        rows: 3,
        filed: 1,
        changed: 1,
        unchanged: 0,
        refused: 1,
      },
    ],
    columns: ["erp_contact_id", "specialty_code"],
  };

  it("is offered to compliance and administrators with the recent imports, and to nobody else", async () => {
    state.roles = ["compliance"];
    const calls = transport({
      "/v1/specialties": { kind: "ok", status: 200, body: { data: [CARDIO, DERM] } },
      "/v1/admin/specialties/imports": { kind: "ok", status: 200, body: IMPORTS },
    });
    await loadSpecialties();
    expect(calls).toContain("GET /v1/admin/specialties/imports");
    const html = renderSpecialties();
    expect(html).toContain("specialty-import-file");
    expect(html).toContain('id="specialty-import-check"');
    // Nothing checked yet, so nothing can be imported.
    expect(html).toMatch(/id="specialty-import-apply"[^>]*disabled/);
    expect(html).toContain("Mona Compliance");
    expect(html).toContain("the medical directory&#39;s December list");

    resetSpecialtiesForTest();
    state.roles = ["field_rep"];
    const repCalls = transport({ "/v1/specialties": { kind: "ok", status: 200, body: { data: [CARDIO] } } });
    await loadSpecialties();
    expect(repCalls).not.toContain("GET /v1/admin/specialties/imports");
    expect(renderSpecialties()).not.toContain("specialty-import-file");
  });

  it("draws a check's counts and the refused and changed lines, in both languages", () => {
    const answer = {
      importId: null,
      sha256: "b".repeat(64),
      dryRun: true,
      rows: 3,
      filed: 1,
      changed: 1,
      unchanged: 0,
      refused: 1,
      lines: [
        { line: 2, erpContactId: "ct_hana", specialtyCode: "CARDIO", outcome: "filed" as const, previousCode: null, refusal: null },
        { line: 3, erpContactId: "ct_omar", specialtyCode: "DERM", outcome: "changed" as const, previousCode: "CARDIO", refusal: null },
        { line: 4, erpContactId: "ct_nobody", specialtyCode: "CARDIO", outcome: "refused" as const, previousCode: null, refusal: "no doctor ct_nobody in the ERP's contacts" },
      ],
    };
    const html = importAnswerHtml(answer);
    expect(html).toContain("ct_nobody");
    expect(html).toContain("no doctor ct_nobody in the ERP&#39;s contacts");
    expect(html).toContain("ct_omar");
    expect(html).toContain("CARDIO");
    // A plainly filed line is counted, not listed.
    expect(html).not.toContain("ct_hana");
    expect(html.indexOf("ct_nobody")).toBeLessThan(html.indexOf("ct_omar"));
    setLocale("ar");
    const ar = importAnswerHtml(answer);
    expect(ar).toContain("ct_nobody");
    expect(ar).not.toBe(html);
  });

  it("says an import changed nothing, and can hide such imports from the history (docs/ADR-0029)", async () => {
    const nothing = {
      importId: "imp-2",
      sha256: "c".repeat(64),
      dryRun: false,
      rows: 2,
      filed: 0,
      changed: 0,
      unchanged: 1,
      refused: 1,
      changedNothing: true,
      lines: [
        { line: 2, erpContactId: "ct_hana", specialtyCode: "CARDIO", outcome: "unchanged" as const, previousCode: null, refusal: null },
        { line: 3, erpContactId: "ct_nobody", specialtyCode: "CARDIO", outcome: "refused" as const, previousCode: null, refusal: "no doctor ct_nobody" },
      ],
    };
    expect(importAnswerHtml(nothing)).toContain("Imported, and nothing changed");
    expect(importAnswerHtml({ ...nothing, dryRun: true, importId: null })).toContain("this file would change nothing");
    setLocale("ar");
    expect(importAnswerHtml(nothing)).toContain("لم يتغيّر شيء");
    setLocale("en");

    state.roles = ["compliance"];
    const rerun = { ...IMPORTS.data[0]!, id: "imp-2", importedAt: "2026-12-23T10:00:00Z", reason: "the same list again", filed: 0, changed: 0, unchanged: 2, changedNothing: true };
    transport({
      "/v1/specialties": { kind: "ok", status: 200, body: { data: [CARDIO, DERM] } },
      "/v1/admin/specialties/imports": { kind: "ok", status: 200, body: { ...IMPORTS, data: [rerun, IMPORTS.data[0]] } },
    });
    await loadSpecialties();
    const html = renderSpecialties();
    expect(html).toContain("changed nothing (2 already as the file said, 1 refused)");
    expect(html).toContain("the same list again");
    expect(html).toContain('id="specialty-import-history-toggle"');
    expect(html).toContain("Hide imports that changed nothing");
    setLocale("ar");
    expect(renderSpecialties()).toContain("لم يغيّر شيئًا");
  });
});
