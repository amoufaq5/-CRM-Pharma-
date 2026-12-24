import { startIfIdle } from "../../app/remote.js";
import { holdsAnyAdminRole, isAdministrator } from "../../app/roles.js";
import { registerRoute } from "../../router.js";
import { notice, section } from "../../ui/components.js";
import { renderHub } from "./hub.js";
import { t, th } from "./i18n.js";
import { renderIntegrityPage } from "./integrity.js";
import { loadCompanyLanguage, renderLanguagePage, wireLanguagePage } from "./language.js";
import { renderRolesPage, wireRoles } from "./roles.js";
import { admin, loadIntegrity, loadRoles } from "./state.js";

/**
 * Administration: the hub on More, roles, and the integrity checks. The notification
 * administration screens are their own area (`notify-admin`) and are listed from this hub.
 *
 * Every route here still answers a deep link from anybody, with a sentence saying who the screen
 * is for: hiding the menu entry is a convenience, and the server is the gate.
 */
registerRoute({
  path: "/admin",
  area: "admin",
  title: () => t("title"),
  render: () => renderHub(),
  // Last on More: a rep never sees it, and an administrator's daily screens come first.
  menu: { order: 90, label: () => t("menu"), description: () => t("menuDescription"), visible: holdsAnyAdminRole },
});

registerRoute({
  path: "/admin/roles",
  area: "admin",
  title: () => t("rolesTitle"),
  render: () => (holdsAnyAdminRole() ? renderRolesPage() : section({ body: notice("note", th("forRoleHolders")) })),
  load: async (ctx) => {
    admin.includeEnded = ctx.query.get("ended") === "1";
    if (holdsAnyAdminRole()) await loadRoles({ canManage: isAdministrator(), canSeeProposals: true });
  },
  wire: (_ctx, root) => {
    if (holdsAnyAdminRole()) startIfIdle(admin.grants, () => loadRoles({ canManage: isAdministrator(), canSeeProposals: true }));
    wireRoles(root);
  },
});

registerRoute({
  path: "/admin/integrity",
  area: "admin",
  title: () => t("integrityTitle"),
  render: (ctx) => (isAdministrator() ? renderIntegrityPage(ctx.now) : section({ body: notice("note", th("forAdministrators")) })),
  load: async () => {
    if (isAdministrator()) await loadIntegrity();
  },
  wire: (_ctx, root) => {
    if (isAdministrator()) startIfIdle(admin.references, loadIntegrity);
    root.querySelector<HTMLButtonElement>("#integrity-refresh")?.addEventListener("click", () => void loadIntegrity());
  },
});

registerRoute({
  path: "/admin/language",
  area: "admin",
  title: () => t("languageTitle"),
  render: () => (isAdministrator() ? renderLanguagePage() : section({ body: notice("note", th("forAdministrators")) })),
  load: async () => {
    if (isAdministrator()) await loadCompanyLanguage();
  },
  wire: (_ctx, root) => {
    if (isAdministrator()) wireLanguagePage(root);
  },
});
