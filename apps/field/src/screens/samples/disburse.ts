import {
  DisbursementBody,
  checkHandOut,
  confirmationsForLot,
  enqueueDisbursement,
  enqueueSignature,
  type Holding,
} from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/mint.js";
import { authorId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { formatDecimal } from "../../i18n/format.js";
import { here } from "../../router.js";
import { render } from "../../shell/render.js";
import { capture } from "../../signature.js";
import { actions, button, notice, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { handOutRefusal } from "../device/hand-out-gate.js";
import { handOutMessage } from "./custody/hand-over.js";
import { t, th } from "./i18n.js";
import { pad } from "./pad.js";

export function renderDisburseForm(holding: Holding): string {
  return section({
    heading: th("disburseHeading", { lot: holding.lot_number }),
    body: `<form id="disburse-form">
      <div class="row">
        <label>${th("toAccount")}
          <select name="erpAccountId">
            ${state.accounts
              .map((a) => `<option value="${escapeHtml(a.erp_account_id)}"${a.erp_account_id === fromVisit().account ? " selected" : ""}>${escapeHtml(text(a.name, a.erp_account_id))}</option>`)
              .join("")}
          </select>
        </label>
        <label>${th("quantityOf", { quantity: formatDecimal(holding.quantity_on_hand) })}
          <input name="quantity" type="text" inputmode="decimal" value="1" autocomplete="off" dir="ltr" />
        </label>
      </div>
      <label>${th("receivedBy")}
        <input name="recipientName" type="text" maxlength="200" autocomplete="off" placeholder="${escapeHtml(t("receivedByPlaceholder"))}" />
      </label>
      <label>${th("signature")}
        <canvas id="signature-pad" class="signature" width="600" height="180"></canvas>
      </label>
      ${actions(button({ id: "clear-signature", label: th("clearSignature"), variant: "secondary" }))}
      ${actions(
        button({ id: "save-disbursement", type: "submit", label: th("recordDisbursement") }),
        button({ id: "cancel-disbursement", label: th("cancel"), variant: "secondary" }),
      )}
      ${notice("note", th("disburseNote"))}
    </form>`,
  });
}

export function wireDisburseForm(root: HTMLElement): void {
  root.querySelector("#cancel-disbursement")?.addEventListener("click", () => {
    state.disbursing = null;
    clearFormDraft();
    pad.release();
    render();
  });
  root.querySelector("#clear-signature")?.addEventListener("click", () => pad.clear());

  const canvas = root.querySelector("#signature-pad");
  if (canvas instanceof HTMLCanvasElement) pad.attach(canvas);

  root.querySelector("#disburse-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveDisbursement(event.target as HTMLFormElement);
  });
}

/**
 * Record a disbursement: two queued rows, in an order the engine knows about.
 *
 * The signature is hashed HERE, once, from the same bytes that go into the second row —
 * so the digest the ledger commits to and the image that is uploaded agree by
 * construction rather than by a later comparison. The server recomputes it and answers
 * `signature_mismatch` if they ever disagree, and that refusal is permanent, which is why
 * it must not be possible to produce one by accident.
 */
async function saveDisbursement(form: HTMLFormElement): Promise<void> {
  const holding = state.disbursing;
  const store = runtime.store;
  if (holding === null || store === null) return;

  const data = new FormData(form);
  const recipientName = String(data.get("recipientName") ?? "").trim();
  const quantity = String(data.get("quantity") ?? "").trim();

  // THE OFFLINE RULE (ADR-0005): only stock confirmed — on the server or by a confirmation
  // still queued here — and never more than held. The holding on screen is exactly that, so
  // it is the figure checked; a controlled lot never reaches this form (its button opens the
  // hand-over screen, which names the units).
  const live = state.holdings.find((h) => h.lot_id === holding.lot_id) ?? holding;
  const refusal = checkHandOut({ quantity, held: live.quantity_on_hand, controlled: live.controlled === true });
  if (refusal !== null) {
    say("error", handOutMessage(refusal, live));
    render();
    return;
  }

  const padNow = pad.current();
  if (padNow === null || padNow.isEmpty()) {
    say("error", t("signatureRequired"));
    render();
    return;
  }

  let signature;
  try {
    signature = await capture(await padNow.toPng());
  } catch (err) {
    say("error", (err as Error).message);
    render();
    return;
  }

  const disbursementId = mintId();
  const candidate = {
    id: disbursementId,
    lotId: holding.lot_id,
    quantity,
    occurredAt: new Date().toISOString(),
    erpAccountId: String(data.get("erpAccountId") ?? ""),
    recipientName,
    signatureSha256: signature.sha256,
    // Opened from a visit (`#/samples?visit=…&account=…`): the hand-over is recorded against
    // it, but only while the account is still the visit's — a rep who changed the account in
    // the select is handing over somewhere else, and the link would then point at the wrong call.
    ...(fromVisit().visit !== null && fromVisit().account === String(data.get("erpAccountId") ?? "")
      ? { visitId: fromVisit().visit }
      : {}),
  };

  // Validated against the API's own schema before anything is queued. A quantity with
  // four decimals, or an empty recipient, must fail at the keyboard: inside a batch it
  // comes back as `validation_failed` hours later, which a rep cannot act on.
  const parsed = DisbursementBody.safeParse(candidate);
  if (!parsed.success) {
    say("error", t("cannotSaveDisbursement", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }

  // The offline policy (ADR-0006): only against this rep's confirmed stock, never above it after
  // what is already queued, and not at all once the reference data is past the tenant's limit.
  // Checked after the custody rule above (ADR-0005), which is about the figure on screen; this
  // one adds the freshness of the reference data and the server's confirmed stock.
  const offlineRefusal = await handOutRefusal(parsed.data.lotId, parsed.data.quantity);
  if (offlineRefusal !== null) {
    say("error", offlineRefusal);
    render();
    return;
  }

  const author = authorId();
  if (author === null) {
    say("error", t("unknownAuthorDisburse"));
    render();
    return;
  }
  const signatureId = mintId();
  let queue = enqueueDisbursement(state.outbox, parsed.data, Date.now(), {
    createdBy: author,
    dependsOn: confirmationsForLot(state.outbox, holding.lot_id),
  });
  queue = enqueueSignature(
    queue,
    { id: signatureId, contentType: signature.contentType, contentBase64: signature.base64 },
    Date.now(),
    { createdBy: author, disbursementId },
  );
  state.outbox = queue;
  await store.replaceOutbox(state.outbox);

  // The holding on screen is decremented optimistically, so a rep disbursing twice from
  // one lot is not offered stock the first disbursement has already spent. The server is
  // the authority and `refreshReference` replaces this the moment there is a network.
  const remaining = Number(holding.quantity_on_hand) - Number(quantity);
  state.holdings = state.holdings.map((h) =>
    h.lot_id === holding.lot_id
      ? {
          ...h,
          // `toFixed(3)` to match the column's own spelling. The server sends numeric(16,3)
          // as text — "10.000" — and `String(8)` would put "8" on the same screen for the
          // same kind of number, which reads as two different units.
          quantity_on_hand: Number.isFinite(remaining) ? Math.max(0, remaining).toFixed(3) : h.quantity_on_hand,
        }
      : h,
  );

  pad.release();
  clearFormDraft();
  state.disbursing = null;
  say("good", t("savedDisbursement"));
  render();
  void drain({ manual: false });
}

/** The visit this hand-over was opened from, if the samples screen was reached from one. */
function fromVisit(): { readonly visit: string | null; readonly account: string | null } {
  const q = here().query;
  const visit = q.get("visit");
  return { visit: visit !== null && /^[0-9a-f-]{36}$/i.test(visit) ? visit : null, account: q.get("account") };
}
