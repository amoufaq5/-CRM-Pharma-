import type { TransportResult } from "@crm/client";
import type { z } from "zod";

import { runtime } from "./runtime.js";

/**
 * A server read a screen is waiting on, in the five states a screen has to tell apart.
 *
 * Shared by the team, inbox and administration screens, which read a dozen routes the
 * reference refresh deliberately does not (see `app/sync.ts`): each keeps one `Remote` per
 * read in its own area state and renders from it.
 *
 * THE FAILURE KINDS ARE DIFFERENT SENTENCES, which is why they are not one `error`:
 *   - `network`: offline, or the request never arrived. What was loaded before is kept.
 *   - `forbidden` (403): this reader may not see it. Not an error to retry.
 *   - `missing` (404): there is no such thing — or, for a write's history, nothing to show yet.
 *   - `status`: the server refused, with its own sentence.
 *   - `mismatch`: the server answered and the answer is not the shape this build reads. Said as
 *     that, never as "no data": an empty list is a claim this device has not been given.
 */
export type RemoteFailure = "network" | "forbidden" | "missing" | "status" | "mismatch";

export type Remote<T> =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly previous: T | null }
  | { readonly status: "ok"; readonly data: T; readonly at: number }
  | { readonly status: "failed"; readonly failure: RemoteFailure; readonly detail: string; readonly previous: T | null };

export const idle = <T>(): Remote<T> => ({ status: "idle" });

/** What a remote currently holds, whatever state it is in — for a screen that keeps showing. */
export function valueOf<T>(remote: Remote<T>): T | null {
  switch (remote.status) {
    case "ok":
      return remote.data;
    case "loading":
    case "failed":
      return remote.previous;
    default:
      return null;
  }
}

/** Turns a transport result into a remote, validating the body with the caller's schema. */
export function fromResult<T>(result: TransportResult, schema: z.ZodType<T>, previous: T | null, now: number): Remote<T> {
  if (result.kind === "network") return { status: "failed", failure: "network", detail: result.detail ?? "", previous };
  if (result.kind !== "ok") {
    const failure: RemoteFailure = result.status === 403 ? "forbidden" : result.status === 404 ? "missing" : "status";
    return { status: "failed", failure, detail: result.detail ?? `HTTP ${String(result.status)}`, previous };
  }
  const parsed = schema.safeParse(result.body);
  if (!parsed.success) {
    return { status: "failed", failure: "mismatch", detail: parsed.error.issues[0]?.message ?? "", previous };
  }
  return { status: "ok", data: parsed.data, at: now };
}

/**
 * Reads `path` into a remote. `set` is called twice — loading, then the answer — so the screen
 * can say "loading" without forgetting what it showed before.
 *
 * Returns the final remote for a caller that wants to branch on it.
 */
export async function readInto<T>(
  path: string,
  schema: z.ZodType<T>,
  current: Remote<T>,
  set: (next: Remote<T>) => void,
): Promise<Remote<T>> {
  const transport = runtime.transport;
  const previous = valueOf(current);
  if (transport === null) {
    const next: Remote<T> = { status: "failed", failure: "network", detail: "", previous };
    set(next);
    return next;
  }
  set({ status: "loading", previous });
  const next = fromResult(await transport.get(path), schema, previous, Date.now());
  set(next);
  return next;
}

/** A write's answer, as a caller of an administrative action needs it. */
export type WriteOutcome =
  | { readonly kind: "ok"; readonly status: number; readonly body: unknown }
  | { readonly kind: "network" }
  | { readonly kind: "refused"; readonly status: number; readonly detail: string };

/**
 * An administrative write, sent now. NOT queued: every write that goes through here is a
 * decision made at a desk about a tenant setting or another person, and a queued one would land
 * whenever a phone next found signal — possibly over somebody else's later correction. That is
 * the argument `transport.ts` makes for the disposal policy, and it holds for each of these.
 */
export async function send(method: string, path: string, body?: unknown): Promise<WriteOutcome> {
  const transport = runtime.transport;
  if (transport === null) return { kind: "network" };
  const result = await transport.request(method, path, body);
  if (result.kind === "network") return { kind: "network" };
  if (result.kind !== "ok") {
    return { kind: "refused", status: result.status, detail: result.detail ?? `HTTP ${String(result.status)}` };
  }
  return { kind: "ok", status: result.status, body: result.body };
}

/**
 * Starts a read when nothing has been asked yet. For a route's `wire`, which runs on every render:
 * a deep link can arrive before the roles or the roster that decide whether the read is allowed,
 * so the entry `load` read nothing, and the screen would otherwise sit on "loading" for ever.
 * `readInto` marks the remote loading before its first await, so this is one request, not one per
 * render. `undefined` (a per-id map with no entry yet) counts as not asked.
 */
export function startIfIdle(remote: Remote<unknown> | undefined, load: () => Promise<void>): void {
  if (remote === undefined || remote.status === "idle") void load();
}

/**
 * Runs `fn` at most once per `intervalMs` for a key, and never twice at the same time.
 *
 * For the reads a wire triggers on render — the unread count, the team roster — which must be
 * cheap to ask for on every render and must not become a request per render.
 */
const lastRun = new Map<string, number>();
const inFlight = new Set<string>();

export function throttled(key: string, intervalMs: number, now: number, fn: () => Promise<void>): void {
  if (inFlight.has(key)) return;
  const last = lastRun.get(key);
  if (last !== undefined && now - last < intervalMs) return;
  lastRun.set(key, now);
  inFlight.add(key);
  void fn().finally(() => inFlight.delete(key));
}

/** Forget when a throttled read last ran, so the next ask goes through (after a write, say). */
export function expire(key: string): void {
  lastRun.delete(key);
}

/** Test seam. */
export function resetThrottleForTest(): void {
  lastRun.clear();
  inFlight.clear();
}
