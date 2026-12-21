import type { ContentLibrary, LibraryEntry } from "@crm/client";

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { locale } from "../../i18n/index.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { bytesOf, filesToHold, filterLibrary, megabytes } from "./model.js";
import { openPresenter } from "./presenter.js";
import { DownloadFailed, askToKeep, deleteStored, downloadFile, readLibraryCache, refreshLibrary, roomLeft, storedFiles } from "./store.js";

/**
 * The rep's library (docs/ADR-0014 §4): what they may show today, theirs first, and whether
 * each item is on this tablet.
 *
 * It works with no network at all. The last library the server answered is kept on the device,
 * and so are the bytes of everything the rep made available — the relevant items automatically,
 * anything else on request. Every refresh enforces the server's answer: a version that has left
 * the library (withdrawn, superseded, expired) is deleted from the device in the same pass.
 */
export const library: {
  data: ContentLibrary | null;
  failed: string | null;
  loading: boolean;
  /** Stored file id → its version and size. */
  stored: ReadonlyMap<string, { versionId: string; byteSize: number }>;
  /** Version id → chunks fetched / chunks wanted, while it is coming down. */
  downloading: Map<string, { done: number; total: number }>;
  /** The device refused to store more: the pass stopped and the library says so. */
  full: boolean;
  room: number | null;
  persisted: boolean | null;
  q: string;
  all: boolean;
  lastRemoved: number;
} = {
  data: null,
  failed: null,
  loading: false,
  stored: new Map(),
  downloading: new Map(),
  full: false,
  room: null,
  persisted: null,
  q: "",
  all: false,
  lastRemoved: 0,
};

/** Whether every file of this version is on the device. */
export function isOnDevice(entry: LibraryEntry): boolean {
  const files = filesToHold(entry);
  return files.length > 0 && files.every((f) => library.stored.has(f.id));
}

async function rememberStored(): Promise<void> {
  try {
    library.stored = await storedFiles();
  } catch {
    library.stored = new Map();
  }
}

export async function loadLibrary(): Promise<void> {
  library.loading = true;
  try {
    library.data ??= await readLibraryCache();
  } catch {
    // A private window, or storage blocked: the library still works online, with nothing kept.
  }
  await rememberStored();
  render();
  const transport = runtime.transport;
  if (transport === null) {
    library.loading = false;
    render();
    return;
  }
  try {
    const refreshed = await refreshLibrary(transport);
    if ("failed" in refreshed) {
      library.failed = refreshed.offline ? null : refreshed.failed;
    } else {
      library.data = refreshed.library;
      library.failed = null;
      library.lastRemoved = refreshed.removed;
      if (refreshed.removed > 0) say("good", t("removedFromDevice", { count: refreshed.removed }));
    }
  } catch (err) {
    library.failed = err instanceof Error ? err.message : String(err);
  }
  await rememberStored();
  library.room = await roomLeft();
  library.loading = false;
  render();
  void fetchRelevant();
}

/** Bring every relevant item down that is not here yet, one at a time, stopping at a full disk. */
async function fetchRelevant(): Promise<void> {
  const data = library.data;
  if (data === null || !state.online) return;
  library.persisted ??= await askToKeep();
  for (const entry of data.data) {
    if (!entry.relevant || isOnDevice(entry) || library.full) continue;
    await makeAvailable(entry, false);
  }
}

/** Download one version's files. `loud` is a person's own request, answered with a message. */
export async function makeAvailable(entry: LibraryEntry, loud: boolean): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || library.downloading.has(entry.versionId)) return;
  const files = filesToHold(entry).filter((f) => !library.stored.has(f.id));
  const needed = bytesOf(files);
  const room = await roomLeft();
  library.room = room;
  // A margin, because the estimate is the browser's guess and the bytes sit in memory once on
  // the way in. Refusing early is better than a half-written store.
  if (room !== null && room < needed * 1.2) {
    library.full = true;
    if (loud) say("warn", t("noRoom", { mb: megabytes(needed) }));
    render();
    return;
  }
  const total = files.reduce((n, f) => n + f.chunkCount, 0);
  const progress = { done: 0, total };
  library.downloading.set(entry.versionId, progress);
  render();
  try {
    for (const file of files) {
      await downloadFile(transport, file, entry.versionId, () => {
        progress.done += 1;
        render();
      });
    }
    if (loud) say("good", t("nowOnDevice", { title: entry.title }));
  } catch (err) {
    if (err instanceof DownloadFailed && err.reason === "full") library.full = true;
    if (loud || (err instanceof DownloadFailed && err.reason === "full")) {
      say("warn", err instanceof DownloadFailed ? t(`download_${err.reason}`) : t("downloadFailed"));
    }
  } finally {
    library.downloading.delete(entry.versionId);
    await rememberStored();
    library.room = await roomLeft();
    render();
  }
}

async function removeFromDevice(entry: LibraryEntry): Promise<void> {
  await deleteStored(entry.files.map((f) => f.id));
  library.full = false;
  await rememberStored();
  library.room = await roomLeft();
  say("good", t("removedOne", { title: entry.title }));
  render();
}

export function entryMeta(entry: LibraryEntry): string[] {
  const products = entry.products.map((p) => p.name ?? p.erpItemId);
  const areas = entry.areas.map((a) => (locale() === "ar" ? a.nameAr : a.nameEn));
  return [
    `<bdi>${escapeHtml(entry.code)}</bdi> · ${th(`kind_${entry.kind}` as "kind_pdf")} · ${th("versionShort", { n: entry.versionNo })} · ${th(
      entry.language === "ar" ? "langAr" : "langEn",
    )}`,
    ...(products.length > 0 || areas.length > 0 ? [escapeHtml([...products, ...areas].join(" · "))] : []),
    th("validUntil", { date: formatDate(entry.validUntil) }),
  ];
}

function deviceLine(entry: LibraryEntry): string {
  const progress = library.downloading.get(entry.versionId);
  if (progress !== undefined) return th("downloading", { done: progress.done, total: progress.total });
  if (isOnDevice(entry)) return th("onDevice", { mb: megabytes(bytesOf(filesToHold(entry))) });
  if (entry.kind === "video" && entry.files.length === 0) return th("streamsOnly");
  return th("notOnDevice", { mb: megabytes(entry.totalBytes) });
}

export function renderLibrary(): string {
  const data = library.data;
  if (data === null) {
    if (library.failed !== null) return errorState(escapeHtml(t("serverSaid", { detail: library.failed })), "content-library-retry");
    if (library.loading) return loadingState();
    return section({ body: notice("note", th(state.online ? "libraryEmptyYet" : "libraryOfflineNever")) });
  }
  const shown = filterLibrary(data.data, { q: library.q, relevantOnly: !library.all });
  const items = shown.map((e) => {
    const onDevice = isOnDevice(e);
    const busy = library.downloading.has(e.versionId);
    const buttons = [
      button({ label: th("preview"), variant: "secondary", data: { contentPreview: e.versionId }, disabled: !onDevice && !state.online }),
      onDevice
        ? button({ label: th("removeFromDevice"), variant: "secondary", data: { contentRemove: e.versionId } })
        : e.files.length > 0
          ? button({ label: th("makeAvailable"), variant: "secondary", data: { contentFetch: e.versionId }, disabled: busy || !state.online })
          : "",
    ];
    return listItem({
      name: `<span dir="auto">${escapeHtml(e.title)}</span>${e.relevant ? "" : ` <span class="meta">(${th("notYourProducts")})</span>`}`,
      meta: [...entryMeta(e), deviceLine(e)],
      actions: actions(...buttons),
    });
  });
  const storage = [
    library.full ? notice("warn", th("deviceFull")) : "",
    library.room !== null ? `<p class="meta">${th("roomLeft", { mb: megabytes(library.room) })}</p>` : "",
    data.relevanceBasis === "none" ? notice("note", th("noPlanProducts")) : "",
    !state.online ? notice("note", th("offlineLibrary", { date: formatDate(data.asOf) })) : "",
  ].join("");
  const controls = `<form id="content-library-form">${field(
    th("search"),
    `<input type="search" name="content-q" value="${escapeHtml(library.q)}" maxlength="100" />`,
  )}<label class="check"><input type="checkbox" name="content-all" ${library.all ? "checked" : ""} /> ${th("showAll")}</label></form>`;
  return [
    section({ body: `${controls}${storage}` }),
    section({
      heading: th("libraryHeading", { count: shown.length }),
      body: shown.length === 0 ? emptyState(th(data.data.length === 0 ? "libraryNothingApproved" : "libraryNoMatch")) : list(items),
    }),
  ].join("");
}

function entryById(versionId: string): LibraryEntry | undefined {
  return library.data?.data.find((e) => e.versionId === versionId);
}

export function wireLibrary(root: HTMLElement): void {
  root.querySelector("#content-library-retry")?.addEventListener("click", () => void loadLibrary());
  root.querySelector("#content-library-form")?.addEventListener("submit", (e) => e.preventDefault());
  const q = root.querySelector<HTMLInputElement>('input[name="content-q"]');
  q?.addEventListener("input", () => {
    library.q = q.value;
    const pos = q.selectionStart;
    render();
    const again = document.querySelector<HTMLInputElement>('input[name="content-q"]');
    again?.focus();
    if (pos !== null) again?.setSelectionRange(pos, pos);
  });
  root.querySelector<HTMLInputElement>('input[name="content-all"]')?.addEventListener("change", (e) => {
    library.all = (e.target as HTMLInputElement).checked;
    render();
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-content-fetch]")) {
    b.addEventListener("click", () => {
      const entry = entryById(b.dataset["contentFetch"] ?? "");
      if (entry !== undefined) void makeAvailable(entry, true);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-content-remove]")) {
    b.addEventListener("click", () => {
      const entry = entryById(b.dataset["contentRemove"] ?? "");
      if (entry !== undefined) void removeFromDevice(entry);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-content-preview]")) {
    b.addEventListener("click", () => {
      const entry = entryById(b.dataset["contentPreview"] ?? "");
      // A preview is a rep looking at their own material, not detailing: nothing is recorded.
      if (entry !== undefined) void openPresenter({ entries: [entry], visitId: null, source: "device" });
    });
  }
}

export function resetLibraryForTest(): void {
  library.data = null;
  library.failed = null;
  library.loading = false;
  library.stored = new Map();
  library.downloading = new Map();
  library.full = false;
  library.room = null;
  library.persisted = null;
  library.q = "";
  library.all = false;
}
