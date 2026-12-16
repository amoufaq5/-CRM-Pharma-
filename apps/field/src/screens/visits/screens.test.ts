import type { OutboxEntry } from "@crm/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import "./index.js";

import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { matchRoute, registeredRoutes } from "../../router.js";
import { slots } from "../../shell/slots.js";
import type { Adherence, LedgerRow, PlanDetail, VisitRow } from "./api.js";
import { renderPlanDetail } from "./plan-detail.js";
import { renderPlans } from "./plans.js";
import { renderProducts } from "./products.js";
import { emptySlot, resetVisitsArea, visits } from "./store.js";
import { renderRepVisits, renderTeamAdherence, renderTeamPlans } from "./team.js";
import { renderToday } from "./today.js";
import { renderVisitDetail } from "./visit-detail.js";
import { renderVisitList } from "./visit-list.js";
import { recordParams, renderRecordForm } from "./visit-record.js";

/**
 * The area's screens, rendered to HTML in plain Node from seeded state, in both languages.
 *
 * What is asserted is what a rep would act on: the right buttons for the visit's or the plan's
 * state, a queued visit never shown as filed, the team screens absent for somebody who manages
 * nobody, and every Arabic screen free of untranslated English and unfilled `{placeholders}`.
 */

const ME = "0190a000-0000-7000-8000-000000000001";
const REP2 = "0190a000-0000-7000-8000-000000000002";
const CYCLE = "0190d000-0000-7000-8000-000000000001";
const PLAN = "0190e000-0000-7000-8000-000000000001";
const VISIT = "0190b000-0000-7000-8000-000000000001";
const NOW = new Date("2026-06-15T12:00:00").getTime();
const TODAY = "2026-06-15";

function visitRow(over: Partial<VisitRow> = {}): VisitRow {
  return {
    id: VISIT,
    rep_profile_id: ME,
    erp_account_id: "acc-1",
    erp_contact_id: null,
    visit_type: "detailing",
    status: "planned",
    planned_for: TODAY,
    occurred_at: null,
    duration_minutes: null,
    outcome: null,
    notes: null,
    recorded_at: "2026-06-14 08:00:00+00",
    ...over,
  };
}

function plan(over: Partial<PlanDetail> = {}): PlanDetail {
  return {
    id: PLAN,
    cycle_id: CYCLE,
    rep_profile_id: ME,
    status: "draft",
    revision: 1,
    submitted_by: null,
    submitted_at: null,
    approved_by: null,
    approved_at: null,
    superseded_by: null,
    targets: [
      { id: "0190f000-0000-7000-8000-000000000001", erp_account_id: "acc-1", erp_contact_id: null, segment: "A", target_calls: 3, notes: null },
      { id: "0190f000-0000-7000-8000-000000000002", erp_account_id: "acc-2", erp_contact_id: null, segment: null, target_calls: 1, notes: null },
    ],
    products: [{ id: "pp1", erp_item_id: "itm-1", position: 1, key_message: "efficacy first" }],
    ...over,
  };
}

const adherence: Adherence = {
  summary: { targets: 2, targets_met: 1, targets_touched: 2, planned_calls: 4, actual_calls: 2, coverage_pct: "100.0", attainment_pct: "50.0" },
  targets: [
    { target_id: "0190f000-0000-7000-8000-000000000001", erp_account_id: "acc-1", erp_contact_id: null, segment: "A", target_calls: 3, actual_calls: 1, met: false, last_call_at: "2026-06-10T09:00:00.000Z" },
    { target_id: "0190f000-0000-7000-8000-000000000002", erp_account_id: "acc-2", erp_contact_id: null, segment: null, target_calls: 1, actual_calls: 1, met: true, last_call_at: "2026-06-11T09:00:00.000Z" },
  ],
};

function seed(): void {
  resetVisitsArea();
  state.me = { repProfileId: ME, displayName: "Ada Lovelace", erpEmployeeId: null, territories: [], accountCount: 2 };
  state.accounts = [
    { erp_account_id: "acc-1", name: "St Mary's Hospital", status: "active", country: "GB", synced_from: null },
    { erp_account_id: "acc-2", name: "Riverside Clinic", status: "active", country: "GB", synced_from: null },
  ];
  state.roles = [];
  state.outbox = [];
  state.online = true;
  state.phase = "ready";
  visits.products.data = [
    { erp_item_id: "itm-1", sku: "AMX-500", name: "Amoxil 500", list_price: "12.50", currency: "GBP", status: "active", category: "antibiotic" },
    { erp_item_id: "itm-2", sku: "PAN-1", name: "Panadol", list_price: null, currency: null, status: "active", category: null },
  ];
  visits.cycles.data = [{ id: CYCLE, code: "C-2026-06", name: "June", starts_on: "2026-06-01", ends_on: "2026-06-30", status: "active" }];
  visits.myPlans.data = [plan()];
  visits.plan.get(PLAN).data = plan();
  visits.adherence.get(PLAN).data = adherence;
  visits.roster.data = [];
}

const queuedVisit = (over: Record<string, unknown> = {}): OutboxEntry =>
  ({
    id: "0190b000-0000-7000-8000-0000000000aa",
    kind: "visit",
    state: "pending",
    attempts: 0,
    nextAttemptAt: 0,
    queuedAt: 0,
    createdBy: ME,
    body: {
      id: "0190b000-0000-7000-8000-0000000000aa",
      erpAccountId: "acc-2",
      status: "completed",
      occurredAt: new Date(NOW - 3_600_000).toISOString(),
      outcome: "successful",
      ...over,
    },
  }) as OutboxEntry;

beforeEach(() => {
  setLocale("en");
  seed();
});

afterEach(() => setLocale("en"));

describe("the area's routes", () => {
  it("registers every screen, owned by this area", () => {
    const mine = registeredRoutes().filter((r) => r.area === "visits").map((r) => r.path).sort();
    expect(mine).toEqual(
      ["/plans", "/plans/:id", "/products", "/team/adherence", "/team/plans", "/team/reps/:id/visits", "/visits", "/visits/:id", "/visits/new"].sort(),
    );
  });

  it("resolves the record form ahead of a visit id", () => {
    expect(matchRoute("/visits/new")?.route.path).toBe("/visits/new");
    expect(matchRoute(`/visits/${VISIT}`)?.params["id"]).toBe(VISIT);
  });

  it("puts the Today block first on the home screen", () => {
    expect(slots.homeSections()[0]?.id).toBe("visits.today");
  });

  it("lists the three screens a rep opens on purpose on the More screen, and not the team ones", () => {
    const menu = registeredRoutes().filter((r) => r.area === "visits" && r.menu !== undefined).map((r) => r.path);
    expect(menu.sort()).toEqual(["/plans", "/products", "/visits"]);
  });
});

describe("the visit list", () => {
  it("shows a queued visit as waiting to sync, never as filed", () => {
    visits.list.data = [visitRow()];
    state.outbox = [queuedVisit()];
    const html = renderVisitList(NOW);
    expect(html).toContain("St Mary&#39;s Hospital");
    expect(html).toContain("Riverside Clinic");
    expect(html).toContain("waiting to sync");
  });

  it("says it is offline rather than showing an empty list", () => {
    visits.list.failure = { ok: false, kind: "offline", detail: "" };
    expect(renderVisitList(NOW)).toContain("You are offline");
  });
});

describe("one visit", () => {
  it("offers the moves a planned visit has, and the one-tap record link", () => {
    visits.detail.get(VISIT).data = { visit: visitRow(), products: [] };
    visits.ledger.data = [];
    const html = renderVisitDetail(VISIT, NOW);
    expect(html).toContain(`href="#/visits/new?visit=${VISIT}"`);
    expect(html).toContain("Start visit");
    expect(html).toContain("Mark missed");
    expect(html).toContain('data-visit-move="cancelled"');
  });

  it("shows a completed visit's products and samples, and only a note form", () => {
    visits.detail.get(VISIT).data = {
      visit: visitRow({ status: "completed", occurred_at: "2026-06-15 09:00:00+00", outcome: "successful", duration_minutes: 20 }),
      products: [{ id: "l1", erp_item_id: "itm-1", position: 1, key_message: "efficacy", reaction: "positive" }],
    };
    const ledger: LedgerRow = {
      id: "t1",
      lot_id: "lot-1",
      kind: "disbursement",
      quantity: "2.000",
      erp_account_id: "acc-1",
      visit_id: VISIT,
      recipient_name: "Dr Who",
      occurred_at: "2026-06-15T09:30:00.000Z",
    };
    visits.ledger.data = [ledger, { ...ledger, id: "t2", visit_id: null }];
    const html = renderVisitDetail(VISIT, NOW);
    expect(html).toContain("Amoxil 500");
    expect(html).toContain("Positive");
    expect(html).toContain("2.000 of");
    expect(html).toContain("received by Dr Who");
    expect(html.match(/2\.000 of/g)).toHaveLength(1);
    expect(html).not.toContain("data-visit-move");
    expect(html).toContain("Add a late note");
    expect(html).toContain(`#/samples?visit=${VISIT}&amp;account=acc-1`);
  });

  it("shows a visit still in the outbox from the outbox, with nothing that needs the server", () => {
    state.outbox = [queuedVisit()];
    const html = renderVisitDetail("0190b000-0000-7000-8000-0000000000aa", NOW);
    expect(html).toContain("has not reached the server yet");
    expect(html).not.toContain("visit-note-form");
    expect(html).not.toContain("data-visit-move");
  });
});

describe("the record form", () => {
  it("opens on an account with the plan's emphasis offered first", () => {
    const html = renderRecordForm(recordParams(new URLSearchParams("account=acc-2")), NOW);
    expect(html).toContain('name="erpAccountId" value="acc-2"');
    expect(html).toContain("Riverside Clinic");
    expect(html).toContain('name="p:itm-1"');
    expect(html).toContain("plan focus");
    // The rest of the catalogue is a picker, not a hundred checkboxes.
    expect(html).toContain('<option value="itm-2">Panadol</option>');
  });

  it("completes a planned visit under its own id, with the account fixed and no diary option", () => {
    visits.detail.get(VISIT).data = { visit: visitRow(), products: [] };
    const html = renderRecordForm(recordParams(new URLSearchParams(`visit=${VISIT}`)), NOW);
    expect(html).toContain('name="mode" value="completed"');
    expect(html).toContain("Record the visit — St Mary&#39;s Hospital");
    expect(html).not.toContain('name="plannedFor"');
  });

  it("lets a new visit be put in the diary for a date", () => {
    const html = renderRecordForm(recordParams(new URLSearchParams("account=acc-1&mode=planned&on=2026-06-20")), NOW);
    expect(html).toContain('<option value="planned" selected>');
    expect(html).toContain('value="2026-06-20"');
  });

  it("marks the fields only one mode sends, so the form can hide the other mode's", () => {
    const html = renderRecordForm(recordParams(new URLSearchParams("account=acc-1")), NOW);
    expect(html).toMatch(/<label data-mode-only="planned">[^<]*Planned date/);
    expect(html).toMatch(/<label data-mode-only="completed">[^<]*Outcome/);
    expect(html).toMatch(/<label data-mode-only="completed">[^<]*Minutes/);
  });
});

describe("call plans", () => {
  it("lists the cycle with the rep's plan, and offers to create one where there is none", () => {
    expect(renderPlans(NOW)).toContain(`#/plans/${PLAN}`);
    visits.myPlans.data = [];
    expect(renderPlans(NOW)).toContain(`data-create-plan="${CYCLE}"`);
  });

  it("shows the team links only to somebody who manages anyone", () => {
    expect(renderPlans(NOW)).not.toContain("#/team/plans");
    visits.roster.data = [{ rep_profile_id: REP2, display_name: "Grace Hopper", employee_number: "E-2", status: "active" }];
    expect(renderPlans(NOW)).toContain("#/team/plans");
  });

  it("shows a draft to its rep with planned against actual, the add-target form and Submit", () => {
    state.accounts = [...state.accounts, { erp_account_id: "acc-3", name: "Hill Pharmacy", status: "active", country: "GB", synced_from: null }];
    const html = renderPlanDetail(PLAN, NOW);
    expect(html).toContain("100.0%");
    expect(html).toContain("50.0%");
    expect(html).toContain("1 of 3 calls");
    expect(html).toContain('id="add-target"');
    // Only an account not already targeted is offered.
    expect(html).toContain('<option value="acc-3">Hill Pharmacy</option>');
    expect(html).not.toContain('<option value="acc-1">');
    expect(html).toContain('data-plan-move="submit"');
    expect(html).toContain("#/visits/new?account=acc-1");
    expect(html).toContain("efficacy first");
    expect(html).not.toContain('data-plan-move="approve"');
  });

  it("shows a manager a submitted plan with Approve and Send back, and no editing", () => {
    visits.plan.get(PLAN).data = plan({ status: "submitted", rep_profile_id: REP2, submitted_by: REP2 });
    visits.roster.data = [{ rep_profile_id: REP2, display_name: "Grace Hopper", employee_number: "E-2", status: "active" }];
    const html = renderPlanDetail(PLAN, NOW);
    expect(html).toContain("Grace Hopper");
    expect(html).toContain('data-plan-move="approve"');
    expect(html).toContain('data-plan-move="return"');
    expect(html).not.toContain('data-plan-move="withdraw"');
    expect(html).not.toContain('id="add-target"');
    expect(html).not.toContain("#/visits/new?account=");
  });

  it("offers only Revise on an approved plan", () => {
    visits.plan.get(PLAN).data = plan({ status: "approved", approved_at: "2026-06-02T10:00:00.000Z" });
    const html = renderPlanDetail(PLAN, NOW);
    expect(html).toContain('data-plan-move="supersede"');
    expect(html).not.toContain('data-plan-move="submit"');
    expect(html).not.toContain('data-plan-move="withdraw"');
  });
});

describe("the team screens", () => {
  it("say they are for managers to somebody who manages nobody", () => {
    expect(renderTeamPlans(NOW)).toContain("For managers");
    expect(renderTeamAdherence(CYCLE, NOW)).toContain("For managers");
    expect(renderRepVisits(REP2, NOW)).toContain("For managers");
  });

  it("show a manager the approval queue", () => {
    visits.roster.data = [{ rep_profile_id: REP2, display_name: "Grace Hopper", employee_number: "E-2", status: "active" }];
    visits.teamPlans.data = [{ ...plan({ status: "submitted", rep_profile_id: REP2 }), display_name: "Grace Hopper" }];
    const html = renderTeamPlans(NOW);
    expect(html).toContain("Waiting for your approval");
    expect(html).toContain("Grace Hopper");
    expect(html).toContain("Review");
  });

  it("list the rep with no plan first in the territory review, and say how many", () => {
    visits.roster.data = [{ rep_profile_id: REP2, display_name: "Grace Hopper", employee_number: "E-2", status: "active" }];
    visits.teamAdherence.get(CYCLE).data = [
      { rep_profile_id: ME, display_name: "Ada Lovelace", employee_number: "E-1", call_plan_id: PLAN, plan_status: "approved", targets: 2, targets_met: 1, targets_touched: 2, planned_calls: 4, actual_calls: 2, coverage_pct: "100.0", attainment_pct: "50.0" },
      { rep_profile_id: REP2, display_name: "Grace Hopper", employee_number: "E-2", call_plan_id: null, plan_status: null, targets: null, targets_met: null, targets_touched: null, planned_calls: null, actual_calls: null, coverage_pct: null, attainment_pct: null },
    ];
    const html = renderTeamAdherence(CYCLE, NOW);
    expect(html.indexOf("Grace Hopper")).toBeLessThan(html.indexOf("Ada Lovelace"));
    expect(html).toContain("1 rep has no plan");
    expect(html).toContain(`#/team/reps/${REP2}/visits`);
  });

  it("list one rep's visits without linking to a screen only that rep may open", () => {
    visits.roster.data = [{ rep_profile_id: REP2, display_name: "Grace Hopper", employee_number: "E-2", status: "active" }];
    visits.repVisits.get(REP2).data = [visitRow({ rep_profile_id: REP2 })];
    const html = renderRepVisits(REP2, NOW);
    expect(html).toContain("Visits — Grace Hopper");
    expect(html).not.toContain("#/visits/");
  });
});

describe("the Today block", () => {
  it("counts the day and offers one tap from each planned call to recording it", () => {
    visits.open.data = [visitRow(), visitRow({ id: "0190b000-0000-7000-8000-000000000002", erp_account_id: "acc-2" })];
    visits.doneToday.data = [];
    state.outbox = [queuedVisit({ id: "0190b000-0000-7000-8000-000000000002", erpAccountId: "acc-2", plannedFor: TODAY })];
    const html = renderToday(NOW);
    expect(html).toContain("1 of 2 planned calls done");
    expect(html).toContain("1 of today's calls is waiting to sync");
    expect(html).toContain(`#/visits/new?visit=${VISIT}`);
    // The cycle's remaining targets, each one tap from a visit.
    expect(html).toContain("This cycle · C-2026-06");
    expect(html).toContain("#/visits/new?account=acc-1");
  });

  it("says what it does not know rather than showing an empty day", () => {
    visits.open = emptySlot();
    visits.doneToday = emptySlot();
    state.online = false;
    expect(renderToday(NOW)).toContain("has not seen your day yet");
  });
});

describe("products", () => {
  it("lists the catalogue with prices formatted for the locale", () => {
    const html = renderProducts(NOW);
    expect(html).toContain("Amoxil 500");
    expect(html).toContain("£12.50");
    expect(html).toContain("no list price");
  });
});

describe("in Arabic", () => {
  const screens = (): Record<string, string> => {
    visits.list.data = [visitRow()];
    visits.detail.get(VISIT).data = { visit: visitRow(), products: [] };
    visits.ledger.data = [];
    visits.open.data = [visitRow()];
    visits.doneToday.data = [];
    visits.roster.data = [{ rep_profile_id: REP2, display_name: "Grace Hopper", employee_number: "E-2", status: "active" }];
    visits.teamPlans.data = [];
    visits.teamAdherence.get(CYCLE).data = [];
    visits.repVisits.get(REP2).data = [];
    return {
      list: renderVisitList(NOW),
      detail: renderVisitDetail(VISIT, NOW),
      record: renderRecordForm(recordParams(new URLSearchParams("account=acc-1")), NOW),
      plans: renderPlans(NOW),
      plan: renderPlanDetail(PLAN, NOW),
      products: renderProducts(NOW),
      teamPlans: renderTeamPlans(NOW),
      teamAdherence: renderTeamAdherence(CYCLE, NOW),
      repVisits: renderRepVisits(REP2, NOW),
      today: renderToday(NOW),
    };
  };

  it("renders every screen in Arabic, with no placeholder left unfilled", () => {
    setLocale("ar");
    for (const [name, html] of Object.entries(screens())) {
      expect(/[\u0600-\u06FF]/.test(html), name).toBe(true);
      expect(html, name).not.toMatch(/\{[a-zA-Z]+\}/);
    }
  });

  it("uses no English word an Arabic catalog should have replaced", () => {
    setLocale("ar");
    const all = Object.values(screens()).join(" ");
    for (const word of ["Record", "Visits", "Planned", "Submit", "Cancel", "Today", "Products", "Remove"]) {
      expect(all.replace(/<[^>]+>/g, " "), word).not.toMatch(new RegExp(`\\b${word}\\b`));
    }
  });
});
