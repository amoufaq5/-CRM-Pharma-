import { startIfIdle, type Remote } from "../../app/remote.js";
import { isAdministrator } from "../../app/roles.js";
import { registerRoute, type RouteContext } from "../../router.js";
import { notice, section } from "../../ui/components.js";
import { renderAddressesPage, wireAddresses } from "./addresses.js";
import { renderDeliveriesPage, renderOneNotificationPage, renderPrunePage, wireDeliveries } from "./deliveries.js";
import { renderEndpointPage, renderEndpointsPage, renderNewEndpointPage, wireEndpoints } from "./endpoints.js";
import { t, th } from "./i18n.js";
import { renderLimitsPage, wireLimits } from "./limits.js";
import {
  loadAddresses,
  loadDeliveries,
  loadEndpointDetail,
  loadEndpoints,
  loadLimits,
  loadOneNotification,
  loadPrune,
  notifyAdmin,
} from "./state.js";

/**
 * Notification administration: destinations, limits, deliveries, the prune preview and who is
 * emailed. Listed from More → Administration rather than on More itself, and every route says
 * who it is for when somebody else reaches it by a deep link.
 *
 * A DEEP LINK MAY ARRIVE BEFORE THE ROLES DO. `load` runs once, on entry, and on a cold start
 * `/v1/me/roles` may not have answered yet — so the first `load` sees no role and reads nothing.
 * Each route's `wire` therefore starts the read itself when the reader turns out to be an
 * administrator and nothing has been asked yet; `readInto` marks the remote loading before its
 * first await, so this cannot become a request per render.
 */

const forAdministrators = (): string => section({ body: notice("note", th("forAdministrators")) });

function guarded(draw: (ctx: RouteContext) => string): (ctx: RouteContext) => string {
  return (ctx) => (isAdministrator() ? draw(ctx) : forAdministrators());
}

/** Starts `load` once the reader is known to be an administrator and nothing has been asked. Exported for the test. */
export function kickIfIdle(remote: Remote<unknown> | undefined, load: () => Promise<void>): void {
  if (isAdministrator()) startIfIdle(remote, load);
}

registerRoute({
  path: "/admin/notifications",
  area: "notify-admin",
  title: () => t("endpointsTitle"),
  render: guarded(() => renderEndpointsPage()),
  load: async () => {
    if (isAdministrator()) await loadEndpoints();
  },
  wire: (_ctx, root) => {
    kickIfIdle(notifyAdmin.endpoints, loadEndpoints);
    wireEndpoints(root, null);
  },
});

registerRoute({
  path: "/admin/notifications/endpoints/new",
  area: "notify-admin",
  title: () => t("newTitle"),
  render: guarded(() => renderNewEndpointPage()),
  wire: (_ctx, root) => wireEndpoints(root, null),
});

registerRoute({
  path: "/admin/notifications/endpoints/:id",
  area: "notify-admin",
  title: () => t("detailTitle"),
  render: guarded((ctx) => renderEndpointPage(ctx.params["id"] ?? "")),
  load: async (ctx) => {
    if (isAdministrator()) await loadEndpointDetail(ctx.params["id"] ?? "");
  },
  wire: (ctx, root) => {
    const id = ctx.params["id"] ?? "";
    kickIfIdle(notifyAdmin.history.get(id), () => loadEndpointDetail(id));
    wireEndpoints(root, id);
  },
});

registerRoute({
  path: "/admin/notifications/limits",
  area: "notify-admin",
  title: () => t("limitsTitle"),
  render: guarded(() => renderLimitsPage()),
  load: async () => {
    if (isAdministrator()) await loadLimits();
  },
  wire: (_ctx, root) => {
    kickIfIdle(notifyAdmin.retention, loadLimits);
    wireLimits(root);
  },
});

registerRoute({
  path: "/admin/notifications/deliveries",
  area: "notify-admin",
  title: () => t("deliveriesTitle"),
  render: guarded(() => renderDeliveriesPage()),
  load: async () => {
    if (isAdministrator()) await loadDeliveries();
  },
  wire: (_ctx, root) => {
    kickIfIdle(notifyAdmin.deliveries, loadDeliveries);
    wireDeliveries(root, null);
  },
});

registerRoute({
  path: "/admin/notifications/deliveries/:id",
  area: "notify-admin",
  title: () => t("oneTitle"),
  render: guarded((ctx) => renderOneNotificationPage(ctx.params["id"] ?? "")),
  load: async (ctx) => {
    if (isAdministrator()) await loadOneNotification(ctx.params["id"] ?? "");
  },
  wire: (ctx, root) => {
    const id = ctx.params["id"] ?? "";
    kickIfIdle(notifyAdmin.oneNotification.get(id), () => loadOneNotification(id));
    wireDeliveries(root, id);
  },
});

registerRoute({
  path: "/admin/notifications/prune",
  area: "notify-admin",
  title: () => t("pruneTitle"),
  render: guarded(() => renderPrunePage()),
  load: async () => {
    if (isAdministrator()) await loadPrune();
  },
  wire: (_ctx, root) => {
    kickIfIdle(notifyAdmin.prune, loadPrune);
    wireDeliveries(root, null);
  },
});

registerRoute({
  path: "/admin/notify-addresses",
  area: "notify-admin",
  title: () => t("addressesTitle"),
  render: guarded(() => renderAddressesPage()),
  load: async (ctx) => {
    const all = ctx.query.get("all") === "1";
    // A changed toggle is a different list: forget the old one so it is not shown as this one.
    if (all !== notifyAdmin.addressesIncludeInactive) notifyAdmin.addresses = { status: "idle" };
    notifyAdmin.addressesIncludeInactive = all;
    if (isAdministrator()) await loadAddresses();
  },
  wire: (_ctx, root) => {
    kickIfIdle(notifyAdmin.addresses, loadAddresses);
    wireAddresses(root);
  },
});
