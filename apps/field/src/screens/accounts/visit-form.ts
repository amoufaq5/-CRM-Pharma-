import { enqueueVisit, VisitBody, type Account } from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/mint.js";
import { authorId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { render } from "../../shell/render.js";
import { actions, button, notice, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/** Record a visit against an account. Opened by `data-visit`; a takeover while open. */
export function renderVisitForm(account: Account): string {
  return section({
    heading: th("visitHeading", { account: text(account.name, account.erp_account_id) }),
    body: `<form id="visit-form">
      <div class="row">
        <label>${th("type")}
          <select name="visitType">
            <option value="detailing">${th("typeDetailing")}</option>
            <option value="follow_up">${th("typeFollowUp")}</option>
            <option value="sample_drop">${th("typeSampleDrop")}</option>
            <option value="training">${th("typeTraining")}</option>
            <option value="cycle_meeting">${th("typeCycleMeeting")}</option>
            <option value="other">${th("typeOther")}</option>
          </select>
        </label>
        <label>${th("outcome")}
          <select name="outcome">
            <option value="successful">${th("outcomeSuccessful")}</option>
            <option value="no_access">${th("outcomeNoAccess")}</option>
            <option value="rescheduled">${th("outcomeRescheduled")}</option>
            <option value="declined">${th("outcomeDeclined")}</option>
          </select>
        </label>
        <label>${th("minutes")}
          <input name="durationMinutes" type="number" min="0" max="1440" inputmode="numeric" value="15" />
        </label>
      </div>
      <label>${th("notes")}
        <textarea name="notes" maxlength="10000" placeholder="${escapeHtml(t("notesPlaceholder"))}"></textarea>
      </label>
      <label class="note check">
        <input id="use-location" type="checkbox" /> ${th("attachLocation")}
      </label>
      ${actions(
        button({ id: "save-visit", type: "submit", label: th("saveVisit") }),
        button({ id: "cancel-visit", label: th("cancel"), variant: "secondary" }),
      )}
      ${notice("note", th("visitNote"))}
    </form>`,
  });
}

export function wireVisitForm(root: HTMLElement): void {
  root.querySelector("#cancel-visit")?.addEventListener("click", () => {
    state.recording = null;
    clearFormDraft();
    render();
  });
  root.querySelector("#visit-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveVisit(event.target as HTMLFormElement);
  });
}

async function saveVisit(form: HTMLFormElement): Promise<void> {
  const account = state.recording;
  const store = runtime.store;
  if (account === null || store === null) return;

  const data = new FormData(form);
  const minutes = Number(data.get("durationMinutes"));
  const useLocation = (document.getElementById("use-location") as HTMLInputElement | null)?.checked === true;

  const checkin = useLocation ? await currentPosition() : null;

  const candidate = {
    // Minted HERE, before any network exists. The server upserts by it, so a replay
    // after a dropped connection lands on the same row rather than filing twice.
    id: mintId(),
    erpAccountId: account.erp_account_id,
    visitType: String(data.get("visitType") ?? "detailing"),
    status: "completed",
    occurredAt: new Date().toISOString(),
    outcome: String(data.get("outcome") ?? "successful"),
    durationMinutes: Number.isFinite(minutes) ? Math.trunc(minutes) : null,
    notes: String(data.get("notes") ?? "").trim() === "" ? null : String(data.get("notes")),
    ...(checkin !== null ? { checkin } : {}),
  };

  // Validated against the API's own schema before it is queued. A body the server would
  // refuse must never enter the outbox: inside a batch it comes back as
  // `validation_failed` hours later, which a rep cannot act on and cannot even see.
  const parsed = VisitBody.safeParse(candidate);
  if (!parsed.success) {
    say("error", t("cannotSave", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }

  const author = authorId();
  if (author === null) {
    say("error", t("unknownAuthor"));
    render();
    return;
  }
  state.outbox = enqueueVisit(state.outbox, parsed.data, Date.now(), { createdBy: author });
  await store.replaceOutbox(state.outbox);
  state.recording = null;
  clearFormDraft();
  say("good", t("saved"));
  render();
  void drain({ manual: false });
}

async function currentPosition(): Promise<{ latitude: number; longitude: number; accuracyM?: number } | null> {
  if (!("geolocation" in navigator)) return null;
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) =>
        resolve({
          latitude: p.coords.latitude,
          longitude: p.coords.longitude,
          ...(Number.isFinite(p.coords.accuracy) ? { accuracyM: p.coords.accuracy } : {}),
        }),
      // A refused or unavailable fix is not an error worth blocking a visit over: the
      // visit matters, the coordinates are an extra.
      () => resolve(null),
      { timeout: 8000, maximumAge: 60_000 },
    );
  });
}
