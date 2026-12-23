import { VisitBody, type OutboxEntry } from "@crm/client";
import { describe, expect, it } from "vitest";

import type { TargetAdherence, VisitRow } from "./api.js";
import {
  addDays,
  cycleOn,
  defaultMinutes,
  isManager,
  isoFromPg,
  localDay,
  mergeVisits,
  planCapabilities,
  productLinesFrom,
  queuedVisits,
  remainingTargets,
  todayDigest,
  visitActions,
  visitBodyFrom,
  type RecordFormInput,
  type ViewVisit,
} from "./model.js";

const REP = "0190a000-0000-7000-8000-000000000001";
const OTHER = "0190a000-0000-7000-8000-000000000002";

function row(over: Partial<VisitRow> = {}): VisitRow {
  return {
    id: "0190b000-0000-7000-8000-000000000001",
    rep_profile_id: REP,
    erp_account_id: "acc-1",
    erp_contact_id: null,
    visit_type: "detailing",
    status: "planned",
    planned_for: null,
    occurred_at: null,
    duration_minutes: null,
    outcome: null,
    notes: null,
    recorded_at: "2026-06-15 08:00:00+00",
    ...over,
  };
}

/** A local-noon moment on a day, so the local calendar day is that day in any zone. */
const noonOn = (day: string): number => new Date(`${day}T12:00:00`).getTime();

describe("isoFromPg", () => {
  it("rewrites Postgres's text spelling into ISO 8601", () => {
    expect(isoFromPg("2026-06-15 09:00:00+00")).toBe("2026-06-15T09:00:00+00:00");
    expect(isoFromPg("2026-06-15 09:00:00.123456+05:30")).toBe("2026-06-15T09:00:00.123456+05:30");
    expect(isoFromPg("2026-06-15 09:00:00-0330")).toBe("2026-06-15T09:00:00-03:30");
  });

  it("leaves ISO alone, and returns null for nothing", () => {
    expect(isoFromPg("2026-06-15T09:00:00.000Z")).toBe("2026-06-15T09:00:00.000Z");
    expect(isoFromPg(null)).toBeNull();
    expect(isoFromPg("")).toBeNull();
  });

  it("is a value every engine's Date reads", () => {
    expect(Date.parse(isoFromPg("2026-06-15 09:00:00+00") ?? "")).toBe(Date.parse("2026-06-15T09:00:00Z"));
  });
});

describe("days", () => {
  it("names the device's own calendar day", () => {
    expect(localDay(noonOn("2026-06-15"))).toBe("2026-06-15");
  });

  it("adds days across a month end", () => {
    expect(addDays("2026-06-30", 1)).toBe("2026-07-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});

describe("merging the server's visits with the outbox", () => {
  const queued = (body: Partial<VisitBody>, createdBy = REP, lastReason?: string): OutboxEntry =>
    ({
      id: body.id ?? "q",
      kind: "visit",
      state: "pending",
      attempts: 0,
      nextAttemptAt: 0,
      queuedAt: 0,
      createdBy,
      ...(lastReason !== undefined ? { lastReason } : {}),
      body: { erpAccountId: "acc-1", ...body },
    }) as OutboxEntry;

  it("lists only the signed-in rep's queued visits", () => {
    const outbox = [queued({ id: "a1" }), queued({ id: "a2" }, OTHER)];
    expect(queuedVisits(outbox, REP).map((v) => v.id)).toEqual(["a1"]);
  });

  it("lets a queued copy REPLACE the server's — it is the newer record", () => {
    const server = [row({ id: "v1", status: "planned", planned_for: "2026-06-15" })];
    const merged = mergeVisits(server, queuedVisits([queued({ id: "v1", status: "completed", occurredAt: "2026-06-15T10:00:00Z" })], REP));
    expect(merged).toHaveLength(1);
    expect(merged[0]?.status).toBe("completed");
    expect(merged[0]?.queued).toBe(true);
  });

  it("carries a refusal reason onto the queued visit", () => {
    const [v] = queuedVisits([queued({ id: "v9" }, REP, "outside territory")], REP);
    expect(v?.queuedReason).toBe("outside territory");
  });

  it("sorts most recent first, by when it happened or the day planned", () => {
    const merged = mergeVisits(
      [
        row({ id: "old", status: "completed", occurred_at: "2026-06-01 09:00:00+00" }),
        row({ id: "next", planned_for: "2026-06-20" }),
        row({ id: "mid", status: "completed", occurred_at: "2026-06-10 09:00:00+00" }),
      ],
      [],
    );
    expect(merged.map((v) => v.id)).toEqual(["next", "mid", "old"]);
  });
});

describe("today", () => {
  const today = "2026-06-15";
  const v = (over: Partial<ViewVisit>): ViewVisit => ({
    id: Math.random().toString(36),
    accountId: "acc-1",
    contactId: null,
    status: "planned",
    type: "detailing",
    plannedFor: null,
    occurredAt: null,
    outcome: null,
    durationMinutes: null,
    notes: null,
    queued: false,
    queuedReason: null,
    ...over,
  });
  const at = (h: number): string => new Date(`${today}T${String(h).padStart(2, "0")}:00:00`).toISOString();

  it("counts what was planned for today and how much of it is done", () => {
    const digest = todayDigest(
      [
        v({ plannedFor: today, status: "completed", occurredAt: at(9) }),
        v({ plannedFor: today, status: "planned" }),
        v({ plannedFor: today, status: "missed" }),
        v({ plannedFor: today, status: "cancelled" }),
        v({ plannedFor: "2026-06-16", status: "planned" }),
      ],
      today,
    );
    // Missed still counts against the plan; cancelled does not; tomorrow's is not today's.
    expect(digest.planned).toBe(3);
    expect(digest.plannedDone).toBe(1);
    expect(digest.toDo).toHaveLength(1);
  });

  it("counts walk-ins and queued calls separately, and puts a started visit first", () => {
    const started = v({ status: "in_progress", plannedFor: "2026-06-14", occurredAt: at(8), accountId: "zzz" });
    const digest = todayDigest(
      [
        v({ status: "completed", occurredAt: at(10) }),
        v({ status: "completed", occurredAt: at(11), queued: true }),
        v({ plannedFor: today, accountId: "aaa" }),
        started,
      ],
      today,
    );
    expect(digest.unplannedDone).toBe(2);
    expect(digest.waitingToSync).toBe(1);
    expect(digest.inProgress).toBe(1);
    expect(digest.toDo[0]).toBe(started);
  });
});

describe("what a visit offers next", () => {
  it("follows the server's lifecycle", () => {
    expect(visitActions("planned")).toEqual(["record", "start", "missed", "cancel"]);
    expect(visitActions("in_progress")).toEqual(["record", "cancel"]);
    expect(visitActions("completed")).toEqual([]);
    expect(visitActions("cancelled")).toEqual([]);
    expect(visitActions("missed")).toEqual([]);
  });
});

describe("plan capabilities", () => {
  const plan = (status: "draft" | "submitted" | "approved" | "superseded" | "withdrawn", rep = REP, submittedBy: string | null = null) => ({
    status,
    rep_profile_id: rep,
    submitted_by: submittedBy,
  });

  it("lets the rep edit and submit a draft, and record from its targets", () => {
    const caps = planCapabilities(plan("draft"), REP);
    expect(caps).toMatchObject({ editable: true, submit: true, withdraw: true, approve: false, sendBack: false, supersede: false, recordFromTargets: true });
  });

  it("never offers the rep Approve on their own plan", () => {
    expect(planCapabilities(plan("submitted"), REP).approve).toBe(false);
    expect(planCapabilities(plan("submitted"), REP).sendBack).toBe(false);
  });

  it("offers a manager Approve and Send back — unless they submitted it themselves", () => {
    expect(planCapabilities(plan("submitted", REP, REP), OTHER)).toMatchObject({ approve: true, sendBack: true, recordFromTargets: false });
    expect(planCapabilities(plan("submitted", REP, OTHER), OTHER).approve).toBe(false);
  });

  it("leaves withdrawing to the rep — a reviewer sends back instead", () => {
    expect(planCapabilities(plan("submitted", REP, REP), OTHER).withdraw).toBe(false);
    expect(planCapabilities(plan("draft"), OTHER).withdraw).toBe(false);
    expect(planCapabilities(plan("submitted", REP, REP), REP).withdraw).toBe(true);
  });

  it("freezes an approved plan except for superseding it", () => {
    expect(planCapabilities(plan("approved"), REP)).toMatchObject({ editable: false, submit: false, withdraw: false, supersede: true });
  });

  it("offers nothing on a superseded or withdrawn plan", () => {
    for (const s of ["superseded", "withdrawn"] as const) {
      const caps = planCapabilities(plan(s), REP);
      expect(Object.entries(caps).filter(([, v]) => v).map(([k]) => k)).toEqual([]);
    }
  });
});

describe("what the cycle still asks for", () => {
  const target = (over: Partial<TargetAdherence>): TargetAdherence => ({
    target_id: Math.random().toString(36),
    erp_account_id: "acc",
    erp_contact_id: null,
    segment: null,
    target_calls: 2,
    actual_calls: 0,
    met: false,
    last_call_at: null,
    ...over,
  });

  it("leaves out met targets and puts the furthest behind first", () => {
    const left = remainingTargets([
      target({ erp_account_id: "met", target_calls: 1, actual_calls: 1, met: true }),
      target({ erp_account_id: "one-behind", target_calls: 2, actual_calls: 1, last_call_at: "2026-06-01" }),
      target({ erp_account_id: "three-behind", target_calls: 3 }),
    ]);
    expect(left.map((t) => t.erp_account_id)).toEqual(["three-behind", "one-behind"]);
  });

  it("among equals, the one never called sorts first", () => {
    const left = remainingTargets([
      target({ erp_account_id: "called", last_call_at: "2026-06-01" }),
      target({ erp_account_id: "never" }),
    ]);
    expect(left[0]?.erp_account_id).toBe("never");
  });
});

describe("the cycle covering a day", () => {
  const c = (id: string, starts_on: string, ends_on: string, status: string) => ({ id, starts_on, ends_on, status });
  it("prefers an active cycle and skips closed ones", () => {
    const cycles = [c("p", "2026-06-01", "2026-06-30", "planning"), c("a", "2026-06-01", "2026-06-30", "active"), c("x", "2026-06-01", "2026-06-30", "closed")];
    expect(cycleOn(cycles, "2026-06-15")?.id).toBe("a");
    expect(cycleOn([cycles[2]!], "2026-06-15")).toBeNull();
    expect(cycleOn(cycles, "2026-07-01")).toBeNull();
  });
});

describe("who is a manager", () => {
  it("is anybody with a team, or a manager grant if a tenant issues one", () => {
    expect(isManager([], 0)).toBe(false);
    expect(isManager(["administrator", "compliance"], 0)).toBe(false);
    expect(isManager([], 2)).toBe(true);
    expect(isManager(["manager"], 0)).toBe(true);
  });
});

describe("the record form's body", () => {
  const base: RecordFormInput = {
    id: "0190c000-0000-7000-8000-000000000001",
    accountId: "acc-1",
    mode: "completed",
    plannedFor: null,
    visitType: "detailing",
    outcome: "successful",
    minutes: "20",
    notes: "  ",
    products: [{ erpItemId: "itm-1", reaction: "positive" }, { erpItemId: "itm-2" }],
    occurredAt: "2026-06-15T09:00:00.000Z",
    checkin: null,
  };

  it("is a completed visit the API's own schema accepts, products in order", () => {
    const body = VisitBody.parse(visitBodyFrom(base));
    expect(body.status).toBe("completed");
    expect(body.durationMinutes).toBe(20);
    expect(body.notes).toBeNull();
    expect(body.products).toEqual([{ erpItemId: "itm-1", reaction: "positive" }, { erpItemId: "itm-2" }]);
  });

  it("keeps the day a planned call was planned for when it is completed", () => {
    expect(VisitBody.parse(visitBodyFrom({ ...base, plannedFor: "2026-06-15" })).plannedFor).toBe("2026-06-15");
  });

  it("puts a planned visit in the diary with no time, outcome or duration", () => {
    const body = VisitBody.parse(visitBodyFrom({ ...base, mode: "planned", plannedFor: "2026-06-20" }));
    expect(body).toMatchObject({ status: "planned", plannedFor: "2026-06-20" });
    expect(body.occurredAt).toBeUndefined();
    expect(body.outcome).toBeUndefined();
    expect(body.durationMinutes).toBeUndefined();
  });

  it("sends no duration rather than zero for an empty box", () => {
    expect(VisitBody.parse(visitBodyFrom({ ...base, minutes: "" })).durationMinutes).toBeNull();
  });

  it("is refused by the schema when the minutes are out of range — before it is queued", () => {
    expect(VisitBody.safeParse(visitBodyFrom({ ...base, minutes: "2000" })).success).toBe(false);
  });

  it("reads ticked products in the order offered, with reactions", () => {
    const fields = new Map([
      ["p:b", "on"],
      ["r:b", "neutral"],
      ["p:a", "on"],
      ["r:a", ""],
      ["r:c", "positive"],
    ]);
    expect(productLinesFrom(fields, ["a", "b", "c"])).toEqual([{ erpItemId: "a" }, { erpItemId: "b", reaction: "neutral" }]);
  });
});

describe("the starting duration", () => {
  const now = Date.parse("2026-06-15T10:00:00Z");
  it("is the time since a started visit began", () => {
    expect(defaultMinutes("2026-06-15T09:20:00Z", now)).toBe(40);
  });
  it("is a quarter of an hour otherwise, and never past the server's cap", () => {
    expect(defaultMinutes(null, now)).toBe(15);
    expect(defaultMinutes("2026-06-15T11:00:00Z", now)).toBe(15);
    expect(defaultMinutes("2026-06-01T09:00:00Z", now)).toBe(1440);
  });
});
