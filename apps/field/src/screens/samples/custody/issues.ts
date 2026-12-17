import {
  DISCREPANCY_KINDS,
  IssueConfirmBody,
  IssueDiscrepancyBody,
  dependentsOfIssue,
  enqueueIssueConfirmation,
  enqueueIssueDiscrepancy,
  queuedForIssue,
  type DiscrepancyKind,
  type Holding,
  type OutboxEntry,
  type SampleIssue,
  type SampleUnit,
} from "@crm/client";

import { clearFormDraft } from "../../../app/draft.js";
import { authorId, mintId } from "../../../app/names.js";
import { runtime } from "../../../app/runtime.js";
import { state } from "../../../app/state.js";
import { drain } from "../../../app/sync.js";
import { formatDate, formatDecimal } from "../../../i18n/format.js";
import { href, navigate } from "../../../router.js";
import { render } from "../../../shell/render.js";
import { actions, button, emptyState, list, listItem, notice, section } from "../../../ui/components.js";
import { escapeHtml } from "../../../ui/html.js";
import { say } from "../../../ui/toast.js";
import { t, th, thk, tk } from "./i18n.js";
import { facts, linkButton, parseSerials, serialsField } from "./parts.js";

/**
 * Stock the warehouse issued to this rep, and the rep's one act on it: confirming it arrived.
 *
 * The owner's rule (ADR-0005): a rep does not create or adjust stock. The warehouse issues it
 * in the ERP; the CRM finds the issue; the rep confirms what came, or reports that something
 * did not. Nothing about an issue is in the rep's custody until it is confirmed, which is why
 * this list sits ABOVE the holdings on the Samples screen — the holdings are what is
 * confirmed, and this is what is still on its way into them.
 */

/** The phrase for where an issue stands, from the rep's side and this device's queue. */
export function issueStanding(issue: SampleIssue, queued: "confirmation" | "discrepancy" | null): string {
  if (queued === "confirmation") return t("issueQueuedConfirm");
  if (queued === "discrepancy") return t("issueQueuedReport");
  switch (issue.status) {
    case "awaiting_lot":
      return t("issueAwaitingLot");
    case "awaiting_receipt":
      return t("issueAwaitingReceipt");
    case "disputed":
      return t("issueDisputed");
    case "received":
      return t("issueConfirmed");
    case "resolved":
      return t("issueResolved");
  }
}

/** The same standing, worded for the manager reading a team member's issue. */
export function teamIssueStanding(issue: SampleIssue): string {
  switch (issue.status) {
    case "awaiting_lot":
      return t("teamIssueAwaitingLot");
    case "awaiting_receipt":
      return t("teamIssueAwaitingReceipt");
    case "disputed":
      return t("teamIssueDisputed");
    case "received":
      return t("teamIssueConfirmed");
    case "resolved":
      return t("teamIssueResolved");
  }
}

function issueName(issue: SampleIssue): string {
  return issue.lot_number !== null
    ? `${escapeHtml(issue.erp_item_id)} · <bdi>${escapeHtml(issue.lot_number)}</bdi>`
    : escapeHtml(issue.erp_item_id);
}

function issueMeta(issue: SampleIssue): string {
  return th("issueMeta", {
    quantity: formatDecimal(issue.quantity),
    date: formatDate(issue.issued_at),
    expiry: issue.expiry_date !== null ? formatDate(issue.expiry_date) : t("unknown"),
  });
}

/** The home section: issues still open, newest first, each with what the rep can do now. */
export function renderIssues(issues: readonly SampleIssue[], outbox: readonly OutboxEntry[]): string {
  const open = issues.filter((i) => i.status === "awaiting_lot" || i.status === "awaiting_receipt" || i.status === "disputed");
  if (open.length === 0) return "";
  return section({
    id: "issues",
    heading: th("issuesHeading", { count: open.length }),
    body: `${notice("note", th("issuesNote"))}${list(
      open.map((issue) => {
        const queued = queuedForIssue(outbox, issue.id);
        const actionable = issue.status === "awaiting_receipt" && queued === null;
        return listItem({
          name: issueName(issue),
          meta: [issueMeta(issue), escapeHtml(issueStanding(issue, queued))],
          ...(issue.status === "disputed" ? { metaTone: "error" as const } : {}),
          actions: linkButton(
            href("/samples/issues/:id", { id: issue.id }),
            actionable ? th("checkDelivery") : th("viewIssue"),
            actionable ? "primary" : "secondary",
          ),
        });
      }),
    )}`,
  });
}

/** The issue screen: what was sent, and the two answers a rep can give. */
export function renderIssuePage(issue: SampleIssue | undefined, outbox: readonly OutboxEntry[]): string {
  if (issue === undefined) {
    return section({ body: `${emptyState(th("issueNotHere"))}${actions(linkButton(href("/samples"), th("backToSamples"), "secondary"))}` });
  }
  const queued = queuedForIssue(outbox, issue.id);
  const rows: [string, string][] = [
    [th("item"), escapeHtml(issue.erp_item_id)],
    [th("lot"), issue.lot_number !== null ? `<bdi>${escapeHtml(issue.lot_number)}</bdi>` : th("lotNotNamed")],
    [th("expiry"), issue.expiry_date !== null ? escapeHtml(formatDate(issue.expiry_date)) : th("unknown")],
    [th("quantityIssued"), escapeHtml(formatDecimal(issue.quantity))],
    [th("issuedOn"), escapeHtml(formatDate(issue.issued_at))],
    [th("fromWarehouse"), issue.source_erp_warehouse_id !== null ? `<bdi>${escapeHtml(issue.source_erp_warehouse_id)}</bdi>` : th("unknown")],
    [th("erpReference"), issue.erp_reference !== null ? `<bdi>${escapeHtml(issue.erp_reference)}</bdi>` : th("unknown")],
    [th("standing"), escapeHtml(issueStanding(issue, queued))],
  ];
  if (issue.controlled) rows.push([th("controlled"), th("controlledYes")]);
  const issued = issuedSerials(issue);
  if (issued.length > 0) rows.push([th("issuedSerials"), serialList(issued)]);
  if (issue.lot_source === "reason") rows.push([th("lotSource"), th("lotFromNote")]);
  if (issue.status === "disputed" && issue.discrepancy_kind !== null) {
    rows.push([th("youReported"), escapeHtml(tk(`kind_${issue.discrepancy_kind}`))]);
    const observed = issue.observed_serials ?? [];
    if (observed.length > 0) rows.push([th("serialsReported"), serialList(observed)]);
    if (issue.discrepancy_note !== null) rows.push([th("yourNote"), escapeHtml(issue.discrepancy_note)]);
  }

  const parts = [section({ heading: th("issueHeading"), body: facts(rows) })];
  if (issue.status !== "awaiting_receipt") {
    parts.push(section({ body: notice("note", th(issue.status === "awaiting_lot" ? "awaitingLotExplain" : "settledExplain")) }));
  } else if (queued !== null) {
    parts.push(section({ body: notice("good", th(queued === "confirmation" ? "queuedConfirmExplain" : "queuedReportExplain")) }));
  } else {
    parts.push(renderConfirmForm(issue), renderDiscrepancyForm(issue));
  }
  parts.push(actions(linkButton(href("/samples"), th("backToSamples"), "secondary")));
  return parts.join("");
}

/**
 * The serials the warehouse issued, when the ERP named them (docs/ADR-0009).
 *
 * For a controlled lot those are the units the rep confirms: the screen lists them to check off
 * the packs instead of asking for them to be typed, and a different serial is a report, not a
 * confirmation.
 */
export function issuedSerials(issue: SampleIssue): readonly string[] {
  return issue.issued_serials ?? [];
}

function serialList(serials: readonly string[]): string {
  return `<ul class="serials">${serials.map((x) => `<li><bdi dir="ltr">${escapeHtml(x)}</bdi></li>`).join("")}</ul>`;
}

function renderConfirmForm(issue: SampleIssue): string {
  const issued = issuedSerials(issue);
  const byIssue = issue.controlled && issued.length > 0;
  return section({
    heading: th("confirmHeading"),
    body: `<form id="issue-confirm-form" data-issue="${escapeHtml(issue.id)}">
      ${notice("note", th("confirmNote", { quantity: formatDecimal(issue.quantity) }))}
      ${
        byIssue
          ? notice("note", th("confirmIssuedSerials", { count: issued.length }))
          : issue.controlled
            ? serialsField("serials", th("serialsLabel", { count: Number(issue.quantity) }))
            : ""
      }
      ${actions(button({ id: "confirm-issue", type: "submit", label: th("confirmAll") }))}
    </form>`,
  });
}

function renderDiscrepancyForm(issue: SampleIssue): string {
  return section({
    heading: th("reportHeading"),
    body: `<form id="issue-discrepancy-form" data-issue="${escapeHtml(issue.id)}">
      <label>${th("whatWentWrong")}
        <select name="kind">
          ${DISCREPANCY_KINDS.filter((k) => k !== "wrong_serials" || issuedSerials(issue).length > 0)
            .map((k) => `<option value="${k}">${thk(`kind_${k}`)}</option>`)
            .join("")}
        </select>
      </label>
      <label>${th("receivedQuantity")}
        <input name="receivedQuantity" type="text" inputmode="decimal" autocomplete="off" dir="ltr" value="${escapeHtml(formatPlain(issue.quantity))}" />
      </label>
      <div class="row">
        <label>${th("observedLot")}
          <input name="observedLotNumber" type="text" autocomplete="off" dir="ltr" maxlength="64" />
        </label>
        <label>${th("observedExpiry")}
          <input name="observedExpiryDate" type="date" dir="ltr" />
        </label>
      </div>
      ${issuedSerials(issue).length > 0 ? serialsField("observedSerials", th("observedSerials")) : ""}
      <label>${th("reportNote")}
        <textarea name="note" maxlength="500"></textarea>
      </label>
      ${notice("note", th("reportExplain"))}
      ${actions(button({ id: "report-issue", type: "submit", label: th("sendReport"), variant: "secondary" }))}
    </form>`,
  });
}

/** `10.000` as `10` for an input a rep edits: the server keeps the scale either way. */
function formatPlain(quantity: string): string {
  return quantity.includes(".") ? quantity.replace(/\.?0+$/, "") : quantity;
}

export function wireIssuePage(root: HTMLElement): void {
  root.querySelector("#issue-confirm-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void confirmIssue(event.target as HTMLFormElement);
  });
  root.querySelector("#issue-discrepancy-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void reportIssue(event.target as HTMLFormElement);
  });
}

/**
 * What a confirmation puts in the bag, on this device, before the server has said so.
 *
 * Optimistic in the way an acceptance is: the lot may be one this rep has never carried, so
 * a holding is ADDED when missing. The next refresh replaces the list with the server's.
 */
export function holdingsAfterConfirmation(
  holdings: readonly Holding[],
  issue: SampleIssue,
  repProfileId: string,
): readonly Holding[] {
  if (issue.lot_id === null || issue.lot_number === null) return holdings;
  const lotId = issue.lot_id;
  const existing = holdings.find((h) => h.lot_id === lotId);
  if (existing !== undefined) {
    return holdings.map((h) =>
      h.lot_id === lotId ? { ...h, quantity_on_hand: (Number(h.quantity_on_hand) + Number(issue.quantity)).toFixed(3) } : h,
    );
  }
  return [
    ...holdings,
    {
      rep_profile_id: repProfileId,
      lot_id: lotId,
      erp_item_id: issue.erp_item_id,
      lot_number: issue.lot_number,
      expiry_date: issue.expiry_date,
      material_kind: typeof issue.material_kind === "string" ? issue.material_kind : "unknown",
      quantity_on_hand: Number(issue.quantity).toFixed(3),
      quantity_in_transit: "0.000",
      last_received_from: issue.source_erp_warehouse_id,
      controlled: issue.controlled,
    },
  ];
}

async function confirmIssue(form: HTMLFormElement): Promise<void> {
  const store = runtime.store;
  const issue = state.issues.find((i) => i.id === form.dataset["issue"]);
  if (store === null || issue === undefined || issue.lot_id === null) return;
  const author = authorId();
  if (author === null) {
    say("error", t("unknownAuthor"));
    render();
    return;
  }
  // When the warehouse named the serials, the confirmation IS those units and nothing is typed:
  // the server receives the issued serials (docs/ADR-0009). Otherwise a controlled lot's serials
  // are read off the packs, as before.
  const issued = issuedSerials(issue);
  const byIssue = issue.controlled && issued.length > 0;
  const serials = byIssue
    ? issued
    : issue.controlled
      ? parseSerials(String(new FormData(form).get("serials") ?? ""))
      : [];
  if (issue.controlled && !byIssue && serials.length !== Number(issue.quantity)) {
    say("error", t("serialsCount", { count: Number(issue.quantity), given: serials.length }));
    render();
    return;
  }
  const parsed = IssueConfirmBody.safeParse({
    id: mintId(),
    occurredAt: new Date().toISOString(),
    ...(issue.controlled && !byIssue ? { serials } : {}),
  });
  if (!parsed.success) {
    say("error", t("cannotSave", { issues: parsed.error.issues.map((i) => i.message).join("; ") }));
    render();
    return;
  }
  state.outbox = enqueueIssueConfirmation(state.outbox, parsed.data, Date.now(), {
    createdBy: author,
    issueOf: issue.id,
    lotOf: issue.lot_id,
    quantity: issue.quantity,
  });
  await store.replaceOutbox(state.outbox);
  state.holdings = holdingsAfterConfirmation(state.holdings, issue, author);
  if (issue.controlled) {
    const now = new Date().toISOString();
    const added: SampleUnit[] = serials.map((serial) => ({
      id: `local-${issue.lot_id}-${serial}`,
      lot_id: issue.lot_id!,
      lot_number: issue.lot_number ?? "",
      serial,
      status: "held",
      holder_rep_profile_id: author,
      holder_name: state.me?.displayName ?? null,
      updated_at: now,
    }));
    state.units = [...state.units, ...added];
  }
  clearFormDraft();
  say("good", t("savedConfirm", { quantity: formatDecimal(issue.quantity), lot: issue.lot_number ?? issue.erp_item_id }));
  navigate("/samples");
  render();
  void drain({ manual: false });
}

async function reportIssue(form: HTMLFormElement): Promise<void> {
  const store = runtime.store;
  const issue = state.issues.find((i) => i.id === form.dataset["issue"]);
  if (store === null || issue === undefined) return;
  const author = authorId();
  if (author === null) {
    say("error", t("unknownAuthor"));
    render();
    return;
  }
  if (dependentsOfIssue(state.outbox, issue.id).length > 0) {
    say("error", t("reportBlockedByHandOver"));
    render();
    return;
  }
  const data = new FormData(form);
  const text = (name: string): string => String(data.get(name) ?? "").trim();
  const kind = text("kind") as DiscrepancyKind;
  const observedSerials = kind === "wrong_serials" ? parseSerials(text("observedSerials")) : [];
  if (kind === "wrong_serials" && observedSerials.length !== Number(text("receivedQuantity"))) {
    say("error", t("serialsCount", { count: Number(text("receivedQuantity")), given: observedSerials.length }));
    render();
    return;
  }
  const parsed = IssueDiscrepancyBody.safeParse({
    id: mintId(),
    kind,
    ...(kind === "wrong_serials" ? { observedSerials } : {}),
    receivedQuantity: text("receivedQuantity"),
    observedLotNumber: text("observedLotNumber") === "" ? null : text("observedLotNumber"),
    observedExpiryDate: text("observedExpiryDate") === "" ? null : text("observedExpiryDate"),
    note: text("note"),
    occurredAt: new Date().toISOString(),
  });
  if (!parsed.success) {
    say("error", t("cannotSave", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }
  state.outbox = enqueueIssueDiscrepancy(state.outbox, parsed.data, Date.now(), { createdBy: author, issueOf: issue.id });
  await store.replaceOutbox(state.outbox);
  clearFormDraft();
  say("good", t("savedReport"));
  navigate("/samples");
  render();
  void drain({ manual: false });
}
