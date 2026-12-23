import {
  CountBody,
  countLineKey,
  discardCount,
  enqueueCount,
  enqueueCountCancel,
  enqueueCountCommit,
  enqueueCountLine,
  partsOfCount,
} from "@crm/client";

import { describeEntry } from "../../app/describe.js";
import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/mint.js";
import { authorId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain, refreshReference } from "../../app/sync.js";
import { ago, formatDate, formatDecimal } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { expiryMeta, today } from "./holdings.js";
import { href } from "../../router.js";
import { th as custodyTh } from "./custody/i18n.js";
import { linkButton } from "./custody/parts.js";
import { t, th } from "./i18n.js";

/**
 * Count the whole bag.
 *
 * ONE SCREEN FOR THE WHOLE DOCUMENT, not a lot at a time, because that is how a count
 * happens: a rep empties the bag, counts what is in it, and writes the numbers down. The
 * server's routes are an interactive document; the device assembles it offline and drains
 * it in order when a signal returns.
 *
 * EVERY FIELD STARTS EMPTY, and that is the most important decision on this screen. The
 * expected figure is SHOWN beside each lot and never pre-filled: a form that arrives
 * holding the answer is a form a tired rep taps through, and what that produces is a
 * document saying somebody counted when nobody did. A blank field means "not counted", and
 * no line is sent for it.
 */
export function renderCountForm(now: number): string {
  if (state.holdings.length === 0) {
    return section({
      heading: th("countHeading"),
      body: `${notice("note", th("countNothing"))}${actions(button({ id: "cancel-count", label: th("back"), variant: "secondary" }))}`,
    });
  }
  const day = today();
  return section({
    heading: th("countHeading"),
    body: `${notice("note", th("countIntro", { count: state.holdings.length, ago: ago(state.cachedAt, now) }))}
    <form id="count-form">
      ${list(
        state.holdings.map((h) => {
          const expired = h.expiry_date !== null && h.expiry_date <= day;
          return listItem({
            name: `${escapeHtml(h.lot_number)} · ${escapeHtml(h.erp_item_id)}`,
            meta: `${th("deviceShows", { quantity: formatDecimal(h.quantity_on_hand) })}${expiryMeta(h.expiry_date, expired)}`,
            ...(expired ? { metaTone: "error" as const } : {}),
            actions: `<input name="count:${escapeHtml(h.lot_id)}" class="count-input" type="text" inputmode="decimal" autocomplete="off"
                   placeholder="${escapeHtml(t("counted"))}" dir="ltr" />`,
          });
        }),
      )}
      <label>${th("countNoteLabel")}
        <input name="note" type="text" maxlength="2000" autocomplete="off" placeholder="${escapeHtml(t("countNotePlaceholder"))}" />
      </label>
      ${actions(
        button({ id: "save-count", type: "submit", label: th("recordCount") }),
        button({ id: "cancel-count", label: th("cancel"), variant: "secondary" }),
      )}
      ${notice("note", th("countFormNote"))}
    </form>`,
  });
}

/**
 * The count section: what is queued here, and what is open on the server.
 *
 * The open-count line is not decoration. `uq_sample_count_one_open` permits one open count
 * per rep, so a count left open — by a line that was refused, or by a manager counting this
 * rep's bag — refuses every count afterwards. Showing it WITH A WAY OUT is the difference
 * between a rep who can fix it and a rep whose button has stopped working for a reason they
 * cannot see.
 */
export function renderCounts(now: number): string {
  const queued = state.outbox.filter((e) => e.kind === "count");
  const queuedLines = state.outbox.filter((e) => e.kind === "count_line");
  const mine = state.me?.repProfileId ?? null;
  const open = state.counts.filter((c) => c.status === "open" && (mine === null || c.rep_profile_id === mine));
  const openUnqueued = open.filter((c) => !queued.some((q) => q.id === c.id));
  // 0180 (docs/ADR-0018): a count whose difference waits for the rep's manager.
  const awaiting = state.counts.filter((c) => c.status === "awaiting_approval" && (mine === null || c.rep_profile_id === mine));
  if (queued.length === 0 && openUnqueued.length === 0 && awaiting.length === 0) return "";

  const sections: string[] = [];
  if (queued.length > 0) {
    sections.push(
      section({
        heading: th("queuedCountHeading"),
        body: `${list(
          queued.map((e) =>
            listItem({
              name: escapeHtml(describeEntry(e)),
              meta: th("queuedCountMeta", {
                count: queuedLines.filter((l) => l.kind === "count_line" && l.countOf === e.id).length,
              }),
              actions: button({ label: th("discard"), variant: "secondary", data: { discardCount: e.id } }),
            }),
          ),
        )}${notice("note", th("queuedCountNote"))}`,
      }),
    );
  }
  if (openUnqueued.length > 0) {
    sections.push(
      section({
        heading: th("openCountHeading", { count: openUnqueued.length }),
        body: `${notice("warn", th("openCountWarn"))}${list(
          openUnqueued.map((c) =>
            listItem({
              name: th("openCountName", { date: formatDate(c.counted_at) }),
              meta: th("openCountMeta", { note: c.note === null ? t("openCountNoNote") : c.note, ago: ago(state.cachedAt, now) }),
              actions: `${linkButton(href("/samples/counts/:id", { id: c.id }), custodyTh("countDetail"))}${button({
                label: th("abandonIt"),
                variant: "secondary",
                data: { cancelCount: c.id },
              })}`,
            }),
          ),
        )}${notice("note", th("openCountNote"))}`,
      }),
    );
  }
  if (awaiting.length > 0) {
    sections.push(
      section({
        heading: th("awaitingCountHeading", { count: awaiting.length }),
        body: list(
          awaiting.map((c) =>
            listItem({
              name: th("awaitingCountMeta", { date: formatDate(c.counted_at) }),
              actions: linkButton(href("/samples/counts/:id", { id: c.id }), custodyTh("countDetail")),
            }),
          ),
        ),
      }),
    );
  }
  return sections.join("");
}

export function wireCounts(root: HTMLElement): void {
  root.querySelector("#cancel-count")?.addEventListener("click", () => {
    state.counting = false;
    clearFormDraft();
    render();
  });
  root.querySelector("#count-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveCount(event.target as HTMLFormElement);
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-discard-count]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["discardCount"];
      if (id !== undefined) void discardQueuedCount(id);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-cancel-count]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["cancelCount"];
      if (id !== undefined) void abandonOpenCount(id);
    });
  }
}

/**
 * Record the count: one document, a line per lot the rep filled in, and the commit.
 *
 * Four things worth knowing about this function, each of which is a decision rather than a
 * mechanism:
 *
 *   - A BLANK FIELD IS NOT A ZERO. Only lots the rep typed a number into become lines, so a
 *     count of three lots out of eleven is a count of three lots and says so. Treating
 *     blanks as zero would write off eight lots nobody looked at.
 *   - THE DEVICE'S OWN FIGURE GOES WITH EACH LINE. It is what the rep was looking at when
 *     they counted, which for a count taken offline is not what the server will hold when
 *     the line lands — and the server keeps both rather than letting either overwrite the
 *     other (0056).
 *   - THE COMMIT WAITS FOR EVERY LINE, by naming them. A commit that went early would write
 *     adjustments for the lots that happened to arrive and leave the rest of the bag
 *     unreconciled, with the late lines landing against a closed count where nothing would
 *     ever reconcile them.
 *   - NOTHING IS SENT HERE. The three rows are queued and the engine drains them in order
 *     whenever there is a network, which is the whole reason a count can be taken where the
 *     stock is.
 */
async function saveCount(form: HTMLFormElement): Promise<void> {
  const author = authorId();
  const store = runtime.store;
  if (store === null) return;
  if (author === null) {
    say("error", t("unknownAuthorCount"));
    render();
    return;
  }

  const data = new FormData(form);
  const counted: { lotId: string; quantity: string; deviceExpected: string }[] = [];
  const bad: string[] = [];
  for (const holding of state.holdings) {
    const raw = String(data.get(`count:${holding.lot_id}`) ?? "").trim();
    if (raw === "") continue;
    if (!/^\d{1,13}(\.\d{1,3})?$/.test(raw)) {
      bad.push(`${holding.lot_number} ("${raw}")`);
      continue;
    }
    counted.push({ lotId: holding.lot_id, quantity: raw, deviceExpected: holding.quantity_on_hand });
  }

  if (bad.length > 0) {
    // At the keyboard. Inside a queue this is a `validation_failed` on one line hours
    // later, which refuses the commit and takes the whole count with it.
    say("error", t("notNumbers", { list: bad.join(", ") }));
    render();
    return;
  }
  if (counted.length === 0) {
    say("warn", t("nothingCounted"));
    render();
    return;
  }

  const note = String(data.get("note") ?? "").trim();
  const countId = mintId();
  const parsed = CountBody.safeParse({
    id: countId,
    countedAt: new Date().toISOString(),
    ...(note !== "" ? { note } : {}),
  });
  if (!parsed.success) {
    say("error", t("cannotSaveCount", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }

  let queue = enqueueCount(state.outbox, parsed.data, Date.now(), { createdBy: author });
  const lineIds: string[] = [];
  for (const line of counted) {
    queue = enqueueCountLine(
      queue,
      { lotId: line.lotId, countedQuantity: line.quantity, deviceExpectedQuantity: line.deviceExpected },
      Date.now(),
      { createdBy: author, countOf: countId },
    );
    lineIds.push(countLineKey(countId, line.lotId));
  }
  queue = enqueueCountCommit(queue, Date.now(), { createdBy: author, id: mintId(), countOf: countId, lineIds });
  state.outbox = queue;
  await store.replaceOutbox(state.outbox);

  // Optimistic, and it is the counted figure rather than an arithmetic adjustment: a count
  // asserts what is in the bag, and the commit will make the balance equal exactly that.
  // Lots the rep did not count are left alone, because nothing has been said about them.
  const byLot = new Map(counted.map((c) => [c.lotId, c.quantity]));
  state.holdings = state.holdings.map((h) => {
    const q = byLot.get(h.lot_id);
    return q === undefined ? h : { ...h, quantity_on_hand: Number(q).toFixed(3) };
  });

  state.counting = false;
  clearFormDraft();
  say("good", t("savedCount", { count: counted.length }));
  render();
  void drain({ manual: false });
}

/** Throw away a count this device never sent. No ledger rows exist to undo. */
async function discardQueuedCount(countId: string): Promise<void> {
  const store = runtime.store;
  if (store === null) return;
  const parts = partsOfCount(state.outbox, countId);
  if (parts.length === 0) return;
  state.outbox = discardCount(state.outbox, countId);
  await store.replaceOutbox(state.outbox);
  say("good", t("discardedCount", { count: parts.length }));
  render();
  // The optimistic figures it wrote were a claim about the bag that is now withdrawn, and
  // only the server can say what the balances really are.
  if (state.online && state.blocked === null && state.phase === "ready") await refreshReference();
}

/**
 * Abandon a count the server holds open.
 *
 * The exit from the one state a rep can otherwise get stuck in: a count whose line was
 * refused stays open, and `uq_sample_count_one_open` then refuses every count afterwards.
 * Queued rather than sent directly, so it works from the car park where the problem is
 * discovered — and the server makes a repeated cancel mean the same thing as the first.
 */
async function abandonOpenCount(countId: string): Promise<void> {
  const author = authorId();
  const store = runtime.store;
  if (store === null || author === null) return;
  state.outbox = enqueueCountCancel(state.outbox, Date.now(), { createdBy: author, id: mintId(), countOf: countId });
  await store.replaceOutbox(state.outbox);
  say("good", t("savedAbandon"));
  render();
  void drain({ manual: false });
}
