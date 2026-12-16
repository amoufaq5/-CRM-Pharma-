import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { registerHomeSection, registerTakeover, registerWire } from "../../shell/slots.js";
import { icons } from "../../ui/icons.js";
import { renderAccounts, wireAccounts } from "./accounts.js";
import { t } from "./i18n.js";
import { renderVisitForm, wireVisitForm } from "./visit-form.js";

/** Accounts, and the visit recorded against one. */
registerHomeSection({ id: "accounts", order: 10, render: renderAccounts });
registerTakeover({
  id: "visit-form",
  order: 10,
  isOpen: () => state.recording !== null,
  render: () => (state.recording !== null ? renderVisitForm(state.recording) : ""),
});
registerWire({ id: "accounts", wire: wireAccounts });
registerWire({ id: "visit-form", wire: wireVisitForm });

registerRoute({
  path: "/accounts",
  area: "accounts",
  title: () => t("title"),
  render: (ctx) => renderAccounts(ctx.now),
  tab: { order: 10, label: () => t("tab"), icon: icons.accounts },
});
