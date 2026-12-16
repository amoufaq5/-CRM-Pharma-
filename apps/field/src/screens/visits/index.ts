import { authorId } from "../../app/names.js";
import { state } from "../../app/state.js";
import { here, registerRoute } from "../../router.js";
import { registerHomeSection, registerWire } from "../../shell/slots.js";
import { t } from "./i18n.js";
import { enterPlanDetail, renderPlanDetail, wirePlanDetail } from "./plan-detail.js";
import { enterPlans, renderPlans, wirePlans } from "./plans.js";
import { queuedVisits } from "./model.js";
import { loadProducts, loadToday, loadVisit, loadVisitList, visits } from "./store.js";
import { enterRepVisits, enterTeamAdherence, enterTeamPlans, renderRepVisits, renderTeamAdherence, renderTeamPlans, teamFilterOf, wireTeam } from "./team.js";
import { renderProducts, wireProducts } from "./products.js";
import { renderToday } from "./today.js";
import { enterVisitDetail, renderVisitDetail, wireVisitDetail } from "./visit-detail.js";
import { filterOf, renderVisitList, wireVisitList } from "./visit-list.js";
import { enterRecordForm, recordParams, renderRecordForm, wireRecordForm } from "./visit-record.js";

/**
 * Visits and call plans: the rep's day, the record of each call, the cycle's plan and how far
 * through it they are — and, for a manager, the approval queue and the territory review.
 *
 * No tab: the five a phone fits are taken, and the work these screens do starts from the Today
 * block at the top of the home screen, which links into all of them. The More screen lists the
 * three a rep opens on purpose; the team screens are reached from the plans screen and the Today
 * block, and only by somebody who manages anyone.
 */

// FIRST on the home screen (order 5, before the accounts' 10): it is what the rep came for.
registerHomeSection({ id: "visits.today", order: 5, render: renderToday });

/**
 * The Today block's data is read when the home screen is ENTERED — the home route belongs to
 * another area, so this wire watches for the arrival rather than adding a `load` there.
 */
let lastPath: string | null = null;
let lastOnline: boolean | null = null;
let lastQueued: number | null = null;
let lastMe: string | null = null;
registerWire({
  id: "visits.today",
  wire: () => {
    const path = here().path;
    const entered = path !== lastPath;
    lastPath = path;
    if (state.phase !== "ready") return;
    // What the server holds changed without the rep moving: the network came back (the list said
    // "you are offline" and stayed saying it), or the outbox handed a queued visit over (it left
    // the outbox, so it vanished from the list until the server's copy was read). Re-read the
    // screen being looked at, once per change.
    const queued = queuedVisits(state.outbox, authorId()).length;
    const cameOnline = lastOnline === false && state.online;
    const sent = lastQueued !== null && queued < lastQueued;
    lastOnline = state.online;
    lastQueued = queued;
    // Who "me" is arrives with the reference refresh, AFTER the first render of a fresh sign-in.
    // The Today block's cycle line needs it (which live plan is the rep's own), so a load that
    // ran before it found no plan, never read the adherence, and the block left the cycle out.
    const me = state.me?.repProfileId ?? null;
    const learnedMe = me !== null && me !== lastMe;
    lastMe = me;
    const changed = !entered && (cameOnline || sent || learnedMe);
    if (changed) visits.open.at = null;
    if (path === "/" && (entered || changed)) void loadToday(Date.now());
    else if (changed && path === "/visits") void loadVisitList();
    else if (changed && path.startsWith("/visits/") && path !== "/visits/new") void loadVisit(path.slice("/visits/".length));
  },
});

registerRoute({
  path: "/visits",
  area: "visits",
  title: () => t("visitsTitle"),
  render: (ctx) => renderVisitList(ctx.now),
  wire: (_ctx, root) => wireVisitList(root),
  load: async (ctx) => {
    visits.listFilter = filterOf(ctx.query.get("status"));
    await loadVisitList();
  },
  menu: { order: 25, label: () => t("visitsMenu"), description: () => t("visitsMenuDescription") },
});

registerRoute({
  path: "/visits/new",
  area: "visits",
  title: () => t("recordTitle"),
  render: (ctx) => renderRecordForm(recordParams(ctx.query), ctx.now),
  wire: (ctx, root) => wireRecordForm(recordParams(ctx.query), root),
  load: (ctx) => enterRecordForm(recordParams(ctx.query), ctx.query.toString(), ctx.now),
});

registerRoute({
  path: "/visits/:id",
  area: "visits",
  title: () => t("visitTitle"),
  render: (ctx) => renderVisitDetail(ctx.params["id"] ?? "", ctx.now),
  wire: (ctx, root) => wireVisitDetail(ctx.params["id"] ?? "", root),
  load: (ctx) => enterVisitDetail(ctx.params["id"] ?? ""),
});

registerRoute({
  path: "/plans",
  area: "visits",
  title: () => t("plansTitle"),
  render: (ctx) => renderPlans(ctx.now),
  wire: (_ctx, root) => wirePlans(root),
  load: () => enterPlans(),
  menu: { order: 26, label: () => t("plansMenu"), description: () => t("plansMenuDescription") },
});

registerRoute({
  path: "/plans/:id",
  area: "visits",
  title: () => t("planTitle"),
  render: (ctx) => renderPlanDetail(ctx.params["id"] ?? "", ctx.now),
  wire: (ctx, root) => wirePlanDetail(ctx.params["id"] ?? "", root),
  load: (ctx) => enterPlanDetail(ctx.params["id"] ?? ""),
});

registerRoute({
  path: "/products",
  area: "visits",
  title: () => t("productsTitle"),
  render: (ctx) => renderProducts(ctx.now),
  wire: (_ctx, root) => wireProducts(root),
  load: async () => {
    visits.productQuery = "";
    await loadProducts();
  },
  menu: { order: 27, label: () => t("productsMenu"), description: () => t("productsMenuDescription") },
});

registerRoute({
  path: "/team/plans",
  area: "visits",
  title: () => t("teamPlansTitle"),
  render: (ctx) => renderTeamPlans(ctx.now),
  wire: (ctx, root) => wireTeam(root, ctx),
  load: (ctx) => enterTeamPlans(teamFilterOf(ctx.query.get("status"))),
});

registerRoute({
  path: "/team/adherence",
  area: "visits",
  title: () => t("teamAdherenceTitle"),
  render: (ctx) => renderTeamAdherence(ctx.query.get("cycle"), ctx.now),
  wire: (ctx, root) => wireTeam(root, ctx),
  load: (ctx) => enterTeamAdherence(ctx.query.get("cycle"), ctx.now),
});

registerRoute({
  path: "/team/reps/:id/visits",
  area: "visits",
  title: () => t("repVisitsTitle"),
  render: (ctx) => renderRepVisits(ctx.params["id"] ?? "", ctx.now),
  wire: (ctx, root) => wireTeam(root, ctx),
  load: (ctx) => enterRepVisits(ctx.params["id"] ?? ""),
});
