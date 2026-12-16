import { registerRoute } from "../../router.js";
import { slots } from "../../shell/slots.js";
import { icons } from "../../ui/icons.js";
import { t } from "./i18n.js";

/**
 * The start screen: every area's home section, in `order`.
 *
 * It is the app's original single page, rebuilt from parts — accounts, what the ERP has not
 * been told, disposals, stock, transfers, counts, approvals, notification addresses, the
 * policy, configuration history — so a rep opening the app sees what they always saw, and an
 * area that wants a line on it registers a home section rather than editing this file.
 */
registerRoute({
  path: "/",
  area: "home",
  render: (ctx) =>
    slots
      .homeSections()
      .map((s) => s.render(ctx.now))
      .join(""),
  tab: { order: 0, label: () => t("tab"), icon: icons.home },
});
