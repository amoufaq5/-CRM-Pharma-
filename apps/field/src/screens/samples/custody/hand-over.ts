import {
  DisbursementBody,
  checkHandOut,
  confirmationsForLot,
  enqueueDisbursement,
  enqueueSignature,
  type HandOutRefusal,
  type Holding,
  type SampleUnit,
} from "@crm/client";

import { clearFormDraft } from "../../../app/draft.js";
import { authorId, mintId } from "../../../app/names.js";
import { runtime } from "../../../app/runtime.js";
import { state } from "../../../app/state.js";
import { drain } from "../../../app/sync.js";
import { handOutRefusal } from "../../device/hand-out-gate.js";
import { formatDate, formatDecimal } from "../../../i18n/format.js";
import { href, navigate } from "../../../router.js";
import { render } from "../../../shell/render.js";
import { capture } from "../../../signature.js";
import { actions, button, emptyState, notice, section } from "../../../ui/components.js";
import { escapeHtml, text } from "../../../ui/html.js";
import { say } from "../../../ui/toast.js";
import { pad } from "../pad.js";
import { t, th } from "./i18n.js";
import { facts, linkButton, serialPicker } from "./parts.js";

/**
 * A direct hand-over to a prescriber, outside any visit form.
 *
 * THE OFFLINE RULE, enforced here and tested in `@crm/client`'s `checkHandOut`: a rep may hand
 * out samples with no signal only against stock already confirmed — on the server, or on this
 * device by a confirmation still queued — and never more than that. An issue not yet confirmed
 * is not offered at all, because it is not in the holdings; a lot the device holds nothing of
 * cannot be opened here. A controlled lot names its units: one held serial per unit.
 */

/** The serials of one lot this rep holds now, on this device's knowledge. */
export function heldSerials(units: readonly SampleUnit[], lotId: string): readonly string[] {
  return units.filter((u) => u.lot_id === lotId && u.status === "held").map((u) => u.serial);
}

export function renderHandOverPage(holding: Holding | undefined, units: readonly SampleUnit[], pendingConfirmations: number): string {
  if (holding === undefined || Number(holding.quantity_on_hand) <= 0) {
    return section({
      body: `${emptyState(th("handOverNothingHeld"))}${actions(linkButton(href("/samples"), th("backToSamples"), "secondary"))}`,
    });
  }
  const controlled = holding.controlled === true;
  const serials = controlled ? heldSerials(units, holding.lot_id) : [];
  const accounts = state.accounts;
  return [
    section({
      heading: th("handOverHeading"),
      body: facts([
        [th("lot"), `<bdi>${escapeHtml(holding.lot_number)}</bdi> · ${escapeHtml(holding.erp_item_id)}`],
        [th("held"), escapeHtml(formatDecimal(holding.quantity_on_hand))],
        [th("expiry"), holding.expiry_date !== null ? escapeHtml(formatDate(holding.expiry_date)) : th("unknown")],
      ]),
    }),
    pendingConfirmations > 0 ? section({ body: notice("note", th("handOverAfterConfirmation", { count: pendingConfirmations })) }) : "",
    section({
      body: `<form id="hand-over-form" data-lot="${escapeHtml(holding.lot_id)}">
        <label>${th("prescriber")}
          <select name="erpAccountId">
            ${accounts.map((a) => `<option value="${escapeHtml(a.erp_account_id)}">${escapeHtml(text(a.name, a.erp_account_id))}</option>`).join("")}
          </select>
        </label>
        ${
          controlled
            ? `<fieldset class="plain"><legend>${th("pickUnits")}</legend>${
                serials.length > 0 ? serialPicker("serials", serials) : notice("warn", th("noUnitsCached"))
              }</fieldset>`
            : `<label>${th("quantityHeld", { quantity: formatDecimal(holding.quantity_on_hand) })}
                <input name="quantity" type="text" inputmode="decimal" value="1" autocomplete="off" dir="ltr" />
              </label>`
        }
        <label>${th("receivedBy")}
          <input name="recipientName" type="text" maxlength="200" autocomplete="off" />
        </label>
        <label>${th("signature")}
          <canvas id="hand-over-signature" class="signature" width="600" height="180"></canvas>
        </label>
        ${actions(button({ id: "hand-over-clear", label: th("clearSignature"), variant: "secondary" }))}
        ${actions(button({ id: "hand-over-save", type: "submit", label: th("recordHandOver") }), linkButton(href("/samples"), th("cancel"), "secondary"))}
        ${notice("note", th("handOverNote"))}
      </form>`,
    }),
  ].join("");
}

/** A refusal in the rep's words. */
export function handOutMessage(refusal: HandOutRefusal, holding: Holding): string {
  switch (refusal) {
    case "bad_quantity":
      return t("refuseBadQuantity");
    case "not_held":
      return t("refuseNotHeld", { lot: holding.lot_number });
    case "more_than_held":
      return t("refuseMoreThanHeld", { held: formatDecimal(holding.quantity_on_hand), lot: holding.lot_number });
    case "serials_mismatch":
      return t("refuseSerials");
    case "serial_not_held":
      return t("refuseSerialNotHeld");
  }
}

export function wireHandOverPage(root: HTMLElement): void {
  const canvas = root.querySelector("#hand-over-signature");
  if (canvas instanceof HTMLCanvasElement) pad.attach(canvas);
  root.querySelector("#hand-over-clear")?.addEventListener("click", () => pad.clear());
  root.querySelector("#hand-over-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveHandOver(event.target as HTMLFormElement);
  });
}

async function saveHandOver(form: HTMLFormElement): Promise<void> {
  const store = runtime.store;
  const holding = state.holdings.find((h) => h.lot_id === form.dataset["lot"]);
  if (store === null || holding === undefined) return;
  const author = authorId();
  if (author === null) {
    say("error", t("unknownAuthor"));
    render();
    return;
  }
  const data = new FormData(form);
  const controlled = holding.controlled === true;
  const serials = controlled ? data.getAll("serials").map(String) : [];
  const quantity = controlled ? String(serials.length) : String(data.get("quantity") ?? "").trim();

  const refusal = checkHandOut({
    quantity,
    held: holding.quantity_on_hand,
    controlled,
    serials,
    heldSerials: heldSerials(state.units, holding.lot_id),
  });
  if (refusal !== null) {
    say("error", handOutMessage(refusal, holding));
    render();
    return;
  }
  const live = pad.current();
  if (live === null || live.isEmpty()) {
    say("error", t("signatureRequired"));
    render();
    return;
  }
  let signature;
  try {
    signature = await capture(await live.toPng());
  } catch (err) {
    say("error", (err as Error).message);
    render();
    return;
  }
  const id = mintId();
  const parsed = DisbursementBody.safeParse({
    id,
    lotId: holding.lot_id,
    quantity,
    occurredAt: new Date().toISOString(),
    erpAccountId: String(data.get("erpAccountId") ?? ""),
    recipientName: String(data.get("recipientName") ?? "").trim(),
    signatureSha256: signature.sha256,
    ...(controlled ? { serials } : {}),
  });
  if (!parsed.success) {
    say("error", t("cannotSave", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }
  // The offline policy (ADR-0006) holds for a controlled lot as for any other hand-out: not at
  // all once the reference data is past the tenant's block figure, and never above the
  // confirmed stock less what is already queued.
  const offline = await handOutRefusal(parsed.data.lotId, parsed.data.quantity);
  if (offline !== null) {
    say("error", offline);
    render();
    return;
  }
  // The confirmations still queued for this lot: the hand-over waits for them, so the server
  // hears "this stock arrived" before "some of it was handed out".
  const dependsOn = confirmationsForLot(state.outbox, holding.lot_id);
  let queue = enqueueDisbursement(state.outbox, parsed.data, Date.now(), { createdBy: author, dependsOn });
  queue = enqueueSignature(
    queue,
    { id: mintId(), contentType: signature.contentType, contentBase64: signature.base64 },
    Date.now(),
    { createdBy: author, disbursementId: id },
  );
  state.outbox = queue;
  await store.replaceOutbox(state.outbox);

  const left = Math.max(0, Number(holding.quantity_on_hand) - Number(quantity)).toFixed(3);
  state.holdings = state.holdings.map((h) => (h.lot_id === holding.lot_id ? { ...h, quantity_on_hand: left } : h));
  if (controlled) {
    const gone = new Set(serials);
    state.units = state.units.map((u) => (u.lot_id === holding.lot_id && gone.has(u.serial) ? { ...u, status: "disbursed" } : u));
  }
  pad.release();
  clearFormDraft();
  say("good", t("savedHandOver", { quantity: formatDecimal(quantity), lot: holding.lot_number }));
  navigate("/samples");
  render();
  void drain({ manual: false });
}
