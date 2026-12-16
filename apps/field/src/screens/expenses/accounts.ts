import { ExpenseMappingBody, type ExpenseAccountMap } from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { expenses, loadAccountMap } from "./state.js";
import { categoryName, needsNetworkNote, whileLoading } from "./view.js";

/**
 * Which ERP account each expense category posts to — Finance's map, and an administrator's.
 *
 * THE PROPOSALS ARE OFFERS, NOT DEFAULTS (docs/ADR-0004). The server proposes the ERP's standard
 * account for every category with no mapping row; accepting one opens the same form as typing a
 * code, prefilled, and the write is the same audited `PUT` with the administrator's reason.
 * Nothing posts from a proposal, and a category somebody deliberately switched off is not
 * proposed again.
 */
export function renderAccountMap(): string {
  if (!state.roles.includes("administrator")) {
    return section({ heading: th("accountsHeading"), body: notice("note", th("accountsNotAdmin")) });
  }
  return section({
    heading: th("accountsHeading"),
    body: `${notice("note", th("accountsIntro"))}${whileLoading(expenses.accountMap, renderMap, "account-map-retry")}${needsNetworkNote(state.online)}`,
  });
}

function renderMap(map: ExpenseAccountMap): string {
  const editing = expenses.editingMapping;
  const form = editing !== null ? renderMappingForm(editing.category, editing.code) : "";
  const disabled = !state.online;

  const mapped = list(
    map.data.map((m) =>
      listItem({
        name: escapeHtml(categoryName(m.crm_category)),
        meta: [
          m.erp_cost_center_code === null
            ? th("mappedTo", { code: m.erp_ledger_account_code })
            : th("mappedToCc", { code: m.erp_ledger_account_code, cc: m.erp_cost_center_code }),
          ...(m.is_active ? [] : [`<span class="badge warn">${th("inactive")}</span>`]),
        ],
        actions: `${button({ label: th("edit"), variant: "secondary", data: { mapCategory: m.crm_category, mapCode: m.erp_ledger_account_code }, disabled })}${
          m.is_active ? button({ label: th("deactivate"), variant: "secondary", data: { unmapCategory: m.crm_category }, disabled }) : ""
        }`,
      }),
    ),
  );

  const unmapped =
    map.unmapped.length === 0
      ? ""
      : section({
          heading: th("unmappedHeading", { count: map.unmapped.length }),
          body: list(
            map.unmapped.map((u) =>
              listItem({ name: escapeHtml(categoryName(u.crm_category)), meta: th("unmappedRow", { count: u.draft_claims }), metaTone: "error" }),
            ),
          ),
        });

  const suggestions =
    map.suggestions.length === 0
      ? ""
      : section({
          heading: th("suggestionsHeading"),
          body: `${notice("note", th("suggestionsNote"))}${list(
            map.suggestions.map((s) =>
              listItem({
                name: escapeHtml(categoryName(s.crm_category)),
                meta: [
                  th("suggestion", { code: s.erp_ledger_account_code, name: s.erp_account_name }),
                  th(s.because === "claimed" ? "becauseClaimed" : "becauseStandard"),
                ],
                actions: button({ label: th("accept"), data: { mapCategory: s.crm_category, mapCode: s.erp_ledger_account_code }, disabled }),
              }),
            ),
          )}`,
        });

  return `${form}${unmapped}${suggestions}${map.data.length > 0 ? mapped : ""}`;
}

function renderMappingForm(category: string, code: string): string {
  return section({
    heading: th("editHeading", { category: categoryName(category) }),
    body: `<form id="mapping-form" data-category="${escapeHtml(category)}">
      <label>${th("codeLabel")}<input name="code" type="text" dir="ltr" autocomplete="off" maxlength="50" class="code-input" value="${escapeHtml(code)}" /></label>
      <label>${th("ccLabel")}<input name="cc" type="text" dir="ltr" autocomplete="off" maxlength="50" class="code-input" /></label>
      <label>${th("reasonLabel")}<input name="reason" type="text" maxlength="1000" autocomplete="off" value="${escapeHtml(t("defaultReason"))}" /></label>
      ${actions(
        button({ type: "submit", label: th("setIt"), disabled: !state.online || expenses.busy !== null }),
        button({ id: "cancel-mapping", label: th("cancel"), variant: "secondary" }),
      )}
    </form>`,
  });
}

export function wireAccountMap(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-map-category]")) {
    b.addEventListener("click", () => {
      clearFormDraft();
      expenses.editingMapping = { category: b.dataset["mapCategory"] ?? "", code: b.dataset["mapCode"] ?? "" };
      render();
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-unmap-category]")) {
    b.addEventListener("click", () => {
      const category = b.dataset["unmapCategory"];
      const reason = globalThis.prompt?.(t("reasonLabel")) ?? null;
      if (category !== undefined && reason !== null) void deactivate(category, reason);
    });
  }
  root.querySelector("#cancel-mapping")?.addEventListener("click", () => {
    expenses.editingMapping = null;
    clearFormDraft();
    render();
  });
  root.querySelector("#mapping-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    void save(form.dataset["category"] ?? "", new FormData(form));
  });
  root.querySelector("#account-map-retry")?.addEventListener("click", () => void loadAccountMap().then(render));
}

async function save(category: string, data: FormData): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || expenses.busy !== null) return;
  const cc = String(data.get("cc") ?? "").trim();
  const parsed = ExpenseMappingBody.safeParse({
    erpLedgerAccountCode: String(data.get("code") ?? "").trim(),
    ...(cc !== "" ? { erpCostCenterCode: cc } : {}),
    reason: String(data.get("reason") ?? "").trim(),
  });
  if (!parsed.success) {
    say("error", t("reasonShort"));
    render();
    return;
  }
  expenses.busy = category;
  render();
  const result = await transport.putExpenseMapping(category, parsed.data);
  expenses.busy = null;
  if (result.kind === "ok") {
    // 202 is the two-person rule: re-pointing an existing mapping waits for a second signature.
    say("good", result.status === 202 ? t("mappingProposed") : t("mappingSaved", { category: categoryName(category) }));
    expenses.editingMapping = null;
    clearFormDraft();
    await loadAccountMap();
  } else {
    say(result.kind === "network" ? "warn" : "error", result.kind === "network" ? t("needsNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status) }));
  }
  render();
}

async function deactivate(category: string, reason: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  if (reason.trim().length < 10) {
    say("error", t("reasonShort"));
    render();
    return;
  }
  const result = await transport.deactivateExpenseMapping(category, reason.trim());
  if (result.kind === "ok") {
    say("good", t("mappingDeactivated", { category: categoryName(category) }));
    await loadAccountMap();
  } else {
    say("error", result.kind === "network" ? t("needsNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status) }));
  }
  render();
}
