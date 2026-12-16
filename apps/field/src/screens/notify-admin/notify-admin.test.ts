import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: () => undefined }));

import { installFakeServer, removeFakeServer } from "../../app/fake-server.test-support.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { emailedReps, renderAddressesPage } from "./addresses.js";
import { keptBecause, renderDeliveriesPage, renderPrunePage } from "./deliveries.js";
import { newEndpointBody, parseKinds, patchFromEdit, renderEndpointPage, renderEndpointsPage, renderNewEndpointPage } from "./endpoints.js";
import { kickIfIdle } from "./index.js";
import { changedNumbers, renderLimitsPage } from "./limits.js";
import { loadAddresses, loadEndpointDetail, loadEndpoints, loadLimits, loadPrune, notifyAdmin, resetNotifyAdminForTest } from "./state.js";
import type { Endpoint, PruneCandidate } from "./wire.js";

const EP = "11111111-1111-4111-8111-111111111111";

const endpoint = (over: Partial<Endpoint> = {}): Endpoint => ({
  id: EP,
  channel: "webhook",
  url: "https://hooks.example.com/crm",
  secret_env: "CRM_WEBHOOK_SECRET",
  min_severity: "warning",
  kinds: null,
  enabled: true,
  description: null,
  created_by_name: "Amal Admin",
  created_reason: "Route urgent notices to the on-call desk",
  created_at: "2026-11-01T09:00:00.000Z",
  ...over,
});

const reason = "Somebody asked for it in writing";

beforeEach(() => {
  setLocale("en");
  resetNotifyAdminForTest();
  state.roles = ["administrator"];
  state.online = true;
});

afterEach(() => {
  removeFakeServer();
  state.roles = [];
});

describe("reading what was typed", () => {
  it("parses kinds as a trimmed, de-duplicated list, empty meaning every kind", () => {
    expect(parseKinds(" a , b,a ,, ")).toEqual(["a", "b"]);
    expect(parseKinds("")).toBeNull();
    expect(parseKinds(undefined)).toBeNull();
  });

  it("builds the create body, and refuses without a destination, a secret name or a reason", () => {
    const base = { channel: "webhook", url: "https://x.example", secretEnv: "S", minSeverity: "urgent", kinds: "", description: "", enabled: "1", reason };
    const built = newEndpointBody(base);
    expect(built).toEqual({
      ok: true,
      body: { channel: "webhook", url: "https://x.example", secretEnv: "S", minSeverity: "urgent", kinds: null, enabled: true, reason },
    });
    expect(newEndpointBody({ ...base, url: "" }).ok).toBe(false);
    expect(newEndpointBody({ ...base, secretEnv: "" }).ok).toBe(false);
    expect(newEndpointBody({ ...base, reason: "short" }).ok).toBe(false);
    expect(newEndpointBody({ ...base, enabled: "" })).toMatchObject({ ok: true, body: { enabled: false } });
  });

  it("sends only what moved in an edit", () => {
    const e = endpoint({ kinds: ["a", "b"], description: "desk" });
    expect(patchFromEdit(e, { minSeverity: "warning", kinds: "a, b", description: "desk" })).toBeNull();
    expect(patchFromEdit(e, { minSeverity: "urgent", kinds: "a, b", description: "desk" })).toEqual({ minSeverity: "urgent" });
    expect(patchFromEdit(e, { minSeverity: "warning", kinds: "", description: "" })).toEqual({ kinds: null, description: null });
  });

  it("sends only the limits that changed, and names a field that is not a whole number", () => {
    const fields = [
      { name: "read", key: "retainReadDays", label: "Read", current: 30 },
      { name: "unread", key: "retainUnreadDays", label: "Unread", current: 90 },
    ];
    expect(changedNumbers({ read: "30", unread: "120", reason }, fields)).toEqual({ ok: true, body: { retainUnreadDays: 120 } });
    expect(changedNumbers({ read: "30", unread: "90", reason }, fields)).toMatchObject({ ok: false });
    const bad = changedNumbers({ read: "3.5", unread: "90", reason }, fields);
    expect(bad.ok === false && bad.message).toContain("Read");
    expect(changedNumbers({ read: "31", unread: "90", reason: "no" }, fields)).toMatchObject({ ok: false });
  });
});

describe("the destination screens", () => {
  it("lists destinations with the cap, and links each to its page", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/notification-endpoints", { status: 200, body: { data: [endpoint()] } });
    server.answer("GET", "/v1/admin/notifications/endpoint-cap", { status: 200, body: { used: 1, maxEndpoints: 1 } });
    await loadEndpoints();
    const html = renderEndpointsPage();
    expect(html).toContain("1 of 1 destinations used");
    expect(html).toContain("as many destinations as it may");
    expect(html).toContain(`#/admin/notifications/endpoints/${EP}`);
    expect(html).toContain("hooks.example.com");
  });

  it("says a never-tested destination was never tested, and shows its change history", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/notification-endpoints", { status: 200, body: { data: [endpoint({ enabled: false })] } });
    server.answer("GET", `/v1/admin/notification-endpoints/${EP}/history`, {
      status: 200,
      body: {
        data: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            changed_at: "2026-11-02T09:00:00.000Z",
            changed_by_name: "Amal Admin",
            reason: "The desk closed for the holiday",
            min_severity_from: "warning",
            min_severity_to: "warning",
            kinds_from: null,
            kinds_to: null,
            enabled_from: true,
            enabled_to: false,
            description_from: null,
            description_to: null,
          },
        ],
      },
    });
    server.answer("GET", `/v1/admin/notification-endpoints/${EP}/tests`, { status: 200, body: { data: [] } });
    await loadEndpointDetail(EP);
    const html = renderEndpointPage(EP);
    expect(html).toContain("Never tested.");
    expect(html).toContain("The desk closed for the holiday");
    expect(html).toContain("On → Off");
    expect(html).toContain("Switch on");
    // A switched-off destination cannot be tested.
    expect(html).toMatch(/id="endpoint-test" disabled/);
  });

  it("says plainly when the destination does not exist", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/notification-endpoints", { status: 200, body: { data: [] } });
    await loadEndpoints();
    expect(renderEndpointPage(EP)).toContain("no such destination");
  });

  it("draws the add form with a submit button and the secret-name hint", () => {
    const html = renderNewEndpointPage();
    expect(html).toContain('id="endpoint-new-form"');
    expect(html).toContain('type="submit"');
    expect(html).toContain("never the secret itself");
  });
});

describe("the limits screen", () => {
  it("draws all five limits and an open override window", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/notifications/retention", { status: 200, body: { retain_read_days: 30, retain_unread_days: 90 } });
    server.answer("GET", "/v1/admin/notifications/probe-limits", {
      status: 200,
      body: { cooldownSeconds: 60, budget: { used: 2, maxProbes: 10, windowSeconds: 3600, nextSlotAt: null } },
    });
    server.answer("GET", "/v1/admin/notifications/endpoint-cap", { status: 200, body: { used: 1, maxEndpoints: 5 } });
    server.answer("GET", "/v1/admin/notifications/delivery-retention", { status: 200, body: { retain_delivery_days: 120 } });
    server.answer("GET", "/v1/admin/notifications/prune-guard", {
      status: 200,
      body: {
        prune_max_share_percent: 25,
        prune_guard_floor_rows: 100,
        prune_guard_override_by: "Amal Admin",
        prune_guard_override_granted_at: "2026-11-01T00:00:00.000Z",
        prune_guard_override_until: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
    await loadLimits();
    const html = renderLimitsPage();
    for (const id of ["limit-retention-form", "limit-probe-form", "limit-cap-form", "limit-delivery-form", "limit-guard-form", "override-close-form"]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("2 of 10 tests used");
    expect(html).toContain("opened by Amal Admin");
  });
});

describe("deliveries and the prune preview", () => {
  it("names why an old notice is kept", () => {
    const c = (over: Partial<PruneCandidate>): PruneCandidate => ({
      id: EP,
      kind: "k",
      severity: "info",
      created_at: "2026-01-01T00:00:00.000Z",
      was_read: true,
      subject_open: false,
      subject_unknown: false,
      delivery_unsettled: false,
      ...over,
    });
    expect(keptBecause(c({}))).toBeNull();
    expect(keptBecause(c({ subject_open: true }))).toContain("still open");
    expect(keptBecause(c({ delivery_unsettled: true }))).toContain("not settled");
  });

  it("says when tonight's prune would be refused", async () => {
    const server = installFakeServer();
    const guard = {
      prune_max_share_percent: 25,
      prune_guard_floor_rows: 100,
      prune_guard_override_by: null,
      prune_guard_override_granted_at: null,
      prune_guard_override_until: null,
    };
    server.answer("GET", "/v1/admin/notifications/prune-candidates?limit=100", {
      status: 200,
      body: {
        data: [],
        guard,
        wouldRefuse: true,
        refusalReason: "it would remove 80% of the inbox",
        overrideLive: false,
        floorWaived: false,
        floorWaivedReason: null,
        prunableTotal: 800,
        inboxTotal: 1000,
        sharePercent: 80,
        delivery: { wouldRefuse: false, refusalReason: null, prunableTotal: 0, keptUnsettled: 0, deliveryTotal: 0, sharePercent: 0 },
      },
    });
    await loadPrune();
    expect(renderPrunePage()).toContain("would be refused: it would remove 80% of the inbox");
  });

  it("shows a delivery whose notice has been pruned rather than dropping it", () => {
    notifyAdmin.deliveries = {
      status: "ok",
      at: 0,
      data: {
        data: [
          {
            id: EP,
            notification_id: "33333333-3333-4333-8333-333333333333",
            endpoint_id: EP,
            endpoint_channel: "webhook",
            endpoint_url: "https://hooks.example.com/crm",
            to_address: null,
            notification_kind: "erp_write_failed",
            notification_severity: "urgent",
            recipient_display_name: "Bilal Rep",
            state: "dead",
            attempts: 5,
            last_status: 500,
            last_error: "upstream answered 500",
            delivered_at: null,
            created_at: "2026-11-01T00:00:00.000Z",
            notification_present: false,
            endpoint_present: true,
          },
        ],
      },
    };
    const html = renderDeliveriesPage();
    expect(html).toContain("Failed for good");
    expect(html).toContain("this is its only record");
    // No link to a notice that is gone.
    expect(html).not.toContain("#/admin/notifications/deliveries/33333333");
  });
});

describe("who is emailed", () => {
  const entry = (name: string, address: string | null) => ({
    rep_profile_id: "44444444-4444-4444-8444-44444444444" + String(name.length % 10),
    display_name: name,
    employee_number: "E1",
    status: "active",
    roles: [],
    notify_address: address,
    notify_address_updated_at: address === null ? null : "2026-11-01T00:00:00.000Z",
  });

  it("lists only reps who have an address", () => {
    expect(emailedReps([entry("Ann", "a@example.com"), entry("Bo", null)]).map((e) => e.display_name)).toEqual(["Ann"]);
  });

  it("offers to stop emailing each, with a reason box, after reading the directory", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/reps", { status: 200, body: { data: [entry("Ann", "a@example.com")] } });
    await loadAddresses();
    const html = renderAddressesPage();
    expect(html).toContain("a@example.com");
    expect(html).toContain("data-stop-address=");
    expect(html).toContain("Include suspended and departed reps");
  });

  it("asks for inactive reps only when the toggle says so", async () => {
    const server = installFakeServer();
    notifyAdmin.addressesIncludeInactive = true;
    server.answer("GET", "/v1/admin/reps?includeInactive=true", { status: 200, body: { data: [] } });
    await loadAddresses();
    expect(server.calls.map((c) => c.path)).toEqual(["/v1/admin/reps?includeInactive=true"]);
    expect(renderAddressesPage()).toContain("Active reps only");
  });
});

describe("a deep link that arrives before the roles", () => {
  it("starts the read once the reader is an administrator, and only once", () => {
    const load = vi.fn(async () => undefined);
    state.roles = [];
    kickIfIdle(notifyAdmin.endpoints, load);
    expect(load).not.toHaveBeenCalled();
    state.roles = ["administrator"];
    kickIfIdle(notifyAdmin.endpoints, load);
    expect(load).toHaveBeenCalledTimes(1);
    notifyAdmin.endpoints = { status: "loading", previous: null };
    kickIfIdle(notifyAdmin.endpoints, load);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("in Arabic", () => {
  it("draws the destination list in Arabic", async () => {
    setLocale("ar");
    const server = installFakeServer();
    server.answer("GET", "/v1/admin/notification-endpoints", { status: 200, body: { data: [] } });
    server.answer("GET", "/v1/admin/notifications/endpoint-cap", { status: 200, body: { used: 0, maxEndpoints: 5 } });
    await loadEndpoints();
    expect(renderEndpointsPage()).toMatch(/[\u0600-\u06FF]/);
  });
});
