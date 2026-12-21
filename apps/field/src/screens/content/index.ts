import { registerRoute } from "../../router.js";
import { authors, loadItem, loadItems, loadQueue, renderItem, renderManage, renderReview, wireAuthoring, wireReview } from "./authoring.js";
import { t } from "./i18n.js";
import { loadLibrary, renderLibrary, wireLibrary } from "./library.js";
import { loadUsage, renderUsage, wireUsage } from "./report.js";
import { state } from "../../app/state.js";
import "./visit-section.js";

/**
 * Approved promotional material (docs/ADR-0014): the rep's library and the presenter, the
 * authoring and review desks for marketing and compliance, and the usage report. The presenter
 * opens from a visit's own screen through `shell/visit-sections.ts`.
 */
registerRoute({
  path: "/library",
  area: "content",
  title: () => t("libraryTitle"),
  render: () => renderLibrary(),
  load: () => loadLibrary(),
  wire: (_ctx, root) => wireLibrary(root),
  menu: { order: 28, label: () => t("libraryMenu"), description: () => t("libraryMenuDescription") },
});

registerRoute({
  path: "/content/manage",
  area: "content",
  title: () => t("manageTitle"),
  render: () => renderManage(),
  load: () => loadItems(),
  wire: (_ctx, root) => wireAuthoring(root, null),
  menu: { order: 36, label: () => t("manageMenu"), description: () => t("manageMenuDescription"), visible: authors },
});

registerRoute({
  path: "/content/items/:id",
  area: "content",
  title: () => t("itemTitle"),
  render: (ctx) => renderItem(ctx.params["id"] ?? ""),
  load: (ctx) => loadItem(ctx.params["id"] ?? ""),
  wire: (ctx, root) => wireAuthoring(root, ctx.params["id"] ?? null),
});

registerRoute({
  path: "/content/review",
  area: "content",
  title: () => t("reviewTitle"),
  render: () => renderReview(),
  load: () => loadQueue(),
  wire: (_ctx, root) => wireReview(root),
  menu: {
    order: 37,
    label: () => t("reviewMenu"),
    description: () => t("reviewMenuDescription"),
    visible: () => state.roles.includes("compliance"),
  },
});

registerRoute({
  path: "/content/usage",
  area: "content",
  title: () => t("usageTitle"),
  render: () => renderUsage(),
  load: () => loadUsage(),
  wire: (_ctx, root) => wireUsage(root),
  menu: { order: 29, label: () => t("usageMenu"), description: () => t("usageMenuDescription") },
});
