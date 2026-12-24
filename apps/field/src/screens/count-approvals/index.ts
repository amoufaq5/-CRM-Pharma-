import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { t } from "./i18n.js";
import { loadAbsences, renderAbsences, wireAbsences } from "./absences.js";
import { loadPolicy, loadQueue, renderPolicy, renderQueue, wirePolicy, wireQueue } from "./screens.js";

/**
 * A stock count's difference waits for a manager (0180, docs/ADR-0018) — under More. The queue
 * is for whoever the approver chain names; the rules are an administrator's.
 */
registerRoute({
  path: "/team/count-approvals",
  area: "count-approvals",
  title: () => t("menuQueue"),
  render: (ctx) => renderQueue(ctx.now),
  load: () => loadQueue(),
  wire: (_ctx, root) => wireQueue(root),
  menu: { order: 45, label: () => t("menuQueue"), description: () => t("menuQueueDescription") },
});

registerRoute({
  path: "/admin/count-approval",
  area: "count-approvals",
  title: () => t("policyHeading"),
  render: () => renderPolicy(),
  load: () => loadPolicy(),
  wire: (_ctx, root) => wirePolicy(root),
  menu: {
    order: 46,
    label: () => t("menuPolicy"),
    description: () => t("menuPolicyDescription"),
    visible: () => state.roles.includes("administrator"),
  },
});

registerRoute({
  path: "/team/absences",
  area: "count-approvals",
  title: () => t("absencesHeading"),
  render: () => renderAbsences(),
  load: () => loadAbsences(),
  wire: (_ctx, root) => wireAbsences(root),
  menu: { order: 47, label: () => t("menuAbsences"), description: () => t("menuAbsencesDescription") },
});
