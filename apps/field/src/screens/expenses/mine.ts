import type { ExpenseClaim } from "@crm/client";

import { authorId } from "../../app/names.js";
import { state } from "../../app/state.js";
import { href } from "../../router.js";
import { list, listItem, notice, section } from "../../ui/components.js";
import { th } from "./i18n.js";
import { claimFromEntry, unsentClaims } from "./model.js";
import { expenses } from "./state.js";
import { categoryName, dayText, empty, money, stateBadge, whileLoading } from "./view.js";

/**
 * The rep's own claims: what is still on the phone, then what the server holds.
 *
 * Unsent claims come FIRST and say so. A claim saved in a car park with no signal is the rep's
 * most recent act and the one they will look for; listing only the server's answer would make it
 * look as if saving had done nothing.
 */
export function renderMine(): string {
  const author = authorId();
  const unsent = unsentClaims(state.outbox, author);
  const unsentIds = new Set(unsent.map((u) => u.entry.id));

  const unsentRows = unsent.map((u) => {
    const c = claimFromEntry(u.entry);
    const refused = u.entry.state === "rejected";
    const meta = [
      th("claimMeta", { category: categoryName(c.crm_category), date: dayText(c.incurred_on) }),
      refused
        ? th("unsentRefused", { reason: u.entry.lastReason ?? "" })
        : `<span class="badge warn">${th("unsent")}</span>`,
      ...(c.hcp_name !== null ? [th("forHcp", { name: c.hcp_name })] : []),
      ...(u.receiptQueued ? [th("receiptWaiting")] : []),
      ...(u.submitQueued ? [th("submitWaiting")] : []),
    ];
    return listItem({
      name: `<a href="${href("/expenses/:id", { id: c.id })}">${money(c.amount, c.currency)}</a>`,
      meta,
      ...(refused ? { metaTone: "error" as const } : {}),
    });
  });

  const body = whileLoading(
    expenses.mine,
    (claims) => {
      const rows = [...unsentRows, ...claims.filter((c) => !unsentIds.has(c.id)).map(claimRow)];
      return rows.length === 0 ? empty(th("noClaims")) : list(rows);
    },
    "expenses-retry",
  );
  // While the server list is loading or out of reach, the phone's own claims are still worth
  // showing — they are the ones the rep cannot see anywhere else.
  const offlineExtra = expenses.mine.status !== "ready" && unsentRows.length > 0 ? list(unsentRows) : "";

  return section({
    heading: th("mineHeading"),
    body: `<div class="actions"><a class="button" href="${href("/expenses/new")}">${th("newClaim")}</a></div>${offlineExtra}${body}`,
  });
}

function claimRow(c: ExpenseClaim): string {
  return listItem({
    name: `<a href="${href("/expenses/:id", { id: c.id })}">${money(c.amount, c.currency)}</a>`,
    meta: [
      th("claimMeta", { category: categoryName(c.crm_category), date: dayText(c.incurred_on) }),
      stateBadge(c.state),
      ...(c.hcp_name !== null ? [th("forHcp", { name: c.hcp_name })] : []),
    ],
  });
}

/** Links to the screens that are not every rep's: shown where the device knows the role. */
export function renderExpenseLinks(): string {
  const links = [`<a class="button secondary" href="${href("/expenses/team")}">${th("teamLink")}</a>`];
  if (state.roles.includes("administrator")) {
    links.push(`<a class="button secondary" href="${href("/expenses/accounts")}">${th("accountsLink")}</a>`);
  }
  if (state.roles.includes("compliance")) {
    links.push(`<a class="button secondary" href="${href("/expenses/hcp-spend")}">${th("hcpLink")}</a>`);
  }
  return `<div class="actions">${links.join("")}</div>`;
}

export function renderMinePage(): string {
  return `${renderMine()}${renderExpenseLinks()}${state.online ? "" : notice("note", th("offline"))}`;
}
