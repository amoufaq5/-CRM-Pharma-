import {
  IssueLotBody,
  IssueResolveBody,
  ISSUE_RESOLUTIONS,
  type ExpiringHolding,
  type LedgerEntry,
  type Reconciliation,
  type SampleIssue,
  type TeamExposure,
  type TeamObligation,
} from "@crm/client";

import { mintId } from "../../../app/names.js";
import { runtime } from "../../../app/runtime.js";
import { state } from "../../../app/state.js";
import { ago, formatDate, formatDateTime, formatDecimal } from "../../../i18n/format.js";
import { href, navigate } from "../../../router.js";
import { render } from "../../../shell/render.js";
import { actions, button, emptyState, list, listItem, notice, section } from "../../../ui/components.js";
import { escapeHtml } from "../../../ui/html.js";
import { say } from "../../../ui/toast.js";
import { t, th, thk, tk } from "./i18n.js";
import { teamIssueStanding } from "./issues.js";
import { ledgerLot, ledgerWhat } from "./ledger.js";
import { facts, linkButton, parseSerials, serialsField, signedQuantity } from "./parts.js";
import { forget } from "./remote.js";
import { shortfallLine, stockRefusalText } from "../../erp/stock-refusal.js";

/**
 * A manager's view of the team's sample custody: whose bag has gone longest without a count,
 * what is about to expire in it, what must be disposed of, which deliveries need a decision,
 * and where the CRM and the ERP disagree.
 *
 * Every manager action here — naming a lot, resolving a dispute — needs a network and says so:
 * it is a decision about somebody else's custody, made at a desk, and queueing it on a device
 * would let it land after the rep has already acted on the old state.
 */

export function renderExposure(rows: readonly TeamExposure[], now: number): string {
  if (rows.length === 0) return section({ heading: th("exposureHeading"), body: emptyState(th("teamEmpty")) });
  return section({
    heading: th("exposureHeading"),
    body: list(
      rows.map((r) =>
        listItem({
          name: escapeHtml(r.display_name),
          meta: [
            th("exposureMeta", {
              lots: r.lots_held,
              onHand: formatDecimal(r.units_on_hand),
              inTransit: formatDecimal(r.units_in_transit),
            }),
            r.last_counted_at !== null
              ? th("lastCounted", { ago: ago(new Date(r.last_counted_at).getTime(), now) })
              : th("neverCounted"),
            ...(r.expired_lots > 0 ? [th("expiredLots", { count: r.expired_lots })] : []),
          ],
          ...(r.expired_lots > 0 || r.last_counted_at === null ? { metaTone: "error" as const } : {}),
          actions: linkButton(href("/team/samples/ledger/:repId", { repId: r.rep_profile_id }), th("ledger")),
        }),
      ),
    ),
  });
}

export function renderTeamExpiring(rows: readonly ExpiringHolding[]): string {
  if (rows.length === 0) return section({ heading: th("teamExpiringHeading"), body: emptyState(th("teamExpiringEmpty")) });
  return section({
    heading: th("teamExpiringHeading"),
    body: list(
      rows.map((r) =>
        listItem({
          name: `${escapeHtml(r.display_name ?? "")} · <bdi>${escapeHtml(r.lot_number)}</bdi>`,
          meta: th(r.days_remaining <= 0 ? "expiredMeta" : "expiringMeta", {
            quantity: formatDecimal(r.quantity_on_hand),
            date: formatDate(r.expiry_date),
            count: Math.max(0, r.days_remaining),
          }),
          ...(r.days_remaining <= 14 ? { metaTone: "error" as const } : {}),
        }),
      ),
    ),
  });
}

export function renderTeamObligations(rows: readonly TeamObligation[]): string {
  if (rows.length === 0) return section({ heading: th("teamObligationsHeading"), body: emptyState(th("teamObligationsEmpty")) });
  return section({
    heading: th("teamObligationsHeading"),
    body: list(
      rows.map((o) =>
        listItem({
          name: `${escapeHtml(o.display_name)} · <bdi>${escapeHtml(o.lot_number)}</bdi>`,
          meta: th(o.days_overdue > 0 ? "teamObligationOverdue" : "teamObligationDue", {
            quantity: formatDecimal(o.quantity_on_hand),
            date: formatDate(o.due_by),
            count: Math.abs(o.days_overdue),
          }),
          ...(o.days_overdue > 0 ? { metaTone: "error" as const } : {}),
          actions: linkButton(
            href("/samples/obligations/:lotId", { lotId: o.lot_id }, { rep: o.rep_profile_id }),
            th("obligationHistory"),
          ),
        }),
      ),
    ),
  });
}

export function renderTeamIssues(rows: readonly SampleIssue[]): string {
  const needing = rows.filter((i) => i.status === "disputed" || i.status === "awaiting_lot" || i.status === "awaiting_receipt");
  if (needing.length === 0) return section({ heading: th("teamIssuesHeading"), body: emptyState(th("teamIssuesEmpty")) });
  return section({
    heading: th("teamIssuesHeading"),
    body: list(
      needing.map((i) =>
        listItem({
          name: `${escapeHtml(i.rep_name)} · ${escapeHtml(i.erp_item_id)}${i.lot_number !== null ? ` · <bdi>${escapeHtml(i.lot_number)}</bdi>` : ""}`,
          meta: [th("issueTeamMeta", { quantity: formatDecimal(i.quantity), date: formatDate(i.issued_at) }), escapeHtml(teamIssueStanding(i))],
          ...(i.status === "disputed" ? { metaTone: "error" as const } : {}),
          ...(i.status === "awaiting_receipt"
            ? {}
            : {
                actions: linkButton(
                  href("/team/samples/issues/:id", { id: i.id }),
                  th(i.status === "disputed" ? "resolve" : "nameLot"),
                  "primary",
                ),
              }),
        }),
      ),
    ),
  });
}

/** The last reconciliation of each rep's bag against their ERP location. */
/**
 * The kinds this build has words for. The server's `detail` is an English sentence for the
 * log and the notification; the screen composes its own from the finding's fields, in the
 * reader's language, and shows `detail` only for a kind a newer server added.
 */
const KNOWN_FINDINGS: ReadonlySet<string> = new Set([
  "balance_differs",
  "issue_unconfirmed",
  "issue_awaiting_lot",
  "issue_disputed",
  "issue_unpaired",
  "erp_refused_stock_insufficient",
  "erp_refused_stock_movement",
  "declared_receipt",
  "disbursement_differs",
  "destruction_differs",
  "write_off_differs",
  "count_adjustment_differs",
  "count_adjustment_not_delivered",
  "exit_not_mirrored",
  "location_disagrees",
  "tracking_disagrees",
]);

export function findingLine(f: Reconciliation["findings"][number]): string {
  const item = f.erp_item_id !== null ? ` · <bdi>${escapeHtml(f.erp_item_id)}</bdi>` : "";
  if (!KNOWN_FINDINGS.has(f.kind)) return `${escapeHtml(f.kind)}${item} — ${escapeHtml(f.detail)}`;
  const label = `${escapeHtml(tk(`finding_${f.kind}`))}${item}`;
  if (f.kind === "balance_differs" && f.erp_quantity !== undefined && f.crm_quantity !== undefined) {
    return `${label} — ${th("findingBalance", {
      erp: formatDecimal(f.erp_quantity),
      crm: formatDecimal(f.crm_quantity),
      pending: formatDecimal(f.pending_quantity ?? "0"),
    })}`;
  }
  if (
    (f.kind === "disbursement_differs" ||
      f.kind === "destruction_differs" ||
      f.kind === "write_off_differs" ||
      f.kind === "count_adjustment_differs") &&
    f.erp_quantity !== undefined
  ) {
    return `${label} — ${th("findingExit", {
      erp: formatDecimal(f.erp_quantity),
      crm: formatDecimal(f.crm_quantity ?? "0"),
      pending: formatDecimal(f.pending_quantity ?? "0"),
    })}`;
  }
  if (f.kind === "erp_refused_stock_insufficient" && f.shortfall !== undefined) {
    return `${label} — ${shortfallLine(f.shortfall)}`;
  }
  if (f.kind === "count_adjustment_not_delivered") {
    if (f.shortfall !== undefined) return `${label} — ${shortfallLine(f.shortfall)}`;
    const refusal = f.refusal_code !== undefined ? stockRefusalText(f.refusal_code) : null;
    return `${label} — ${escapeHtml(refusal ?? tk("countAdjustmentNotDelivered"))}`;
  }
  if (f.kind === "erp_refused_stock_movement" && f.refusal_code !== undefined) {
    return `${label} — ${escapeHtml(stockRefusalText(f.refusal_code) ?? f.detail)}`;
  }
  if (f.kind === "exit_not_mirrored" && f.unmirrored_reason !== undefined) {
    return `${label} — ${escapeHtml(tk(`unmirrored_${f.unmirrored_reason}`))}`;
  }
  if (f.kind === "location_disagrees" && f.override_location_id !== undefined && f.erp_location_id !== undefined) {
    return `${label} — ${th("findingLocation", { override: f.override_location_id, erp: f.erp_location_id })}`;
  }
  if (f.kind === "tracking_disagrees" && f.lot_number !== undefined) {
    return `${label} — ${th(f.controlled === true ? "findingTrackingControlled" : "findingTrackingSerial", {
      lot: f.lot_number,
      tracking: tk(`tracking_${f.erp_tracking ?? "unknown"}`),
    })}`;
  }
  return label;
}

export function renderReconciliation(rows: readonly Reconciliation[]): string {
  if (rows.length === 0) return section({ heading: th("reconciliationHeading"), body: emptyState(th("reconciliationEmpty")) });
  return section({
    heading: th("reconciliationHeading"),
    body: `${notice("note", th("reconciliationNote"))}${list(
      rows.map((r) =>
        listItem({
          name: `${escapeHtml(r.display_name)} · ${th(r.difference_count === 0 ? "reconciled" : "differences", { count: r.difference_count })}`,
          meta: [
            th("reconciledAt", { date: formatDateTime(r.run_at) }),
            ...r.findings.map(findingLine),
          ],
          ...(r.difference_count > 0 ? { metaTone: "error" as const } : {}),
        }),
      ),
    )}`,
  });
}

/** One rep's ledger, for an audit. */
export function renderTeamLedger(entries: readonly LedgerEntry[], repProfileId: string): string {
  if (entries.length === 0) return section({ body: emptyState(th("ledgerEmpty")) });
  return section({
    heading: th("ledgerHeading", { count: entries.length }),
    body: list(
      entries.map((e) =>
        listItem({
          name: `<bdi>${escapeHtml(ledgerLot(e))}</bdi> · ${escapeHtml(ledgerWhat(e, repProfileId))}`,
          meta: th("ledgerMeta", {
            quantity: signedQuantity(e.kind, e.rep_profile_id === repProfileId, formatDecimal(e.quantity)),
            date: formatDate(e.occurred_at),
          }),
          ...(e.kind === "disbursement"
            ? { actions: linkButton(href("/samples/disbursements/:id/signatures", { id: e.id }), th("signatures")) }
            : {}),
        }),
      ),
    ),
  });
}

/** A manager's decision about one issue: name its lot, or settle a dispute. */
export function renderTeamIssue(issue: SampleIssue | undefined): string {
  if (issue === undefined) return section({ body: emptyState(th("issueNotHere")) });
  const rows: [string, string][] = [
    [th("rep"), escapeHtml(issue.rep_name)],
    [th("item"), escapeHtml(issue.erp_item_id)],
    [th("lot"), issue.lot_number !== null ? `<bdi>${escapeHtml(issue.lot_number)}</bdi>` : th("lotNotNamed")],
    [th("quantityIssued"), escapeHtml(formatDecimal(issue.quantity))],
    [th("issuedOn"), escapeHtml(formatDate(issue.issued_at))],
    [th("standing"), escapeHtml(teamIssueStanding(issue))],
  ];
  if (issue.discrepancy_kind !== null) {
    rows.push([th("repReported"), escapeHtml(tk(`kind_${issue.discrepancy_kind}`))]);
    rows.push([th("receivedQuantity"), escapeHtml(formatDecimal(issue.discrepancy_received_quantity ?? "0"))]);
    if (issue.observed_lot_number !== null) rows.push([th("observedLot"), `<bdi>${escapeHtml(issue.observed_lot_number)}</bdi>`]);
    if (issue.observed_expiry_date !== null) rows.push([th("observedExpiry"), escapeHtml(formatDate(issue.observed_expiry_date))]);
    const observed = issue.observed_serials ?? [];
    if (observed.length > 0) rows.push([th("serialsReported"), escapeHtml(observed.join(", "))]);
    if (issue.discrepancy_note !== null) rows.push([th("repNote"), escapeHtml(issue.discrepancy_note)]);
  }
  const parts = [section({ heading: th("issueHeading"), body: facts(rows) })];
  if (!state.online) parts.push(section({ body: notice("warn", th("managerNeedsNetwork")) }));
  if (issue.status === "awaiting_lot") {
    parts.push(
      section({
        heading: th("nameLotHeading"),
        body: `<form id="team-lot-form" data-issue="${escapeHtml(issue.id)}">
          <div class="row">
            <label>${th("lot")}<input name="lotNumber" type="text" dir="ltr" maxlength="64" autocomplete="off" /></label>
            <label>${th("expiry")}<input name="expiryDate" type="date" dir="ltr" /></label>
          </div>
          <label>${th("materialKind")}
            <select name="materialKind">
              <option value="drug_sample">${th("drugSample")}</option>
              <option value="promo_material">${th("promoMaterial")}</option>
            </select>
          </label>
          <label class="check"><input type="checkbox" name="controlled" value="yes" />${th("controlledLot")}</label>
          ${notice("note", th("nameLotNote"))}
          ${actions(button({ id: "team-lot-save", type: "submit", label: th("nameLot"), disabled: !state.online }))}
        </form>`,
      }),
    );
  } else if (issue.status === "disputed") {
    parts.push(
      section({
        heading: th("resolveHeading"),
        body: `<form id="team-resolve-form" data-issue="${escapeHtml(issue.id)}">
          <label>${th("decision")}
            <select name="resolution">
              ${ISSUE_RESOLUTIONS.map((r) => `<option value="${r}">${thk(`resolution_${r}`)}</option>`).join("")}
            </select>
          </label>
          ${issue.controlled ? serialsField("serials", th("resolveSerials")) : ""}
          <label>${th("resolveNote")}<textarea name="note" maxlength="500"></textarea></label>
          ${notice("note", th("resolveExplain"))}
          ${actions(button({ id: "team-resolve-save", type: "submit", label: th("resolve"), disabled: !state.online }))}
        </form>`,
      }),
    );
  }
  parts.push(actions(linkButton(href("/team/samples"), th("backToTeam"), "secondary")));
  return parts.join("");
}

export function wireTeamIssue(root: HTMLElement): void {
  root.querySelector("#team-lot-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void nameLot(event.target as HTMLFormElement);
  });
  root.querySelector("#team-resolve-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void resolve(event.target as HTMLFormElement);
  });
}

async function send(path: string, body: unknown, ok: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const result = await transport.request("POST", path, body);
  if (result.kind === "ok") {
    forget("team.issues");
    say("good", ok);
    navigate("/team/samples");
  } else {
    say("error", result.kind === "network" ? t("managerNeedsNetwork") : (result.detail ?? String(result.status)));
  }
  render();
}

async function nameLot(form: HTMLFormElement): Promise<void> {
  const data = new FormData(form);
  const parsed = IssueLotBody.safeParse({
    lotNumber: String(data.get("lotNumber") ?? "").trim(),
    expiryDate: String(data.get("expiryDate") ?? ""),
    materialKind: String(data.get("materialKind") ?? ""),
    controlled: data.get("controlled") === "yes",
  });
  if (!parsed.success) {
    say("error", t("cannotSave", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }
  await send(`/v1/team/samples/issues/${encodeURIComponent(form.dataset["issue"] ?? "")}/lot`, parsed.data, t("savedLotNamed"));
}

async function resolve(form: HTMLFormElement): Promise<void> {
  const data = new FormData(form);
  const serials = parseSerials(String(data.get("serials") ?? ""));
  const parsed = IssueResolveBody.safeParse({
    id: mintId(),
    resolution: String(data.get("resolution") ?? ""),
    note: String(data.get("note") ?? "").trim(),
    occurredAt: new Date().toISOString(),
    ...(serials.length > 0 ? { serials } : {}),
  });
  if (!parsed.success) {
    say("error", t("cannotSave", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }
  await send(`/v1/team/samples/issues/${encodeURIComponent(form.dataset["issue"] ?? "")}/resolve`, parsed.data, t("savedResolved"));
}
