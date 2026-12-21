import { registerRoute } from "../../router.js";
import { t } from "./i18n.js";
import {
  canRead,
  loadApprovals,
  loadNode,
  loadTree,
  renderApprovals,
  renderImport,
  renderNode,
  renderTree,
  wireApprovals,
  wireImport,
  wireNode,
  wireTree,
} from "./organisation.js";

/**
 * The sales organisation (0130–0133, docs/ADR-0012) — on More for sales operations and for an
 * administrator, who reads it. Every route still answers a deep link from anybody, with a
 * sentence saying who it is for: the menu entry is a convenience and the server is the gate.
 */
registerRoute({
  path: "/organisation",
  area: "organisation",
  title: () => t("title"),
  render: () => renderTree(),
  load: (ctx) => loadTree(ctx.query.get("on") ?? undefined),
  wire: (_ctx, root) => wireTree(root),
  menu: { order: 36, label: () => t("menu"), description: () => t("menuDescription"), visible: canRead },
});

registerRoute({
  path: "/organisation/nodes/:id",
  area: "organisation",
  title: () => t("nodeTitle"),
  render: () => renderNode(),
  load: (ctx) => loadNode(ctx.params["id"] ?? ""),
  wire: (ctx, root) => wireNode(root, ctx.params["id"] ?? ""),
});

registerRoute({
  path: "/organisation/import",
  area: "organisation",
  title: () => t("importTitle"),
  render: () => renderImport(),
  wire: (_ctx, root) => wireImport(root),
});

registerRoute({
  path: "/organisation/approvals",
  area: "organisation",
  title: () => t("approvalsTitle"),
  render: () => renderApprovals(),
  load: async () => {
    await Promise.all([loadApprovals(), loadTree()]);
  },
  wire: (_ctx, root) => wireApprovals(root),
});
