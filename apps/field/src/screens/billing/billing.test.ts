import type { OutboxEntry } from "@crm/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: () => undefined }));
const drain = vi.fn(async (_opts: { manual: boolean; revive?: boolean }) => undefined);
vi.mock("../../app/sync.js", () => ({ drain: (opts: { manual: boolean; revive?: boolean }) => drain(opts) }));

import { billingHold, noteBillingHold } from "../../app/billing-hold.js";
import { installFakeServer, removeFakeServer } from "../../app/fake-server.test-support.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { renderBillingBanner } from "./banner.js";
import { renderBillingScreen } from "./screen.js";
import { billing, loadStatus, loadSummary, resetBillingForTest, standing } from "./state.js";

function pending(id: string): OutboxEntry {
  return { id, kind: "visit", state: "pending", attempts: 0, nextAttemptAt: 0, createdAt: 0, body: {} } as unknown as OutboxEntry;
}

const SUMMARY = {
  configured: true,
  access: "full",
  reason: "subscribed",
  status: "trialing",
  lapsedAt: null,
  graceEndsAt: null,
  trialEnd: "2027-01-15T09:00:00.000Z",
  currentPeriodEnd: "2027-01-15T09:00:00.000Z",
  plan: { module: "crm_pharma", band: "u10", interval: "month", maxUsers: 10, monthlyUsd: 199, renewsAt: "2027-01-15T09:00:00.000Z" },
  users: 7,
  overBand: false,
  trialStep: { status: "started", outcome: "new_subscription", attempts: 1, lastError: null, nextAttemptAt: "2026-12-16T09:00:00.000Z" },
  portalAvailable: true,
  stripeConfigured: true,
};

describe("the billing banner and screen (0120)", () => {
  beforeEach(() => {
    resetBillingForTest();
    setLocale("en");
    state.phase = "ready";
    state.online = true;
    state.outbox = [];
    state.roles = [];
    drain.mockClear();
  });
  afterEach(() => {
    removeFakeServer();
    state.phase = "booting";
  });

  it("says nothing while the company is in good standing, or billing is off", () => {
    expect(renderBillingBanner()).toBe("");
    billing.status = { configured: false, access: "full", reason: "billing_off" };
    billing.statusAt = 1;
    expect(renderBillingBanner()).toBe("");
    billing.status = { configured: true, access: "full", reason: "subscribed", status: "active" };
    expect(renderBillingBanner()).toBe("");
  });

  it("tells a rep a lapsed company is read-only until a date, and that their records are kept", () => {
    billing.status = { configured: true, access: "read_only", reason: "lapsed_read_only", status: "past_due", graceEndsAt: "2026-12-30T09:00:00.000Z" };
    billing.statusAt = Date.now();
    state.outbox = [pending("a"), pending("b"), pending("c")];
    const en = renderBillingBanner();
    expect(en).toContain("The CRM is read-only");
    expect(en).toContain("2026-12-30");
    expect(en).toContain("3 records you made are kept on this phone");
    expect(en).toContain("Ask an administrator");
    setLocale("ar");
    const ar = renderBillingBanner();
    expect(ar).toContain("للقراءة فقط");
    expect(ar).toContain("محفوظة على هذا الهاتف");
  });

  it("tells a blocked company so, and sends an administrator to Billing", () => {
    billing.status = { configured: true, access: "blocked", reason: "grace_expired", status: "past_due", graceEndsAt: "2026-12-01T09:00:00.000Z" };
    billing.statusAt = Date.now();
    state.roles = ["administrator"];
    const html = renderBillingBanner();
    expect(html).toContain("The CRM is blocked");
    expect(html).toContain("#/admin/billing");
  });

  it("shows a held write at once, before the server has been asked again", () => {
    billing.status = { configured: true, access: "full", reason: "subscribed", status: "active" };
    billing.statusAt = 1_000;
    noteBillingHold("the CRM is read-only", 2_000);
    expect(standing()).toEqual({ access: "read_only", graceEndsAt: null });
    expect(renderBillingBanner()).toContain("nothing can be changed until it is paid");
  });

  it("revives the held queue the moment the subscription is full again", async () => {
    const server = installFakeServer();
    noteBillingHold("held", Date.now() - 1);
    server.answer("GET", "/v1/billing/status", { status: 200, body: { configured: true, access: "full", reason: "subscribed", status: "active", lapsedAt: null, graceEndsAt: null } });
    await loadStatus();
    expect(billingHold.current).toBeNull();
    expect(drain).toHaveBeenCalledWith({ manual: false, revive: true });
  });

  it("does not drain on a status read that changes nothing", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/billing/status", { status: 200, body: { configured: true, access: "full", reason: "subscribed", status: "active", lapsedAt: null, graceEndsAt: null } });
    await loadStatus();
    expect(drain).not.toHaveBeenCalled();
    server.answer("GET", "/v1/billing/status", { status: 200, body: { configured: true, access: "read_only", reason: "lapsed_read_only", status: "past_due", lapsedAt: null, graceEndsAt: "2026-12-30T00:00:00.000Z" } });
    await loadStatus();
    expect(drain).not.toHaveBeenCalled();
    expect(standing()?.access).toBe("read_only");
  });

  it("gives an administrator the plan, the users against the cap, the trial end and the portal", async () => {
    const server = installFakeServer();
    state.roles = ["administrator"];
    server.answer("GET", "/v1/admin/billing", { status: 200, body: SUMMARY });
    await loadSummary();
    const html = renderBillingScreen();
    expect(html).toContain("Pharma CRM · Up to 10 users");
    expect(html).toContain("7 of 10");
    expect(html).toContain("Trial ends 2027-01-15");
    expect(html).toContain('id="billing-portal"');
    setLocale("ar");
    expect(renderBillingScreen()).toContain("الفترة التجريبية");
  });

  it("says billing is off, and keeps the screen from a rep", async () => {
    const server = installFakeServer();
    state.roles = ["administrator"];
    server.answer("GET", "/v1/admin/billing", { status: 200, body: { configured: false } });
    await loadSummary();
    expect(renderBillingScreen()).toContain("Billing is not turned on");
    state.roles = [];
    expect(renderBillingScreen()).toContain("for administrators");
  });
});
