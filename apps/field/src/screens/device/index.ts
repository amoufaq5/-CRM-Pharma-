import { state } from "../../app/state.js";
import { drain, refreshReference } from "../../app/sync.js";
import { registerRoute } from "../../router.js";
import { registerBanner, registerWire } from "../../shell/slots.js";
import { renderFreshnessBanner } from "./freshness.js";
import { t } from "./i18n.js";
import { ensurePush, retryPendingRegistration } from "./native-shell.js";
import { currentPolicy, loadPolicy } from "./policy-sync.js";
import { loadOpenedPush, renderOpenedPush } from "./push-open.js";
import { loadDevices, renderDeviceScreen, wireDeviceScreen } from "./screen.js";

/**
 * This device (ADR-0006): how fresh its data is, push notifications, the camera, signing out —
 * and, for compliance, the offline limits every phone is held to.
 *
 * The "last synced" banner sits above the sync status on every signed-in screen. Push
 * registration runs from a wire, so it follows any sign-in without the sign-in paths knowing.
 */
registerBanner({ id: "freshness", order: 5, render: (now) => renderFreshnessBanner(state.cachedAt, now, currentPolicy()) });

let policyAskedFor: string | null = null;
registerWire({
  id: "device.session",
  wire: () => {
    if (state.phase !== "ready" || state.session === null) return;
    void ensurePush();
    // The policy is asked for once per session; the answer is kept on the device.
    if (policyAskedFor !== state.session.accessToken) {
      policyAskedFor = state.session.accessToken;
      void loadPolicy();
    }
  },
});

// Automatic sync on reconnect (ADR-0006). The shell already drains the queue on `online`; this
// also re-reads the reference data and the policy, which is what resets the "last synced" clock,
// and sends a push registration that arrived while offline.
globalThis.window?.addEventListener("online", () => {
  if (state.phase !== "ready") return;
  void refreshReference()
    .then(() => loadPolicy())
    .then(() => drain({ manual: false, revive: true }));
  retryPendingRegistration();
});

registerRoute({
  path: "/device",
  area: "device",
  title: () => t("title"),
  render: (ctx) => renderDeviceScreen(ctx.now),
  load: () => loadDevices(),
  wire: (_ctx, root) => wireDeviceScreen(root),
  menu: { order: 5, label: () => t("menu"), description: () => t("menuDescription") },
});

registerRoute({
  path: "/push/:notificationId",
  area: "device",
  title: () => t("pushOpenHeading"),
  render: (ctx) => renderOpenedPush(ctx.params["notificationId"] ?? ""),
  load: (ctx) => loadOpenedPush(ctx.params["notificationId"] ?? ""),
});
