import type { OutboxEntry } from "@crm/client";

import { describeEntry } from "../../app/describe.js";
import { state } from "../../app/state.js";
import { ago } from "../../i18n/format.js";
import { emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { th } from "./i18n.js";

/**
 * Every row the device holds — the detail behind the banner's one line.
 *
 * Read-only on purpose: the banner above it already carries the Sync button and the Discard
 * for a refused row, and a second copy of either would put two buttons with one `id` or one
 * `data-discard` on the page.
 */
export function renderQueue(now: number): string {
  if (state.outbox.length === 0) return section({ body: emptyState(th("queueEmpty")) });
  const mine = state.me?.repProfileId ?? null;
  const rows = [...state.outbox].sort((a, b) => a.queuedAt - b.queuedAt).map((e) => renderRow(e, now, mine));
  return section({ body: `${notice("note", th("queueNote"))}${list(rows)}` });
}

function renderRow(entry: OutboxEntry, now: number, mine: string | null): string {
  const status =
    entry.state === "pending" ? th("statePending") : entry.state === "rejected" ? th("stateRejected") : th("stateBlocked");
  const meta = [status, th("queuedAt", { ago: ago(entry.queuedAt, now) })];
  if (entry.attempts > 0) meta.push(th("attempts", { count: entry.attempts }));
  if (mine !== null && entry.createdBy !== undefined && entry.createdBy !== mine) meta.push(th("heldForOther"));
  return listItem({
    name: escapeHtml(describeEntry(entry)),
    meta: meta.join(" · "),
    ...(entry.state === "rejected" ? { metaTone: "error" as const } : {}),
  });
}
