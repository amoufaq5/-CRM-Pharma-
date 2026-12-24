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
import { doctorLabel, ensureDoctorNames, ensureDoctorsAt, knownDoctor, knownDoctorsAt, searchDoctors } from "../doctors/directory.js";
import { doctorName, type Doctor } from "../doctors/model.js";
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
        ${renderContactPicker(original?.erp_contact_id ?? null, original?.erp_account_id ?? null)}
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

/**
 * Who the healthcare professional is (docs/ADR-0022): a choice among the contacts the ERP mirror
 * holds, found with the doctor list's own search, rather than an id typed from memory.
 *
 * Offered: the doctors already known at the chosen account, then what the last search found, and
 * the doctor a correction carries. Searching needs a connection, because a doctor's name is
 * personal data the phone does not keep (docs/ADR-0017); so a rep with no signal can still type
 * the id by hand, behind a fold, exactly as before. The picker wins over the typed id.
 */
const picker: {
  /** What the search box last asked for. */
  query: string;
  /** What that search found, or why there is nothing to show. */
  result: { readonly kind: "idle" } | { readonly kind: "busy" } | Awaited<ReturnType<typeof searchDoctors>>;
  /** The doctor last chosen, kept on offer when a later search does not find them. */
  chosen: string | null;
} = { query: "", result: { kind: "idle" }, chosen: null };

function renderContactPicker(originalId: string | null, originalAccount: string | null): string {
  const offered = new Map<string, Doctor | null>();
  if (originalId !== null && originalId !== "") offered.set(originalId, knownDoctor(originalId));
  if (originalAccount !== null && originalAccount !== "") for (const d of knownDoctorsAt(originalAccount)) offered.set(d.contactId, d);
  if (picker.chosen !== null) offered.set(picker.chosen, knownDoctor(picker.chosen));
  if (picker.result.kind === "found") for (const d of picker.result.doctors) offered.set(d.contactId, d);
  const option = (id: string, d: Doctor | null): string => {
    const name = d !== null ? (doctorName(d) ?? `${t("hcpNameWithheld")} (${id})`) : doctorLabel(id);
    const where = d?.accountName ?? d?.accountId ?? null;
    const selected = id === originalId ? " selected" : "";
    return `<option value="${escapeHtml(id)}"${selected}>${escapeHtml(where !== null ? `${name} · ${where}` : name)}</option>`;
  };
  const status = (() => {
    switch (picker.result.kind) {
      case "busy":
        return `<p class="meta">${th("hcpSearching")}</p>`;
      case "offline":
        return notice("warn", th("hcpSearchOffline"));
      case "failed":
        return notice("error", th("hcpSearchFailed", { detail: picker.result.detail }));
      case "found":
        return picker.result.doctors.length === 0
          ? `<p class="meta">${th("hcpSearchNone", { q: picker.query })}</p>`
          : picker.result.more
            ? `<p class="meta">${th("hcpSearchMore")}</p>`
            : "";
      default:
        return "";
    }
  })();
  return `<div class="row">
      <label>${th("hcpSearchLabel")}<input name="hcpSearch" id="expense-hcp-search" type="search" autocomplete="off" maxlength="100" value="${escapeHtml(picker.query)}" /></label>
      ${button({ id: "expense-hcp-find", type: "button", label: th("hcpSearchButton"), variant: "secondary" })}
    </div>
    ${status}
    <label>${th("hcpPickLabel")}
      <select name="erpContactId" id="expense-hcp-pick">
        <option value="">${th("hcpPickNone")}</option>
        ${[...offered].map(([id, d]) => option(id, d)).join("")}
      </select>
    </label>
    <details class="manual-contact">
      <summary>${th("hcpTypeIdSummary")}</summary>
      <label>${th("hcpContactLabel")}<input name="erpContactIdTyped" type="text" autocomplete="off" dir="ltr" maxlength="64" /></label>
      <p class="meta">${th("hcpTypeIdNote")}</p>
    </details>`;
}

async function findDoctors(root: HTMLElement): Promise<void> {
  const input = root.querySelector<HTMLInputElement>("#expense-hcp-search");
  const q = (input?.value ?? "").trim();
  if (q.length < 2) {
    say("error", t("hcpSearchShort"));
    render();
    return;
  }
  picker.query = q;
  picker.result = { kind: "busy" };
  render();
  picker.result = await searchDoctors(q);
  render();
}

/** Choosing a doctor names them (when the name box is empty) and their account (when it is offered). */
function chooseDoctor(root: HTMLElement, contactId: string): void {
  picker.chosen = contactId === "" ? null : contactId;
  const d = knownDoctor(contactId);
  if (d === null) return;
  const nameBox = root.querySelector<HTMLInputElement>("input[name=hcpName]");
  const name = doctorName(d);
  if (nameBox !== null && nameBox.value.trim() === "" && name !== null) nameBox.value = name;
  const account = root.querySelector<HTMLSelectElement>("select[name=erpAccountId]");
  if (account !== null && account.value === "" && [...account.options].some((o) => o.value === d.accountId)) account.value = d.accountId;
}

/** Forget the last search when the form is opened afresh; for tests too. */
export function resetContactPicker(): void {
  picker.query = "";
  picker.result = { kind: "idle" };
  picker.chosen = null;
}

/** What the form needs before it can name the doctors it offers. Quiet when it cannot. */
export async function prepareClaimForm(query: URLSearchParams): Promise<void> {
  const corrects = query.get("corrects");
  const original = corrects === null ? null : findClaim(corrects);
  await Promise.all([
    ensureDoctorNames([original?.erp_contact_id]),
    ...(original?.erp_account_id ? [ensureDoctorsAt(original.erp_account_id)] : []),
  ]);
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
  root.querySelector("#expense-hcp-find")?.addEventListener("click", () => void findDoctors(root));
  // Enter in the search box searches; it must not save the claim.
  root.querySelector("#expense-hcp-search")?.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key !== "Enter") return;
    event.preventDefault();
    void findDoctors(root);
  });
  root.querySelector("#expense-hcp-pick")?.addEventListener("change", (event) => {
    chooseDoctor(root, (event.target as HTMLSelectElement).value);
  });
  // A rep who picks an account sees the doctors the mirror holds there.
  root.querySelector("select[name=erpAccountId]")?.addEventListener("change", (event) => {
    const account = (event.target as HTMLSelectElement).value;
    if (account !== "") void ensureDoctorsAt(account);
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
    // The picker wins; the typed id is the offline fallback.
    erpContactId: field("erpContactId").trim() !== "" ? field("erpContactId") : field("erpContactIdTyped"),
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
  resetContactPicker();
  say("good", t("saved"));
  navigate("/expenses/:id", { id: out.body.id });
  void drain({ manual: false });
}
