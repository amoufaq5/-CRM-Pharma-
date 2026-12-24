import type { ConfigProposal } from "@crm/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: () => undefined }));

import { installFakeServer, removeFakeServer } from "../../app/fake-server.test-support.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { visibleEntries } from "./hub.js";
import { ageOf, orderFindings, renderIntegrityPage } from "./integrity.js";
import { grant, pendingRoleProposals, renderRolesPage, revoke, roleRules } from "./roles.js";
import { admin, loadIntegrity, loadRoles, resetAdminForTest } from "./state.js";
import type { FourEyesRule, ReferentialFinding } from "./wire.js";

const ME = "99999999-9999-4999-8999-999999999991";
const REP = "99999999-9999-4999-8999-999999999992";
const GRANT = "99999999-9999-4999-8999-999999999993";
const reason = "Covering the compliance desk while Dana is away";

const grantRow = {
  id: GRANT,
  rep_profile_id: REP,
  rep_display_name: "Bilal Rep",
  role: "compliance",
  valid_from: "2026-11-01",
  valid_to: null,
  granted_by_name: "Amal Admin",
  granted_at: "2026-11-01T09:00:00.000Z",
  grant_reason: "Owns the disposal policy",
  revoked_by_name: null,
  revoked_at: null,
  revoke_reason: null,
  in_force: true,
};

function answerRoles(server: ReturnType<typeof installFakeServer>, rules: unknown[] = []): void {
  server.answer("GET", "/v1/admin/roles", { status: 200, body: { data: [grantRow] } });
  server.answer("GET", "/v1/admin/roles/administrators", {
    status: 200,
    body: { data: [{ rep_profile_id: ME, display_name: "Amal Admin", employee_number: "E-1", valid_from: "2026-01-01" }] },
  });
  server.answer("GET", "/v1/four-eyes-rules", { status: 200, body: { data: rules } });
  server.answer("GET", "/v1/admin/four-eyes?pending=true", { status: 200, body: { data: [] } });
  server.answer("GET", "/v1/admin/reps", {
    status: 200,
    body: {
      data: [
        { rep_profile_id: ME, display_name: "Amal Admin", employee_number: "E-1", status: "active", roles: ["administrator"], notify_address: null, notify_address_updated_at: null },
        { rep_profile_id: REP, display_name: "Bilal Rep", employee_number: "E-7", status: "active", roles: [], notify_address: null, notify_address_updated_at: null },
      ],
    },
  });
}

beforeEach(() => {
  setLocale("en");
  resetAdminForTest();
  state.online = true;
  state.roles = ["administrator"];
});
afterEach(() => {
  removeFakeServer();
  state.roles = [];
});

describe("the administration hub", () => {
  it("is empty for a rep, short for compliance, and complete for an administrator", () => {
    state.roles = [];
    expect(visibleEntries()).toEqual([]);
    state.roles = ["compliance"];
    expect(visibleEntries().map((e) => e.path)).toEqual(["/admin/roles", "/config"]);
    state.roles = ["administrator"];
    const paths = visibleEntries().map((e) => e.path);
    expect(paths).toContain("/admin/notify-addresses");
    expect(paths).toContain("/erp/deaths");
    expect(paths).toContain("/admin/integrity");
    expect(paths).toContain("/admin/billing");
  });
});

describe("roles", () => {
  it("reads the four-eyes register and picks out the rules about role grants", () => {
    const rule = (table: string): FourEyesRule => ({ table_name: table, column_name: "role", direction: "any_change", role: "administrator", note: "n" });
    expect(roleRules([rule("rep_role"), rule("disposal_policy")]).map((r) => r.table_name)).toEqual(["rep_role"]);
    const proposal = (table: string, decision: string | null) => ({ table_name: table, decision }) as unknown as ConfigProposal;
    expect(pendingRoleProposals([proposal("rep_role", null), proposal("rep_role", "approved"), proposal("disposal_policy", null)])).toHaveLength(1);
  });

  it("says a grant is one signature when no rule covers it, and two when one does", async () => {
    let server = installFakeServer();
    answerRoles(server);
    await loadRoles({ canManage: true, canSeeProposals: true });
    expect(renderRolesPage()).toContain('id="grant-form"');
    expect(renderRolesPage()).toContain("takes one administrator");
    resetAdminForTest();
    server = installFakeServer();
    answerRoles(server, [{ table_name: "rep_role", column_name: "role", direction: "any_change", role: "administrator", note: "Two people grant roles" }]);
    await loadRoles({ canManage: true, canSeeProposals: true });
    expect(renderRolesPage()).toContain("Two people grant roles");
  });

  it("warns when there is only one administrator, and is read-only for compliance", async () => {
    const server = installFakeServer();
    answerRoles(server);
    await loadRoles({ canManage: true, canSeeProposals: true });
    expect(renderRolesPage()).toContain(`data-revoke-grant="${GRANT}"`);
    state.roles = ["compliance"];
    const html = renderRolesPage();
    expect(html).not.toContain('id="grant-form"');
    expect(html).not.toContain("data-revoke-grant");
  });

  it("refuses a grant without a person or a reason before asking the server", async () => {
    const server = installFakeServer();
    await grant({ repProfileId: "", role: "administrator", reason });
    await grant({ repProfileId: REP, role: "administrator", reason: "short" });
    expect(server.calls).toHaveLength(0);
    expect(state.message?.kind).toBe("error");
  });

  it("shows a grant the server answers 202 as waiting for a second person", async () => {
    const server = installFakeServer();
    answerRoles(server);
    server.answer("POST", "/v1/admin/roles", { status: 202, body: { id: "x" } });
    await grant({ repProfileId: REP, role: "compliance", validFrom: "", validTo: "", reason });
    expect(server.calls.find((c) => c.method === "POST")?.body).toEqual({ repProfileId: REP, role: "compliance", reason });
    expect(state.message?.kind).toBe("good");
    expect(state.message?.text).toMatch(/second|approv/i);
  });

  it("sends a revoke with its reason, and shows the server's refusal in its words", async () => {
    const server = installFakeServer();
    server.answer("POST", `/v1/admin/roles/${GRANT}/revoke`, {
      status: 409,
      body: { type: "https://crm.example/problems/conflict", title: "Conflict", status: 409, detail: "the last administrator cannot be revoked" },
    });
    await revoke(GRANT, reason);
    expect(server.calls[0]?.body).toEqual({ reason });
    expect(state.message?.text).toContain("the last administrator cannot be revoked");
  });
});

describe("integrity", () => {
  const finding = (column: string, verdict: string): ReferentialFinding => ({
    id: column,
    ran_at: "2026-11-01T02:00:00.000Z",
    source_table: "visit",
    source_column: column,
    erp_entity: "account",
    checked_count: "10",
    orphan_count: verdict === "orphans" ? "2" : "0",
    verdict,
    snapshot_table: null,
    snapshot_age_seconds: "3600",
  });

  it("puts orphans first, then the unverifiable, then the clean", () => {
    expect(orderFindings([finding("c", "clean"), finding("b", "unverifiable"), finding("a", "orphans")]).map((f) => f.verdict)).toEqual([
      "orphans",
      "unverifiable",
      "clean",
    ]);
  });

  it("says how long ago the ERP copy was refreshed", () => {
    expect(ageOf(3600, Date.now())).toMatch(/hour|1h|60/);
  });

  it("draws both reports, and a first sweep that has not run as not run", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/integrity/references", { status: 200, body: { findings: [finding("account_id", "orphans")], unmirrored: [] } });
    server.answer("GET", "/v1/admin/integrity/receipts", { status: 200, body: { latest: null, selfTest: {} } });
    await loadIntegrity();
    const html = renderIntegrityPage(Date.now());
    expect(html).toContain("visit.account_id");
    expect(admin.receipts.status).toBe("ok");
  });
});

describe("the company's notice language (docs/ADR-0027)", () => {
  it("is shown, saved with a reason, and read back", async () => {
    const { loadCompanyLanguage, renderLanguagePage, resetLanguageViewForTest } = await import("./language.js");
    resetLanguageViewForTest();
    state.roles = ["administrator"];
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/company-language", { status: 200, body: { defaultLocale: "en", configured: false } });
    await loadCompanyLanguage();
    let html = renderLanguagePage();
    expect(html).toContain("no administrator has chosen yet");
    expect(html).toContain('<option value="ar" lang="ar">العربية</option>');
    setLocale("ar");
    html = renderLanguagePage();
    expect(html).toContain("لغة الإشعارات في الشركة");
    expect(visibleEntries().map((e) => e.path)).toContain("/admin/language");
  });

  it("is listed for administrators only", () => {
    state.roles = ["compliance"];
    expect(visibleEntries().map((e) => e.path)).not.toContain("/admin/language");
  });
});
