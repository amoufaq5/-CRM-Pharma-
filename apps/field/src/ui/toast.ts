import { state, type Flash } from "../app/state.js";

/**
 * The flash message: one sentence at the top of the screen, in one of three tones.
 *
 * It is `state.message` and the shell draws it as `p.good` / `p.warn` / `p.error` — the
 * selectors the browser gate reads. `say` replaces it; it does not render, because every action
 * that says something also changed something else and renders once at the end.
 *
 * The text is PLAIN (use a translator's `t`, not `th`): the shell escapes it.
 */
export function say(kind: Flash["kind"], text: string): void {
  state.message = { kind, text };
}

export function clearMessage(): void {
  state.message = null;
}
