import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { t } from "./i18n.js";
import { loadExport, loadHome, loadRecipients, renderExport, renderHome, renderRecipients, wireExport, wireHome, wireRecipients } from "./screens.js";

/**
 * The transfers-of-value disclosure (0210, docs/ADR-0021) — under More, for compliance officers
 * and administrators. The routes still match for anyone; each screen says on its own that it is
 * not for this reader, and the server refuses every call.
 */
const keeper = (): boolean => state.roles.includes("compliance") || state.roles.includes("administrator");

registerRoute({
  path: "/admin/disclosure",
  area: "disclosure",
  title: () => t("menuHome"),
  render: () => renderHome(),
  load: () => loadHome(),
  wire: (_ctx, root) => wireHome(root),
  menu: { order: 49, label: () => t("menuHome"), description: () => t("menuHomeDescription"), visible: keeper },
});

registerRoute({
  path: "/admin/disclosure/exports/:id",
  area: "disclosure",
  title: () => t("menuHome"),
  render: () => renderExport(),
  load: (ctx) => loadExport(ctx.params["id"] ?? ""),
  wire: (_ctx, root) => wireExport(root),
});

registerRoute({
  path: "/admin/disclosure/recipients",
  area: "disclosure",
  title: () => t("menuRecipients"),
  render: () => renderRecipients(),
  load: () => loadRecipients(),
  wire: (_ctx, root) => wireRecipients(root),
  menu: { order: 50, label: () => t("menuRecipients"), description: () => t("menuRecipientsDescription"), visible: keeper },
});
