import { describe, expect, it } from "vitest";

import { PresentationBody, contentMaxBytes } from "./content.js";
import { dueEntries, enqueuePresentation, enqueueVisit } from "./outbox.js";
import type { VisitBody } from "./api.js";

const VISIT = "0190a0a0-0000-7000-8000-000000000001";
const PRES = "0190a0a0-0000-7000-8000-000000000002";
const VERSION = "0190a0a0-0000-7000-8000-000000000003";
const ME = { createdBy: "0190a0a0-0000-7000-8000-0000000000aa" };

const body = (visitId = VISIT): PresentationBody => ({
  id: PRES,
  visitId,
  startedAt: "2026-12-21T09:00:00.000Z",
  endedAt: "2026-12-21T09:02:00.000Z",
  slides: [
    { versionId: VERSION, page: 1, shownMs: 40_000 },
    { versionId: VERSION, page: 2, shownMs: 20_000 },
  ],
});

describe("a presentation in the outbox (docs/ADR-0014)", () => {
  it("is the body the server takes, and refuses one with no slides or a page zero", () => {
    expect(PresentationBody.safeParse(body()).success).toBe(true);
    expect(PresentationBody.safeParse({ ...body(), slides: [] }).success).toBe(false);
    expect(PresentationBody.safeParse({ ...body(), slides: [{ versionId: VERSION, page: 0, shownMs: 1 }] }).success).toBe(false);
  });

  it("waits for its visit when the visit is still queued here, and for nothing otherwise", () => {
    const alone = enqueuePresentation([], body(), 1000, ME);
    expect(alone[0]).toMatchObject({ kind: "presentation", id: PRES });
    expect(alone[0]?.dependsOn).toBeUndefined();

    const visit = { id: VISIT, erpAccountId: "ACC-1" } as unknown as VisitBody;
    const both = enqueuePresentation(enqueueVisit([], visit, 1000, ME), body(), 1000, ME);
    const pres = both.find((e) => e.kind === "presentation");
    expect(pres?.dependsOn).toEqual([VISIT]);
    // Not due until the visit has left the queue.
    expect(dueEntries(both, 2000, 100, "presentation")).toEqual([]);
  });

  it("knows 0141's caps", () => {
    expect(contentMaxBytes("application/pdf")).toBe(25 * 1024 * 1024);
    expect(contentMaxBytes("video/mp4")).toBe(50 * 1024 * 1024);
    expect(contentMaxBytes("image/png")).toBe(5 * 1024 * 1024);
  });
});
