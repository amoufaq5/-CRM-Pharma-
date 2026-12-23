import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { currentMe } from "./api.js";
import { loadDoctor, renderDoctor, wireDoctor } from "./doctors.js";
import { t } from "./i18n.js";
import { loadReport, renderReport, wireReport } from "./report.js";
import {
  loadForm,
  loadMine,
  loadOne,
  loadQueue,
  renderForm,
  renderMine,
  renderOne,
  renderQueue,
  wireForm,
  wireOne,
} from "./requests.js";
import { loadSettings, renderSettings, wireSettings } from "./settings.js";

/**
 * Marketing requests, adoption stages and cost per doctor (0145–0148, docs/ADR-0015) — under More.
 * Every screen reads the server on entry and keeps nothing on the device.
 */
registerRoute({
  path: "/marketing/requests",
  area: "marketing",
  title: () => t("menuRequests"),
  render: () => renderMine(),
  load: () => loadMine(),
  menu: { order: 40, label: () => t("menuRequests"), description: () => t("menuRequestsDescription") },
});

registerRoute({
  path: "/marketing/approvals",
  area: "marketing",
  title: () => t("menuApprovals"),
  render: () => renderQueue(),
  load: () => loadQueue(),
  menu: { order: 41, label: () => t("menuApprovals"), description: () => t("menuApprovalsDescription") },
});

registerRoute({
  path: "/marketing/new",
  area: "marketing",
  title: () => t("formHeading"),
  render: (ctx) => renderForm(ctx),
  load: (ctx) => loadForm(ctx),
  wire: (_ctx, root) => wireForm(root),
});

registerRoute({
  path: "/marketing/requests/:id",
  area: "marketing",
  title: () => t("detailHeading"),
  render: () => renderOne(),
  load: (ctx) => loadOne(ctx),
  wire: (_ctx, root) => wireOne(root),
});

// The doctor finder that stood at `/doctors` (an account, a typed id and a typed name) is replaced by
// the doctor list in `screens/doctors` (docs/ADR-0017), which links to the page below.
registerRoute({
  path: "/doctors/:accountId/:contactId",
  area: "marketing",
  title: () => t("menuDoctors"),
  render: (ctx) => renderDoctor(ctx),
  load: (ctx) => loadDoctor(ctx),
  wire: (ctx, root) => wireDoctor(ctx, root),
});

registerRoute({
  path: "/marketing/report",
  area: "marketing",
  title: () => t("reportHeading"),
  render: (ctx) => renderReport(ctx),
  load: (ctx) => loadReport(ctx),
  wire: (_ctx, root) => wireReport(root),
  menu: { order: 43, label: () => t("menuReport"), description: () => t("menuReportDescription") },
});

registerRoute({
  path: "/marketing/settings",
  area: "marketing",
  title: () => t("settingsHeading"),
  render: () => renderSettings(),
  load: () => loadSettings(),
  wire: (_ctx, root) => wireSettings(root),
  menu: {
    order: 44,
    label: () => t("menuSettings"),
    description: () => t("menuSettingsDescription"),
    // Administrators configure; marketing approvers manage budgets here too.
    visible: () => state.roles.includes("administrator") || currentMe()?.isMarketingApprover === true,
  },
});
