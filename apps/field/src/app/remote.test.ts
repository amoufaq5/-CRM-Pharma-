import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { installFakeServer, removeFakeServer } from "./fake-server.test-support.js";
import { fromResult, idle, readInto, resetThrottleForTest, send, startIfIdle, throttled, valueOf, type Remote } from "./remote.js";

const Shape = z.object({ n: z.number() });
type Shape = z.infer<typeof Shape>;

beforeEach(() => resetThrottleForTest());
afterEach(() => removeFakeServer());

describe("fromResult", () => {
  it("names each failure the way a screen needs to say it", () => {
    expect(fromResult({ kind: "network", detail: "x" }, Shape, null, 0)).toMatchObject({ status: "failed", failure: "network" });
    expect(fromResult({ kind: "status", status: 403 }, Shape, null, 0)).toMatchObject({ failure: "forbidden" });
    expect(fromResult({ kind: "status", status: 404 }, Shape, null, 0)).toMatchObject({ failure: "missing" });
    expect(fromResult({ kind: "status", status: 500 }, Shape, null, 0)).toMatchObject({ failure: "status", detail: "HTTP 500" });
    // A captive portal's 200 is not an answer.
    expect(fromResult({ kind: "ok", status: 200, body: "<html>" }, Shape, null, 0)).toMatchObject({ failure: "mismatch" });
    expect(fromResult({ kind: "ok", status: 200, body: { n: 1 } }, Shape, null, 7)).toEqual({ status: "ok", data: { n: 1 }, at: 7 });
  });

  it("keeps what was shown before through a failure", () => {
    const failed = fromResult({ kind: "network" }, Shape, { n: 5 }, 0);
    expect(valueOf(failed)).toEqual({ n: 5 });
  });
});

describe("readInto", () => {
  it("says loading, then the answer, and fails as no network with no transport", async () => {
    const seen: string[] = [];
    let remote: Remote<Shape> = idle();
    const set = (next: Remote<Shape>): void => {
      remote = next;
      seen.push(next.status);
    };
    await readInto("/x", Shape, remote, set);
    expect(seen).toEqual(["failed"]);
    const server = installFakeServer();
    server.answer("GET", "/x", { status: 200, body: { n: 2 } });
    seen.length = 0;
    await readInto("/x", Shape, remote, set);
    expect(seen).toEqual(["loading", "ok"]);
    expect(valueOf(remote)).toEqual({ n: 2 });
  });
});

describe("send", () => {
  it("returns the status and body, a refusal's detail, or no network", async () => {
    expect(await send("POST", "/w", {})).toEqual({ kind: "network" });
    const server = installFakeServer();
    server.answer("POST", "/w", { status: 202, body: { id: "p" } });
    expect(await send("POST", "/w", { a: 1 })).toEqual({ kind: "ok", status: 202, body: { id: "p" } });
    expect(server.calls[0]?.body).toEqual({ a: 1 });
    expect(await send("DELETE", "/gone", { reason: "r" })).toMatchObject({ kind: "refused", status: 404 });
  });
});

describe("throttled and startIfIdle", () => {
  it("runs once per interval and never twice at once", async () => {
    let resolve: () => void = () => undefined;
    const fn = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    throttled("k", 1000, 0, fn);
    throttled("k", 1000, 5000, fn); // still in flight
    expect(fn).toHaveBeenCalledTimes(1);
    resolve();
    await Promise.resolve();
    await Promise.resolve();
    throttled("k", 1000, 500, fn); // too soon
    expect(fn).toHaveBeenCalledTimes(1);
    throttled("k", 1000, 1500, fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("starts a read only when nothing has been asked", () => {
    const load = vi.fn(async () => undefined);
    startIfIdle(undefined, load);
    startIfIdle(idle(), load);
    startIfIdle({ status: "loading", previous: null }, load);
    startIfIdle({ status: "failed", failure: "network", detail: "", previous: null }, load);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
