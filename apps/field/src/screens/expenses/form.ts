import { enqueueExpense } from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { authorId, mintId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { navigate } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { claimBodyFromForm, isMapped, offeredCategories, type ClaimFormProblem } from "./model.js";
import { expenses } from "./state.js";
import { categoryName } from "./view.js";

/**
 * A new claim: what was spent, when, on what — and, when a healthcare professional benefited,
 * who.
 *
 * Saved to the phone first. The id is minted here, so a claim written with no signal keeps its
 * identity, and the receipt photo and the submit can be queued against it before the server has
 * ever heard of it.
 *
 * A CORRECTION is the same form opened from a closed claim (`?corrects=<id>`), prefilled from it,
 * and carries `correctsClaimId` — the server checks the original is the rep's own and will not
 * be paid.
 */
export function renderClaimForm(query: URLSearchParams): string {
  const corrects = query.get("corrects");
  const original = corrects === null ? null : findClaim(corrects);
  const mapped = expenses.categories.status === "ready" ? expenses.categories.value : null;
  const categories = offeredCategories(mapped ?? []);
  const today = new Date().toISOString().slice(0, 10);
  const value = (v: string | null | undefined): string => escapeHtml(v ?? "");

  const options = categories
    .map((c) => {
      const known = isMapped(c, mapped);
      const selected = (original?.crm_category ?? "") === c ? " selected" : "";
      return `<option value="${escapeHtml(c)}"${selected}>${escapeHtml(categoryName(c))}${known === false ? th("categoryNotMapped") : ""}</option>`;
    })
    .join("");
  const accountOptions = [
    `<option value="">${th("noAccount")}</option>`,
    ...state.accounts.map(
      (a) =>
        `<option value="${escapeHtml(a.erp_account_id)}"${original?.erp_account_id === a.erp_account_id ? " selected" : ""}>${escapeHtml(a.name ?? a.erp_account_id)}</option>`,
    ),
  ].join("");

  return section({
    heading: original !== null ? th("correctingHeading") : th("formHeading"),
    body: `${original !== null && corrects !== null ? notice("warn", th("correctingNote", { id: corrects.slice(0, 8) })) : ""}
    <form id="expense-form" novalidate>
      <label>${th("categoryLabel")}<select name="crmCategory">${options}</select></label>
      <div class="row">
        <label>${th("amountLabel")}
          <input name="amount" type="text" inputmode="decimal" autocomplete="off" dir="ltr" placeholder="0.00" value="${value(original?.amount)}" />
        </label>
        <label>${th("currencyLabel")}
          <input name="currency" type="text" autocomplete="off" dir="ltr" maxlength="3" class="code-input" value="${value(original?.currency ?? "AED")}" />
        </label>
      </div>
      <label>${th("dateLabel")}<input name="incurredOn" type="date" dir="ltr" value="${value(original?.incurred_on ?? today)}" max="${today}" /></label>
      <label>${th("descriptionLabel")}
        <textarea name="description" maxlength="2000" placeholder="${escapeHtml(t("descriptionPlaceholder"))}">${value(original?.description)}</textarea>
      </label>
      <label>${th("accountLabel")}<select name="erpAccountId">${accountOptions}</select></label>
      <fieldset class="group">
        <legend>${th("hcpHeading")}</legend>
        ${notice("note", th("hcpNote"))}
        <label>${th("hcpContactLabel")}<input name="erpContactId" type="text" autocomplete="off" dir="ltr" value="${value(original?.erp_contact_id)}" /></label>
        <label>${th("hcpNameLabel")}<input name="hcpName" type="text" autocomplete="off" maxlength="200" value="${value(original?.hcp_name)}" /></label>
      </fieldset>
      <input type="hidden" name="correctsClaimId" value="${value(corrects)}" />
      ${actions(
        button({ id: "save-expense", type: "submit", label: th("saveClaim") }),
        `<a class="button secondary" href="#/expenses">${th("cancel")}</a>`,
      )}
      ${notice("note", th("formNote"))}
    </form>`,
  });
}

function findClaim(id: string) {
  if (expenses.mine.status === "ready") {
    const hit = expenses.mine.value.find((c) => c.id === id);
    if (hit !== undefined) return hit;
  }
  const detail = expenses.detail[id];
  return detail?.status === "ready" ? detail.value.claim : null;
}

const PROBLEM_KEY: Readonly<Record<ClaimFormProblem, Parameters<typeof t>[0] | null>> = {
  amount: "amountInvalid",
  currency: "currencyInvalid",
  date: "dateInvalid",
  hcpPairing: "hcpPairing",
  hcpNeedsAccount: "hcpNeedsAccount",
  other: null,
};

export function wireClaimForm(root: HTMLElement): void {
  root.querySelector("#expense-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveClaim(event.target as HTMLFormElement);
  });
}

async function saveClaim(form: HTMLFormElement): Promise<void> {
  const store = runtime.store;
  const author = authorId();
  if (store === null) return;
  if (author === null) {
    say("error", t("noAuthor"));
    render();
    return;
  }
  const data = new FormData(form);
  const field = (name: string): string => String(data.get(name) ?? "");
  const corrects = field("correctsClaimId").trim();
  const out = claimBodyFromForm({
    id: mintId(),
    crmCategory: field("crmCategory"),
    amount: field("amount"),
    currency: field("currency"),
    incurredOn: field("incurredOn"),
    description: field("description"),
    erpAccountId: field("erpAccountId"),
    erpContactId: field("erpContactId"),
    hcpName: field("hcpName"),
    correctsClaimId: corrects === "" ? null : corrects,
  });
  if (!out.ok) {
    const sentences = out.problems.map((p) => {
      const key = PROBLEM_KEY[p];
      return key === null ? t("cannotSave", { issues: out.detail }) : t(key);
    });
    say("error", sentences.join(" "));
    render();
    return;
  }
  state.outbox = enqueueExpense(state.outbox, out.body, Date.now(), { createdBy: author });
  await store.replaceOutbox(state.outbox);
  clearFormDraft();
  say("good", t("saved"));
  navigate("/expenses/:id", { id: out.body.id });
  void drain({ manual: false });
}
