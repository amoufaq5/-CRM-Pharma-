import type { HcpSpendReport } from "@crm/client";

import { state } from "../../app/state.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { formatCurrency } from "../../i18n/format.js";
import { t, th } from "./i18n.js";
import { validPeriod } from "./model.js";
import { expenses, loadHcpReport } from "./state.js";
import { dayText, empty, whileLoading } from "./view.js";
import { say } from "../../ui/toast.js";

/**
 * Spend per healthcare professional, per currency, for a period — the transparency report.
 *
 * Compliance's. It counts only spend the company agreed to bear, and it ends with the spend in the
 * period that names NOBODY, because a report that silently left that out would read as complete
 * when reps have not been recording who spend was for.
 */
export function renderHcpSpend(): string {
  if (!state.roles.includes("compliance")) {
    return section({ heading: th("hcpReportHeading"), body: notice("note", th("hcpNotCompliance")) });
  }
  const { from, to } = expenses.hcpPeriod;
  const form = `<form id="hcp-period">
    <div class="row">
      <label>${th("fromLabel")}<input name="from" type="date" dir="ltr" value="${escapeHtml(from)}" /></label>
      <label>${th("toLabel")}<input name="to" type="date" dir="ltr" value="${escapeHtml(to)}" /></label>
    </div>
    ${actions(button({ type: "submit", label: th("run"), disabled: !state.online }))}
  </form>`;
  return section({
    heading: th("hcpReportHeading"),
    body: `${form}${notice("note", th("hcpReportNote"))}${whileLoading(expenses.hcpReport, renderReport, "hcp-retry")}`,
  });
}

function renderReport(report: HcpSpendReport): string {
  const period = notice("note", th("hcpPeriod", { from: dayText(report.from), to: dayText(report.to) }));
  const rows =
    report.data.length === 0
      ? empty(th("hcpEmpty"))
      : list(
          report.data.map((r) =>
            listItem({
              name: `${escapeHtml(r.hcp_name)} <bdi><code>${escapeHtml(r.erp_contact_id)}</code></bdi>`,
              meta: [
                th("hcpTotals", { total: formatCurrency(r.total, r.currency), count: r.claims }),
                th("hcpReimbursed", { amount: formatCurrency(r.reimbursed_total, r.currency) }),
                ...(r.names.length > 1 ? [th("hcpAlsoSpelled", { names: r.names.join(" · ") })] : []),
                th("hcpAt", { accounts: r.accounts.map((a) => a.name ?? a.erp_account_id).join(" · ") }),
              ],
            }),
          ),
        );
  const nobody =
    report.unattributed.length === 0
      ? ""
      : section({
          heading: th("unattributedHeading"),
          body: `${list(
            report.unattributed.map((u) =>
              listItem({ name: th("unattributedRow", { total: formatCurrency(u.total, u.currency), count: u.claims }) }),
            ),
          )}${notice("warn", th("unattributedNote"))}`,
        });
  return `${period}${rows}${nobody}`;
}

export function wireHcpSpend(root: HTMLElement): void {
  root.querySelector("#hcp-period")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.target as HTMLFormElement);
    const from = String(data.get("from") ?? "");
    const to = String(data.get("to") ?? "");
    if (!validPeriod(from, to)) {
      say("error", t("loadFailed", { detail: `${from} – ${to}` }));
      render();
      return;
    }
    expenses.hcpPeriod = { from, to };
    expenses.hcpReport = { status: "loading" };
    render();
    void loadHcpReport().then(render);
  });
  root.querySelector("#hcp-retry")?.addEventListener("click", () => void loadHcpReport().then(render));
}
