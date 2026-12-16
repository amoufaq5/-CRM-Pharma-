import { registerRoute } from "../../router.js";
import { registerBanner, registerWire } from "../../shell/slots.js";
import { icons } from "../../ui/icons.js";
import { renderOutboxBanner, wireOutboxBanner } from "./banner.js";
import { t } from "./i18n.js";
import { renderQueue } from "./queue.js";

/**
 * The outbox: what this device holds that the server has not accepted.
 *
 * The banner is on every signed-in screen; `#/outbox` lists every row.
 */
registerBanner({ id: "outbox", order: 10, render: renderOutboxBanner });
registerWire({ id: "outbox", wire: wireOutboxBanner });

registerRoute({
  path: "/outbox",
  area: "outbox",
  title: () => t("title"),
  render: (ctx) => renderQueue(ctx.now),
  tab: { order: 30, label: () => t("tab"), icon: icons.sync },
});
