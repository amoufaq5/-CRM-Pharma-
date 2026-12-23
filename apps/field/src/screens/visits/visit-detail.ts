import { authorId, nameOfLot } from "../../app/names.js";
import { state } from "../../app/state.js";
import { formatDateTime, formatDecimal } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { renderVisitSections } from "../../shell/visit-sections.js";
import { actions, button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { loadVisitPlaceCheck, renderVisitPlaceCheck } from "../places/review.js";
import { doctorLabel, doctorLabelHtml, ensureDoctorNames, knownDoctor } from "../doctors/directory.js";
import { seg, sendJson, VisitOnly, type LedgerRow, type VisitLine } from "./api.js";
import { t, th } from "./i18n.js";
import { fromServer, isFinalVisit, queuedVisits, visitActions, type ViewVisit } from "./model.js";
import { loadLedger, loadVisit, visits } from "./store.js";
import {
  accountName,
  failureText,
  forgetTyping,
  linkButton,
  outcomeLabel,
  productName,
  reactionLabel,
  slotView,
  visitStatusLabel,
  visitTypeLabel,
  visitWhen,
} from "./view.js";

/**
 * One visit: what happened, what was detailed, what samples were handed over, and the moves
 * left to it.
 *
 * A visit still in the outbox is shown from the outbox, said to be waiting, and offers nothing
 * that needs the server — a transition of a visit the server has never heard of would be a 404
 * that teaches the rep the app is broken.
 */
export function renderVisitDetail(id: string, now: number): string {
  const queued = queuedVisits(state.outbox, authorId()).find((v) => v.id === id) ?? null;
  const slot = visits.detail.get(id);
  if (queued !== null) {
    // The device's copy is newer than anything the server could have, so it is what is shown.
    return `${notice("warn", queued.queuedReason !== null ? th("queuedDetailRefused", { reason: queued.queuedReason }) : th("queuedDetail"))}${renderBody(queued, [], now)}`;
  }
  return slotView(slot, now, (d) => renderBody(fromServer(d.visit), d.products, now), "retry-visit");
}

function renderBody(v: ViewVisit, lines: readonly VisitLine[], now: number): string {
  const facts = [
    [t("account"), accountName(v.accountId)],
    [t("status"), visitStatusLabel(v.status)],
    [t("type"), visitTypeLabel(v.type)],
    [t("when"), visitWhen(v)],
    ...(v.plannedFor !== null && v.occurredAt !== null ? [[t("wasPlanned"), visitWhen({ ...v, occurredAt: null })]] : []),
    ...(v.durationMinutes !== null ? [[t("duration"), t("minutesValue", { count: v.durationMinutes })]] : []),
    ...(v.outcome !== null ? [[t("outcome"), outcomeLabel(v.outcome)]] : []),
  ] as const;
  // The doctor, by name from the contact mirror (docs/ADR-0017), linking to their page; trusted
  // HTML from the directory, which escapes what it inserts.
  const doctorFact =
    v.contactId !== null
      ? `<dt>${escapeHtml(t("doctor"))}</dt><dd><a href="${escapeHtml(href("/doctors/:contactId", { contactId: v.contactId }))}">${doctorLabelHtml(v.contactId)}</a></dd>`
      : "";
  const factList = `<dl class="facts">${facts.map(([k, val]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(val)}</dd>`).join("")}${doctorFact}</dl>`;

  const notes = v.notes !== null && v.notes !== "" ? `<p class="prewrap" dir="auto">${escapeHtml(v.notes)}</p>` : notice("note", th("noNotes"));

  const detailed =
    lines.length === 0
      ? emptyState(th("noLinesDetailed"))
      : list(
          lines.map((l) =>
            listItem({
              name: escapeHtml(productName(l.erp_item_id)),
              meta: [
                ...(l.reaction !== null ? [escapeHtml(reactionLabel(l.reaction))] : []),
                ...(l.key_message !== null ? [`<bdi>${escapeHtml(l.key_message)}</bdi>`] : []),
              ],
            }),
          ),
        );

  return [
    section({ heading: escapeHtml(accountName(v.accountId)), body: factList }),
    v.queued ? "" : renderVisitPlaceCheck(v.id),
    renderActions(v),
    section({ heading: th("productsDetailed"), body: detailed }),
    renderSamples(v, now),
    renderVisitSections(v, now),
    section({ heading: th("notesHeading"), body: `${notes}${v.queued ? "" : renderNoteForm(v)}` }),
  ].join("");
}

function renderActions(v: ViewVisit): string {
  if (v.queued) return "";
  const offline = !state.online;
  const buttons: string[] = [];
  for (const a of visitActions(v.status)) {
    if (a === "record") {
      buttons.push(linkButton(href("/visits/new", {}, { visit: v.id }), v.status === "in_progress" ? th("finishVisit") : th("recordOutcome")));
    } else if (a === "start") {
      buttons.push(button({ label: th("startVisit"), variant: "secondary", data: { visitMove: "in_progress" }, disabled: offline || visits.busy }));
    } else if (a === "missed") {
      buttons.push(button({ label: th("markMissed"), variant: "secondary", data: { visitMove: "missed" }, disabled: offline || visits.busy }));
    } else {
      buttons.push(button({ label: th("cancelVisit"), variant: "secondary", data: { visitMove: "cancelled" }, disabled: offline || visits.busy }));
    }
  }
  if (buttons.length === 0) return "";
  return section({
    heading: th("nextHeading"),
    body: `${actions(...buttons)}${offline ? notice("note", th("movesNeedNetwork")) : ""}`,
  });
}

/**
 * Samples handed out during this visit — read from the custody ledger, not recorded here.
 *
 * The hand-over itself belongs to the samples flow (a lot, a quantity, a signature); this screen
 * shows what that flow recorded against the visit and opens it with the visit and the account
 * already chosen, so the two records point at each other.
 */
function renderSamples(v: ViewVisit, now: number): string {
  const mine = (rows: readonly LedgerRow[]): readonly LedgerRow[] => rows.filter((r) => r.kind === "disbursement" && r.visit_id === v.id);
  const queued = state.outbox.filter((e) => e.kind === "disbursement" && e.body.visitId === v.id);
  const handOut =
    v.status === "cancelled" || v.status === "missed"
      ? ""
      : actions(
          linkButton(href("/samples", {}, { visit: v.id, account: v.accountId }), th("handOutSamples"), { secondary: true }),
          // A marketing request filed from the visit names it (docs/ADR-0015).
          // It carries the visit's doctor too (docs/ADR-0017), so the form does not ask again.
          linkButton(href("/marketing/new", {}, marketingQuery(v)), th("requestMarketing"), { secondary: true }),
        );
  const body = v.queued
    ? queued.length === 0
      ? emptyState(th("noSamples"))
      : ""
    : slotView(visits.ledger, now, (rows) => {
        const given = mine(rows);
        return given.length === 0 && queued.length === 0
          ? emptyState(th("noSamples"))
          : list(
              given.map((r) =>
                listItem({
                  name: escapeHtml(t("samplesLine", { quantity: formatDecimal(r.quantity), lot: nameOfLot(r.lot_id) })),
                  meta: [escapeHtml(formatDateTime(r.occurred_at)), ...(r.recipient_name !== null ? [escapeHtml(t("receivedBy", { name: r.recipient_name }))] : [])],
                }),
              ),
            );
      });
  const queuedLines =
    queued.length === 0
      ? ""
      : list(
          queued.map((e) =>
            listItem({
              name: escapeHtml(t("samplesLine", { quantity: e.kind === "disbursement" ? formatDecimal(e.body.quantity) : "", lot: e.kind === "disbursement" ? nameOfLot(e.body.lotId) : "" })),
              meta: th("queued"),
            }),
          ),
        );
  return section({ heading: th("samplesHeading"), body: `${body}${queuedLines}${handOut}` });
}

function renderNoteForm(v: ViewVisit): string {
  return `<form id="visit-note-form">
      <label>${isFinalVisit(v.status) ? th("addLateNote") : th("addNote")}
        <textarea name="note" maxlength="10000" required></textarea>
      </label>
      ${actions(button({ type: "submit", label: th("saveNote"), disabled: !state.online || visits.busy }))}
      ${notice("note", th("noteHint"))}
    </form>`;
}

export function wireVisitDetail(id: string, root: HTMLElement): void {
  root.querySelector("#retry-visit")?.addEventListener("click", () => void loadVisit(id));
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-visit-move]")) {
    b.addEventListener("click", () => void move(id, b.dataset["visitMove"] ?? ""));
  }
  root.querySelector("#visit-note-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    void addNote(id, String(new FormData(form).get("note") ?? ""));
  });
}

/** The three plain transitions. Needs a network: the answer decides what the screen shows. */
async function move(id: string, to: string): Promise<void> {
  if (to !== "in_progress" && to !== "missed" && to !== "cancelled") return;
  if (!state.online) {
    say("warn", t("movesNeedNetwork"));
    render();
    return;
  }
  visits.busy = true;
  render();
  const body = to === "in_progress" ? { to, occurredAt: new Date().toISOString() } : { to };
  const result = await sendJson("POST", `/v1/visits/${seg(id)}/transition`, body, VisitOnly);
  visits.busy = false;
  if (result.ok) {
    const slot = visits.detail.get(id);
    if (slot.data !== null) slot.data = { ...slot.data, visit: result.data.visit };
    // The Today block and the list read other slots; mark them for a re-read.
    visits.open.at = null;
    say("good", t(to === "in_progress" ? "startedSaid" : to === "missed" ? "missedSaid" : "cancelledSaid"));
  } else {
    say("error", t("couldNotMove", { detail: failureText(result) }));
  }
  render();
}

async function addNote(id: string, note: string): Promise<void> {
  if (note.trim() === "") return;
  if (!state.online) {
    say("warn", t("movesNeedNetwork"));
    render();
    return;
  }
  visits.busy = true;
  render();
  const result = await sendJson("POST", `/v1/visits/${seg(id)}/notes`, { note }, VisitOnly);
  visits.busy = false;
  if (result.ok) {
    const slot = visits.detail.get(id);
    if (slot.data !== null) slot.data = { ...slot.data, visit: result.data.visit };
    forgetTyping();
    say("good", t("noteSaved"));
  } else {
    say("error", t("couldNotSaveNote", { detail: failureText(result) }));
  }
  render();
}

/** Entering the screen: the visit, and the ledger for what was handed over during it. */
export async function enterVisitDetail(id: string): Promise<void> {
  const queuedVisit = queuedVisits(state.outbox, authorId()).find((v) => v.id === id) ?? null;
  const queued = queuedVisit !== null;
  await Promise.all([queued ? Promise.resolve() : loadVisit(id), loadLedger(), queued ? Promise.resolve() : loadVisitPlaceCheck(id)]);
  const contact = queuedVisit?.contactId ?? visits.detail.get(id).data?.visit.erp_contact_id ?? null;
  await ensureDoctorNames([contact]);
}

/** The query a marketing request raised from a visit carries: the visit, its account and doctor. */
export function marketingQuery(v: Pick<ViewVisit, "id" | "accountId" | "contactId">): Record<string, string> {
  const q: Record<string, string> = { visit: v.id, account: v.accountId };
  if (v.contactId !== null) {
    q["contact"] = v.contactId;
    const known = knownDoctor(v.contactId);
    if (known !== null) {
      const name = doctorLabel(v.contactId);
      if (name !== v.contactId) q["name"] = name;
    }
  }
  return q;
}
