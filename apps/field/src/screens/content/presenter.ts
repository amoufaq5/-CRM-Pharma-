import { enqueuePresentation, type ContentFile } from "@crm/client";

import { authorId, mintId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { locale } from "../../i18n/index.js";
import { render } from "../../shell/render.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { PresentationClock, showingOf, type Showing, type SlideKey } from "./model.js";
import { fetchBlob, storedBlob } from "./store.js";

/**
 * The tablet presenter (docs/ADR-0014 §5): full screen, one item at a time, timed page by page.
 *
 * An overlay appended to `<body>`, OUTSIDE `#app`, because the shell rebuilds `#app` on every
 * render — a sync finishing in the background would otherwise tear the brochure off the screen
 * in the middle of a sentence to a doctor. The overlay owns its DOM and repaints only itself.
 *
 * Bytes come from the device's own store when presenting at a visit, so it works in a basement;
 * a reviewer's preview fetches them from the server and keeps nothing. Each file is handed to the
 * browser as a `blob:` URL, revoked when the presenter closes.
 *
 * PDFs: page images when marketing uploaded them (timed per page), else the browser's own PDF
 * viewer in a frame (timed as one piece). No PDF engine ships in this bundle — see the ADR.
 */

export interface PresentableItem {
  readonly versionId: string;
  readonly title: string;
  readonly kind: string;
  readonly code: string;
  readonly files: readonly ContentFile[];
  readonly externalVideoUrl: string | null;
}

export interface PresenterOptions {
  readonly entries: readonly PresentableItem[];
  /** The visit this is recorded against; null for a preview, which records nothing. */
  readonly visitId: string | null;
  /** Where the bytes come from: the device's store, or the server (a reviewer's preview). */
  readonly source: "device" | "server";
}

interface Open {
  readonly opts: PresenterOptions;
  readonly root: HTMLElement;
  readonly clock: PresentationClock;
  readonly urls: Map<string, string>;
  item: number;
  page: number;
  missing: boolean;
  readonly onVisibility: () => void;
  readonly onKey: (e: KeyboardEvent) => void;
}

let open: Open | null = null;

const STYLE_ID = "content-presenter-style";
const STYLE = `
#content-presenter { position: fixed; inset: 0; z-index: 1000; background: #000; color: #fff; display: grid; grid-template-rows: auto 1fr auto; }
#content-presenter header, #content-presenter footer { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; padding: .5rem .75rem; background: #111; }
#content-presenter header .grow { flex: 1 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#content-presenter .stage { position: relative; display: flex; align-items: center; justify-content: center; overflow: hidden; touch-action: pan-y; }
#content-presenter .stage img, #content-presenter .stage video { inline-size: 100%; block-size: 100%; object-fit: contain; }
#content-presenter .stage iframe { inline-size: 100%; block-size: 100%; border: 0; background: #fff; }
#content-presenter .items { display: flex; gap: .4rem; overflow-x: auto; }
#content-presenter button { min-block-size: 2.75rem; }
#content-presenter button[aria-current="true"] { outline: 2px solid #3cc; }
#content-presenter .pager { flex: 1 1 auto; text-align: center; }
#content-presenter .message { padding: 2rem; text-align: center; max-inline-size: 36rem; }
`;

function ensureStyle(): void {
  if (document.getElementById(STYLE_ID) !== null) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = STYLE;
  document.head.append(style);
}

export function presenterIsOpen(): boolean {
  return open !== null;
}

async function urlOf(o: Open, file: ContentFile): Promise<string | null> {
  const known = o.urls.get(file.id);
  if (known !== undefined) return known;
  let blob: Blob | null = null;
  try {
    if (o.opts.source === "device") blob = await storedBlob(file.id);
    if (blob === null && state.online && runtime.transport !== null) blob = await fetchBlob(runtime.transport, file);
  } catch {
    blob = null;
  }
  if (blob === null) return null;
  // The stored Blob keeps its type, but a fetched one is rebuilt here so a PDF frame renders.
  const url = URL.createObjectURL(blob.type === file.contentType ? blob : new Blob([blob], { type: file.contentType }));
  o.urls.set(file.id, url);
  return url;
}

function current(o: Open): { item: PresentableItem; showing: Showing } {
  const item = o.opts.entries[o.item] as PresentableItem;
  return { item, showing: showingOf(item) };
}

function keyOf(o: Open): SlideKey {
  const { item, showing } = current(o);
  if (showing.mode === "pages") return { versionId: item.versionId, page: (showing.pages[o.page] as ContentFile).position };
  return { versionId: item.versionId, page: null };
}

async function paint(o: Open): Promise<void> {
  const { item, showing } = current(o);
  const pageCount = showing.mode === "pages" ? showing.pages.length : 0;
  let stage = "";
  o.missing = false;
  if (showing.mode === "pages") {
    const url = await urlOf(o, showing.pages[o.page] as ContentFile);
    stage = url === null ? "" : `<img src="${escapeHtml(url)}" alt="${escapeHtml(t("pageAlt", { n: o.page + 1, title: item.title }))}" />`;
    o.missing = url === null;
  } else if (showing.mode === "pdf") {
    const url = await urlOf(o, showing.file);
    o.missing = url === null;
    if (url !== null) {
      // `pdfViewerEnabled` is the browser saying it can show a PDF inline. Where it cannot
      // (some Android WebViews), opening it hands the file to the system viewer instead.
      const inline = (navigator as Navigator & { pdfViewerEnabled?: boolean }).pdfViewerEnabled !== false;
      stage = inline
        ? `<iframe title="${escapeHtml(item.title)}" src="${escapeHtml(url)}"></iframe>`
        : `<div class="message"><p>${th("pdfNotInline")}</p><a class="button" href="${escapeHtml(url)}" target="_blank" rel="noopener">${th("openPdf")}</a></div>`;
    }
  } else if (showing.mode === "video") {
    const file = showing.file;
    const src = file !== null ? await urlOf(o, file) : showing.url;
    const poster = showing.poster !== null ? await urlOf(o, showing.poster) : null;
    o.missing = src === null;
    if (src !== null) {
      const external = file === null && !state.online;
      stage = external
        ? `<div class="message"><p>${th("videoNeedsNetwork")}</p></div>`
        : `<video controls playsinline src="${escapeHtml(src)}"${poster !== null ? ` poster="${escapeHtml(poster)}"` : ""}></video>`;
    }
  }
  if (o.missing) stage = `<div class="message"><p>${th("notOnDeviceNow")}</p></div>`;
  if (showing.mode === "none") stage = `<div class="message"><p>${th("nothingToShow")}</p></div>`;

  const items = o.opts.entries
    .map(
      (e, i) =>
        `<button type="button" class="secondary" data-presenter-item="${String(i)}" aria-current="${i === o.item ? "true" : "false"}"><span dir="auto">${escapeHtml(e.title)}</span></button>`,
    )
    .join("");
  const dir = locale() === "ar" ? "rtl" : "ltr";
  o.root.setAttribute("dir", dir);
  o.root.innerHTML = `
    <header>
      <span class="grow" dir="auto">${escapeHtml(item.title)} · <bdi>${escapeHtml(item.code)}</bdi></span>
      ${o.opts.visitId === null ? `<span class="pill">${th("previewNotRecorded")}</span>` : `<span class="pill online">${th("recording")}</span>`}
      <button type="button" id="presenter-end">${th(o.opts.visitId === null ? "closePreview" : "endPresentation")}</button>
    </header>
    <div class="stage" id="presenter-stage">${stage}</div>
    <footer>
      ${o.opts.entries.length > 1 ? `<div class="items">${items}</div>` : ""}
      <button type="button" class="secondary" id="presenter-prev" ${o.page <= 0 ? "disabled" : ""}>${th("previous")}</button>
      <span class="pager">${pageCount > 0 ? th("pageOf", { n: o.page + 1, of: pageCount }) : ""}</span>
      <button type="button" class="secondary" id="presenter-next" ${o.page >= pageCount - 1 ? "disabled" : ""}>${th("next")}</button>
    </footer>`;
  o.root.querySelector("#presenter-end")?.addEventListener("click", () => void closePresenter());
  o.root.querySelector("#presenter-prev")?.addEventListener("click", () => void step(-1));
  o.root.querySelector("#presenter-next")?.addEventListener("click", () => void step(1));
  for (const b of o.root.querySelectorAll<HTMLButtonElement>("button[data-presenter-item]")) {
    b.addEventListener("click", () => void choose(Number(b.dataset["presenterItem"])));
  }
  const stageEl = o.root.querySelector<HTMLElement>("#presenter-stage");
  let startX: number | null = null;
  stageEl?.addEventListener("pointerdown", (e) => {
    startX = e.clientX;
  });
  stageEl?.addEventListener("pointerup", (e) => {
    if (startX === null) return;
    const dx = e.clientX - startX;
    startX = null;
    if (Math.abs(dx) < 60) return;
    // A swipe towards the reading direction's start goes forward: left in English, right in Arabic.
    const forward = dir === "rtl" ? dx > 0 : dx < 0;
    void step(forward ? 1 : -1);
  });
}

async function step(delta: number): Promise<void> {
  const o = open;
  if (o === null) return;
  const { showing } = current(o);
  if (showing.mode !== "pages") return;
  const next = Math.min(Math.max(0, o.page + delta), showing.pages.length - 1);
  if (next === o.page) return;
  o.page = next;
  o.clock.show(keyOf(o), Date.now());
  await paint(o);
}

async function choose(index: number): Promise<void> {
  const o = open;
  if (o === null || index === o.item || o.opts.entries[index] === undefined) return;
  o.item = index;
  o.page = 0;
  o.clock.show(keyOf(o), Date.now());
  await paint(o);
}

export async function openPresenter(opts: PresenterOptions): Promise<void> {
  if (open !== null || opts.entries.length === 0) return;
  ensureStyle();
  const root = document.createElement("div");
  root.id = "content-presenter";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", t("presenterLabel"));
  document.body.append(root);
  const now = Date.now();
  const o: Open = {
    opts,
    root,
    clock: new PresentationClock(now),
    urls: new Map(),
    item: 0,
    page: 0,
    missing: false,
    onVisibility: () => {
      if (open === null) return;
      if (document.visibilityState === "hidden") open.clock.pause(Date.now());
      else open.clock.resume(Date.now());
    },
    onKey: (e: KeyboardEvent) => {
      const rtl = locale() === "ar";
      if (e.key === "Escape") void closePresenter();
      else if (e.key === "ArrowRight") void step(rtl ? -1 : 1);
      else if (e.key === "ArrowLeft") void step(rtl ? 1 : -1);
    },
  };
  open = o;
  document.addEventListener("visibilitychange", o.onVisibility);
  document.addEventListener("keydown", o.onKey);
  o.clock.show(keyOf(o), now);
  await paint(o);
  try {
    await root.requestFullscreen?.();
  } catch {
    // Full screen is a nicety; a browser that refuses it still gets the overlay, which covers the app.
  }
}

/** End the presentation: record it against the visit through the outbox, and tear down. */
export async function closePresenter(): Promise<void> {
  const o = open;
  if (o === null) return;
  open = null;
  const now = Date.now();
  o.clock.finish(now);
  document.removeEventListener("visibilitychange", o.onVisibility);
  document.removeEventListener("keydown", o.onKey);
  if (document.fullscreenElement !== null && document.fullscreenElement !== undefined) {
    try {
      await document.exitFullscreen();
    } catch {
      // already out
    }
  }
  o.root.remove();
  for (const url of o.urls.values()) URL.revokeObjectURL(url);

  if (o.opts.visitId !== null) {
    const body = o.clock.body(mintId(), o.opts.visitId);
    const author = authorId();
    const store = runtime.store;
    if (body === null) {
      say("warn", t("nothingRecorded"));
    } else if (author === null || store === null) {
      say("error", t("noAuthor"));
    } else {
      state.outbox = enqueuePresentation(state.outbox, body, now, { createdBy: author });
      await store.replaceOutbox(state.outbox);
      say("good", t("presentationQueued", { count: new Set(body.slides.map((s) => s.versionId)).size }));
      void drain({ manual: false });
    }
  }
  render();
}
