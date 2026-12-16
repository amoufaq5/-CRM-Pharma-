import type { Holding, OutboxEntry } from "@crm/client";
import { afterEach, describe, expect, it } from "vitest";

import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { DEFAULT_OFFLINE_POLICY, type OfflinePolicy } from "../../offline/policy.js";
import { matchRoute, menuRoutes } from "../../router.js";
import { decideHandOut, renderFreshnessBanner } from "./freshness.js";
import "./index.js";
import { renderOpenedPush } from "./push-open.js";
import { PolicyForm, pushSentence, renderDeviceScreen } from "./screen.js";
import { device } from "./state.js";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 10, 12);
const LOT = "11111111-1111-4111-8111-111111111111";

const holding = (qty: string): Holding =>
  ({ lot_id: LOT, lot_number: "L-1", quantity_on_hand: qty, quantity_in_transit: "0.000" }) as unknown as Holding;
const queued = (qty: string): OutboxEntry =>
  ({ id: `d-${qty}`, kind: "disbursement", state: "pending", body: { id: "d", lotId: LOT, quantity: qty } }) as unknown as OutboxEntry;

afterEach(() => {
  setLocale("en");
  state.roles = [];
  state.cachedAt = null;
  device.devices = null;
  device.opened = null;
});

describe("the last-synced banner", () => {
  it("is always shown, quiet while fresh, and links to the device screen", () => {
    const html = renderFreshnessBanner(NOW - 2 * H, NOW, DEFAULT_OFFLINE_POLICY);
    expect(html).toContain('data-freshness="fresh"');
    expect(html).toContain('class="sync-age note"');
    expect(html).toContain("#/device");
    expect(html).toContain("Last synced");
  });

  it("warns after the warning figure and says hand-outs stop after the block", () => {
    expect(renderFreshnessBanner(NOW - 30 * H, NOW, DEFAULT_OFFLINE_POLICY)).toContain('class="sync-age warn"');
    const blocked = renderFreshnessBanner(NOW - 8 * 24 * H, NOW, DEFAULT_OFFLINE_POLICY);
    expect(blocked).toContain('class="sync-age error"');
    expect(blocked).toContain("hand-outs are paused");
  });

  it("says so when the device has never synced", () => {
    expect(renderFreshnessBanner(null, NOW, DEFAULT_OFFLINE_POLICY)).toContain('data-freshness="never"');
  });

  it("is written in Arabic too", () => {
    setLocale("ar");
    expect(renderFreshnessBanner(NOW - 30 * H, NOW, DEFAULT_OFFLINE_POLICY)).toMatch(/آخر مزامنة/);
  });
});

describe("decideHandOut", () => {
  const base = { now: NOW, policy: DEFAULT_OFFLINE_POLICY, confirmed: [holding("10.000")], onScreen: [holding("10.000")], outbox: [], lotId: LOT };

  it("allows a hand-out within confirmed stock on fresh data", () => {
    expect(decideHandOut({ ...base, cachedAt: NOW - H, quantity: "3" })).toEqual({ ok: true });
  });

  it("refuses everything past the block figure, and with no sync at all", () => {
    const stale = decideHandOut({ ...base, cachedAt: NOW - 200 * H, quantity: "1" });
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.message).toMatch(/paused/);
    expect(decideHandOut({ ...base, cachedAt: null, quantity: "1" }).ok).toBe(false);
  });

  it("honours a tenant's own block figure", () => {
    const tight: OfflinePolicy = { referenceWarnHours: 1, referenceBlockHours: 4, configured: true, updatedAt: null };
    expect(decideHandOut({ ...base, policy: tight, cachedAt: NOW - 5 * H, quantity: "1" }).ok).toBe(false);
  });

  it("never allows more than confirmed stock less what is queued, and names the figure", () => {
    const r = decideHandOut({ ...base, cachedAt: NOW - H, outbox: [queued("8")], quantity: "3" });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain("2.000");
  });

  it("refuses a lot that is not confirmed on this phone", () => {
    const r = decideHandOut({ ...base, cachedAt: NOW - H, confirmed: [], quantity: "1" });
    expect(!r.ok && r.message).toMatch(/not in your confirmed stock/);
  });
});

describe("the device screen", () => {
  it("is listed on the More screen and reachable at #/device", () => {
    expect(matchRoute("/device")?.route.area).toBe("device");
    expect(menuRoutes().some((r) => r.path === "/device")).toBe(true);
  });

  it("shows the policy's figures and that they are the defaults", () => {
    state.cachedAt = NOW - H;
    const html = renderDeviceScreen(NOW);
    expect(html).toContain("24 hours");
    expect(html).toContain("168 hours");
    expect(html).toContain("default figures");
    expect(html).toContain('id="device-sign-out"');
  });

  it("offers the policy form only to compliance", () => {
    expect(renderDeviceScreen(NOW)).not.toContain("offline-policy-form");
    state.roles = ["compliance"];
    expect(renderDeviceScreen(NOW)).toContain("offline-policy-form");
  });

  it("marks this phone in the list of registered phones and escapes nothing it should not", () => {
    device.installation = "this-phone-123";
    device.devices = [
      { id: "1", installationId: "this-phone-123", platform: "android", locale: "en", appVersion: null, tokenSuffix: "abc123", registeredAt: "2026-12-01T00:00:00Z", lastSeenAt: "2026-12-09T00:00:00Z", lastPushAt: null },
      { id: "2", installationId: "other-phone-456", platform: "ios", locale: "ar", appVersion: null, tokenSuffix: "<b>x", registeredAt: "2026-12-01T00:00:00Z", lastSeenAt: "2026-12-09T00:00:00Z", lastPushAt: null },
    ];
    const html = renderDeviceScreen(NOW);
    expect(html).toContain("This phone");
    expect(html).toContain("iPhone");
    expect(html).toContain("&lt;b&gt;x");
    expect(html).toContain('data-remove-device="other-phone-456"');
  });

  it("describes every push status", () => {
    for (const s of [
      { kind: "web" },
      { kind: "registered", at: 0 },
      { kind: "registering" },
      { kind: "denied" },
      { kind: "offline" },
      { kind: "unavailable", detail: "x" },
      { kind: "failed", detail: "y" },
    ] as const) {
      expect(pushSentence(s).html.length).toBeGreaterThan(10);
    }
  });

  it("validates the policy form before anything is sent", () => {
    expect(PolicyForm.safeParse({ referenceWarnHours: "24", referenceBlockHours: "168", reason: "Field audit decided this" }).success).toBe(true);
    expect(PolicyForm.safeParse({ referenceWarnHours: "0", referenceBlockHours: "168", reason: "Field audit decided this" }).success).toBe(false);
    expect(PolicyForm.safeParse({ referenceWarnHours: "24", referenceBlockHours: "800", reason: "Field audit decided this" }).success).toBe(false);
    expect(PolicyForm.safeParse({ referenceWarnHours: "24", referenceBlockHours: "168", reason: "short" }).success).toBe(false);
  });
});

describe("a tapped push", () => {
  const id = "0f0e0d0c-0b0a-4909-8807-060504030201";

  it("is routed to #/push/:notificationId", () => {
    expect(matchRoute(`/push/${id}`)?.params["notificationId"]).toBe(id);
  });

  it("shows the notification from the inbox, escaped", () => {
    device.opened = { id, item: { id, subject: "<i>Approval</i>", body: "Open it", created_at: "2026-12-09T10:00:00Z", read_at: null }, error: null, offline: false };
    const html = renderOpenedPush(id);
    expect(html).toContain("&lt;i&gt;Approval&lt;/i&gt;");
    expect(html).toContain("Open it");
  });

  it("says when it is offline, missing or failed, and loads otherwise", () => {
    expect(renderOpenedPush(id)).toContain("booting");
    device.opened = { id, item: null, error: null, offline: true };
    expect(renderOpenedPush(id)).toContain("No network");
    device.opened = { id, item: null, error: null, offline: false };
    expect(renderOpenedPush(id)).toContain("no longer in your inbox");
    device.opened = { id, item: null, error: "boom", offline: false };
    expect(renderOpenedPush(id)).toContain("boom");
  });
});
