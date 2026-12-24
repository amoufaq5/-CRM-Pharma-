import { holdsAnyAdminRole, isAdministrator } from "../../app/roles.js";
import { href } from "../../router.js";
import { list, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { t, th } from "./i18n.js";
import { t as billingT } from "../billing/i18n.js";

/**
 * More → Administration: every screen that configures or audits the tenant, in one place, so a
 * rep's More screen stays the short list it was.
 *
 * WHAT EACH ROLE SEES. An administrator sees everything. A compliance officer sees the roles
 * (readable by any rep — a person told to ask an administrator needs to know who that is) and the
 * configuration screen, where the disposal policy they own lives; the rest would answer 403.
 */
export interface HubEntry {
  readonly path: string;
  readonly label: () => string;
  readonly description: () => string;
  /** Who it is listed for. */
  readonly for: "administrator" | "any";
}

export const HUB_ENTRIES: readonly HubEntry[] = [
  { path: "/admin/roles", label: () => t("rolesMenu"), description: () => t("rolesMenuDescription"), for: "any" },
  { path: "/config", label: () => t("configMenu"), description: () => t("configMenuDescription"), for: "any" },
  { path: "/admin/language", label: () => t("languageMenu"), description: () => t("languageMenuDescription"), for: "administrator" },
  { path: "/admin/integrity", label: () => t("integrityMenu"), description: () => t("integrityMenuDescription"), for: "administrator" },
  { path: "/admin/notifications", label: () => t("endpointsMenu"), description: () => t("endpointsMenuDescription"), for: "administrator" },
  { path: "/admin/notifications/limits", label: () => t("limitsMenu"), description: () => t("limitsMenuDescription"), for: "administrator" },
  { path: "/admin/notifications/deliveries", label: () => t("deliveriesMenu"), description: () => t("deliveriesMenuDescription"), for: "administrator" },
  { path: "/admin/notifications/prune", label: () => t("pruneMenu"), description: () => t("pruneMenuDescription"), for: "administrator" },
  { path: "/admin/notify-addresses", label: () => t("addressesMenu"), description: () => t("addressesMenuDescription"), for: "administrator" },
  { path: "/erp/deaths", label: () => t("deathsMenu"), description: () => t("deathsMenuDescription"), for: "administrator" },
  // 0120 (docs/ADR-0010): the company's CRM plan, its users against the band, and paying.
  { path: "/admin/billing", label: () => billingT("menu"), description: () => billingT("menuDescription"), for: "administrator" },
];

/** The entries this reader is shown. Exported for the test. */
export function visibleEntries(): readonly HubEntry[] {
  if (!holdsAnyAdminRole()) return [];
  return HUB_ENTRIES.filter((e) => e.for === "any" || isAdministrator());
}

export function renderHub(): string {
  if (!holdsAnyAdminRole()) return section({ body: notice("note", th("forRoleHolders")) });
  const items = visibleEntries().map(
    (e) =>
      `<li><a class="menu-link grow" href="${href(e.path)}"><span class="name">${escapeHtml(e.label())}</span><span class="meta">${escapeHtml(
        e.description(),
      )}</span></a></li>`,
  );
  return section({ heading: th("hubHeading"), body: `${list(items)}${notice("note", th("hubNote"))}` });
}
