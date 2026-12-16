import { registerRoute } from "../../router.js";
import { registerHomeSection, registerWire } from "../../shell/slots.js";
import { notice, section } from "../../ui/components.js";
import { t, th } from "./i18n.js";
import { renderRepPage, renderTeamErpPage, renderTeamHome, renderTeamPage, wireTeam } from "./screens.js";
import { ensureRoster, isManager, loadRoster, loadTeamFailed, team } from "./state.js";

/**
 * The manager's team: the roster as the first thing on their Today screen, each rep's page, and
 * the team's failed ERP writes.
 *
 * Shown only to somebody the territory hierarchy puts reps under. There is no "manager" role to
 * check, so the server's roster is the test (see `state.ts`); a rep's app is unchanged.
 *
 * Home order 5 — above the accounts (10). For a manager the team IS the day's work, and the
 * section is absent for everybody else, so a rep's screen does not move.
 */
registerHomeSection({ id: "team", order: 5, render: () => renderTeamHome() });

/** Re-asks the roster in the background, throttled; and wires the retry buttons. */
registerWire({
  id: "team",
  wire: (root) => {
    ensureRoster(Date.now());
    wireTeam(root);
  },
});

/** A screen reached by a deep link by somebody who supervises nobody says so, plainly. */
const notForYou = (): string => section({ body: notice("note", th("rosterEmpty")) });

registerRoute({
  path: "/team",
  area: "team",
  title: () => t("title"),
  render: (ctx) => renderTeamPage(ctx.now),
  load: async () => {
    await loadRoster();
    if (isManager()) await loadTeamFailed();
  },
  wire: (_ctx, root) => {
    root.querySelector<HTMLButtonElement>("#team-refresh")?.addEventListener("click", () => {
      void (async () => {
        await loadRoster();
        if (isManager()) await loadTeamFailed();
      })();
    });
  },
  menu: { order: 5, label: () => t("menu"), description: () => t("menuDescription"), visible: isManager },
});

registerRoute({
  path: "/team/reps/:id",
  area: "team",
  title: () => t("repTitle"),
  render: (ctx) => renderRepPage(ctx.params["id"] ?? ""),
  load: async () => {
    await loadRoster();
    if (isManager()) await loadTeamFailed();
  },
});

registerRoute({
  path: "/team/erp-writes",
  area: "team",
  title: () => t("teamErpTitle"),
  // "Not for you" only once the roster has ANSWERED empty: before that, it is a loading screen.
  render: () => (team.roster.status === "ok" && !isManager() ? notForYou() : renderTeamErpPage()),
  load: async () => {
    await loadRoster();
    if (isManager()) await loadTeamFailed();
  },
});
