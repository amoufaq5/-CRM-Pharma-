import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { t } from "./i18n.js";
import { loadRegister, renderCheck, renderRegister, wireCheck, wireRegister } from "./screens.js";

/**
 * The prescriber licence register (0181, docs/ADR-0018) — under More. Any rep may check a doctor;
 * compliance officers and administrators keep the register.
 */
registerRoute({
  path: "/hcp-licences/check",
  area: "licences",
  title: () => t("menuCheck"),
  render: () => renderCheck(),
  wire: (_ctx, root) => wireCheck(root),
  menu: { order: 47, label: () => t("menuCheck"), description: () => t("menuCheckDescription") },
});

registerRoute({
  path: "/admin/hcp-licences",
  area: "licences",
  title: () => t("menuRegister"),
  render: () => renderRegister(),
  load: () => loadRegister(),
  wire: (_ctx, root) => wireRegister(root),
  menu: {
    order: 48,
    label: () => t("menuRegister"),
    description: () => t("menuRegisterDescription"),
    visible: () => state.roles.includes("compliance") || state.roles.includes("administrator"),
  },
});
