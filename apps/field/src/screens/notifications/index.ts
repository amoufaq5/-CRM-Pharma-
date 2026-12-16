import { state } from "../../app/state.js";
import { registerRoute } from "../../router.js";
import { registerHomeSection, registerTabBadge, registerWire } from "../../shell/slots.js";
import { notice, section } from "../../ui/components.js";
import { renderMyNotifyAddress, renderNotifyAddresses, wireNotifyAddresses } from "./addresses.js";
import { t, th } from "./i18n.js";
import { ensureUnreadCount, inbox, loadInbox, renderInboxPage, wireInbox } from "./inbox.js";

/**
 * Notifications: the inbox (`/inbox`) with its unread count on the More tab, where a rep's
 * signals are emailed, and the administrator's list of who has no address.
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

/**
 * The inbox. Listed FIRST on More, and counted on the More tab itself: a notice is the app
 * asking for the rep's attention, and a list nobody is told has something in it is a list
 * nobody opens. Not a tab of its own — the five a phone fits are taken by a rep's every day.
 */
registerRoute({
  path: "/inbox",
  area: "notifications",
  title: () => t("inboxTitle"),
  render: (ctx) => renderInboxPage(ctx.now),
  load: async (ctx) => {
    inbox.unreadOnly = ctx.query.get("unread") === "1";
    await loadInbox();
  },
  wire: (_ctx, root) => wireInbox(root),
  menu: {
    order: 1,
    label: () => t("inboxMenu"),
    description: () =>
      inbox.unread !== null && inbox.unread > 0 ? t("inboxMenuUnread", { count: inbox.unread }) : t("inboxMenuDescription"),
  },
});

registerTabBadge({
  id: "notifications.unread",
  tabPath: "/more",
  count: () => inbox.unread,
  label: (count) => t("badgeLabel", { count }),
});

/** Keeps the badge current in the background: at most once a minute, never offline. */
registerWire({ id: "notifications.unread", wire: () => ensureUnreadCount(Date.now()) });
