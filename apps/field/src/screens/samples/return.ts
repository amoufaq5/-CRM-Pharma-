import { enqueueReturn, ReturnBody, type Holding } from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/mint.js";
import { authorId, nameOfWarehouse } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { ago, formatDecimal } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * Send material back to a depot.
 *
 * THE WAREHOUSE USED NOT TO BE A CHOICE, and the reason it now is one is the whole point of
 * this screen. The CRM modelled no warehouses, so the only destination a device could name
 * without inventing it was `last_received_from` — the depot that had demonstrably sent this
 * lot to this rep. Material handed over by a COLLEAGUE has no such receipt, so this form
 * used to say it did not know where the stock came from and offer the write-off instead:
 * destroying material a depot could have put back on a shelf, because the device could not
 * name the shelf.
 *
 * `GET /v1/samples/warehouses` (0058) removed that. The device offers the depots the ERP
 * says are open, with the lot's own origin pre-selected when it has one and is still open,
 * and the server checks the choice against the same list.
 *
 * NOTHING IS PRE-SELECTED OTHERWISE. A default depot would be a guess with a lorry attached,
 * and the one thing worse than making a rep choose is choosing wrong for them.
 *
 * With an EMPTY list — a device whose cache predates the list, or one that has never been
 * online since it appeared — the old behaviour stands exactly as it was: the origin depot
 * is shown rather than offered, and a transfer-received lot still cannot be returned. That
 * is a worse screen than the list gives, and it is never a worse screen than before.
 */
export function renderReturnForm(holding: Holding, now: number): string {
  const from = holding.last_received_from ?? null;
  const depots = state.warehouses;
  const fromIsOpen = from !== null && depots.some((w) => w.erp_warehouse_id === from);

  const noList = notice("warn", from === null ? th("noDepotsFromColleague") : th("noDepotsOrigin"));

  const options = [
    `<option value="" ${fromIsOpen ? "" : "selected"}>${th("chooseDepot")}</option>`,
    ...depots.map(
      (w) =>
        `<option value="${escapeHtml(w.erp_warehouse_id)}" ${w.erp_warehouse_id === from ? "selected" : ""}>${th("depotOption", { code: w.code, name: w.name })}${
          w.city === null || w.city === undefined || w.city === "" ? "" : th("depotCity", { city: w.city })
        }${w.erp_warehouse_id === from ? th("depotOrigin") : ""}</option>`,
    ),
  ].join("");

  const quantityAndReason = `<label>${th("quantityOf", { quantity: formatDecimal(holding.quantity_on_hand) })}
            <input name="quantity" type="text" inputmode="decimal" autocomplete="off" placeholder="${escapeHtml(t("howMuch"))}" dir="ltr" />
          </label>
          <label>${th("reason")}
            <input name="reason" type="text" maxlength="500" autocomplete="off" placeholder="${escapeHtml(t("returnReasonPlaceholder"))}" />
          </label>`;

  const mirrorNote = notice("note", th("mirrorNote"));
  const buttons = actions(
    button({ id: "save-return", type: "submit", label: th("recordReturn") }),
    button({ id: "cancel-return", label: th("cancel"), variant: "secondary" }),
  );

  let body: string;
  if (depots.length === 0) {
    body =
      from === null
        ? `${noList}${actions(button({ id: "cancel-return", label: th("back"), variant: "secondary" }))}`
        : `<form id="return-form">
          ${noList}
          ${notice("note", th("goingBackTo", { depot: from }))}
          ${quantityAndReason}
          ${buttons}
          ${mirrorNote}
        </form>`;
  } else {
    const originNote =
      from !== null && !fromIsOpen
        ? notice("warn", th("originClosed", { depot: from }))
        : from === null
          ? notice("note", th("originColleague"))
          : "";
    body = `<form id="return-form">
          <label>${th("depot")}
            <select name="warehouse">${options}</select>
          </label>
          ${originNote}
          ${quantityAndReason}
          ${buttons}
          ${notice("note", th("depotsCount", { count: depots.length, ago: ago(state.cachedAt, now) }))}
          ${mirrorNote}
        </form>`;
  }
  return section({ heading: th("returnHeading", { lot: holding.lot_number }), body });
}

export function wireReturnForm(root: HTMLElement): void {
  root.querySelector("#cancel-return")?.addEventListener("click", () => {
    clearFormDraft();
    state.returning = null;
    render();
  });
  root.querySelector("#return-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveReturn(event.target as HTMLFormElement);
  });
}

/**
 * Record material going back to a depot.
 *
 * THE DESTINATION IS CHOSEN FROM A LIST AND NEVER TYPED. A free text field here would
 * invite a return addressed to a depot that does not exist: the server's `erp_record_id`
 * domain only checks the SHAPE of an id, so before the warehouse list the mistake surfaced
 * hours later as a dead letter in the relay queue — or not at all, if the id happened to
 * belong to a real depot at another site, which the ERP accepts and posts against.
 *
 * The chosen id is checked against the cached list here and again by the server against
 * the live snapshot. Both, deliberately: this one catches a tampered option before the
 * movement is queued, and the server's catches a depot that closed while the return sat in
 * the queue — which this device cannot know about and must not pretend to.
 */
async function saveReturn(form: HTMLFormElement): Promise<void> {
  const target = state.returning;
  const author = authorId();
  const store = runtime.store;
  if (target === null || store === null) return;
  if (author === null) {
    say("error", t("unknownAuthorReturn"));
    render();
    return;
  }

  const live = state.holdings.find((h) => h.lot_id === target.lot_id) ?? target;
  const data = new FormData(form);
  const quantity = String(data.get("quantity") ?? "").trim();
  const reason = String(data.get("reason") ?? "").trim();

  // The picked depot, or — on a device with no list — the one this lot came from, which is
  // the only destination such a device can name without inventing one.
  const picked = String(data.get("warehouse") ?? "").trim();
  const warehouse = picked !== "" ? picked : state.warehouses.length === 0 ? (live.last_received_from ?? null) : null;
  if (warehouse === null) {
    say("error", state.warehouses.length === 0 ? t("noOrigin") : t("pickDepot"));
    render();
    return;
  }
  // A depot the list does not have would be refused by the server anyway; refusing it here
  // means the rep finds out while they are still looking at the form, and it is the one
  // check that catches an option that did not come from the list.
  if (state.warehouses.length > 0 && !state.warehouses.some((w) => w.erp_warehouse_id === warehouse)) {
    say("error", t("unknownDepot", { depot: warehouse }));
    render();
    return;
  }

  const parsed = ReturnBody.safeParse({
    id: mintId(),
    lotId: live.lot_id,
    quantity,
    occurredAt: new Date().toISOString(),
    erpWarehouseId: warehouse,
    ...(reason !== "" ? { reason } : {}),
  });
  if (!parsed.success) {
    say("error", t("cannotSaveReturn", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }
  if (Number(quantity) <= 0) {
    say("error", t("nothingReturned"));
    render();
    return;
  }
  if (Number(quantity) > Number(live.quantity_on_hand)) {
    say("error", t("carryingCannotReturn", { held: formatDecimal(live.quantity_on_hand), lot: live.lot_number, quantity }));
    render();
    return;
  }

  state.outbox = enqueueReturn(state.outbox, parsed.data, Date.now(), { createdBy: author });
  await store.replaceOutbox(state.outbox);

  const remaining = Number(live.quantity_on_hand) - Number(quantity);
  const left = Number.isFinite(remaining) ? Math.max(0, remaining).toFixed(3) : live.quantity_on_hand;
  state.holdings = state.holdings.map((h) => (h.lot_id === live.lot_id ? { ...h, quantity_on_hand: left } : h));
  state.obligations = state.obligations.map((o) => (o.lot_id === live.lot_id ? { ...o, quantity_on_hand: left } : o));

  state.returning = null;
  clearFormDraft();
  say("good", t("savedReturn", { quantity, lot: live.lot_number, depot: nameOfWarehouse(warehouse) }));
  render();
  void drain({ manual: false });
}
