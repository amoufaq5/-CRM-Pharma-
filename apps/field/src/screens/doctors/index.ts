import { registerRoute } from "../../router.js";
import { t } from "./i18n.js";
import { loadDetail, loadList, renderDetail, renderList, wireDetail, wireList } from "./screens.js";
import { loadSpecialties, renderSpecialties, wireSpecialties } from "./specialties.js";

/**
 * Doctors by name (0170, docs/ADR-0017): the list a rep searches and one doctor's page, under More.
 * The marketing view of a doctor (adoption, spend, requests) stays at `/doctors/:account/:contact`
 * and is linked from the doctor's page here.
 */
registerRoute({
  path: "/doctors",
  area: "doctors",
  title: () => t("listTitle"),
  render: (ctx) => renderList(ctx),
  load: (ctx) => loadList(ctx),
  wire: (ctx, root) => wireList(ctx, root),
  menu: { order: 27, label: () => t("menu"), description: () => t("menuDescription") },
});

registerRoute({
  path: "/doctors/:contactId",
  area: "doctors",
  title: () => t("detailTitle"),
  render: (ctx) => renderDetail(ctx.params["contactId"] ?? "", ctx.now),
  load: (ctx) => loadDetail(ctx.params["contactId"] ?? ""),
  wire: (ctx, root) => wireDetail(ctx.params["contactId"] ?? "", root),
});

// The company's specialty list (0226, docs/ADR-0022): everybody reads it, an administrator keeps it.
registerRoute({
  path: "/specialties",
  area: "doctors",
  title: () => t("specialtiesTitle"),
  render: () => renderSpecialties(),
  load: () => loadSpecialties(),
  wire: (_ctx, root) => wireSpecialties(root),
  menu: { order: 28, label: () => t("specialtiesMenu"), description: () => t("specialtiesMenuDescription") },
});
