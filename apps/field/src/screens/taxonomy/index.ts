import { registerRoute } from "../../router.js";
import { t } from "./i18n.js";
import { loadTaxonomy, renderTaxonomy, wireTaxonomy } from "./taxonomy.js";

/**
 * The therapeutic product taxonomy (0094, docs/ADR-0008, risk R5) — under More, beside the
 * other administration screens. Every rep can read it; an administrator changes it.
 */
registerRoute({
  path: "/taxonomy",
  area: "taxonomy",
  title: () => t("title"),
  render: () => renderTaxonomy(),
  load: () => loadTaxonomy(),
  wire: (_ctx, root) => wireTaxonomy(root),
  menu: { order: 35, label: () => t("menu"), description: () => t("menuDescription") },
});
