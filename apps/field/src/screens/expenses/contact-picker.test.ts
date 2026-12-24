import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: vi.fn() }));

import type { ExpenseClaim } from "@crm/client";

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import type { ApiTransport } from "../../transport.js";
import { rememberDoctors, resetDoctorDirectoryForTest } from "../doctors/directory.js";
import type { Doctor, Freshness } from "../doctors/model.js";
import { renderClaimDetail } from "./detail.js";
import { renderClaimForm, resetContactPicker, wireClaimForm } from "./form.js";
import { expenses, resetExpensesState } from "./state.js";

/**
 * Who a claim's healthcare professional is (docs/ADR-0022): picked from the contacts the ERP
 * mirror holds with the doctor list's own search, or typed by hand with no signal; and on the
 * claim, the contact's current name beside the name the claimant typed.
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
      return Promise.resolve(key === undefined ? { kind: "network" } : replies[key]);
    },
  } as unknown as ApiTransport;
  return calls;
}

const FRESH: Freshness = { level: "fresh", lastSuccessAt: new Date(Date.now() - 60_000).toISOString(), ageSeconds: 60, lastError: null };
const HANA: Doctor = {
  contactId: "ct_hana",
  accountId: "acct_helio",
  accountName: "Heliopolis Clinic",
  givenName: "Hana",
  familyName: "Saleh",
  nameWithheld: false,
  title: "Consultant",
  isPrimary: true,
  syncedFrom: "2026-12-20T09:00:00Z",
};

/** Just enough of a form for the wiring to read and write: a value per control, listeners kept. */
interface FakeControl {
  value: string;
  options?: { value: string }[];
  listeners: Record<string, (event: unknown) => void>;
}
function fakeRoot(controls: Record<string, FakeControl>): HTMLElement {
  const make = (c: FakeControl) => ({
    get value() {
      return c.value;
    },
    set value(v: string) {
      c.value = v;
    },
    options: c.options ?? [],
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      c.listeners[type] = fn;
    },
  });
  return { querySelector: (sel: string) => (controls[sel] === undefined ? null : make(controls[sel]!)) } as unknown as HTMLElement;
}
const control = (value = "", options?: { value: string }[]): FakeControl => ({ value, listeners: {}, ...(options ? { options } : {}) });
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  setLocale("en");
  resetDoctorDirectoryForTest();
  resetExpensesState();
  resetContactPicker();
  state.online = true;
  state.accounts = [{ erp_account_id: "acct_helio", name: "Heliopolis Clinic", status: null, country: null, synced_from: null }];
});
afterEach(() => {
  runtime.transport = null;
  state.accounts = [];
});

describe("the claim form's contact picker", () => {
  it("searches the mirror the way the doctor list does, offers what it finds, and fills the name and account", async () => {
    const calls = transport({
      "/v1/doctors?q=hana": { kind: "ok", status: 200, body: { data: [HANA], nextOffset: null, territories: [], freshness: FRESH } },
    });
    const before = renderClaimForm(new URLSearchParams());
    expect(before).toContain('id="expense-hcp-search"');
    expect(before).toContain('name="erpContactId"');
    // The typed id stays, behind a fold, for a rep with no signal.
    expect(before).toContain('name="erpContactIdTyped"');

    const search = control("hana");
    const find = control();
    const pick = control();
    const name = control("");
    const account = control("", [{ value: "" }, { value: "acct_helio" }]);
    wireClaimForm(
      fakeRoot({
        "#expense-form": control(),
        "#expense-hcp-search": search,
        "#expense-hcp-find": find,
        "#expense-hcp-pick": pick,
        "input[name=hcpName]": name,
        "select[name=erpAccountId]": account,
      }),
    );
    find.listeners["click"]?.({});
    await settle();
    expect(calls).toEqual(["GET /v1/doctors?q=hana&limit=25"]);
    const after = renderClaimForm(new URLSearchParams());
    expect(after).toContain('<option value="ct_hana">Hana Saleh · Heliopolis Clinic</option>');
    expect(after).toContain('value="hana"');

    pick.listeners["change"]?.({ target: { value: "ct_hana" } });
    expect(name.value).toBe("Hana Saleh");
    expect(account.value).toBe("acct_helio");
    // A later search that does not find her keeps her on offer, so the choice is not lost.
    transport({ "/v1/doctors?q=omar": { kind: "ok", status: 200, body: { data: [], nextOffset: null, territories: [], freshness: FRESH } } });
    search.value = "omar";
    find.listeners["click"]?.({});
    await settle();
    const later = renderClaimForm(new URLSearchParams());
    expect(later).toContain('value="ct_hana"');
    expect(later).toContain("No contact you can see matches “omar”.");
  });

  it("says a search needs a connection and that the id can be typed instead", async () => {
    transport({});
    const find = control();
    wireClaimForm(fakeRoot({ "#expense-hcp-search": control("hana"), "#expense-hcp-find": find }));
    find.listeners["click"]?.({});
    await settle();
    const html = renderClaimForm(new URLSearchParams());
    expect(html).toContain("Searching needs a connection");
    setLocale("ar");
    expect(renderClaimForm(new URLSearchParams())).toContain("يتطلب البحث اتصالًا");
  });
});

describe("the claim's healthcare professional", () => {
  const claim = (over: Partial<ExpenseClaim>): ExpenseClaim =>
    ({
      id: "0190a000-0000-7000-8000-0000000000c1",
      rep_profile_id: "0190a000-0000-7000-8000-000000000001",
      crm_category: "hcp_meal",
      amount: "180.00",
      currency: "AED",
      incurred_on: "2026-12-01",
      description: null,
      state: "submitted",
      erp_ledger_account_code: null,
      erp_expense_id: null,
      submitted_at: null,
      approved_at: null,
      approved_by: null,
      rejected_at: null,
      rejected_by: null,
      posted_at: null,
      erp_approved_at: null,
      erp_account_id: "acct_helio",
      erp_contact_id: "ct_hana",
      hcp_name: "Dr Hanaa",
      withdrawn_at: null,
      withdrawn_by: null,
      withdrawal_reason: null,
      corrects_claim_id: null,
      created_at: "2026-12-01T09:00:00Z",
      updated_at: "2026-12-01T09:00:00Z",
      ...over,
    }) as ExpenseClaim;

  it("shows the contact's current name beside the name typed, and says when they differ", () => {
    const c = claim({});
    expenses.detail[c.id] = { status: "ready", value: { claim: c, erp: null, receipts: [] } };
    // Not fetched yet (or no signal): said, not left blank.
    expect(renderClaimDetail(c.id)).toContain("names come from the server and are not kept on this phone");
    rememberDoctors([HANA], FRESH);
    const html = renderClaimDetail(c.id);
    expect(html).toContain("Dr Hanaa");
    expect(html).toContain("Hana Saleh");
    expect(html).toContain("differs from the name typed on the claim");
    const same = claim({ hcp_name: "hana saleh" });
    expenses.detail[same.id] = { status: "ready", value: { claim: same, erp: null, receipts: [] } };
    expect(renderClaimDetail(same.id)).toContain("as typed on the claim");
  });
});
