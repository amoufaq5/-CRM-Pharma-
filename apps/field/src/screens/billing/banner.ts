import { isAdministrator } from "../../app/roles.js";
import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { href } from "../../router.js";
import { notice, section } from "../../ui/components.js";
import { th } from "./i18n.js";
import { standing } from "./state.js";

/**
 * The company's subscription, on every signed-in screen, while it is not in good standing.
 *
 * What a rep is owed when the company has not paid: that it is not their fault, that what they
 * record is KEPT and sent the moment it is paid (the queue is held, never rejected — `hold` in
 * `@crm/client`), how long reads last, and who can fix it. Nothing at all while the company is fine.
 */
export function renderBillingBanner(): string {
  const s = standing();
  if (s === null) return "";
  const pending = state.outbox.filter((e) => e.state === "pending").length;
  const heading = s.access === "read_only" ? th("bannerReadOnlyHeading") : th("bannerBlockedHeading");
  const lead =
    s.access === "blocked"
      ? th("bannerBlocked")
      : s.graceEndsAt !== null
        ? th("bannerReadOnly", { date: formatDate(s.graceEndsAt) })
        : th("bannerReadOnlyUndated");
  const kept = pending > 0 ? th("bannerKept", { count: pending }) : th("bannerKeptNone");
  const who = isAdministrator() ? `<a href="${href("/admin/billing")}">${th("bannerAdmin")}</a>` : th("bannerRep");
  return section({
    id: "billing-banner",
    heading: heading,
    body: `${notice(s.access === "blocked" ? "error" : "warn", lead)}${notice("note", `${kept} ${who}`)}`,
  });
}
