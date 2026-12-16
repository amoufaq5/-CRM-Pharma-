import { registerRoute } from "../../router.js";
import { registerHomeSection, registerWire } from "../../shell/slots.js";
import { renderFailedErpWrites, renderFailedErpWritesPage, wireFailedErpWrites } from "./failed-writes.js";
import { t } from "./i18n.js";

/**
 * What the ERP has not been told. On the home screen right after the accounts, because a write
 * the ERP never heard about is the one thing somebody outside the CRM is waiting for.
 */
registerHomeSection({ id: "failed-erp-writes", order: 20, render: renderFailedErpWrites });
registerWire({ id: "erp", wire: wireFailedErpWrites });

registerRoute({
  path: "/erp",
  area: "erp",
  title: () => t("title"),
  render: (ctx) => renderFailedErpWritesPage(ctx.now),
  menu: { order: 30, label: () => t("menu"), description: () => t("menuDescription") },
});
