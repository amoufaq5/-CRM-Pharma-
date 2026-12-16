import { authorId } from "../../app/names.js";
import { state } from "../../app/state.js";
import { here, registerRoute } from "../../router.js";
import { render } from "../../shell/render.js";
import { registerWire } from "../../shell/slots.js";
import { renderAccountMap, wireAccountMap } from "./accounts.js";
import { renderClaimDetail, wireClaimDetail } from "./detail.js";
import { renderClaimForm, wireClaimForm } from "./form.js";
import { renderHcpSpend, wireHcpSpend } from "./hcp-spend.js";
import { t } from "./i18n.js";
import { renderMinePage } from "./mine.js";
import { unsentClaims } from "./model.js";
import { expenses, loadAccountMap, loadCategories, loadDetail, loadHcpReport, loadMine, loadTeam } from "./state.js";
import { renderTeam, wireTeam } from "./team.js";

/**
 * Expense claims: a rep's own claims, the form and the receipt photo, a claim's progress through
 * the manager and the ERP; a manager's queue; Finance's account map; and compliance's spend per
 * healthcare professional (docs/ADR-0004).
 *
 * Everything is loaded when a screen is entered (`load`), not by the app-wide refresh: a rep who
 * never opens Expenses never asks for any of it.
 */

/** Read, then draw. A screen entered offline shows the phone's own claims and says it is offline. */
const andRender = (p: Promise<void>): Promise<void> => p.then(render, render);

registerRoute({
  path: "/expenses",
  area: "expenses",
  title: () => t("title"),
  render: () => renderMinePage(),
  load: () => andRender(Promise.all([loadMine(), loadCategories()]).then(() => undefined)),
  menu: { order: 5, label: () => t("menu"), description: () => t("menuDescription") },
});

registerRoute({
  path: "/expenses/new",
  area: "expenses",
  title: () => t("title"),
  render: (ctx) => renderClaimForm(ctx.query),
  wire: (_ctx, root) => wireClaimForm(root),
  load: (ctx) => {
    const corrects = ctx.query.get("corrects");
    return andRender(
      Promise.all([loadCategories(), ...(corrects !== null ? [loadDetail(corrects)] : [])]).then(() => undefined),
    );
  },
});

registerRoute({
  path: "/expenses/team",
  area: "expenses",
  title: () => t("teamHeading"),
  render: () => renderTeam(),
  wire: (_ctx, root) => wireTeam(root),
  load: () => andRender(loadTeam()),
});

registerRoute({
  path: "/expenses/accounts",
  area: "expenses",
  title: () => t("accountsHeading"),
  render: () => renderAccountMap(),
  wire: (_ctx, root) => wireAccountMap(root),
  load: () => (state.roles.includes("administrator") ? andRender(loadAccountMap()) : Promise.resolve()),
});

registerRoute({
  path: "/expenses/hcp-spend",
  area: "expenses",
  title: () => t("hcpReportHeading"),
  render: () => renderHcpSpend(),
  wire: (_ctx, root) => wireHcpSpend(root),
  load: () => (state.roles.includes("compliance") ? andRender(loadHcpReport()) : Promise.resolve()),
});

registerRoute({
  path: "/expenses/:id",
  area: "expenses",
  title: () => t("detailHeading"),
  render: (ctx) => renderClaimDetail(ctx.params["id"] ?? ""),
  wire: (ctx, root) => wireClaimDetail(ctx.params["id"] ?? "", root),
  load: (ctx) => {
    const id = ctx.params["id"] ?? "";
    // A claim still on the phone needs no read: the queue is its record until it lands.
    if (state.outbox.some((e) => e.kind === "expense" && e.id === id)) return Promise.resolve();
    return andRender(loadDetail(id));
  },
});

/**
 * A drain that LANDS a claim takes it out of the queue, and the server's copy is then the one to
 * show. The router's `load` runs once per visit, so without this a rep watching their unsent claim
 * would see it vanish when it was sent. Every render compares the unsent ids with the last ones
 * seen, and re-reads what left.
 */
registerWire({
  id: "expenses.landed",
  wire: () => {
    const now = new Set(unsentClaims(state.outbox, authorId()).map((u) => u.entry.id));
    const landed = [...expenses.unsentSeen].filter((id) => !now.has(id));
    expenses.unsentSeen = now;
    if (landed.length === 0 || !state.online) return;
    const path = here().path;
    if (!path.startsWith("/expenses")) return;
    const reads: Promise<void>[] = [loadMine()];
    for (const id of landed) if (path === `/expenses/${id}`) reads.push(loadDetail(id));
    void andRender(Promise.all(reads).then(() => undefined));
  },
});
