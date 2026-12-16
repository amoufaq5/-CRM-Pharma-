import {
  CountDetail,
  ExpiringHoldingList,
  LedgerList,
  ObligationHistoryList,
  ReconciliationList,
  SampleIssue,
  SampleIssueList,
  SampleUnitList,
  SignatureRecordList,
  TeamExposureList,
  TeamObligationList,
  SampleUnitHistory,
  confirmationsForLot,
  type ExpiringHolding,
  type LedgerEntry,
  type ObligationHistoryEntry,
  type Reconciliation,
  type SampleUnit,
  type SignatureRecord,
  type TeamExposure,
  type TeamObligation,
} from "@crm/client";

import { state } from "../../../app/state.js";
import { registerRoute, type RouteContext, type RouteDefinition } from "../../../router.js";
import { registerHomeSection } from "../../../shell/slots.js";
import { renderHandOverPage, wireHandOverPage } from "./hand-over.js";
import { t } from "./i18n.js";
import { renderIssuePage, renderIssues, wireIssuePage } from "./issues.js";
import { renderCustodyLinks, renderExpiring, renderLedger, renderTransferHistory } from "./ledger.js";
import { renderCountDetail, renderObligationHistory, renderSignatures, renderUnitHistory, renderUnits } from "./records.js";
import { fetchInto, remoteBody, view } from "./remote.js";
import {
  renderExposure,
  renderReconciliation,
  renderTeamExpiring,
  renderTeamIssue,
  renderTeamIssues,
  renderTeamLedger,
  renderTeamObligations,
  wireTeamIssue,
} from "./team.js";

/**
 * Custody records and the ERP side of receiving stock (0082–0084, ADR-0005).
 *
 * A sub-area of `samples` with its own catalog scope. Every screen is a ROUTE (the guide's rule
 * for new forms), and every list is fetched when its route is entered rather than added to the
 * shell's refresh — except the open issues and the controlled units, which a rep must be able
 * to act on with no signal and which are therefore in the reference cache.
 */

const EXPIRING_WITHIN_DAYS = 90;
const RETRY = "custody-retry";

/** A route whose error state's Retry button re-runs its own load. */
function route(def: RouteDefinition): void {
  registerRoute({
    ...def,
    wire: (ctx, root) => {
      root.querySelector(`#${RETRY}`)?.addEventListener("click", () => void def.load?.(ctx));
      def.wire?.(ctx, root);
    },
  });
}

const param = (ctx: RouteContext, name: string): string => ctx.params[name] ?? "";
const me = (): string | null => state.me?.repProfileId ?? null;

registerHomeSection({ id: "issues", order: 35, render: () => renderIssues(state.issues, state.outbox) });
registerHomeSection({ id: "custody-links", order: 45, render: () => renderCustodyLinks(state.counts) });

route({
  path: "/samples/issues/:id",
  area: "samples",
  title: () => t("issueTitle"),
  render: (ctx) => {
    const id = param(ctx, "id");
    const local = state.issues.find((i) => i.id === id);
    if (local !== undefined) return renderIssuePage(local, state.outbox);
    return remoteBody(view<SampleIssue>(`issue.${id}`), (issue) => renderIssuePage(issue, state.outbox), RETRY);
  },
  load: async (ctx) => {
    const id = param(ctx, "id");
    if (state.issues.some((i) => i.id === id)) return;
    await fetchInto(`issue.${id}`, `/v1/samples/issues/${encodeURIComponent(id)}`, SampleIssue, (issue) => issue);
  },
  wire: (_ctx, root) => wireIssuePage(root),
});

route({
  path: "/samples/hand-over/:lotId",
  area: "samples",
  title: () => t("handOverTitle"),
  render: (ctx) => {
    const lotId = param(ctx, "lotId");
    return renderHandOverPage(
      state.holdings.find((h) => h.lot_id === lotId),
      state.units,
      confirmationsForLot(state.outbox, lotId).length,
    );
  },
  wire: (_ctx, root) => wireHandOverPage(root),
});

const loadLedger = async (): Promise<void> =>
  fetchInto("ledger", "/v1/samples/ledger?limit=200", LedgerList, (b) => b.data);

route({
  path: "/samples/ledger",
  area: "samples",
  title: () => t("ledgerTitle"),
  render: () => remoteBody(view<readonly LedgerEntry[]>("ledger"), (rows) => renderLedger(rows, me()), RETRY),
  load: loadLedger,
});

route({
  path: "/samples/transfers/history",
  area: "samples",
  title: () => t("transfersTitle"),
  render: () => remoteBody(view<readonly LedgerEntry[]>("ledger"), (rows) => renderTransferHistory(rows, me()), RETRY),
  load: loadLedger,
});

route({
  path: "/samples/expiring",
  area: "samples",
  title: () => t("expiringTitle"),
  render: () =>
    remoteBody(view<readonly ExpiringHolding[]>("expiring"), (rows) => renderExpiring(rows, EXPIRING_WITHIN_DAYS), RETRY),
  load: () =>
    fetchInto("expiring", `/v1/samples/expiring?withinDays=${EXPIRING_WITHIN_DAYS}`, ExpiringHoldingList, (b) => b.data),
});

route({
  path: "/samples/counts/:id",
  area: "samples",
  title: () => t("countTitle"),
  render: (ctx) => remoteBody(view<CountDetail>(`count.${param(ctx, "id")}`), renderCountDetail, RETRY),
  load: (ctx) =>
    fetchInto(`count.${param(ctx, "id")}`, `/v1/samples/counts/${encodeURIComponent(param(ctx, "id"))}`, CountDetail, (c) => c),
});

route({
  path: "/samples/obligations/:lotId",
  area: "samples",
  title: () => t("obligationTitle"),
  render: (ctx) => remoteBody(view<readonly ObligationHistoryEntry[]>(`obligation.${param(ctx, "lotId")}.${ctx.query.get("rep") ?? ""}`), renderObligationHistory, RETRY),
  load: (ctx) => {
    const rep = ctx.query.get("rep");
    const path = `/v1/samples/obligations/${encodeURIComponent(param(ctx, "lotId"))}/history${
      rep !== null ? `?repProfileId=${encodeURIComponent(rep)}` : ""
    }`;
    return fetchInto(`obligation.${param(ctx, "lotId")}.${rep ?? ""}`, path, ObligationHistoryList, (b) => b.data);
  },
});

route({
  path: "/samples/disbursements/:id/signatures",
  area: "samples",
  title: () => t("signaturesTitle"),
  render: (ctx) => remoteBody(view<readonly SignatureRecord[]>(`signatures.${param(ctx, "id")}`), renderSignatures, RETRY),
  load: (ctx) =>
    fetchInto(
      `signatures.${param(ctx, "id")}`,
      `/v1/samples/disbursements/${encodeURIComponent(param(ctx, "id"))}/signature`,
      SignatureRecordList,
      (b) => b.data,
    ),
});

route({
  path: "/samples/units",
  area: "samples",
  title: () => t("unitsTitle"),
  // Offline, the cached units are the answer: a rep at a clinic desk needs to see which
  // serials they hold more than they need the very latest list.
  render: () => {
    const remote = view<readonly SampleUnit[]>("units");
    return remote.status === "ready" && remote.data !== null ? renderUnits(remote.data) : renderUnits(state.units);
  },
  load: () => fetchInto("units", "/v1/samples/units", SampleUnitList, (b) => b.data),
});

route({
  path: "/samples/units/:id",
  area: "samples",
  title: () => t("unitHistoryTitle"),
  render: (ctx) => remoteBody(view<SampleUnitHistory>(`unit.${param(ctx, "id")}`), renderUnitHistory, RETRY),
  load: (ctx) =>
    fetchInto(`unit.${param(ctx, "id")}`, `/v1/samples/units/${encodeURIComponent(param(ctx, "id"))}/history`, SampleUnitHistory, (b) => b),
});

// ---- a manager's view -----------------------------------------------------------

const TEAM_PARTS = ["team.exposure", "team.expiring", "team.obligations", "team.issues", "team.reconciliation"] as const;

route({
  path: "/team/samples",
  area: "samples",
  title: () => t("teamTitle"),
  render: (ctx) =>
    [
      remoteBody(view<readonly SampleIssue[]>("team.issues"), renderTeamIssues, RETRY),
      remoteBody(view<readonly Reconciliation[]>("team.reconciliation"), renderReconciliation, RETRY),
      remoteBody(view<readonly TeamExposure[]>("team.exposure"), (rows) => renderExposure(rows, ctx.now), RETRY),
      remoteBody(view<readonly ExpiringHolding[]>("team.expiring"), renderTeamExpiring, RETRY),
      remoteBody(view<readonly TeamObligation[]>("team.obligations"), renderTeamObligations, RETRY),
    ].join(""),
  load: async () => {
    await Promise.all([
      fetchInto(TEAM_PARTS[0], "/v1/team/samples/exposure", TeamExposureList, (b) => b.data),
      fetchInto(TEAM_PARTS[1], `/v1/team/samples/expiring?withinDays=${EXPIRING_WITHIN_DAYS}`, ExpiringHoldingList, (b) => b.data),
      fetchInto(TEAM_PARTS[2], "/v1/team/samples/obligations", TeamObligationList, (b) => b.data),
      fetchInto(TEAM_PARTS[3], "/v1/team/samples/issues", SampleIssueList, (b) => b.data),
      fetchInto(TEAM_PARTS[4], "/v1/team/samples/reconciliation", ReconciliationList, (b) => b.data),
    ]);
  },
  menu: { order: 25, label: () => t("teamMenu"), description: () => t("teamMenuDescription") },
});

route({
  path: "/team/samples/ledger/:repId",
  area: "samples",
  title: () => t("teamLedgerTitle"),
  render: (ctx) =>
    remoteBody(view<readonly LedgerEntry[]>(`team.ledger.${param(ctx, "repId")}`), (rows) => renderTeamLedger(rows, param(ctx, "repId")), RETRY),
  load: (ctx) =>
    fetchInto(
      `team.ledger.${param(ctx, "repId")}`,
      `/v1/team/samples/ledger?rep=${encodeURIComponent(param(ctx, "repId"))}`,
      LedgerList,
      (b) => b.data,
    ),
});

route({
  path: "/team/samples/issues/:id",
  area: "samples",
  title: () => t("teamIssueTitle"),
  render: (ctx) =>
    remoteBody(
      view<readonly SampleIssue[]>("team.issues"),
      (rows) => renderTeamIssue(rows.find((i) => i.id === param(ctx, "id"))),
      RETRY,
    ),
  load: () => fetchInto("team.issues", "/v1/team/samples/issues", SampleIssueList, (b) => b.data),
  wire: (_ctx, root) => wireTeamIssue(root),
});
