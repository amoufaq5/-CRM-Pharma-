import { enqueueWriteOff, WriteOffBody, type Holding, type WriteOffKind } from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/mint.js";
import { authorId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { formatDate, formatDecimal } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * Take material out of custody.
 *
 * TWO KINDS, AND THE DIFFERENCE IS THE RECORD. `destruction` says the material was
 * destroyed; `expiry_writeoff` says it stopped being counted. The route keeps them apart
 * deliberately and so does this form — a single "dispose" button would have made the ledger
 * unable to answer which happened, which is the question an inspector asks first.
 *
 * The quantity starts EMPTY for the same reason the count form's fields do: this is the one
 * screen in the app that records regulated material no longer existing, and a form that
 * arrives holding "all of it" is one a tired rep confirms without reading. The reason is
 * required by the server and refused here, because an empty one is a row the server must
 * reject hours later from inside a queue.
 */
export function renderWriteOffForm(target: { holding: Holding; because: "expired" | "chosen" }): string {
  const { holding, because } = target;
  const obligation = state.obligations.find((o) => o.lot_id === holding.lot_id);
  const deadline =
    obligation !== undefined
      ? notice(
          obligation.status === "overdue" ? "error" : "warn",
          `${th("obligationExpired", { expired: formatDate(obligation.expired_on), due: formatDate(obligation.due_by) })}${
            obligation.days_overdue > 0 ? th("obligationOverdueSuffix", { count: obligation.days_overdue }) : ""
          }.`,
        )
      : "";
  return section({
    heading: th("writeOffHeading", { lot: holding.lot_number }),
    body: `${deadline}
    <form id="write-off-form">
      <div class="row">
        <label>${th("whatHappened")}
          <select name="kind">
            <option value="destruction" ${because === "chosen" ? "selected" : ""}>${th("kindDestroyed")}</option>
            <option value="expiry_writeoff" ${because === "expired" ? "selected" : ""}>${th("kindExpired")}</option>
          </select>
        </label>
        <label>${th("quantityOf", { quantity: formatDecimal(holding.quantity_on_hand) })}
          <input name="quantity" type="text" inputmode="decimal" autocomplete="off" placeholder="${escapeHtml(t("howMuch"))}" dir="ltr" />
        </label>
      </div>
      <label>${th("reasonRequiredLabel")}
        <input name="reason" type="text" maxlength="500" autocomplete="off" placeholder="${escapeHtml(t("writeOffReasonPlaceholder"))}" />
      </label>
      ${actions(
        button({ id: "save-write-off", type: "submit", label: th("recordIt") }),
        button({ id: "cancel-write-off", label: th("cancel"), variant: "secondary" }),
      )}
      ${notice("note", th("writeOffNote"))}
    </form>`,
  });
}

export function wireWriteOffForm(root: HTMLElement): void {
  root.querySelector("#cancel-write-off")?.addEventListener("click", () => {
    state.writingOff = null;
    clearFormDraft();
    render();
  });
  root.querySelector("#write-off-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveWriteOff(event.target as HTMLFormElement);
  });
}

/**
 * Record material leaving custody.
 *
 * The simplest write in this app and the one with the least margin: there is no second half
 * to wait for, nothing depends on it, and what it records is that regulated material no
 * longer exists. So everything that can be refused is refused here — an empty reason, a
 * quantity that is not a number the ledger can hold, more than the rep is carrying — rather
 * than hours later from inside a queue, where the rep has already put the box in a bin.
 */
async function saveWriteOff(form: HTMLFormElement): Promise<void> {
  const target = state.writingOff;
  const author = authorId();
  const store = runtime.store;
  if (target === null || store === null) return;
  if (author === null) {
    say("error", t("unknownAuthorWriteOff"));
    render();
    return;
  }

  const data = new FormData(form);
  const quantity = String(data.get("quantity") ?? "").trim();
  const reason = String(data.get("reason") ?? "").trim();
  const kind = String(data.get("kind") ?? "") as WriteOffKind;

  if (reason === "") {
    say("error", t("reasonRequired"));
    render();
    return;
  }

  // The live holding, not the snapshot the form was opened with — a drain that settled
  // another movement refreshes the balances underneath an open form.
  const live = state.holdings.find((h) => h.lot_id === target.holding.lot_id) ?? target.holding;
  const parsed = WriteOffBody.safeParse({
    id: mintId(),
    lotId: live.lot_id,
    quantity,
    occurredAt: new Date().toISOString(),
    kind,
    reason,
  });
  if (!parsed.success) {
    say("error", t("cannotRecord", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }
  if (Number(quantity) <= 0) {
    say("error", t("nothingDisposed"));
    render();
    return;
  }
  if (Number(quantity) > Number(live.quantity_on_hand)) {
    say("error", t("carryingCannotWriteOff", { held: formatDecimal(live.quantity_on_hand), lot: live.lot_number, quantity }));
    render();
    return;
  }

  state.outbox = enqueueWriteOff(state.outbox, parsed.data, Date.now(), { createdBy: author });
  await store.replaceOutbox(state.outbox);

  const remaining = Number(live.quantity_on_hand) - Number(quantity);
  state.holdings = state.holdings.map((h) =>
    h.lot_id === live.lot_id
      ? { ...h, quantity_on_hand: Number.isFinite(remaining) ? Math.max(0, remaining).toFixed(3) : h.quantity_on_hand }
      : h,
  );
  // The obligation's own `quantity_on_hand` comes from the holding, so the screen moves it
  // to "dealt with" the moment the row is queued — and the obligation stays listed, because
  // only the sweep can close it and saying otherwise would be a claim this device cannot
  // make.
  state.obligations = state.obligations.map((o) =>
    o.lot_id === live.lot_id
      ? { ...o, quantity_on_hand: Number.isFinite(remaining) ? Math.max(0, remaining).toFixed(3) : o.quantity_on_hand }
      : o,
  );

  state.writingOff = null;
  clearFormDraft();
  say("good", t(kind === "destruction" ? "savedDestroyed" : "savedWrittenOff", { quantity, lot: live.lot_number }));
  render();
  void drain({ manual: false });
}
