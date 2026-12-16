import {
  AcceptBody,
  enqueueAcceptance,
  enqueueRecall,
  enqueueTransfer,
  RecallBody,
  TransferBody,
  type Holding,
} from "@crm/client";

import { describeEntry } from "../../app/describe.js";
import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/mint.js";
import { authorId, nameOfPeer } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain, refreshReference } from "../../app/sync.js";
import { ago, formatDate, formatDecimal } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { today } from "./holdings.js";
import { t, th } from "./i18n.js";

/**
 * Hand material to a colleague.
 *
 * An EXPIRED lot can still be transferred, unlike disbursed. That asymmetry is the
 * database's, and it is right: a rep must not give expired material to a doctor, but they
 * may well have to hand it to the colleague who is taking it back to a warehouse for
 * destruction. Blocking the transfer would strand it in a bag with no legal way out.
 */
export function renderTransferForm(holding: Holding): string {
  const expired = holding.expiry_date !== null && holding.expiry_date <= today();
  const body =
    state.peers.length === 0
      ? `${notice("warn", th("noPeers"))}${actions(button({ id: "cancel-transfer", label: th("back"), variant: "secondary" }))}`
      : `<form id="transfer-form">
          <div class="row">
            <label>${th("toColleague")}
              <select name="toRepProfileId">
                ${state.peers
                  .map(
                    (p) => `<option value="${escapeHtml(p.rep_profile_id)}">${escapeHtml(p.display_name)} · ${escapeHtml(p.employee_number)}</option>`,
                  )
                  .join("")}
              </select>
            </label>
            <label>${th("quantityOf", { quantity: formatDecimal(holding.quantity_on_hand) })}
              <input name="quantity" type="text" inputmode="decimal" value="1" autocomplete="off" dir="ltr" />
            </label>
          </div>
          ${expired ? notice("warn", th("transferExpired")) : ""}
          ${actions(
            button({ id: "save-transfer", type: "submit", label: th("sendToColleague") }),
            button({ id: "cancel-transfer", label: th("cancel"), variant: "secondary" }),
          )}
          ${notice("note", th("transferNote"))}
        </form>`;
  return section({ heading: th("transferHeading", { lot: holding.lot_number }), body });
}

/**
 * The two open halves of a transfer, each on the side that can act on it.
 *
 * Deliberately two lists from two routes rather than one list with a direction: only the
 * receiver may accept and only the sender may recall, and the server scopes each list in
 * SQL. A single list would put both buttons in front of both reps and let the database
 * decide, which is a 403 a rep cannot do anything about.
 */
export function renderTransfers(now: number): string {
  const sections: string[] = [];
  const queuedAcceptances = new Set(state.outbox.filter((e) => e.kind === "acceptance").map((e) => e.transferOf));
  const queuedRecalls = new Set(state.outbox.filter((e) => e.kind === "recall").map((e) => e.transferOf));
  const unsentTransfers = state.outbox.filter((e) => e.kind === "transfer");

  if (state.incoming.length > 0) {
    sections.push(
      section({
        heading: th("incomingHeading", { count: state.incoming.length }),
        body: `${notice("note", th("incomingNote", { ago: ago(state.cachedAt, now) }))}${list(
          state.incoming.map((tr) => {
            const queued = queuedAcceptances.has(tr.transaction_id);
            return listItem({
              name: th("incomingName", { quantity: formatDecimal(tr.quantity), lot: tr.lot_number, sender: tr.sent_by_name }),
              meta: `${escapeHtml(tr.erp_item_id)}${
                tr.expiry_date !== null ? th("expires", { date: formatDate(tr.expiry_date) }) : ""
              }${th("inTransitDays", { count: tr.days_in_transit })}${queued ? th("acceptanceQueued") : ""}`,
              actions: button({ label: th("accept"), data: { accept: tr.transaction_id }, disabled: queued }),
            });
          }),
        )}`,
      }),
    );
  }

  if (state.recallable.length > 0 || unsentTransfers.length > 0) {
    sections.push(
      section({
        heading: th("outgoingHeading", { count: state.recallable.length + unsentTransfers.length }),
        body: `${list([
          ...unsentTransfers.map((e) =>
            listItem({
              name: escapeHtml(describeEntry(e)),
              meta: th("notSentYet"),
              actions: button({ label: th("cancel"), variant: "secondary", data: { unsend: e.id } }),
            }),
          ),
          ...state.recallable.map((tr) => {
            const queued = queuedRecalls.has(tr.transaction_id);
            return listItem({
              name: th("outgoingName", { quantity: formatDecimal(tr.quantity), lot: tr.lot_number, recipient: tr.sent_to_name }),
              meta: `${th("daysInTransit", { count: tr.days_in_transit })}${queued ? th("recallQueued") : ""}`,
              actions: button({ label: th("recall"), variant: "secondary", data: { recall: tr.transaction_id }, disabled: queued }),
            });
          }),
        ])}${notice("note", th("recallNote"))}`,
      }),
    );
  }

  return sections.join("");
}

export function wireTransfers(root: HTMLElement): void {
  root.querySelector("#cancel-transfer")?.addEventListener("click", () => {
    state.transferring = null;
    clearFormDraft();
    render();
  });
  root.querySelector("#transfer-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveTransfer(event.target as HTMLFormElement);
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-accept]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["accept"];
      if (id !== undefined) void acceptIncoming(id);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-recall]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["recall"];
      if (id !== undefined) void recallSent(id);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-unsend]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["unsend"];
      if (id !== undefined) void unsendTransfer(id);
    });
  }
}

/**
 * Hand a quantity to a colleague: one queued movement, and the balance moved on screen.
 *
 * Nothing waits on anything here. A transfer is a single route that answers 201, so unlike
 * a disbursement there is no second half to order — the receiver's acceptance happens on
 * THEIR device, and the sender's screen stops being responsible for it the moment this row
 * lands.
 */
async function saveTransfer(form: HTMLFormElement): Promise<void> {
  const holding = state.transferring;
  const author = authorId();
  const store = runtime.store;
  if (holding === null || store === null) return;
  if (author === null) {
    say("error", t("unknownAuthorTransfer"));
    render();
    return;
  }

  const data = new FormData(form);
  const quantity = String(data.get("quantity") ?? "").trim();
  const toRepProfileId = String(data.get("toRepProfileId") ?? "");

  const parsed = TransferBody.safeParse({
    id: mintId(),
    lotId: holding.lot_id,
    quantity,
    occurredAt: new Date().toISOString(),
    toRepProfileId,
  });
  if (!parsed.success) {
    say("error", t("cannotSaveTransfer", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }

  // At the keyboard, not as a queued refusal hours later: the database refuses a transfer
  // of more than the rep holds (`InsufficientHoldingError` → 409), and a rep who finds
  // that out from a sync report has already told a colleague the material is coming.
  //
  // Checked against the LIVE holding rather than the snapshot the form was opened with.
  // A drain that settles another movement refreshes the balances, and a form left open
  // across that would otherwise be judged against a number that is no longer true — in
  // either direction: refusing a transfer that now fits, or queueing one that no longer
  // does.
  const live = state.holdings.find((h) => h.lot_id === holding.lot_id) ?? holding;
  if (Number(quantity) > Number(live.quantity_on_hand)) {
    say("error", t("carryingCannotSend", { held: formatDecimal(live.quantity_on_hand), lot: live.lot_number, quantity }));
    render();
    return;
  }

  state.outbox = enqueueTransfer(state.outbox, parsed.data, Date.now(), { createdBy: author });
  await store.replaceOutbox(state.outbox);

  // Optimistic, and in BOTH columns: the quantity leaves `on_hand` and appears
  // `in_transit`, which is exactly what the ledger's trigger will do. Showing only the
  // decrement would make the material look lost until the next refresh.
  const onHand = Number(live.quantity_on_hand) - Number(quantity);
  const inTransit = Number(live.quantity_in_transit) + Number(quantity);
  state.holdings = state.holdings.map((h) =>
    h.lot_id === holding.lot_id
      ? {
          ...h,
          quantity_on_hand: Number.isFinite(onHand) ? Math.max(0, onHand).toFixed(3) : h.quantity_on_hand,
          quantity_in_transit: Number.isFinite(inTransit) ? inTransit.toFixed(3) : h.quantity_in_transit,
        }
      : h,
  );

  state.transferring = null;
  clearFormDraft();
  say("good", t("savedTransfer", { quantity, lot: holding.lot_number, peer: nameOfPeer(toRepProfileId) }));
  render();
  void drain({ manual: false });
}

/**
 * Accept material a colleague sent.
 *
 * The body carries this movement's own id and a clock and nothing else: the lot and the
 * quantity are read off the transfer by the server, so an acceptance cannot disagree with
 * what was sent. The transfer's id goes in the path.
 */
async function acceptIncoming(transferId: string): Promise<void> {
  const author = authorId();
  const store = runtime.store;
  if (store === null || author === null) return;
  const transfer = state.incoming.find((tr) => tr.transaction_id === transferId);
  if (transfer === undefined) return;

  const parsed = AcceptBody.safeParse({ id: mintId(), occurredAt: new Date().toISOString() });
  if (!parsed.success) return;

  state.outbox = enqueueAcceptance(state.outbox, parsed.data, Date.now(), {
    createdBy: author,
    transferOf: transferId,
  });
  await store.replaceOutbox(state.outbox);

  // The lot may be one this rep has never carried, so there is no row to increment —
  // which is why the optimistic update ADDS a holding when it is missing rather than
  // skipping it. Without that, accepting offline shows nothing at all until a refresh.
  const existing = state.holdings.find((h) => h.lot_id === transfer.lot_id);
  state.holdings =
    existing === undefined
      ? [
          ...state.holdings,
          {
            rep_profile_id: author,
            lot_id: transfer.lot_id,
            erp_item_id: transfer.erp_item_id,
            lot_number: transfer.lot_number,
            expiry_date: transfer.expiry_date,
            // Not carried by the transfer row, and not guessable: shown as unknown rather
            // than asserted, and the next refresh replaces the whole list anyway.
            material_kind: "unknown",
            quantity_on_hand: Number(transfer.quantity).toFixed(3),
            quantity_in_transit: "0.000",
          },
        ]
      : state.holdings.map((h) =>
          h.lot_id === transfer.lot_id
            ? { ...h, quantity_on_hand: (Number(h.quantity_on_hand) + Number(transfer.quantity)).toFixed(3) }
            : h,
        );

  say("good", t("savedAccept", { quantity: formatDecimal(transfer.quantity), lot: transfer.lot_number, sender: transfer.sent_by_name }));
  render();
  void drain({ manual: false });
}

/** Take back material nobody accepted. A new movement, never an edit. */
async function recallSent(transferId: string): Promise<void> {
  const author = authorId();
  const store = runtime.store;
  if (store === null || author === null) return;
  const transfer = state.recallable.find((tr) => tr.transaction_id === transferId);
  if (transfer === undefined) return;

  const parsed = RecallBody.safeParse({ id: mintId(), occurredAt: new Date().toISOString() });
  if (!parsed.success) return;

  // `transferUnsent` only when this device is still holding the transfer itself. The
  // screen offers "Cancel" rather than "Recall" in that case, so reaching here with an
  // unsent transfer means the lists disagreed — and the dependency is what keeps the
  // recall from drawing a 404 that is only ever about order.
  const unsent = state.outbox.some((e) => e.kind === "transfer" && e.id === transferId);
  state.outbox = enqueueRecall(state.outbox, parsed.data, Date.now(), {
    createdBy: author,
    transferOf: transferId,
    ...(unsent ? { transferUnsent: true } : {}),
  });
  await store.replaceOutbox(state.outbox);

  const back = state.holdings.find((h) => h.lot_id === transfer.lot_id);
  if (back !== undefined) {
    state.holdings = state.holdings.map((h) =>
      h.lot_id === transfer.lot_id
        ? {
            ...h,
            quantity_on_hand: (Number(h.quantity_on_hand) + Number(transfer.quantity)).toFixed(3),
            quantity_in_transit: Math.max(0, Number(h.quantity_in_transit) - Number(transfer.quantity)).toFixed(3),
          }
        : h,
    );
  }

  say("good", t("savedRecall", { quantity: formatDecimal(transfer.quantity), lot: transfer.lot_number, recipient: transfer.sent_to_name }));
  render();
  void drain({ manual: false });
}

/**
 * Cancel a transfer this device has not sent yet.
 *
 * Not a recall: there is nothing to recall. The server has never heard of this transfer,
 * so discarding the queued row leaves no ledger movement at all — where a recall would
 * write two (out, then back) for material that never moved. The cascade takes any recall
 * queued against it, for the reason the discard path already does: a dependent whose
 * prerequisite has vanished would be due immediately and refused with a 404 that says
 * nothing about what happened.
 */
async function unsendTransfer(entryId: string): Promise<void> {
  const author = authorId();
  const store = runtime.store;
  if (store === null) return;
  const entry = state.outbox.find((e) => e.id === entryId);
  if (entry === undefined || entry.kind !== "transfer") return;
  if (author !== null && entry.createdBy !== author) {
    say("error", t("otherSignIn"));
    render();
    return;
  }

  state.outbox = state.outbox.filter((e) => e.id !== entryId && !(e.dependsOn ?? []).includes(entryId));
  await store.replaceOutbox(state.outbox);

  // The quantity goes back where it was, since nothing ever left.
  state.holdings = state.holdings.map((h) =>
    h.lot_id === entry.body.lotId
      ? {
          ...h,
          quantity_on_hand: (Number(h.quantity_on_hand) + Number(entry.body.quantity)).toFixed(3),
          quantity_in_transit: Math.max(0, Number(h.quantity_in_transit) - Number(entry.body.quantity)).toFixed(3),
        }
      : h,
  );
  say("good", t("unsent"));
  render();

  // The arithmetic above assumes the balance on screen still carries the optimistic
  // deduction this transfer made. That holds while the device is offline, because a
  // refresh that fails changes nothing — but a transfer stuck behind a 500 could have had
  // the server's own numbers (which never knew about it) land in between, and adding the
  // quantity back would then overstate it. One read settles it where a read is possible.
  if (state.online && state.blocked === null && state.phase === "ready") {
    await refreshReference();
  }
}
