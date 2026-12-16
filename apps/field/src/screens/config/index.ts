import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { registerHomeSection, registerTakeover, registerWire } from "../../shell/slots.js";
import { renderConfigHistory, renderPendingApprovals, wireApprovals } from "./approvals.js";
import { t } from "./i18n.js";
import { renderPolicy, renderPolicyForm, wirePolicy } from "./policy.js";

/**
 * Tenant configuration as a rep meets it: the disposal policy they are measured against, the
 * changes waiting for a second signature, and (for an administrator) who changed what.
 *
 * Home order is the original page's. The approvals come BEFORE the policy because they are the
 * only thing on the page waiting on the reader specifically; the policy is LAST but one because
 * it is the rule the rest of the screen is measured against rather than anything a rep does
 * today; the history comes after it as the same kind of thing one layer out.
 */
registerHomeSection({ id: "pending-approvals", order: 70, render: () => renderPendingApprovals() });
registerHomeSection({ id: "policy", order: 100, render: renderPolicy });
registerHomeSection({ id: "config-history", order: 110, render: () => renderConfigHistory() });

registerTakeover({ id: "policy-form", order: 70, isOpen: () => state.editingPolicy, render: () => renderPolicyForm() });
registerWire({ id: "config.policy", wire: wirePolicy });
registerWire({ id: "config.approvals", wire: wireApprovals });

registerRoute({
  path: "/config",
  area: "config",
  title: () => t("title"),
  render: (ctx) => [renderPendingApprovals(), renderPolicy(ctx.now), renderConfigHistory()].join(""),
  menu: { order: 10, label: () => t("menu"), description: () => t("menuDescription") },
});
