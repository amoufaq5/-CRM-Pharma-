import { z } from "zod";

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatDateTime } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { loadingState, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { th } from "./i18n.js";
import { device } from "./state.js";

/**
 * What a tapped push opens: `#/push/<notificationId>`.
 *
 * The push itself carried a title and this id and nothing else, so everything worth reading is
 * fetched here, through the signed-in session, from the rep's own inbox — the same rows the web
 * app shows. Opening it marks it read, because that is what reading a notification is.
 */
const Inbox = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      subject: z.string(),
      body: z.string(),
      created_at: z.string(),
      read_at: z.string().nullable(),
    }),
  ),
});

export function renderOpenedPush(id: string): string {
  const opened = device.opened;
  if (opened === null || opened.id !== id) return loadingState();
  if (opened.offline) return section({ heading: th("pushOpenHeading"), body: notice("note", th("pushOpenOffline")) });
  if (opened.error !== null) return section({ heading: th("pushOpenHeading"), body: notice("error", th("pushOpenError", { detail: opened.error })) });
  if (opened.item === null) return section({ heading: th("pushOpenHeading"), body: notice("note", th("pushOpenMissing")) });
  const item = opened.item;
  return section({
    // `dir="auto"`: the server writes these sentences in its own language, which need not be the
    // app's, and an English sentence laid out right-to-left moves its full stop to the front.
    heading: `<span dir="auto">${escapeHtml(item.subject)}</span>`,
    body: `<p dir="auto">${escapeHtml(item.body)}</p>${notice("note", th("pushOpenReceived", { when: formatDateTime(item.created_at) }))}`,
  });
}

export async function loadOpenedPush(id: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  if (!state.online) {
    device.opened = { id, item: null, error: null, offline: true };
    render();
    return;
  }
  const result = await transport.get("/v1/notifications?limit=200");
  if (result.kind === "network") {
    device.opened = { id, item: null, error: null, offline: true };
  } else if (result.kind === "status") {
    device.opened = { id, item: null, error: result.detail ?? `HTTP ${result.status}`, offline: false };
  } else {
    const parsed = Inbox.safeParse(result.body);
    const item = parsed.success ? (parsed.data.data.find((n) => n.id === id) ?? null) : null;
    device.opened = { id, item, error: parsed.success ? null : "unexpected response", offline: false };
    if (item !== null && item.read_at === null) {
      await transport.request("POST", `/v1/notifications/${encodeURIComponent(id)}/read`);
    }
  }
  render();
}
