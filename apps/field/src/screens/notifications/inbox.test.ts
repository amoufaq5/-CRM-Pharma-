import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", async (original) => ({ ...(await original<typeof import("../../shell/render.js")>()), render: () => undefined }));

import { installFakeServer, removeFakeServer } from "../../app/fake-server.test-support.js";
import { resetThrottleForTest } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { renderTabBadge } from "../../shell/render.js";
import { inbox, loadInbox, markAllRead, markRead, renderInboxPage, resetInboxForTest } from "./inbox.js";
import "./index.js";

const A = "88888888-8888-4888-8888-888888888881";
const B = "88888888-8888-4888-8888-888888888882";

const item = (id: string, readAt: string | null, severity = "warning") => ({
  id,
  kind: "erp_write_failed",
  severity,
  subject: `Subject ${id.slice(-1)}`,
  body: "The ERP refused a visit.",
  created_at: "2026-11-01T09:00:00.000Z",
  read_at: readAt,
});

beforeEach(() => {
  setLocale("en");
  resetInboxForTest();
  resetThrottleForTest();
  state.online = true;
});
afterEach(() => removeFakeServer());

describe("the inbox", () => {
  it("lays out each notice in the language the server wrote it in, not the screen's", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/notifications?limit=100", {
      status: 200,
      body: { data: [{ ...item(A, null), locale: "ar", subject: "تعذّر حفظ زيارة" }, { ...item(B, null), locale: "en" }, { ...item("88888888-8888-4888-8888-888888888883", null) }] },
    });
    server.answer("GET", "/v1/notifications/unread-count", { status: 200, body: { count: 3 } });
    await loadInbox();
    const html = renderInboxPage(Date.now());
    expect(html).toContain('<span class="name" lang="ar" dir="rtl">تعذّر حفظ زيارة</span>');
    expect(html).toContain('<span class="name" lang="en" dir="ltr">Subject 2</span>');
    // A server older than ADR-0027 sends no locale; what it wrote was English.
    expect(html).toContain('<span class="name" lang="en" dir="ltr">Subject 3</span>');
    setLocale("ar");
    expect(renderInboxPage(Date.now())).toContain('<span class="name" lang="en" dir="ltr">Subject 2</span>');
  });

  it("says when the server wrote a notice again in the reader's language, and in which it was written (docs/ADR-0029)", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/notifications?limit=100", {
      status: 200,
      body: {
        data: [
          { ...item(A, null), locale: "ar", written_locale: "en", text: "rendered", subject: "تعذّر حفظ زيارة" },
          { ...item(B, null), locale: "ar", written_locale: "ar", text: "stored", subject: "زيارة" },
        ],
      },
    });
    server.answer("GET", "/v1/notifications/unread-count", { status: 200, body: { count: 2 } });
    await loadInbox();
    const html = renderInboxPage(Date.now());
    expect(html).toContain("Shown in your language. It was written in English.");
    expect(html.split("Shown in your language").length).toBe(2);
    setLocale("ar");
    expect(renderInboxPage(Date.now())).toContain("معروض بلغتك. كُتب بالإنجليزية.");
  });

  it("lists notices, marks the unread ones, and offers mark-all", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/notifications?limit=100", { status: 200, body: { data: [item(A, null, "urgent"), item(B, "2026-11-02T00:00:00.000Z")] } });
    server.answer("GET", "/v1/notifications/unread-count", { status: 200, body: { count: 1 } });
    await loadInbox();
    const html = renderInboxPage(Date.now());
    expect(html).toContain('class="unread"');
    expect(html).toContain(`data-mark-read="${A}"`);
    expect(html).not.toContain(`data-mark-read="${B}"`);
    expect(html).toContain('id="inbox-read-all"');
    expect(inbox.unread).toBe(1);
  });

  it("asks for unread only when the filter says so", async () => {
    const server = installFakeServer();
    inbox.unreadOnly = true;
    server.answer("GET", "/v1/notifications?unread=true&limit=100", { status: 200, body: { data: [] } });
    server.answer("GET", "/v1/notifications/unread-count", { status: 200, body: { count: 0 } });
    await loadInbox();
    expect(server.calls.map((c) => c.path)).toContain("/v1/notifications?unread=true&limit=100");
  });

  it("marks one read in place and takes one off the badge", async () => {
    const server = installFakeServer();
    server.answer("GET", "/v1/notifications?limit=100", { status: 200, body: { data: [item(A, null)] } });
    server.answer("GET", "/v1/notifications/unread-count", { status: 200, body: { count: 1 } });
    server.answer("POST", `/v1/notifications/${A}/read`, { status: 200, body: { id: A } });
    await loadInbox();
    await markRead(A);
    expect(inbox.unread).toBe(0);
    expect(renderInboxPage(Date.now())).not.toContain(`data-mark-read="${A}"`);
  });

  it("keeps the badge when marking cannot reach the server", async () => {
    inbox.unread = 3;
    await markRead(A);
    expect(inbox.unread).toBe(3);
    expect(state.message?.kind).toBe("warn");
    expect(state.message?.text).toMatch(/network/i);
  });

  it("marks all read and re-reads what the server holds", async () => {
    const server = installFakeServer();
    server.answer("POST", "/v1/notifications/read-all", { status: 200, body: { marked: 2 } });
    server.answer("GET", "/v1/notifications?limit=100", { status: 200, body: { data: [] } });
    server.answer("GET", "/v1/notifications/unread-count", { status: 200, body: { count: 0 } });
    inbox.unread = 2;
    await markAllRead();
    expect(inbox.unread).toBe(0);
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toContain("GET /v1/notifications?limit=100");
  });
});

describe("the badge on More", () => {
  it("shows nothing until the count is known, and nothing for zero", () => {
    expect(renderTabBadge("/more")).toBe("");
    inbox.unread = 0;
    expect(renderTabBadge("/more")).toBe("");
  });

  it("shows the count with a spoken sentence, capped at 99+", () => {
    inbox.unread = 4;
    const html = renderTabBadge("/more");
    expect(html).toContain(">4<");
    expect(html).toContain('class="visually-hidden"');
    inbox.unread = 250;
    expect(renderTabBadge("/more")).toContain("99+");
    expect(renderTabBadge("/samples")).toBe("");
  });

  it("speaks Arabic in Arabic", () => {
    setLocale("ar");
    inbox.unread = 2;
    expect(renderTabBadge("/more")).toMatch(/[\u0600-\u06FF]/);
  });
});
