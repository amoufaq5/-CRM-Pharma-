import { href } from "../../router.js";
import { escapeHtml } from "../../ui/html.js";
import { th } from "./i18n.js";

/**
 * The way into a doctor's place page from another area's list (accounts/). One function, so the
 * other area's change is a single call and not a copy of this area's path and wording.
 */
export function placesLinkFor(erpAccountId: string): string {
  return `<a class="button secondary" href="${escapeHtml(href("/places/accounts/:id", { id: erpAccountId }))}">${th("accountLink")}</a>`;
}
