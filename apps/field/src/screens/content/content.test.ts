import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import type { ContentFile, LibraryEntry } from "@crm/client";

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { authoring, loadQueue, renderReview, resetAuthoringForTest } from "./authoring.js";
import { library, renderLibrary, resetLibraryForTest } from "./library.js";
import { PresentationClock, base64Of, bytesFromBase64, filterLibrary, showingOf, visitTakesPresentation } from "./model.js";

/**
 * The material area's pure half and two of its screens, against a scripted server and in both
 * languages. The presenter itself, the device store and the upload are browser-only; they are
 * driven end to end in a real Chromium by the live check (docs/ADR-0014 §Verified).
 */
const file = (over: Partial<ContentFile>): ContentFile =>
  ({
    id: "00000000-0000-4000-8000-000000000001",
    role: "page",
    position: 1,
    fileName: null,
    contentType: "image/png",
    byteSize: 1000,
    sha256: "a".repeat(64),
    chunkSize: 524288,
    chunkCount: 1,
    complete: true,
    chunksUploaded: 1,
    ...over,
  }) as ContentFile;

const entry = (over: Partial<LibraryEntry>): LibraryEntry =>
  ({
    itemId: "00000000-0000-4000-8000-0000000000a1",
    code: "CARD-LEAF",
    kind: "slides",
    language: "en",
    versionId: "00000000-0000-4000-8000-0000000000b1",
    versionNo: 2,
    title: "Cardiomax at a glance",
    description: null,
    validFrom: "2026-01-01",
    validUntil: "2099-12-31",
    audience: ["cardiology"],
    externalVideoUrl: null,
    approvedAt: "2026-06-01T00:00:00Z",
    products: [{ erpItemId: "item_cardio", name: "Cardiomax 5mg" }],
    areas: [],
    files: [file({}), file({ id: "00000000-0000-4000-8000-000000000002", position: 2 })],
    totalBytes: 2000,
    relevant: true,
    ...over,
  }) as LibraryEntry;

describe("the material model", () => {
  it("shows the rep's own material by default and searches title, code and product", () => {
    const mine = entry({});
    const other = entry({ versionId: "00000000-0000-4000-8000-0000000000b2", title: "Dermacalm", code: "DERM", relevant: false, products: [] });
    expect(filterLibrary([mine, other], { q: "", relevantOnly: true })).toEqual([mine]);
    expect(filterLibrary([mine, other], { q: "derm", relevantOnly: false })).toEqual([other]);
    expect(filterLibrary([mine, other], { q: "cardiomax 5", relevantOnly: false })).toEqual([mine]);
  });

  it("times each page, pauses while the tablet is hidden, and drops flicks", () => {
    const v = "00000000-0000-4000-8000-0000000000b1";
    const clock = new PresentationClock(0);
    clock.show({ versionId: v, page: 1 }, 0);
    clock.show({ versionId: v, page: 2 }, 10_000);
    clock.pause(15_000); // face-down on the desk
    clock.resume(60_000);
    clock.show({ versionId: v, page: 3 }, 62_000); // 2 s more on page 2
    clock.show({ versionId: v, page: 1 }, 62_200); // a flick past page 3
    clock.finish(70_000);
    expect(clock.slides()).toEqual([
      { versionId: v, page: 1, shownMs: 17_800 },
      { versionId: v, page: 2, shownMs: 7_000 },
    ]);
    const body = clock.body("00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000d1");
    expect(body?.startedAt).toBe(new Date(0).toISOString());
    expect(body?.endedAt).toBe(new Date(70_000).toISOString());
  });

  it("records nothing when nothing stayed on the screen", () => {
    const clock = new PresentationClock(0);
    clock.show({ versionId: "x", page: null }, 0);
    clock.finish(100);
    expect(clock.body("i", "v")).toBeNull();
  });

  it("shows page images when there are any, the PDF otherwise, and a video by its file or link", () => {
    const pdf = file({ role: "document", contentType: "application/pdf", position: 1 });
    expect(showingOf({ kind: "pdf", files: [pdf], externalVideoUrl: null }).mode).toBe("pdf");
    expect(showingOf({ kind: "pdf", files: [pdf, file({})], externalVideoUrl: null }).mode).toBe("pages");
    expect(showingOf({ kind: "video", files: [], externalVideoUrl: "https://v.example/1" })).toMatchObject({ mode: "video", url: "https://v.example/1" });
  });

  it("round-trips bytes through base64 in chunks longer than one argument list", () => {
    const bytes = new Uint8Array(200_000).map((_, i) => i % 251);
    expect(bytesFromBase64(base64Of(bytes))).toEqual(bytes);
  });

  it("does not offer a presentation at a cancelled or missed visit", () => {
    expect(visitTakesPresentation("in_progress")).toBe(true);
    expect(visitTakesPresentation("cancelled")).toBe(false);
    expect(visitTakesPresentation("missed")).toBe(false);
  });
});

describe("the library screen", () => {
  beforeEach(() => {
    resetLibraryForTest();
    setLocale("en");
    state.online = true;
  });

  it("says what is on the tablet, and what is not one of the rep's products", () => {
    library.data = {
      asOf: "2026-12-21",
      relevanceBasis: "call_plans",
      data: [entry({}), entry({ versionId: "00000000-0000-4000-8000-0000000000b2", title: "Dermacalm", relevant: false })],
    };
    library.stored = new Map([
      ["00000000-0000-4000-8000-000000000001", { versionId: "x", byteSize: 1000 }],
      ["00000000-0000-4000-8000-000000000002", { versionId: "x", byteSize: 1000 }],
    ]);
    const mine = renderLibrary();
    expect(mine).toContain("Cardiomax at a glance");
    expect(mine).toContain("On this tablet");
    expect(mine).not.toContain("Dermacalm");
    library.all = true;
    expect(renderLibrary()).toContain("not one of your products");
  });

  it("speaks Arabic", () => {
    setLocale("ar");
    library.data = { asOf: "2026-12-21", relevanceBasis: "none", data: [] };
    const html = renderLibrary();
    expect(html).toContain("لا توجد مواد معتمدة وسارية بعد");
    expect(html).toContain("ليست لديك خطة زيارات سارية");
  });
});

describe("the review queue", () => {
  beforeEach(() => {
    resetAuthoringForTest();
    setLocale("en");
    state.online = true;
    state.roles = ["compliance"];
  });
  afterEach(() => {
    runtime.transport = null;
    state.roles = [];
  });

  it("offers no decision on a version the reviewer wrote or sent", async () => {
    const v = {
      id: "00000000-0000-4000-8000-0000000000e1",
      itemId: "i",
      versionNo: 1,
      status: "in_review",
      state: "in_review",
      title: "Own leaflet",
      description: null,
      changeSummary: null,
      validFrom: "2026-01-01",
      validUntil: "2099-12-31",
      audience: [],
      externalVideoUrl: null,
      createdBy: "me",
      createdByName: "Me",
      decidedByName: null,
      reviewNote: null,
      withdrawnReason: null,
      products: [],
      files: [],
      unready: null,
      code: "OWN",
      kind: "pdf",
      language: "en",
    };
    runtime.transport = {
      request: () => Promise.resolve({ kind: "ok", status: 200, body: { data: [{ ...v, mayDecide: false }, { ...v, id: "other", title: "Theirs", mayDecide: true }] } }),
    } as unknown as ApiTransport;
    await loadQueue();
    expect(authoring.queue).toHaveLength(2);
    const html = renderReview();
    expect(html).toContain("somebody else must decide it");
    expect(html.match(/data-review-approve/g)).toHaveLength(1);
  });

  it("is not for a rep", () => {
    state.roles = [];
    expect(renderReview()).toContain("marketing and compliance");
  });
});
