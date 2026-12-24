import { registerRoute } from "../../router.js";
import { isManager } from "../team/state.js";
import { loadPharmacyAdmin, renderPharmacyAdmin, wirePharmacyAdmin } from "./admin-pharmacy.js";
import { loadDoctor, renderDoctor, wireDoctor } from "./doctor.js";
import { t } from "./i18n.js";
import { contactParam } from "./model.js";
import { isAdministrator, loadPharmacy, loadRegister, renderPharmacy, renderRegister, wirePharmacy, wireRegister } from "./register.js";
import { loadAdmin, loadApprovals, loadChecks, renderAdmin, renderApprovals, renderChecks, wireAdmin, wireApprovals, wireChecks } from "./review.js";

/**
 * Places (0135–0137, docs/ADR-0013): where doctors and pharmacies are, the pharmacy register,
 * the pharmacies near a doctor and the ones dispensing their prescriptions, and the check-in
 * verification a manager reads. Under More; a doctor's page is reached from the accounts list
 * and from a visit, and the verdict on a visit is shown inside the visit screen (visits/).
 */
registerRoute({
  path: "/places",
  area: "places",
  title: () => t("registerTitle"),
  render: (ctx) => renderRegister(ctx.now),
  load: () => loadRegister(),
  wire: (_ctx, root) => wireRegister(root),
  menu: { order: 28, label: () => t("menu"), description: () => t("menuDescription") },
});

registerRoute({
  path: "/places/accounts/:id",
  area: "places",
  title: () => t("doctorTitle"),
  // `?contact=` for the one doctor at the account who practises elsewhere (ADR-0017).
  render: (ctx) => renderDoctor(ctx.params["id"] ?? "", ctx.now, contactParam(ctx.query)),
  load: (ctx) => loadDoctor(ctx.params["id"] ?? "", contactParam(ctx.query)),
  wire: (ctx, root) => wireDoctor(ctx.params["id"] ?? "", root, contactParam(ctx.query)),
});

registerRoute({
  path: "/places/pharmacies/:id",
  area: "places",
  title: () => t("pharmacyTitle"),
  render: (ctx) => renderPharmacy(ctx.params["id"] ?? "", ctx.now),
  load: (ctx) => loadPharmacy(ctx.params["id"] ?? ""),
  wire: (ctx, root) => wirePharmacy(ctx.params["id"] ?? "", root),
});

// An administrator's correction of one pharmacy: its facts and its territory (ADR-0020).
registerRoute({
  path: "/places/pharmacies/:id/admin",
  area: "places",
  title: () => t("adminPharmacyTitle"),
  render: (ctx) => renderPharmacyAdmin(ctx.params["id"] ?? ""),
  load: (ctx) => loadPharmacyAdmin(ctx.params["id"] ?? ""),
  wire: (ctx, root) => wirePharmacyAdmin(ctx.params["id"] ?? "", root),
});

registerRoute({
  path: "/places/approvals",
  area: "places",
  title: () => t("approvalsTitle"),
  render: () => renderApprovals(),
  load: () => loadApprovals(),
  wire: (_ctx, root) => wireApprovals(root),
});

registerRoute({
  path: "/places/checks",
  area: "places",
  title: () => t("checksTitle"),
  render: () => renderChecks(),
  load: () => loadChecks(),
  wire: (_ctx, root) => wireChecks(root),
  menu: { order: 29, label: () => t("checksMenu"), description: () => t("checksMenuDescription"), visible: isManager },
});

registerRoute({
  path: "/places/admin",
  area: "places",
  title: () => t("adminTitle"),
  render: () => renderAdmin(),
  load: () => loadAdmin(),
  wire: (_ctx, root) => wireAdmin(root),
  menu: { order: 91, label: () => t("adminMenu"), description: () => t("adminMenuDescription"), visible: isAdministrator },
});
