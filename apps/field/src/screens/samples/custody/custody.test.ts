import { afterEach, describe, expect, it } from "vitest";

import { SampleUnitHistory, enqueueIssueConfirmation, type Holding, type LedgerEntry, type SampleIssue } from "@crm/client";

import { setLocale } from "../../../i18n/index.js";
import { matchRoute } from "../../../router.js";
import { handOutMessage, heldSerials, renderHandOverPage } from "./hand-over.js";
import "./index.js";
import { holdingsAfterConfirmation, issueStanding, renderIssuePage, renderIssues, teamIssueStanding } from "./issues.js";
import { parseSerials, signedQuantity } from "./parts.js";
import { ledgerWhat, renderExpiring, renderLedger, renderTransferHistory } from "./ledger.js";
import { renderCountDetail, renderObligationHistory, renderSignatures, renderUnitHistory, renderUnits, variance } from "./records.js";
import { findingLine, renderExposure, renderReconciliation, renderTeamIssue, renderTeamIssues } from "./team.js";
import { remoteBody } from "./remote.js";

const REP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const LOT = "01995b2a-9c40-7c3a-b7e1-2f4d6a8b0c1e";

function issue(over: Partial<SampleIssue> = {}): SampleIssue {
  return {
    id: "01995b2a-9c40-7c3a-b7e1-2f4d6a8b0c99",
    rep_profile_id: REP,
    rep_name: "Rana Haddad",
    erp_item_id: "ITEM-AMOX",
    quantity: "10.000",
    issued_at: "2026-10-08T07:00:00.000Z",
    source_erp_warehouse_id: "WH-DXB",
    erp_reference: "ISS-1001",
    lot_number: "L-2026-77",
    expiry_date: "2027-03-31",
    lot_id: LOT,
    controlled: false,
    material_kind: "drug_sample",
    status: "awaiting_receipt",
    confirmed_at: null,
    discrepancy_kind: null,
    discrepancy_received_quantity: null,
    observed_lot_number: null,
    observed_expiry_date: null,
    discrepancy_note: null,
    disputed_at: null,
    resolution: null,
    resolved_quantity: null,
    resolution_note: null,
    resolved_at: null,
    ...over,
  };
}

const holding: Holding = {
  rep_profile_id: REP,
  lot_id: LOT,
  erp_item_id: "ITEM-AMOX",
  lot_number: "L-2026-77",
  expiry_date: "2027-03-31",
  material_kind: "drug_sample",
  quantity_on_hand: "5.000",
  quantity_in_transit: "0.000",
};

afterEach(() => setLocale("en"));

describe("custody routes", () => {
  it("registers every custody screen as a route", () => {
    for (const path of [
      "/samples/issues/abc",
      "/samples/hand-over/abc",
      "/samples/ledger",
      "/samples/transfers/history",
      "/samples/expiring",
      "/samples/counts/abc",
      "/samples/obligations/abc",
      "/samples/disbursements/abc/signatures",
      "/samples/units",
      "/samples/units/abc",
      "/team/samples",
      "/team/samples/ledger/abc",
      "/team/samples/issues/abc",
    ]) {
      expect(matchRoute(path), path).not.toBeNull();
    }
  });
});

describe("issues", () => {
  it("lists open issues with what the rep can do, and nothing when all are settled", () => {
    const html = renderIssues([issue(), issue({ id: "x", status: "received" })], []);
    expect(html).toContain("Issued to you (1)");
    expect(html).toContain("Check delivery");
    expect(renderIssues([issue({ status: "received" })], [])).toBe("");
  });

  it("says a confirmation is queued instead of offering it again", () => {
    const queued = enqueueIssueConfirmation([], { id: "c1", occurredAt: "2026-10-08T08:00:00.000Z" }, 1, {
      createdBy: REP,
      issueOf: issue().id,
      lotOf: LOT,
      quantity: "10.000",
    });
    expect(issueStanding(issue(), "confirmation")).toBe("Confirmed on this device, waiting to send");
    const html = renderIssuePage(issue(), queued);
    expect(html).not.toContain("issue-confirm-form");
    expect(html).toContain("will be sent with the next sync");
  });

  it("words the same standing for the manager, whose move it is, not the rep's", () => {
    expect(issueStanding(issue({ status: "disputed" }), null)).toContain("You reported");
    expect(teamIssueStanding(issue({ status: "disputed" }))).toBe("The rep reported a problem — yours to resolve");
    expect(teamIssueStanding(issue())).toBe("Waiting for the rep to confirm receipt");
  });

  it("offers both answers for an issue awaiting receipt, and serials for a controlled lot", () => {
    const plain = renderIssuePage(issue(), []);
    expect(plain).toContain('id="issue-confirm-form"');
    expect(plain).toContain('id="issue-discrepancy-form"');
    expect(plain).not.toContain('name="serials"');
    expect(renderIssuePage(issue({ controlled: true }), [])).toContain('name="serials"');
  });

  it("offers nothing to confirm while the lot is not named", () => {
    const html = renderIssuePage(issue({ status: "awaiting_lot", lot_number: null, lot_id: null }), []);
    expect(html).not.toContain("issue-confirm-form");
    expect(html).toContain("Your manager names the lot");
  });

  it("puts confirmed stock in the bag, adding the lot when it is new", () => {
    expect(holdingsAfterConfirmation([holding], issue(), REP)[0]?.quantity_on_hand).toBe("15.000");
    const fresh = holdingsAfterConfirmation([], issue({ controlled: true }), REP);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ lot_id: LOT, quantity_on_hand: "10.000", controlled: true });
    // An issue with no lot yet cannot be stock.
    expect(holdingsAfterConfirmation([], issue({ lot_id: null, lot_number: null }), REP)).toEqual([]);
  });

  it("escapes what the ERP sent", () => {
    expect(renderIssues([issue({ erp_item_id: "<b>x</b>" })], [])).not.toContain("<b>x</b>");
  });

  it("words a finding itself rather than showing the server's English detail", () => {
    const balance = findingLine({
      kind: "balance_differs",
      erp_item_id: "ITEM-AMOX",
      detail: "an English sentence for the log",
      erp_quantity: "0",
      crm_quantity: "20.000",
      pending_quantity: "10.000",
    });
    expect(balance).toContain("Balances differ");
    expect(balance).not.toContain("an English sentence");
    expect(findingLine({ kind: "issue_disputed", erp_item_id: null, detail: "x" })).toBe("Dispute not resolved");
    // A kind this build has never heard of keeps the server's own words rather than nothing.
    expect(findingLine({ kind: "something_new", erp_item_id: null, detail: "said by the server" })).toContain("said by the server");
    // docs/ADR-0023: a count adjustment that never reached the ERP is named in the app's own words.
    const dead = findingLine({ kind: "count_adjustment_not_delivered", erp_item_id: "ITEM-AMOX", detail: "English", transaction_id: "t1" } as never);
    expect(dead).toContain("A count adjustment did not reach the ERP");
    expect(dead).toContain("until it is sent again");
    expect(dead).not.toContain("English");
    const differs = findingLine({ kind: "count_adjustment_differs", erp_item_id: "ITEM-AMOX", detail: "English", erp_quantity: "-4.000", crm_quantity: "-3.000", pending_quantity: "0" });
    expect(differs).toContain("Count adjustments differ");
    expect(differs).not.toContain("English");
  });

  it("renders in Arabic", () => {
    setLocale("ar");
    const html = renderIssues([issue()], []);
    expect(html).toContain("مخزون صُرف لك");
    expect(renderIssuePage(issue(), [])).toContain("تأكيد الاستلام");
  });
});

describe("hand-over", () => {
  it("refuses to open for a lot not held", () => {
    expect(renderHandOverPage(undefined, [], 0)).toContain("You hold none of this lot");
    expect(renderHandOverPage({ ...holding, quantity_on_hand: "0.000" }, [], 0)).not.toContain("hand-over-form");
  });

  it("asks for a quantity, or for units when the lot is controlled", () => {
    expect(renderHandOverPage(holding, [], 0)).toContain('name="quantity"');
    const unit = {
      id: "u1",
      lot_id: LOT,
      lot_number: "L-2026-77",
      serial: "SN-001",
      status: "held",
      holder_rep_profile_id: REP,
      holder_name: "Rana",
      updated_at: "2026-10-08T07:00:00.000Z",
    };
    const html = renderHandOverPage({ ...holding, controlled: true }, [unit, { ...unit, id: "u2", serial: "SN-002", status: "disbursed" }], 0);
    expect(html).toContain('value="SN-001"');
    expect(html).not.toContain('value="SN-002"');
    expect(heldSerials([unit], LOT)).toEqual(["SN-001"]);
  });

  it("says when the stock rests on a confirmation still queued", () => {
    expect(renderHandOverPage(holding, [], 1)).toContain("confirmation still waiting to send");
  });

  it("names every refusal of the offline rule", () => {
    expect(handOutMessage("more_than_held", holding)).toContain("You hold 5.000 of L-2026-77");
    expect(handOutMessage("not_held", holding)).toContain("Confirm receipt");
    for (const r of ["bad_quantity", "serials_mismatch", "serial_not_held"] as const) {
      expect(handOutMessage(r, holding).length).toBeGreaterThan(10);
    }
  });
});

describe("ledger and records", () => {
  const entry = (over: Partial<LedgerEntry>): LedgerEntry => ({
    id: "01995b2a-9c40-7c3a-b7e1-2f4d6a8b0c01",
    lot_id: LOT,
    rep_profile_id: REP,
    kind: "disbursement",
    quantity: "2.000",
    erp_account_id: "ACC-1",
    recipient_name: "Dr Ada",
    signature_sha256: "b".repeat(64),
    erp_warehouse_id: null,
    counterparty_rep_profile_id: null,
    transfer_of: null,
    reason: null,
    issue_id: null,
    declared_by: null,
    occurred_at: "2026-10-08T09:00:00.000Z",
    recorded_at: "2026-10-08T09:00:01.000Z",
    ...over,
  });

  it("shows the direction of each movement from this rep's side", () => {
    expect(signedQuantity("disbursement", true, "2")).toBe("\u2066−2\u2069");
    expect(signedQuantity("transfer_out", true, "2")).toBe("\u2066−2\u2069");
    expect(signedQuantity("receipt", true, "2")).toBe("\u2066+2\u2069");
    // A colleague's transfer coming in, and their acceptance of one sent: neither moves this bag.
    expect(signedQuantity("transfer_out", false, "2")).toBe("2");
    expect(signedQuantity("transfer_in", false, "2")).toBe("2");
    const html = renderLedger([entry({}), entry({ id: "r", kind: "receipt", issue_id: "i" })], REP);
    expect(html).toContain("−2.000");
    expect(html).toContain("+2.000");
    expect(html).toContain("Signatures");
  });

  it("names the lot and the people from the server's row, not this device's lists", () => {
    const theirs = entry({
      kind: "transfer_in",
      rep_profile_id: OTHER,
      counterparty_rep_profile_id: REP,
      lot_number: "LOT-GONE-7",
      rep_name: "Omar Saleh",
      counterparty_name: "Rana Haddad",
    });
    expect(ledgerWhat(theirs, REP)).toBe("Accepted by Omar Saleh");
    expect(renderLedger([theirs], REP)).toContain("LOT-GONE-7");
  });

  it("words a colleague's acceptance of a transfer from the sender's side, unsigned", () => {
    const theirs = entry({ id: "a", kind: "transfer_in", rep_profile_id: OTHER, counterparty_rep_profile_id: REP });
    expect(ledgerWhat(theirs, REP)).toMatch(/^Accepted by /);
    expect(renderLedger([theirs], REP)).not.toMatch(/[+−]2\.000/);
  });

  it("tells a confirmed receipt from a declared one", () => {
    expect(ledgerWhat(entry({ kind: "receipt", issue_id: "i" }), REP)).toBe("Received (ERP issue confirmed)");
    expect(ledgerWhat(entry({ kind: "receipt", issue_id: null, declared_by: OTHER }), REP)).toBe(
      "Received (declared by an administrator)",
    );
  });

  it("filters the transfer history out of the ledger", () => {
    const html = renderTransferHistory([entry({}), entry({ id: "t", kind: "transfer_out", counterparty_rep_profile_id: OTHER })], REP);
    expect(html).toContain("1 transfer movement");
  });

  it("lists expiring stock, with a hand-over for live stock and the history for expired", () => {
    const row = { rep_profile_id: REP, lot_id: LOT, erp_item_id: "ITEM-AMOX", lot_number: "L-2026-77", expiry_date: "2026-11-01", days_remaining: 20, quantity_on_hand: "5.000" };
    expect(renderExpiring([row], 90)).toContain("/samples/hand-over/");
    expect(renderExpiring([{ ...row, days_remaining: 0 }], 90)).toContain("/samples/obligations/");
    expect(renderExpiring([], 90)).toContain("90 days");
  });

  it("shows a count's lines with signed differences, and its units", () => {
    expect(variance("-1.000")).toBe("−1.000");
    expect(variance("2.000")).toBe("+2.000");
    const html = renderCountDetail({
      id: "c",
      rep_profile_id: REP,
      counted_by: REP,
      status: "committed",
      counted_at: "2026-10-08T09:00:00.000Z",
      committed_at: "2026-10-08T09:10:00.000Z",
      note: null,
      lines: [
        { lot_id: LOT, lot_number: "L-2026-77", counted_quantity: "4.000", expected_quantity: "5.000", variance: "-1.000", device_expected_quantity: "5.000", device_variance: "-1.000" },
      ],
      units: [{ lot_id: LOT, serial: "SN-001" }],
    });
    expect(html).toContain("difference −1.000");
    expect(html).toContain("SN-001");
  });

  it("shows how an obligation was discharged", () => {
    const html = renderObligationHistory([
      {
        id: "o",
        sequence_number: 1,
        continues_obligation_id: null,
        quantity_at_discovery: "3.000",
        expired_on: "2026-09-01",
        discovered_on: "2026-09-02",
        due_by: "2026-09-30",
        status: "resolved",
        resolved_on: "2026-09-20",
        resolution: "written_off",
        resolving_transaction_id: null,
        resolving_transaction_kind: "destruction",
      },
    ]);
    expect(html).toContain("discharged");
    expect(html).toContain("Destroyed");
  });

  it("lists signatures, current and replaced", () => {
    const sig = {
      id: "s",
      content_type: "image/png",
      byte_size: 1234,
      content_sha256: "a".repeat(64),
      status: "stored",
      uploaded_by: REP,
      uploaded_at: "2026-10-08T09:00:00.000Z",
      supersedes_attachment_id: null,
      superseded_by_attachment_id: null,
      superseded_reason: null,
    };
    const html = renderSignatures([sig, { ...sig, id: "t", superseded_by_attachment_id: "s", superseded_reason: "redrawn" }]);
    expect(html).toContain("Current signature");
    expect(html).toContain("Replaced signature");
    expect(renderSignatures([])).toContain("No signature");
  });

  it("lists units and a unit's history", () => {
    const html = renderUnits([
      { id: "u1", lot_id: LOT, lot_number: "L-1", serial: "SN-1", status: "held", holder_rep_profile_id: REP, holder_name: "R", updated_at: "x" },
    ]);
    expect(html).toContain("SN-1");
    expect(html).toContain("Held");
    // The server's own shape: the unit as it stands, with its steps beneath it. Parsed
    // through the client's schema, because the screen once expected `{ data: [...] }` and the
    // route answered this — a mismatch only a live run found.
    const unit = SampleUnitHistory.parse({
      id: "01995b2a-9c40-7c3a-b7e1-2f4d6a8b0c11",
      lot_id: LOT,
      lot_number: "L-1",
      serial: "SN-1",
      status: "destroyed",
      holder_rep_profile_id: REP,
      holder_name: "Rana",
      updated_at: "2026-10-08T09:00:00.000Z",
      history: [
        {
          transaction_id: "01995b2a-9c40-7c3a-b7e1-2f4d6a8b0c12",
          kind: "destruction",
          from_status: "held",
          to_status: "destroyed",
          accountable_rep_profile_id: REP,
          accountable_name: "Rana",
          witness_rep_profile_id: OTHER,
          witness_name: "Omar",
          erp_account_id: null,
          recipient_name: null,
          occurred_at: "2026-10-08T09:00:00.000Z",
        },
      ],
    });
    const moves = renderUnitHistory(unit);
    expect(moves).toContain("SN-1");
    expect(moves).toContain("Destroyed");
    expect(moves).toContain("witnessed by Omar");
  });

  it("parses serials as typed, keeping duplicates for the server to refuse", () => {
    expect(parseSerials("SN-1\nSN-2, SN-2  ")).toEqual(["SN-1", "SN-2", "SN-2"]);
  });

  it("renders the four states of a remote read", () => {
    expect(remoteBody({ status: "loading", data: null, error: null }, () => "x", "r")).toContain("booting");
    expect(remoteBody({ status: "error", data: null, error: "nope" }, () => "x", "r")).toContain("nope");
    expect(remoteBody({ status: "ready", data: 1, error: null }, () => "ready", "r")).toBe("ready");
  });
});

describe("team", () => {
  it("shows whose bag has gone longest without a count", () => {
    const html = renderExposure(
      [
        {
          rep_profile_id: REP,
          display_name: "Rana Haddad",
          lots_held: 3,
          units_on_hand: "40.000",
          units_in_transit: "0.000",
          earliest_expiry: "2026-11-01",
          expired_lots: 1,
          last_counted_at: null,
        },
      ],
      Date.now(),
    );
    expect(html).toContain("never counted");
    expect(html).toContain("1 expired lot");
  });

  it("offers a decision only for an issue that needs one", () => {
    const html = renderTeamIssues([issue({ status: "disputed", discrepancy_kind: "short" }), issue({ id: "y", status: "awaiting_lot" })]);
    expect(html).toContain("Resolve");
    expect(html).toContain("Name the lot");
    expect(renderTeamIssue(issue({ status: "disputed", discrepancy_kind: "short", discrepancy_received_quantity: "8.000" }))).toContain(
      'id="team-resolve-form"',
    );
    expect(renderTeamIssue(issue({ status: "awaiting_lot", lot_id: null, lot_number: null }))).toContain('id="team-lot-form"');
  });

  it("names each reconciliation finding", () => {
    const html = renderReconciliation([
      {
        id: "r",
        rep_profile_id: REP,
        display_name: "Rana Haddad",
        erp_location_id: "W-REP",
        run_at: "2026-10-08T03:00:00.000Z",
        difference_count: 1,
        findings: [{ kind: "erp_refused_stock_insufficient", erp_item_id: "ITEM-AMOX", detail: "return of 5 refused" }],
      },
    ]);
    expect(html).toContain("ERP refused: not enough stock");
    expect(html).toContain("1 difference");
  });

  it("renders in Arabic", () => {
    setLocale("ar");
    expect(renderTeamIssues([issue({ status: "disputed" })])).toContain("تسوية");
    expect(
      findingLine({ kind: "balance_differs", erp_item_id: null, detail: "English", erp_quantity: "0", crm_quantity: "4", pending_quantity: "0" }),
    ).toContain("نظام تخطيط الموارد");
  });
});
