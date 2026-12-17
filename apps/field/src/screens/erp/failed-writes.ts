import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { ago } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { failedWriteReason } from "./stock-refusal.js";

/**
 * Writes the ERP will never hear about unless somebody retries them.
 *
 * THE SECTION A RETURN MADE NECESSARY. Everything else a rep records is CRM-only, so a
 * landed row meant the job was done. A return puts stock back into a warehouse's books, and
 * the route answers 201 whether or not the mirror to the ERP enqueued — deliberately,
 * because the CRM ledger IS correct and a 4xx would tell the rep their return was not
 * written when it was. The consequence is that "accepted" stops meaning "finished", and the
 * only honest thing a device can do is show the difference.
 *
 * The retry needs a network, unlike every other action here: it is a request to a queue
 * that lives on the server, where nothing happens offline anyway.
 */
export function renderFailedErpWrites(now: number): string {
  if (state.failedErpWrites.length === 0) return "";
  return section({
    heading: th("heading", { count: state.failedErpWrites.length }),
    body: `${notice("warn", th("warn"))}${list(
      state.failedErpWrites.map((w) =>
        listItem({
          name: `${escapeHtml(w.entity)} ${escapeHtml(w.operation)}`,
          meta: `${failedWriteReason(w)}${th("attempts", { count: w.attempts })}${
            w.revive_count > 0 ? th("retried", { count: w.revive_count }) : ""
          }`,
          metaTone: "error",
          // Why, as well as again: the history says whether pressing it again is worth anything.
          actions: `<a class="button secondary" href="${href("/erp/writes/:id", { id: w.id })}">${th("why")}</a>${button({
            label: th("tryAgain"),
            variant: "secondary",
            data: { retryErp: w.id },
            disabled: !state.online,
          })}`,
        }),
      ),
    )}${notice("note", `${th("note", { ago: ago(state.cachedAt, now) })}${state.online ? "" : th("needsNetwork")}`)}`,
  });
}

/** The same list as its own screen, which says so when there is nothing on it. */
export function renderFailedErpWritesPage(now: number): string {
  const list = renderFailedErpWrites(now);
  return list !== "" ? list : section({ body: notice("note", th("nothingFailed", { ago: ago(state.cachedAt, now) })) });
}

export function wireFailedErpWrites(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-retry-erp]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["retryErp"];
      if (id !== undefined) void retryErpWrite(id);
    });
  }
}

/**
 * Ask the server to try a dead ERP write again.
 *
 * Direct rather than queued, which is the one deliberate inconsistency in this client and
 * is argued where the transport method lives: this is an operator action on a queue that
 * lives on the server, not a record of something that happened in the field.
 */
async function retryErpWrite(id: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const result = await transport.retryErpWrite(id);
  if (result.kind === "ok") {
    // Dropped from the list immediately: it is queued now, and the next refresh is what
    // confirms whether it got through. Leaving it listed as failed would invite a second
    // press that answers "no longer dead".
    state.failedErpWrites = state.failedErpWrites.filter((w) => w.id !== id);
    say("good", t("queuedAgain"));
  } else {
    say(
      result.kind === "network" ? "warn" : "error",
      result.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status) }),
    );
  }
  render();
}
