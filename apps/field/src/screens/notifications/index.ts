import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { registerHomeSection, registerWire } from "../../shell/slots.js";
import { notice, section } from "../../ui/components.js";
import { renderMyNotifyAddress, renderNotifyAddresses, wireNotifyAddresses } from "./addresses.js";
import { t, th } from "./i18n.js";

/**
 * Notifications. Today: where a rep's signals are emailed, and the administrator's list of who
 * has no address. The inbox itself (`GET /v1/notifications`) has no screen yet and belongs here.
 *
 * On the home screen right after the approvals queue: 0064's escalation is the signal that most
 * needs to leave the app, and these two sections are why it can.
 */
registerHomeSection({ id: "my-notify-address", order: 80, render: () => renderMyNotifyAddress() });
registerHomeSection({ id: "notify-addresses", order: 90, render: () => renderNotifyAddresses() });
registerWire({ id: "notifications.addresses", wire: wireNotifyAddresses });

registerRoute({
  path: "/notifications",
  area: "notifications",
  title: () => t("title"),
  render: () =>
    state.myNotifyAddress === null
      ? `${section({ heading: th("myHeading"), body: notice("note", th("unknown")) })}${renderNotifyAddresses()}`
      : `${renderMyNotifyAddress()}${renderNotifyAddresses()}`,
  menu: { order: 20, label: () => t("menu"), description: () => t("menuDescription") },
});
