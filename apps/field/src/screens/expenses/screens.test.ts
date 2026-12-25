import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { expenseSubmitKey, type ExpenseClaim, type OutboxEntry } from "@crm/client";

import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { renderAccountMap } from "./accounts.js";
import { erpSentence, renderClaimDetail } from "./detail.js";
import { renderHcpSpend } from "./hcp-spend.js";
import { renderMinePage } from "./mine.js";
import { expenses, resetExpensesState, type ClaimDetail } from "./state.js";
import { renderTeam } from "./team.js";

/**
 * The expenses screens rendered as strings against a known state — what a rep, a manager, an
 * administrator and a compliance officer would each be shown. No DOM: the renderers are pure
 * functions of the app state and the area's state, which is what makes this possible.
 */

const REP = "0190a000-0000-7000-8000-000000000001";
const MANAGER = "0190a000-0000-7000-8000-000000000002";
const CLAIM = "0190a000-0000-7000-8000-0000000000c1";
const UNSENT = "0190a000-0000-7000-8000-0000000000c2";

function claim(over: Partial<ExpenseClaim> = {}): ExpenseClaim {
  return {
    id: CLAIM,
    rep_profile_id: REP,
    crm_category: "hcp_meal",
    amount: "180.00",
    currency: "AED",
    incurred_on: "2026-12-01",
    description: null,
    state: "draft",
    erp_ledger_account_code: null,
    erp_expense_id: null,
    submitted_at: null,
    approved_at: null,
    approved_by: null,
    rejected_at: null,
    rejected_by: null,
    posted_at: null,
    erp_approved_at: null,
    erp_account_id: null,
    erp_contact_id: null,
    hcp_name: null,
    withdrawn_at: null,
    withdrawn_by: null,
    withdrawal_reason: null,
    corrects_claim_id: null,
    created_at: "2026-12-01T09:00:00Z",
    updated_at: "2026-12-01T09:00:00Z",
    ...over,
  };
}

function signIn(as: string, roles: readonly string[] = []): void {
  state.me = { repProfileId: as, displayName: "Somebody", erpEmployeeId: null, territories: [], accountCount: 0 };
  state.roles = roles;
}

function held(c: ExpenseClaim, rest: Partial<ClaimDetail> = {}): void {
  expenses.detail[c.id] = { status: "ready", value: { claim: c, erp: null, receipts: [], ...rest } };
}

beforeEach(() => {
  resetExpensesState();
  state.outbox = [];
  state.online = true;
  state.accounts = [];
  setLocale("en");
});

afterEach(() => {
  state.me = null;
  state.roles = [];
  state.outbox = [];
  setLocale("en");
});

describe("my claims", () => {
  it("puts an unsent claim first and says it is unsent, with what is still queued", () => {
    signIn(REP);
    const base = { state: "pending", attempts: 0, nextAttemptAt: 0, createdBy: REP } as const;
    state.outbox = [
      { ...base, id: UNSENT, queuedAt: 2, kind: "expense", body: { id: UNSENT, crmCategory: "travel", amount: "55", currency: "AED", incurredOn: "2026-12-02" } },
      { ...base, id: expenseSubmitKey(UNSENT), queuedAt: 3, kind: "expense_submit", claimOf: UNSENT, body: {} },
    ] as OutboxEntry[];
    expenses.mine = { status: "ready", value: [claim()] };
    const html = renderMinePage();
    expect(html.indexOf(UNSENT)).toBeGreaterThan(-1);
    expect(html.indexOf(UNSENT)).toBeLessThan(html.indexOf(CLAIM));
    expect(html).toContain("Waiting to send from this phone");
    expect(html).toContain("Will be submitted once it and its receipt have been sent");
  });

  it("says there are no claims, rather than showing nothing", () => {
    signIn(REP);
    expenses.mine = { status: "ready", value: [] };
    expect(renderMinePage()).toContain("no expense claims yet");
  });

  it("offers the administrator and compliance screens only to those roles", () => {
    signIn(REP);
    expenses.mine = { status: "ready", value: [] };
    expect(renderMinePage()).not.toContain("/expenses/accounts");
    expect(renderMinePage()).not.toContain("/expenses/hcp-spend");
    signIn(REP, ["administrator", "compliance"]);
    expect(renderMinePage()).toContain("/expenses/accounts");
    expect(renderMinePage()).toContain("/expenses/hcp-spend");
  });

  it("escapes a healthcare professional's name", () => {
    signIn(REP);
    expenses.mine = { status: "ready", value: [claim({ hcp_name: "<img src=x>", erp_contact_id: "c1", erp_account_id: "a1" })] };
    const html = renderMinePage();
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("&lt;img src=x&gt;");
  });
});

describe("one claim", () => {
  it("lets the claimant take a receipt and submit a draft, and warns when there is no receipt", () => {
    signIn(REP);
    held(claim());
    const html = renderClaimDetail(CLAIM);
    expect(html).toContain('accept="image/*"');
    expect(html).toContain('capture="environment"');
    expect(html).toContain('id="submit-expense"');
    expect(html).toContain("Add the receipt photo before submitting");
  });

  it("asks for a replacement reason once a receipt is attached", () => {
    signIn(REP);
    held(claim(), {
      receipts: [
        {
          id: "0190a000-0000-7000-8000-0000000000f1",
          content_type: "image/jpeg",
          byte_size: 210_000,
          uploaded_by: REP,
          uploaded_at: "2026-12-01T10:00:00Z",
          supersedes_attachment_id: null,
          superseded_by_attachment_id: null,
          superseded_reason: null,
        },
      ],
    });
    const html = renderClaimDetail(CLAIM);
    expect(html).toContain('name="reason"');
    expect(html).toContain("205 KB");
  });

  it("gives the manager approve and reject on a submitted claim, and the claimant neither", () => {
    held(claim({ state: "submitted", submitted_at: "2026-12-02T00:00:00Z" }));
    signIn(MANAGER);
    expect(renderClaimDetail(CLAIM)).toContain('data-expense-decide="approve"');
    signIn(REP);
    expect(renderClaimDetail(CLAIM)).not.toContain('data-expense-decide="approve"');
  });

  it("says plainly that the ERP refused, why, and that a second person must approve there", () => {
    signIn(MANAGER);
    held(claim({ state: "posted" }), {
      erp: {
        data: [],
        erpApproval: { stage: "refused_in_erp", step: "transition:approve", reason: "Approver is the requester", outboxId: "ob1", secondPersonRequired: true },
      },
    });
    const html = renderClaimDetail(CLAIM);
    expect(html).toContain("Approver is the requester");
    expect(html).toContain("A different person in the ERP");
    expect(html).toContain('data-expense-retry="ob1"');
    expect(html).toContain('id="withdraw-form"');
  });

  it("does not offer withdrawal while the ERP is still deciding", () => {
    signIn(MANAGER);
    held(claim({ state: "posted" }), {
      erp: { data: [], erpApproval: { stage: "waiting_for_erp_approval", step: "create", secondPersonRequired: false } },
    });
    expect(renderClaimDetail(CLAIM)).not.toContain('id="withdraw-form"');
  });

  it("names a withdrawn claim's reason and offers the claimant a correction", () => {
    signIn(REP);
    held(claim({ state: "withdrawn", withdrawal_reason: "Wrong currency" }), {
      erp: { data: [], erpApproval: { stage: "withdrawn", at: "2026-12-05T00:00:00Z", by: MANAGER, reason: "Wrong currency" } },
    });
    const html = renderClaimDetail(CLAIM);
    expect(html).toContain("Wrong currency");
    expect(html).toContain(`corrects=${CLAIM}`);
  });

  it("does not offer a second correction of a claim already corrected", () => {
    signIn(REP);
    held(claim({ state: "rejected", correctedBy: UNSENT }));
    expect(renderClaimDetail(CLAIM)).not.toContain("corrects=");
  });

  it("speaks every ERP sentence in Arabic too", () => {
    setLocale("ar");
    const sentence = erpSentence({ key: "erp_waiting_second", step: "transition:approve" });
    expect(sentence).toMatch(/[\u0600-\u06FF]/);
  });
});

describe("the team's claims", () => {
  it("marks the chosen filter and lists claims by rep", () => {
    signIn(MANAGER);
    expenses.teamFilter = "approved";
    expenses.team = { status: "ready", value: [claim({ state: "approved", rep_display_name: "Layla" })] };
    const html = renderTeam();
    expect(html).toContain('data-team-filter="approved" aria-pressed="true"');
    expect(html).toContain("Layla");
  });

  it("says a list needs the network when offline, and offers a retry when the server failed", () => {
    signIn(MANAGER);
    expenses.team = { status: "failed", offline: true, detail: "" };
    expect(renderTeam()).toContain("You are offline");
    expenses.team = { status: "failed", offline: false, detail: "HTTP 500" };
    expect(renderTeam()).toContain('id="team-retry"');
  });

  it("puts what waits for this person's decision first, saying for whom a delegate decides (docs/ADR-0028)", () => {
    signIn(MANAGER);
    expenses.team = { status: "ready", value: [] };
    expenses.queue = {
      status: "ready",
      value: [
        {
          ...claim({ state: "submitted", rep_display_name: "Layla" }),
          queue_standing: "delegate",
          queue_on_behalf_of: REP,
          queue_on_behalf_of_name: "Maya Manager",
          queue_away: false,
        },
      ],
    };
    const html = renderTeam();
    expect(html.indexOf("Waiting for your decision")).toBeLessThan(html.indexOf("My team's claims"));
    expect(html).toContain("You decide it for Maya Manager, who is away");
    setLocale("ar");
    expect(renderTeam()).toContain("تقرّر فيها نيابةً عن Maya Manager");
    expenses.queue = { status: "ready", value: [] };
    setLocale("en");
    expect(renderTeam()).toContain("Nothing is waiting for your decision.");
  });
});

describe("the account map", () => {
  it("is the administrator's: anybody else is told so", () => {
    signIn(REP);
    expect(renderAccountMap()).not.toContain("mapping-form");
    expect(renderAccountMap()).toContain("administrator");
  });

  it("proposes the starter chart's codes for unmapped categories, accepted through the form", () => {
    signIn(REP, ["administrator"]);
    expenses.accountMap = {
      status: "ready",
      value: {
        data: [{ crm_category: "travel", erp_ledger_account_code: "6210", erp_cost_center_code: null, is_active: true, updated_at: "2026-12-01T00:00:00Z" }],
        unmapped: [{ crm_category: "hcp_meal", draft_claims: 2 }],
        suggestions: [{ crm_category: "hcp_meal", erp_ledger_account_code: "6220", erp_account_name: "Meals and hospitality with healthcare professionals", because: "standard" }],
      },
    };
    let html = renderAccountMap();
    expect(html).toContain('data-map-code="6220"');
    expect(html).toContain("Meals and hospitality with healthcare professionals");
    expect(html).not.toContain('id="mapping-form"');
    expenses.editingMapping = { category: "hcp_meal", code: "6220" };
    html = renderAccountMap();
    expect(html).toContain('id="mapping-form"');
    expect(html).toContain('value="6220"');
  });
});

describe("spend per healthcare professional", () => {
  it("is compliance's: anybody else is told so", () => {
    signIn(MANAGER);
    expect(renderHcpSpend()).not.toContain('id="hcp-period"');
  });

  it("totals per HCP and ends with the spend that names nobody", () => {
    signIn(MANAGER, ["compliance"]);
    expenses.hcpReport = {
      status: "ready",
      value: {
        from: "2026-12-01",
        to: "2026-12-31",
        states: ["approved", "posted", "reimbursed"],
        data: [
          {
            erp_contact_id: "contact_9",
            hcp_name: "Dr. Amal Haddad",
            names: ["Dr. Amal Haddad", "Dr Amal Haddad"],
            currency: "AED",
            total: "540.00",
            reimbursed_total: "180.00",
            claims: 3,
            accounts: [{ erp_account_id: "acct_1", name: "City Clinic" }],
            first_incurred_on: "2026-12-01",
            last_incurred_on: "2026-12-09",
          },
        ],
        unattributed: [{ currency: "AED", claims: 2, total: "90.00" }],
      },
    };
    const html = renderHcpSpend();
    expect(html).toContain("Dr. Amal Haddad");
    expect(html).toContain("City Clinic");
    expect(html).toContain("Dr Amal Haddad");
    expect(html.indexOf("contact_9")).toBeLessThan(html.lastIndexOf("90"));
  });
});
