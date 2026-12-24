import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", async (original) => ({ ...(await original<typeof import("../../shell/render.js")>()), render: () => undefined }));

import { installFakeServer, removeFakeServer } from "../../app/fake-server.test-support.js";
import { state } from "../../app/state.js";
import { setLocale } from "../../i18n/index.js";
import { sendLanguageChoice } from "./index.js";

/** The language a person chooses reaches the server, so its notices are written in it (docs/ADR-0027). */

beforeEach(() => {
  setLocale("en");
  state.message = null;
  state.online = true;
});
afterEach(() => {
  removeFakeServer();
  state.phase = "booting";
  state.session = null;
});

describe("the language choice", () => {
  it("is sent to the server when someone is signed in", async () => {
    const server = installFakeServer();
    server.answer("PUT", "/v1/me/language", { status: 200, body: { chosen: "ar", companyDefault: "en", effective: "ar" } });
    state.phase = "ready";
    state.session = {} as unknown as typeof state.session;
    expect(await sendLanguageChoice("ar")).toBe("sent");
    expect(server.calls).toEqual([{ method: "PUT", path: "/v1/me/language", body: { locale: "ar" } }]);
    expect(state.message).toBeNull();
  });

  it("is kept on the device alone before sign-in", async () => {
    const server = installFakeServer();
    state.phase = "login";
    expect(await sendLanguageChoice("ar")).toBe("skipped");
    expect(server.calls).toEqual([]);
  });

  it("says plainly when the server could not be told, in the language just chosen", async () => {
    const server = installFakeServer();
    server.answer("PUT", "/v1/me/language", { status: 503, body: { error: "unavailable" } });
    state.phase = "ready";
    state.session = {} as unknown as typeof state.session;
    setLocale("ar");
    expect(await sendLanguageChoice("ar")).toBe("failed");
    expect(state.message?.kind).toBe("warn");
    expect(state.message?.text).toContain("تعذّر إبلاغ الخادم");
  });
});
