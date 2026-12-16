import type { NotifyAddressCoverage, NotifyAddressGap } from "@crm/client";

import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { refreshReference } from "../../app/sync.js";
import { formatDate } from "../../i18n/format.js";
import { locale } from "../../i18n/index.js";
import { render } from "../../shell/render.js";
import { button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * Where MY signals go — one line, for any rep (0065).
 *
 * Here because of what 0064 built: an `urgent` escalation whose whole case is reaching
 * somebody who has not opened the app in a week. A rep who is told "we emailed you" and did
 * not get it needs to be able to see whether anything was ever going to be, and the honest
 * answer is usually "nowhere" — which is the answer they take to an administrator.
 *
 * NO FORM, and that is deliberate rather than unfinished. Letting a rep type their own
 * destination would make this a self-service mailing list: a notification carries an account
 * name, a lot number and a reason, so where it goes is a tenant's decision with an author and
 * a sentence (0061) and not a preference.
 *
 * Absent while the answer is unknown, never guessed: a device that printed "nothing is emailed
 * to you" before it had asked would be stating the one thing a rep would act on by stopping
 * watching their inbox.
 */
export function renderMyNotifyAddress(): string {
  const mine = state.myNotifyAddress;
  if (mine === null) return "";
  const address = mine.address ?? null;
  if (address === null || address === "") {
    return section({ heading: th("myHeading"), body: notice("note", th("nowhere")) });
  }
  return section({
    heading: th("myHeading"),
    body: notice(
      "note",
      `<bdi>${escapeHtml(address)}</bdi>${
        mine.updatedAt === null || mine.updatedAt === undefined ? "" : th("setOn", { date: formatDate(mine.updatedAt) })
      }${th("myAddressNote")}`,
    ),
  });
}

/**
 * Who this tenant could email, and who it could not (0065). Administrator only.
 *
 * ABSENT rather than empty for everyone else, like the configuration history: a heading with
 * nothing under it reads as "everybody is reachable", which is a claim this device has not
 * been told.
 *
 * `endpoints === 0` IS THE INTERESTING CASE and it is said rather than hidden. A tenant with no
 * enabled `email_recipient` endpoint has no gap — nothing would have mailed any of these
 * people either way. The server writes that sentence (`summary`, in English);
 * `coverageSentence` shows it as written in English and says it from the numbers otherwise.
 *
 * THE SUGGESTION IS A SUGGESTION. `work_email_hint` comes from the ERP's Employee record and
 * must never be load-bearing, so it arrives labelled as the ERP's guess, it fills the box, and
 * an administrator presses the button. That press is the confirmation.
 */
/**
 * The coverage sentence. The server writes it in English (`summary`); English shows that
 * verbatim, and any other language says the same thing from the structured fields beside it,
 * so a translated screen never carries an English sentence in the middle of it.
 */
function coverageSentence(coverage: NotifyAddressCoverage): string {
  if (locale() === "en") return coverage.summary;
  const missing = coverage.missing.length;
  const counts = { reps: coverage.reps, missing, endpoints: coverage.endpoints };
  if (coverage.reps === 0) return t("coverageNoReps");
  if (missing === 0) return coverage.endpoints === 0 ? t("coverageAllAddressedNoEndpoint", counts) : t("coverageAllAddressed", counts);
  return coverage.endpoints === 0 ? t("coverageGapNoEndpoint", counts) : t("coverageGap", counts);
}

export function renderNotifyAddresses(): string {
  const coverage = state.notifyAddresses;
  if (coverage === null) return "";
  const heading = th("coverageHeading", { addressed: coverage.addressed, reps: coverage.reps });
  if (coverage.missing.length === 0) {
    return section({ heading, body: notice("note", `${escapeHtml(coverageSentence(coverage))}.`) });
  }
  return section({
    heading,
    body: `${notice(coverage.endpoints === 0 ? "note" : "warn", `${escapeHtml(coverageSentence(coverage))}.`)}
    <form id="notify-address-form">${list(coverage.missing.map(renderGap))}</form>
    ${notice("note", th("coverageNote"))}`,
  });
}

/** One rep with nowhere to mail: the ERP's guess, a box, and a button. */
function renderGap(gap: NotifyAddressGap): string {
  const suggestion = gap.suggestion ?? "";
  const hint =
    suggestion === ""
      ? `<span class="meta">${th("noSuggestion")}</span>`
      : `<span class="meta">${th("suggestion", { address: suggestion })}</span>`;
  // The kit's button is `type="button"` by default, and that is load-bearing here: this sits
  // inside a form, and a `<button>` with no type submits it, so the page navigates and the
  // write never leaves the device.
  return listItem({
    name: `${escapeHtml(gap.display_name)} — ${escapeHtml(gap.employee_number)}`,
    extra: `${hint}
    <label>${th("address")}
      <input type="email" name="address-${escapeHtml(gap.rep_profile_id)}" maxlength="254"
             autocomplete="off" spellcheck="false" value="${escapeHtml(suggestion)}"
             placeholder="name@example.com" dir="ltr" />
    </label>
    <label>${th("yourReason")}
      <input type="text" name="address-reason-${escapeHtml(gap.rep_profile_id)}" maxlength="1000"
             placeholder="${escapeHtml(t("reasonPlaceholder"))}" />
    </label>
    <span class="actions">${button({ label: th("set"), data: { setAddress: gap.rep_profile_id }, disabled: !state.online })}</span>`,
  });
}

export function wireNotifyAddresses(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-set-address]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["setAddress"];
      if (id !== undefined) void setNotifyAddress(id);
    });
  }
}

/**
 * Sets where one rep's notifications are emailed (0065).
 *
 * BOTH FIELDS CHECKED HERE and both checked again by the server, which is not redundancy: the
 * address has two rules that only the server knows in full, so this checks the one thing a
 * device can be sure of — that something was typed, and that the reason is a sentence — and
 * lets the server own the shape.
 *
 * The draft is captured on every refusal: a typed address and a typed reason must survive a
 * re-render, or an administrator working through twelve reps retypes the one the server just
 * complained about.
 */
async function setNotifyAddress(repProfileId: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const addressField = document.querySelector(`[name="address-${CSS.escape(repProfileId)}"]`);
  const reasonField = document.querySelector(`[name="address-reason-${CSS.escape(repProfileId)}"]`);
  const address = addressField instanceof HTMLInputElement ? addressField.value.trim() : "";
  const reason = reasonField instanceof HTMLInputElement ? reasonField.value.trim() : "";

  if (address === "") {
    captureFormDraft();
    say("error", t("typeAddressFirst"));
    render();
    return;
  }
  if (reason.length < 10) {
    captureFormDraft();
    say("error", t("sayHow"));
    render();
    return;
  }

  const result = await transport.setNotifyAddress(repProfileId, { address, reason });
  if (result.kind !== "ok") {
    captureFormDraft();
    say(
      result.kind === "network" ? "warn" : "error",
      result.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status) }),
    );
    render();
    return;
  }

  clearFormDraft();
  say("good", t("setDone"));
  // Refreshed rather than patched in place: the row leaves the to-do list, the counts in the
  // heading move, and the sentence under it may change. Re-asking the server is the only way
  // all three agree.
  await refreshReference();
}
