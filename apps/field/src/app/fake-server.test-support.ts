import { ApiTransport } from "../transport.js";
import { runtime } from "./runtime.js";

/**
 * A server for screen tests that need a read to answer: each `METHOD path` is given a status and
 * a body, and every request is recorded. Anything unconfigured answers 404 with a problem, so a
 * test never passes because a read it did not expect quietly succeeded.
 *
 * Not a `*.test.ts` file, so vitest does not run it on its own; it is imported by the tests.
 */
export interface FakeAnswer {
  readonly status: number;
  readonly body?: unknown;
}

export interface FakeServer {
  readonly calls: { method: string; path: string; body: unknown }[];
  answer(method: string, path: string, reply: FakeAnswer): void;
}

export function installFakeServer(): FakeServer {
  const answers = new Map<string, FakeAnswer>();
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const path = String(url).replace(/^http:\/\/api\.test/, "");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path, body });
    const reply = answers.get(`${method} ${path}`) ?? {
      status: 404,
      body: { type: "https://crm.example/problems/not-found", title: "Not found", status: 404, detail: "not found" },
    };
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  runtime.transport = new ApiTransport({ baseUrl: "http://api.test", accessToken: () => "token", fetchImpl });
  return {
    calls,
    answer: (method, path, reply) => {
      answers.set(`${method} ${path}`, reply);
    },
  };
}

export function removeFakeServer(): void {
  runtime.transport = null;
}
