import { clearFormDraft } from "../../app/draft.js";
import { registerRoute } from "../../router.js";
import { loadAdmin, renderAdmin, wireAdmin } from "./admin.js";
import { t } from "./i18n.js";
import { loadSecurity, renderSecurity, wireSecurity } from "./security.js";

/**
 * Sign-in and security (docs/ADR-0007): a rep's own password, passkeys and sign-out, and the
 * administrator's screen for reps, first passwords and the company's sign-in settings.
 */
registerRoute({
  path: "/security",
  area: "security",
  title: () => t("title"),
  render: () => renderSecurity(),
  wire: (_ctx, root) => wireSecurity(root),
  // Opening a screen starts its forms blank (app/draft.ts).
  load: () => {
    clearFormDraft();
    return loadSecurity();
  },
  menu: { order: 50, label: () => t("menu"), description: () => t("menuDescription") },
});

registerRoute({
  path: "/admin/sign-in",
  area: "security",
  title: () => t("adminTitle"),
  // An administrator's screen. The server refuses everyone else and the screen shows that
  // refusal's own sentence, rather than hiding itself on a role this device read earlier.
  render: () => renderAdmin(),
  wire: (_ctx, root) => wireAdmin(root),
  load: () => {
    clearFormDraft();
    return loadAdmin();
  },
  menu: { order: 60, label: () => t("adminMenu"), description: () => t("adminMenuDescription") },
});
