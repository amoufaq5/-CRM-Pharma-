import { onBillingHold } from "../../app/billing-hold.js";
import { isAdministrator } from "../../app/roles.js";
import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { registerBanner, registerWire } from "../../shell/slots.js";
import { renderBillingBanner } from "./banner.js";
import { t } from "./i18n.js";
import { renderBillingScreen, wireBillingScreen } from "./screen.js";
import { HEALTHY_POLL_MS, LAPSED_POLL_MS, billing, loadStatus, loadSummary, standing } from "./state.js";

/**
 * The CRM bills its own module (0120, docs/ADR-0010).
 *
 * The banner sits first on every signed-in screen while the company's subscription is lapsed or
 * stopped — above the sync status, because it is the reason that status has stopped moving. The
 * status is asked once per session, again whenever a write is held, every minute while the company
 * is not in good standing and every quarter-hour while it is; the moment it is full again the held
 * queue is revived (`state.ts`).
 */
registerBanner({ id: "billing", order: 2, render: () => renderBillingBanner() });

let askedFor: string | null = null;
registerWire({
  id: "billing.session",
  wire: () => {
    if (state.phase !== "ready" || state.session === null) return;
    if (askedFor !== state.session.accessToken) {
      askedFor = state.session.accessToken;
      void loadStatus();
    }
  },
});

onBillingHold(() => void loadStatus());

globalThis.window?.addEventListener("online", () => {
  if (state.phase === "ready") void loadStatus();
});

// One timer, re-armed after each tick so the interval follows the standing.
function arm(): void {
  const lapsed = standing() !== null;
  const due = billing.statusAt === null ? LAPSED_POLL_MS : (lapsed ? LAPSED_POLL_MS : HEALTHY_POLL_MS);
  globalThis.window?.setTimeout(() => {
    if (state.phase === "ready" && state.online) void loadStatus().finally(arm);
    else arm();
  }, due);
}
if (globalThis.window !== undefined) arm();

/** Administration → Billing. Listed in the administration hub, not on More. */
registerRoute({
  path: "/admin/billing",
  area: "billing",
  title: () => t("title"),
  render: () => renderBillingScreen(),
  load: async () => {
    if (isAdministrator()) await loadSummary();
  },
  wire: (_ctx, root) => wireBillingScreen(root),
});
