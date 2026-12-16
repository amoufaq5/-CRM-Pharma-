import type { Remote } from "../app/remote.js";
import { escapeHtml } from "./html.js";
import { loadingState, notice } from "./components.js";

/**
 * How a screen draws a server read in each of its states, given the area's own words.
 *
 * Words are passed in rather than kept here because they belong to the area: "this list is not
 * yours to see" reads differently on a manager's team screen and an administrator's integrity
 * screen, and a shared catalog of generic failures is how every screen ends up saying the same
 * vague thing.
 *
 * THE RULE IT ENCODES: data already on the screen stays on the screen. A failed refresh adds a
 * sentence ABOVE what was shown rather than replacing it, because a manager who loses signal
 * mid-refresh still has the roster they had a minute ago, and taking it away would turn a
 * network blip into "your team is empty".
 */
export interface RemoteWords {
  /** Plain text; escaped here. */
  readonly network: string;
  readonly forbidden: string;
  readonly mismatch: string;
  readonly serverSaid: (detail: string) => string;
  /** For a 404 that means something specific on this screen. Defaults to `serverSaid`. */
  readonly missing?: string;
}

export function renderRemote<T>(remote: Remote<T>, words: RemoteWords, draw: (data: T) => string): string {
  switch (remote.status) {
    case "idle":
      return loadingState();
    case "loading":
      return remote.previous === null ? loadingState() : draw(remote.previous);
    case "ok":
      return draw(remote.data);
    case "failed": {
      const sentence =
        remote.failure === "network"
          ? notice("warn", escapeHtml(words.network))
          : remote.failure === "forbidden"
            ? notice("note", escapeHtml(words.forbidden))
            : remote.failure === "mismatch"
              ? notice("error", escapeHtml(words.mismatch))
              : remote.failure === "missing" && words.missing !== undefined
                ? notice("note", escapeHtml(words.missing))
                : notice("error", escapeHtml(words.serverSaid(remote.detail)));
      return `${sentence}${remote.previous === null ? "" : draw(remote.previous)}`;
    }
  }
}
