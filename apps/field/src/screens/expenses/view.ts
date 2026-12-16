import type { ExpenseState } from "@crm/client";

import { formatCurrency, formatDate } from "../../i18n/format.js";
import { emptyState, errorState, loadingState, notice, offlineState } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { t, th } from "./i18n.js";
import { stateKey } from "./model.js";
import type { Loadable } from "./state.js";

/**
 * The few pieces every expenses screen draws the same way: a category's name, an amount, a state
 * badge, and the four states of a value being read.
 */

const CATEGORY_KEYS = new Set([
  "travel",
  "accommodation",
  "mileage",
  "hcp_meal",
  "hospitality",
  "congress",
  "event",
  "promotional_material",
  "other",
]);

/** A standard category in the reader's language; a tenant's own category as the tenant wrote it. */
export function categoryName(category: string): string {
  return CATEGORY_KEYS.has(category) ? t(`category_${category}` as Parameters<typeof t>[0]) : category;
}

export function money(amount: string, currency: string): string {
  return escapeHtml(formatCurrency(amount, currency));
}

/** A date as plain text, for a translator's parameter (which escapes it). */
export function dayText(date: string): string {
  return formatDate(date.slice(0, 10));
}

/** A date as HTML, for markup built directly. */
export function day(date: string): string {
  return escapeHtml(dayText(date));
}

/** A state as a short coloured phrase. The tone follows what the rep has to do about it. */
export function stateBadge(state: ExpenseState): string {
  const tone =
    state === "rejected" || state === "withdrawn"
      ? "error"
      : state === "reimbursed"
        ? "good"
        : state === "draft"
          ? "warn"
          : "note";
  return `<span class="badge ${tone}">${th(stateKey(state))}</span>`;
}

/**
 * A value being read, or why it is not here. `ready` is the caller's; the other three are said the
 * same way on every screen, and "offline" is never shown as "empty".
 */
export function whileLoading<T>(value: Loadable<T>, ready: (v: T) => string, retryId?: string): string {
  switch (value.status) {
    case "idle":
    case "loading":
      return loadingState();
    case "failed":
      return value.offline ? offlineState() : errorState(th("loadFailed", { detail: value.detail }), retryId);
    case "ready":
      return ready(value.value);
  }
}

export function empty(html: string): string {
  return emptyState(html);
}

export function needsNetworkNote(online: boolean): string {
  return online ? "" : notice("note", th("needsNetwork"));
}
