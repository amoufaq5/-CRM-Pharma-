import type { z } from "zod";


import { runtime } from "../../../app/runtime.js";
import { state } from "../../../app/state.js";
import { render } from "../../../shell/render.js";
import { errorState, loadingState, offlineState } from "../../../ui/components.js";
import { escapeHtml } from "../../../ui/html.js";
import { th } from "./i18n.js";

/**
 * What the custody screens read, kept in this area's own state (the contributor guide's rule).
 *
 * These are reads a rep makes to LOOK at something — a ledger, a signature, a unit's history —
 * so they are fetched when the screen is entered and not cached on the device. The one list a
 * rep has to act on offline, the issues waiting for their confirmation, is in the reference
 * cache instead; that is why it is not here.
 */
export type RemoteStatus = "loading" | "ready" | "error" | "offline";

export interface Remote<T> {
  readonly status: RemoteStatus;
  readonly data: T | null;
  readonly error: string | null;
}

const LOADING: Remote<never> = { status: "loading", data: null, error: null };
const views = new Map<string, Remote<unknown>>();

export function view<T>(key: string): Remote<T> {
  return (views.get(key) as Remote<T> | undefined) ?? LOADING;
}

/** For a test, or to show a screen with data it already has. */
export function setView<T>(key: string, value: Remote<T>): void {
  views.set(key, value);
}

export function forget(key: string): void {
  views.delete(key);
}

/**
 * Fetch `path`, check it against `schema`, keep it under `key` and render.
 *
 * Three ways it ends and each is said differently: no network (a fact about the place, not
 * the server), a refusal (the server's own sentence), or an answer this build cannot read.
 */
export async function fetchInto<S extends z.ZodTypeAny, T>(
  key: string,
  path: string,
  schema: S,
  pick: (parsed: z.infer<S>) => T,
): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  if (!state.online) {
    views.set(key, { status: "offline", data: null, error: null });
    render();
    return;
  }
  views.set(key, { ...view<T>(key), status: "loading" });
  const result = await transport.get(path);
  if (result.kind === "network") {
    views.set(key, { status: "offline", data: null, error: null });
  } else if (result.kind === "status") {
    views.set(key, { status: "error", data: null, error: result.detail ?? String(result.status) });
  } else {
    const parsed = schema.safeParse(result.body);
    views.set(
      key,
      parsed.success
        ? { status: "ready", data: pick(parsed.data as z.infer<S>), error: null }
        : { status: "error", data: null, error: null },
    );
  }
  render();
}

/** The four states, around whatever a ready screen renders. `retryId` names a button to wire. */
export function remoteBody<T>(remote: Remote<T>, ready: (data: T) => string, retryId: string): string {
  if (remote.status === "loading") return loadingState();
  if (remote.status === "offline") return offlineState();
  if (remote.status === "error" || remote.data === null) {
    return errorState(remote.error !== null ? escapeHtml(remote.error) : th("unreadable"), retryId);
  }
  return ready(remote.data);
}
