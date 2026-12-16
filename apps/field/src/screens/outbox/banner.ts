import { heldForOthers, summariseOutbox } from "@crm/client";

import { describeEntry } from "../../app/describe.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { ago } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { t, th } from "./i18n.js";

/**
 * What this device is holding, on every signed-in screen.
 *
 * A banner rather than a section of one page, because the one thing a rep must be able to see
 * from anywhere is whether what they recorded has left the phone. What the UI owes them:
 *   - it never claims a visit is filed when it is queued;
 *   - a refused record stays on screen with the server's own sentence attached.
 */
export function renderOutboxBanner(now: number): string {
  const summary = summariseOutbox(state.outbox, now);
  const rejected = state.outbox.filter((e) => e.state === "rejected");
  const lines: string[] = [];

  // Rows this device is holding for somebody else, said out loud. Without this line a rep
  // sees a count that never moves and no reason for it — and the reason matters, because
  // the remedy is for the other rep to sign in, not for this one to keep pressing Sync.
  const held = state.me === null ? 0 : heldForOthers(state.outbox, state.me.repProfileId);
  if (state.me === null && state.outbox.length > 0) {
    // Signed in, offline, and `/v1/me` has never answered for this session — so the
    // device genuinely does not know who is here. The queue is not sent and the count is
    // not silently stuck: this says why, and what fixes it.
    lines.push(
      section({
        heading: th("waitingIdentityHeading", { count: state.outbox.length }),
        body: notice("note", th("waitingIdentityNote", { count: state.outbox.length })),
      }),
    );
  }
  if (held > 0) {
    lines.push(
      section({ heading: th("heldHeading", { count: held }), body: notice("note", th("heldNote", { count: held })) }),
    );
  }

  const meta =
    summary.pending === 0
      ? th("allAccepted")
      : `${th("oldest", { ago: ago(summary.oldestQueuedAt, now) })}${
          summary.dueNow < summary.pending ? th("backingOff", { count: summary.pending - summary.dueNow }) : ""
        }`;
  lines.push(
    section({
      heading: th("deviceHeading"),
      body: list([
        listItem({
          name: th("pending", { count: summary.pending }),
          meta,
          actions: button({
            id: "sync",
            label: state.syncing ? th("syncing") : th("syncNow"),
            variant: "secondary",
            disabled: state.syncing || state.blocked !== null,
          }),
        }),
      ]),
    }),
  );

  if (rejected.length > 0) {
    lines.push(
      section({
        heading: th("refusedHeading", { count: rejected.length }),
        body: `${notice("note", th("refusedNote"))}${list(
          rejected.map((e) =>
            listItem({
              name: escapeHtml(describeEntry(e)),
              meta: escapeHtml(e.lastReason ?? t("refused")),
              metaTone: "error",
              actions: button({ label: th("discard"), variant: "secondary", data: { discard: e.id } }),
            }),
          ),
        )}`,
      }),
    );
  }
  return lines.join("");
}

export function wireOutboxBanner(root: HTMLElement): void {
  root.querySelector("#sync")?.addEventListener("click", () => void drain({ manual: true }));

  for (const button of root.querySelectorAll<HTMLButtonElement>("button[data-discard]")) {
    button.addEventListener("click", () => {
      const id = button.dataset["discard"];
      void (async () => {
        const store = runtime.store;
        if (store === null || id === undefined) return;
        // A discard is a decision, so it happens only on a click — the app never discards
        // anything on its own. It DOES take dependents with it: a signature whose
        // disbursement has been thrown away can never be filed, and leaving it would make
        // it due the moment its prerequisite vanished, then refused with a 404 that says
        // nothing about what actually happened.
        state.outbox = state.outbox.filter((e) => e.id !== id && !(e.dependsOn ?? []).includes(id));
        await store.replaceOutbox(state.outbox);
        render();
      })();
    });
  }
}
