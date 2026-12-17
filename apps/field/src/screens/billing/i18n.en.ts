import type { Catalog } from "../../i18n/index.js";

export const en = {
  // The banner every signed-in screen shows while the company's subscription is not in good standing.
  bannerReadOnlyHeading: "The CRM is read-only",
  bannerReadOnly:
    "Your company's CRM subscription has lapsed. You can still see everything until {date}; after that the CRM is blocked until it is paid.",
  bannerReadOnlyUndated: "Your company's CRM subscription has lapsed, so nothing can be changed until it is paid.",
  bannerBlockedHeading: "The CRM is blocked",
  bannerBlocked: "Your company's CRM subscription is not active, so the CRM cannot be used until it is paid.",
  bannerKept: {
    one: "{count} record you made is kept on this phone and is sent as soon as the subscription is paid. Nothing is lost.",
    other: "{count} records you made are kept on this phone and are sent as soon as the subscription is paid. Nothing is lost.",
  },
  bannerKeptNone: "Anything you record is kept on this phone and sent as soon as the subscription is paid.",
  bannerAdmin: "Open Billing to see why and pay",
  bannerRep: "Ask an administrator to pay the subscription.",

  // The administrator's screen.
  menu: "Billing",
  menuDescription: "The CRM plan, how many people can sign in against it, and paying.",
  title: "Billing",
  forAdministrators: "This screen is for administrators. Ask one of them about the company's subscription.",
  notConfigured: "Billing is not turned on for this deployment, so the CRM is not counted or charged here.",
  unreadable: "The server's answer was not the shape this app expects. Update the app, or tell an administrator.",
  serverSaid: "The server said: {detail}",
  noNetwork: "No network, so the server could not be asked.",

  planHeading: "Plan",
  planName: "Pharma CRM",
  bandUpTo: { one: "Up to {count} user", other: "Up to {count} users" },
  bandQuoted: "Quoted plan",
  priceMonth: "{amount} per month",
  priceYear: "{amount} per year (ten months' price)",
  priceQuoted: "Price as quoted",
  noPlan: "The company's subscription carries no CRM line yet.",
  renews: "Renews {date}",
  // The free first month, for a company that added the CRM to a subscription it already paid for.
  freeMonthHeading: "First month free, until {date}.",
  freeMonthThen: "Nothing is charged for the CRM until then; after it, the CRM is charged with the rest of your subscription.",
  freeMonthThenMonth:
    "Nothing is charged for the CRM until then. After it, the rest of that month is invoiced at {amount} per month, and the CRM renews with the rest of your subscription.",
  freeMonthThenYear:
    "Nothing is charged for the CRM until then. After it, the rest of your subscription's year is invoiced at {amount} per year, and the CRM renews with the rest of your subscription.",
  freeMonthEnded: "The first month was free, until {date}. {amount} was invoiced for {from} to {to}.",
  freeMonthOver: "The first month was free, until {date}.",

  usersHeading: "People who can sign in",
  usersOf: "{count} of {cap}",
  usersUncapped: "{count}",
  usersOver: "More people can sign in than this plan covers. The plan moves up automatically and the administrators are told; nobody is refused.",
  usersNote: "Counted: every enabled CRM login — reps, managers and administrators. A disabled login is not counted, and neither is the CRM's own connection to the ERP.",

  statusHeading: "Status",
  status_trialing: "Trial",
  status_active: "Active",
  status_past_due: "Payment overdue",
  status_canceled: "Canceled",
  status_unpaid: "Unpaid",
  status_paused: "Paused",
  status_incomplete: "Incomplete",
  status_incomplete_expired: "Expired",
  statusNone: "Being set up",
  trialEnds: "Trial ends {date}",
  access_full: "Everything works.",
  access_read_only: "Read-only until {date}: nothing can be changed, and queued records wait on each phone.",
  access_blocked: "Blocked: nobody can use the CRM until the subscription is paid.",
  provisioning: "The CRM line is still being set up in Stripe; the company has full access meanwhile.",
  setupFailed: "Last attempt to set it up failed ({attempts}): {reason}",

  portal: "Pay or change the plan",
  portalNote: "Opens Stripe's billing portal, where the card, the invoices and the plan are managed.",
  portalUnavailable: "The billing portal is not offered on this deployment.",
  portalOpening: "Opening the billing portal…",
} satisfies Catalog;
