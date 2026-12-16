import { createSignaturePad, type SignaturePad } from "../../signature.js";

/**
 * The live signature pad, and the strokes drawn so far.
 *
 * The strokes are carried across a re-render. `render()` replaces the DOM, which replaces the
 * canvas, which discards what was drawn on it — and the events that trigger a render include
 * `online`, which is exactly what fires when a rep in a clinic regains signal mid-signature.
 * Snapshotting before the render (`snapshot`, a `beforeRender` hook) and restoring when the
 * canvas is back (`attach`) is what stops their signature disappearing without a word.
 */
let live: SignaturePad | null = null;
let inProgress: ImageData | null = null;

export const pad = {
  current(): SignaturePad | null {
    return live;
  },
  /** Before the DOM goes. */
  snapshot(): void {
    if (live !== null) inProgress = live.snapshot() ?? inProgress;
  },
  /** After the DOM is back: a new pad on the new canvas, carrying what was drawn. */
  attach(canvas: HTMLCanvasElement): void {
    live?.detach();
    live = createSignaturePad(canvas, inProgress !== null ? { restore: inProgress } : {});
  },
  clear(): void {
    inProgress = null;
    live?.clear();
  },
  /** The form is closed: no pad, and nothing carried into the next one. */
  release(): void {
    live?.detach();
    live = null;
    inProgress = null;
  },
  /** A fresh form starts blank. */
  forgetSignature(): void {
    inProgress = null;
  },
};
