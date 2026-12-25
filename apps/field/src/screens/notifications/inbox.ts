import { Uuid } from "@crm/client";
import { z } from "zod";

import { expire, idle, readInto, send, throttled, valueOf, type Remote } from "../../app/remote.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { ago, formatDateTime } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { button, emptyState, list, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * The inbox: what this app has told the rep, and the unread count on the More tab.
 *
 * MARKING READ IS SENT NOW, NOT QUEUED, and this is the one rep-facing write in the area that
 * does not go through the outbox. The outbox holds records of things that HAPPENED in the field
 * and must survive a dead battery; a read receipt is neither — losing one costs a rep a bold row,
 * and the server keeps the FIRST read timestamp whoever asks (`POST /v1/notifications/:id/read`
 * is idempotent), so there is nothing a queued one could protect that a second press does not.
 * Queuing it would also mean a new outbox kind in `@crm/client`, its ordering rules and a
 * sender, for a write whose only consequence is typography. So the buttons say plainly when
 * there is no network, which is the contributor guide's rule for an action that needs an answer.
 */

export const SEVERITIES = ["info", "warning", "urgent"] as const;

/** A row of `GET /v1/notifications`. `payload` is the kind's own structured detail. */
export const InboxItem = z
  .object({
    id: Uuid,
    kind: z.string(),
    severity: z.string(),
    subject: z.string(),
    body: z.string(),
    subject_table: z.string().nullish(),
    subject_id: z.string().nullish(),
    created_at: z.string(),
    read_at: z.string().nullish(),
    /** The language the server wrote this notice in: the reader's own choice, else the company's
     * default (ADR-0027). Absent from a server older than that, which wrote English. */
    locale: z.enum(["en", "ar"]).nullish(),
    /** The language it was written in when it was raised (ADR-0029); `locale` is the one it is shown in. */
    written_locale: z.enum(["en", "ar"]).nullish(),
    /** `rendered` when the server wrote it again in this reader's language from the facts it keeps (ADR-0029). */
    text: z.enum(["stored", "rendered"]).nullish(),
  })
  .passthrough();
export type InboxItem = z.infer<typeof InboxItem>;

export const InboxList = z.object({ data: z.array(InboxItem) });
export type InboxList = z.infer<typeof InboxList>;

export const UnreadCount = z.object({ count: z.number().int().min(0) });

export const inbox: { list: Remote<InboxList>; unread: number | null; unreadOnly: boolean } = {
  list: idle(),
  // Null until asked: a badge must not say "0" about an inbox this device has not looked at.
  unread: null,
  unreadOnly: false,
};

/** How often the badge re-asks in the background. Cheap — one count — but not per render. */
export const UNREAD_REFRESH_MS = 60_000;
const UNREAD_KEY = "notifications.unread";

export async function loadUnreadCount(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const result = await transport.get("/v1/notifications/unread-count");
  if (result.kind !== "ok") return; // Keep the last known number: offline is not "none unread".
  const parsed = UnreadCount.safeParse(result.body);
  if (!parsed.success) return;
  if (parsed.data.count !== inbox.unread) {
    inbox.unread = parsed.data.count;
    render();
  }
}

/** Asked from a wire on every signed-in render; throttled, and never offline. */
export function ensureUnreadCount(now: number): void {
  if (state.phase !== "ready" || !state.online || state.session === null) return;
  throttled(UNREAD_KEY, UNREAD_REFRESH_MS, now, loadUnreadCount);
}

export async function loadInbox(): Promise<void> {
  const path = inbox.unreadOnly ? "/v1/notifications?unread=true&limit=100" : "/v1/notifications?limit=100";
  await readInto(path, InboxList, inbox.list, (next) => {
    inbox.list = next;
  });
  // The list is the better count when it is complete: re-ask the badge so the two agree.
  expire(UNREAD_KEY);
  await loadUnreadCount();
  render();
}

const words = (): RemoteWords => ({
  network: t("noNetworkRead"),
  forbidden: t("notAllowed"),
  mismatch: t("mismatch"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

function severityChip(severity: string): string {
  const tone = severity === "urgent" ? "error" : severity === "warning" ? "warn" : "";
  const label =
    severity === "urgent" ? t("severity_urgent") : severity === "warning" ? t("severity_warning") : severity === "info" ? t("severity_info") : severity;
  return `<span class="chip ${tone}">${escapeHtml(label)}</span>`;
}

/**
 * One notice. The subject and body are the server's sentences and are shown as written — a
 * client paraphrasing a regulated signal is not honest. They are written in the language the
 * server chose for this reader, which can differ from the screen's (a notice raised before the
 * reader switched), so the two spans carry their own `lang` and `dir` and an English sentence
 * is laid out left to right inside an Arabic screen.
 */
function textAttrs(item: InboxItem): string {
  const code = item.locale ?? "en";
  return ` lang="${code}" dir="${code === "ar" ? "rtl" : "ltr"}"`;
}

/**
 * Said under a notice the server wrote again in the reader's language (ADR-0029), so nobody reads a
 * translation as the original: the original is in the other language, and it is the record.
 */
function renderedNote(item: InboxItem): string {
  if (item.text !== "rendered" || item.written_locale === null || item.written_locale === undefined) return "";
  return `<span class="meta">${th("noticeRendered", { language: t(item.written_locale === "ar" ? "language_ar" : "language_en") })}</span>`;
}

function renderItem(item: InboxItem, now: number): string {
  const unread = item.read_at === null || item.read_at === undefined;
  const when = Date.parse(item.created_at);
  const read = !unread && item.read_at !== null && item.read_at !== undefined ? ` · ${th("readAgo", { ago: ago(Date.parse(item.read_at), now) })}` : "";
  const action = unread
    ? `<span class="actions">${button({ label: th("markRead"), variant: "secondary", data: { markRead: item.id }, disabled: !state.online })}</span>`
    : "";
  return `<li${unread ? ` class="unread"` : ""} id="notice-${escapeHtml(item.id)}"><span class="grow"><span class="name"${textAttrs(item)}>${escapeHtml(item.subject)}</span>
    <span class="meta">${severityChip(item.severity)}<span title="${escapeHtml(Number.isNaN(when) ? item.created_at : formatDateTime(when))}">${th(
      "receivedAgo",
      { ago: ago(Number.isNaN(when) ? null : when, now) },
    )}</span>${read}</span>
    <span class="meta"${textAttrs(item)}>${escapeHtml(item.body)}</span>${renderedNote(item)}</span>${action}</li>`;
}

export function renderInboxPage(now: number): string {
  const data = valueOf(inbox.list)?.data ?? [];
  const unreadHere = data.filter((i) => i.read_at === null || i.read_at === undefined).length;
  const unread = inbox.unread ?? unreadHere;
  const filter = `<div class="actions">
    <a class="button${inbox.unreadOnly ? " secondary" : ""}" href="${href("/inbox")}" aria-pressed="${inbox.unreadOnly ? "false" : "true"}">${th("showAll")}</a>
    <a class="button${inbox.unreadOnly ? "" : " secondary"}" href="${href("/inbox", {}, { unread: "1" })}" aria-pressed="${inbox.unreadOnly ? "true" : "false"}">${th("showUnread")}</a>
    ${button({ label: th("markAllRead"), id: "inbox-read-all", variant: "secondary", disabled: !state.online || unread === 0 })}
    ${button({ label: th("refresh"), id: "inbox-refresh", variant: "secondary", disabled: !state.online })}
  </div>`;
  const body = renderRemote(inbox.list, words(), (list_) =>
    list_.data.length === 0
      ? emptyState(inbox.unreadOnly ? th("inboxEmptyUnread") : th("inboxEmpty"))
      : list(list_.data.map((i) => renderItem(i, now))),
  );
  return section({
    heading: inbox.unreadOnly ? th("inboxUnreadHeading", { count: unread }) : th("inboxHeading", { count: data.length }),
    body: `${filter}${body}${notice("note", th("inboxNote"))}${state.online ? "" : notice("warn", th("needsNetworkToMark"))}`,
  });
}

export function wireInbox(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-mark-read]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["markRead"];
      if (id !== undefined) void markRead(id);
    });
  }
  root.querySelector<HTMLButtonElement>("#inbox-read-all")?.addEventListener("click", () => void markAllRead());
  root.querySelector<HTMLButtonElement>("#inbox-refresh")?.addEventListener("click", () => void loadInbox());
}

/** Marks one read. On success the row changes in place and the badge goes down by one. */
export async function markRead(id: string): Promise<void> {
  const outcome = await send("POST", `/v1/notifications/${encodeURIComponent(id)}/read`, {});
  if (outcome.kind === "ok") {
    const current = valueOf(inbox.list);
    if (current !== null) {
      const now = new Date().toISOString();
      const data = current.data
        .map((i) => (i.id === id && (i.read_at === null || i.read_at === undefined) ? { ...i, read_at: now } : i))
        .filter((i) => !(inbox.unreadOnly && i.id === id));
      inbox.list = { status: "ok", data: { data }, at: Date.now() };
    }
    if (inbox.unread !== null) inbox.unread = Math.max(0, inbox.unread - 1);
    render();
    return;
  }
  if (outcome.kind === "refused" && outcome.status === 404) {
    say("warn", t("notFoundNotice"));
  } else {
    say(outcome.kind === "network" ? "warn" : "error", outcome.kind === "network" ? t("needsNetworkToMark") : t("serverSaid", { detail: outcome.detail }));
  }
  render();
}

/** Marks every unread notice read, then re-reads the list so the screen shows what the server holds. */
export async function markAllRead(): Promise<void> {
  const outcome = await send("POST", "/v1/notifications/read-all", {});
  if (outcome.kind === "ok") {
    const marked = z.object({ marked: z.number().int() }).safeParse(outcome.body);
    const count = marked.success ? marked.data.marked : 0;
    say("good", count === 0 ? t("markedNone") : t("markedAll", { count }));
    inbox.unread = 0;
    await loadInbox();
    return;
  }
  say(outcome.kind === "network" ? "warn" : "error", outcome.kind === "network" ? t("needsNetworkToMark") : t("serverSaid", { detail: outcome.detail }));
  render();
}

/** Test seam. */
export function resetInboxForTest(): void {
  inbox.list = idle();
  inbox.unread = null;
  inbox.unreadOnly = false;
}
