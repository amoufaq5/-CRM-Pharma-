import { isAdministrator } from "../../app/roles.js";
import { state } from "../../app/state.js";
import { formatCurrency, formatDate } from "../../i18n/format.js";
import { actions, button, errorState, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { billing, loadSummary, openPortal, type BillingSummary } from "./state.js";

/**
 * Administration → Billing (0120, docs/ADR-0010): the company's CRM plan, the people counted
 * against its band, the trial, the status, and the way to Stripe's billing portal.
 *
 * It says only what the server said. Prices are the accepted model's list prices for the band the
 * server reported, not an invoice — the invoice is in the portal.
 */

type Configured = Extract<BillingSummary, { configured: true }>;

function statusLabel(status: string | null): string {
  switch (status) {
    case "trialing":
      return th("status_trialing");
    case "active":
      return th("status_active");
    case "past_due":
      return th("status_past_due");
    case "canceled":
      return th("status_canceled");
    case "unpaid":
      return th("status_unpaid");
    case "paused":
      return th("status_paused");
    case "incomplete":
      return th("status_incomplete");
    case "incomplete_expired":
      return th("status_incomplete_expired");
    default:
      return th("statusNone");
  }
}

function renderPlan(s: Configured): string {
  const p = s.plan;
  if (p === null) return section({ heading: th("planHeading"), body: notice("note", th("noPlan")) });
  const band = p.maxUsers !== null && p.band !== "quoted" ? th("bandUpTo", { count: p.maxUsers }) : th("bandQuoted");
  const price =
    p.monthlyUsd === null
      ? th("priceQuoted")
      : p.interval === "year"
        ? th("priceYear", { amount: formatCurrency(p.monthlyUsd * 10, "USD") })
        : th("priceMonth", { amount: formatCurrency(p.monthlyUsd, "USD") });
  const meta = [price];
  if (p.renewsAt !== null) meta.push(th("renews", { date: formatDate(p.renewsAt) }));
  return section({ heading: th("planHeading"), body: `${list([listItem({ name: `${th("planName")} · ${band}`, meta })])}${renderFreeMonth(s)}` });
}

/**
 * The free first month of a company that added the CRM to a subscription it already pays for
 * (docs/ADR-0011): while it lasts, its end and what happens then; once it is over, what was invoiced
 * for the rest of that period. A new company's trial is the status section's, not this.
 */
function renderFreeMonth(s: Configured): string {
  const fm = s.freeMonth ?? null;
  if (fm === null) return "";
  const until = formatDate(fm.freeUntil);
  if (fm.open) {
    const p = s.plan;
    const then =
      p === null || p.monthlyUsd === null
        ? th("freeMonthThen")
        : th(p.interval === "year" ? "freeMonthThenYear" : "freeMonthThenMonth", {
            amount: formatCurrency(p.interval === "year" ? p.monthlyUsd * 10 : p.monthlyUsd, "USD"),
          });
    return notice("good", `<strong>${th("freeMonthHeading", { date: until })}</strong> ${then}`);
  }
  if (fm.status === "settled" && fm.chargedCents !== null && fm.chargedCents > 0 && fm.chargedFrom !== null && fm.chargedUntil !== null) {
    return notice(
      "note",
      th("freeMonthEnded", {
        date: until,
        amount: formatCurrency(fm.chargedCents / 100, "USD"),
        from: formatDate(fm.chargedFrom),
        to: formatDate(fm.chargedUntil),
      }),
    );
  }
  return notice("note", th("freeMonthOver", { date: until }));
}

function renderUsers(s: Configured): string {
  const cap = s.plan?.maxUsers ?? null;
  const count = cap !== null ? th("usersOf", { count: s.users, cap }) : th("usersUncapped", { count: s.users });
  const meter =
    cap !== null
      ? `<progress class="billing-meter" max="${String(cap)}" value="${String(Math.min(s.users, cap))}" aria-label="${escapeHtml(t("usersHeading"))}"></progress>`
      : "";
  return section({
    heading: th("usersHeading"),
    body: `<p class="billing-count"><strong>${count}</strong></p>${meter}${s.overBand ? notice("warn", th("usersOver")) : ""}${notice("note", th("usersNote"))}`,
  });
}

function renderStatus(s: Configured): string {
  const lines: string[] = [`<p><strong>${statusLabel(s.status)}</strong></p>`];
  if (s.trialEnd !== null && s.status === "trialing") lines.push(notice("note", th("trialEnds", { date: formatDate(s.trialEnd) })));
  if (s.reason === "provisioning") lines.push(notice("note", th("provisioning")));
  if (s.access === "full") lines.push(notice("good", th("access_full")));
  if (s.access === "read_only") lines.push(notice("warn", th("access_read_only", { date: s.graceEndsAt !== null ? formatDate(s.graceEndsAt) : "—" })));
  if (s.access === "blocked") lines.push(notice("error", th("access_blocked")));
  if (s.trialStep !== null && s.trialStep.lastError !== null && (s.trialStep.status === "pending" || s.trialStep.status === "customer_created")) {
    lines.push(notice("note", th("setupFailed", { attempts: s.trialStep.attempts, reason: s.trialStep.lastError })));
  }
  return section({ heading: th("statusHeading"), body: lines.join("") });
}

function renderPortal(s: Configured): string {
  if (!s.portalAvailable) return section({ body: notice("note", th("portalUnavailable")) });
  return section({
    body: `${notice("note", th("portalNote"))}${actions(button({ id: "billing-portal", label: th("portal"), disabled: billing.portalBusy || !state.online }))}`,
  });
}

export function renderBillingScreen(): string {
  if (!isAdministrator()) return section({ body: notice("note", th("forAdministrators")) });
  const s = billing.summary;
  if (s === null) {
    if (!state.online) return offlineState();
    if (billing.summaryError !== null) {
      const msg = billing.summaryError === "unreadable" ? th("unreadable") : billing.summaryError === "network" ? th("noNetwork") : th("serverSaid", { detail: billing.summaryError });
      return errorState(msg, "billing-retry");
    }
    return loadingState();
  }
  if (!s.configured) return section({ body: notice("note", th("notConfigured")) });
  return `${renderStatus(s)}${renderPlan(s)}${renderUsers(s)}${renderPortal(s)}`;
}

export function wireBillingScreen(root: HTMLElement): void {
  root.querySelector("#billing-retry")?.addEventListener("click", () => void loadSummary());
  root.querySelector("#billing-portal")?.addEventListener("click", () => {
    say("good", t("portalOpening"));
    void openPortal().then((err) => {
      if (err === null) return;
      say("error", err === "unreadable" ? t("unreadable") : err === "network" ? t("noNetwork") : t("serverSaid", { detail: err }));
    });
  });
}
