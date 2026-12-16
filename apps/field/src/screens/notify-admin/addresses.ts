import { clearFormDraft } from "../../app/draft.js";
import { send, valueOf } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { say } from "../../ui/toast.js";
import { isReason } from "../admin/forms.js";
import type { DirectoryEntry } from "../admin/wire.js";
import { t, th } from "./i18n.js";
import { loadAddresses, notifyAdmin } from "./state.js";

/**
 * "Stop emailing a rep" (0065's `DELETE /v1/admin/reps/:id/notify-address`), which had a route
 * and no screen: the only way to stop a departed rep's notifications going to a mailbox was to
 * know the route existed.
 *
 * The list is every rep whose notifications are emailed, read from `GET /v1/admin/reps` — the
 * coverage report names only the reps who have NO address, which is the opposite question.
 * Setting an address stays on the notification email screen, which this page links to, so there
 * is one place to set and one place to stop rather than two places to do both.
 *
 * Withdrawing keeps the history (0065): what the address was stays on record with the reason,
 * and a 404 means somebody else already withdrew it — said as that, not as an error.
 */

const words = (): RemoteWords => ({
  network: t("noNetworkRead"),
  forbidden: t("forAdministrators"),
  mismatch: t("mismatch"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

function statusLabel(status: string): string {
  return status === "active" ? t("status_active") : status === "suspended" ? t("status_suspended") : status === "departed" ? t("status_departed") : status;
}

/** The reps whose notifications are emailed, in the order the server listed them. Exported for the test. */
export function emailedReps(entries: readonly DirectoryEntry[]): readonly DirectoryEntry[] {
  return entries.filter((e) => e.notify_address !== null && e.notify_address !== "");
}

function addressRow(e: DirectoryEntry): string {
  const id = e.rep_profile_id;
  const since = e.notify_address_updated_at !== null ? ` · ${th("addressSince", { date: formatDate(e.notify_address_updated_at) })}` : "";
  return listItem({
    name: escapeHtml(e.display_name),
    meta: [`<bdi dir="ltr">${escapeHtml(e.notify_address ?? "")}</bdi>`, `${escapeHtml(e.employee_number)} · ${escapeHtml(statusLabel(e.status))}${since}`],
    extra: `<label>${th("stopReason")}<input type="text" id="stop-reason-${escapeHtml(id)}" maxlength="1000" placeholder="${escapeHtml(
      t("stopPlaceholder"),
    )}" /></label>`,
    actions: button({ label: th("stop"), data: { stopAddress: id }, variant: "secondary", disabled: !state.online }),
  });
}

export function renderAddressesPage(): string {
  const all = notifyAdmin.addressesIncludeInactive;
  const toggle = all
    ? `<a class="button secondary" href="${href("/admin/notify-addresses")}">${th("activeOnly")}</a>`
    : `<a class="button secondary" href="${href("/admin/notify-addresses", {}, { all: "1" })}">${th("includeInactive")}</a>`;
  const emailed = emailedReps(valueOf(notifyAdmin.addresses)?.data ?? []);
  return section({
    heading: th("addressesHeading", { count: emailed.length }),
    body: `<div class="actions">${toggle}${button({ label: th("refresh"), id: "addresses-refresh", variant: "secondary", disabled: !state.online })}</div>${notice(
      "note",
      `${th("setMissing")} <a href="${href("/notifications")}">${th("setMissingLink")}</a>`,
    )}${renderRemote(notifyAdmin.addresses, words(), (d) => {
      const rows = emailedReps(d.data);
      return rows.length === 0 ? emptyState(th("addressesNone")) : list(rows.map(addressRow));
    })}`,
  });
}

async function stopEmailing(id: string, reason: string): Promise<void> {
  const outcome = await send("DELETE", `/v1/admin/reps/${encodeURIComponent(id)}/notify-address`, { reason });
  if (outcome.kind === "network") {
    say("warn", t("noNetwork"));
  } else if (outcome.kind === "refused" && outcome.status === 404) {
    say("warn", t("stopNothing"));
  } else if (outcome.kind === "refused") {
    say("error", t("serverSaid", { detail: outcome.detail }));
  } else {
    clearFormDraft();
    say("good", t("stopped"));
  }
  if (outcome.kind === "network") {
    render();
    return;
  }
  await loadAddresses();
}

export function wireAddresses(root: HTMLElement): void {
  root.querySelector<HTMLButtonElement>("#addresses-refresh")?.addEventListener("click", () => void loadAddresses());
  for (const el of root.querySelectorAll<HTMLButtonElement>("button[data-stop-address]")) {
    el.addEventListener("click", () => {
      const id = el.dataset["stopAddress"] ?? "";
      const reason = root.querySelector<HTMLInputElement>(`#stop-reason-${CSS.escape(id)}`)?.value.trim();
      if (!isReason(reason)) {
        say("error", t("sayWhy"));
        render();
        return;
      }
      void stopEmailing(id, reason);
    });
  }
}
