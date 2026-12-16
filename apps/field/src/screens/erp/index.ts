import { isAdministrator } from "../../app/roles.js";
import { registerRoute } from "../../router.js";
import { registerHomeSection, registerWire } from "../../shell/slots.js";
import { renderFailedErpWrites, renderFailedErpWritesPage, wireFailedErpWrites } from "./failed-writes.js";
import { erpHistory, renderDeathsPage, renderHistoryPage, loadDeaths, loadHistory, wireHistory } from "./history.js";
import { startIfIdle } from "../../app/remote.js";
import { t, th } from "./i18n.js";
import { notice, section } from "../../ui/components.js";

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

/**
 * Why one write failed, every time. Reached from a failed write on any list — the rep's own, a
 * manager's team list, the administrator's tenant-wide one — and not from the menu: it is a
 * question about one write.
 */
registerRoute({
  path: "/erp/writes/:id",
  area: "erp",
  title: () => t("historyTitle"),
  render: (ctx) => renderHistoryPage(ctx.params["id"] ?? ""),
  load: async (ctx) => loadHistory(ctx.params["id"] ?? ""),
  wire: (_ctx, root) => wireHistory(root),
});

/**
 * Every recent refusal in the tenant, orphans included — the operator's view of the queue.
 * Administrator only, so it is listed under Administration rather than on More, and a deep link
 * from anybody else says who to ask instead of drawing a 403.
 */
registerRoute({
  path: "/erp/deaths",
  area: "erp",
  title: () => t("deathsTitle"),
  render: () => (isAdministrator() ? renderDeathsPage() : section({ body: notice("note", th("forAdministrators")) })),
  load: async () => {
    if (isAdministrator()) await loadDeaths();
  },
  wire: (_ctx, root) => {
    if (isAdministrator()) startIfIdle(erpHistory.deaths, loadDeaths);
    wireHistory(root);
  },
});
