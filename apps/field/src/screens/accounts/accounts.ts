import { clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { refreshReference } from "../../app/sync.js";
import { ago } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
import { clearMessage } from "../../ui/toast.js";
import { placesLinkFor } from "../places/links.js";
import { th } from "./i18n.js";

/**
 * The rep's accounts, from the device cache, with how stale it is said out loud.
 *
 * The Refresh button lives here because this was the first list the app had; it re-reads every
 * reference list, not just this one.
 */
export function renderAccounts(now: number): string {
  const refresh = actions(button({ id: "refresh", label: th("refresh"), variant: "secondary", disabled: !state.online }));
  if (state.accounts.length === 0) {
    return section({
      heading: th("heading"),
      body: `${notice("note", `${th("noneCached")}${state.online ? "" : th("noneCachedOffline")}.`)}${refresh}`,
    });
  }
  return section({
    heading: th("headingCount", { count: state.accounts.length }),
    body: `${notice("note", `${th("cached", { ago: ago(state.cachedAt, now) })}${state.online ? "" : th("cachedOffline")}.`)}${list(
      state.accounts.map((a) =>
        listItem({
          name: escapeHtml(text(a.name, a.erp_account_id)),
          meta: `${escapeHtml(a.erp_account_id)}${a.country !== null ? ` · ${escapeHtml(a.country)}` : ""}${a.name === null ? th("notInSnapshot") : ""}`,
          actions: actions(button({ label: th("recordVisit"), data: { visit: a.erp_account_id } }), placesLinkFor(a.erp_account_id)),
        }),
      ),
    )}${refresh}`,
  });
}

export function wireAccounts(root: HTMLElement): void {
  root.querySelector("#refresh")?.addEventListener("click", () => void refreshReference());
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-visit]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["visit"];
      state.recording = state.accounts.find((a) => a.erp_account_id === id) ?? null;
      clearFormDraft();
      clearMessage();
      render();
    });
  }
}
