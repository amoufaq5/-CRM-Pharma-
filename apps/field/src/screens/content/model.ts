import type { ContentFile, LibraryEntry, PresentationBody } from "@crm/client";

/**
 * The approved-material area's pure half (docs/ADR-0014): what the library shows, which bytes
 * a page is, and how long each page was on the screen. No DOM, no IndexedDB, no clock of its
 * own — the screens and the presenter pass those in, and the tests pass fakes.
 */

/** The library a rep sees: theirs by default, everything on request, then the search. */
export function filterLibrary(
  entries: readonly LibraryEntry[],
  opts: { readonly q: string; readonly relevantOnly: boolean },
): readonly LibraryEntry[] {
  const q = opts.q.trim().toLowerCase();
  return entries.filter((e) => {
    if (opts.relevantOnly && !e.relevant) return false;
    if (q === "") return true;
    const haystack = [
      e.title,
      e.code,
      e.description ?? "",
      ...e.products.map((p) => `${p.name ?? ""} ${p.erpItemId}`),
      ...e.areas.map((a) => `${a.code} ${a.nameEn} ${a.nameAr}`),
      ...e.audience,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

/** The page images of a version, in order. Slides are nothing else; a PDF may carry them too. */
export function pagesOf(files: readonly ContentFile[]): readonly ContentFile[] {
  return files.filter((f) => f.role === "page").sort((a, b) => a.position - b.position);
}

/**
 * What the presenter shows for a version, and the unit it times.
 *
 * Page images win whenever there are any, PDF included: they are what makes page-by-page
 * tracking possible without a PDF engine in the bundle (docs/ADR-0014 §5). A PDF with no page
 * images is shown by the browser's own viewer and timed as one piece.
 */
export type Showing =
  | { readonly mode: "pages"; readonly pages: readonly ContentFile[] }
  | { readonly mode: "pdf"; readonly file: ContentFile }
  | { readonly mode: "video"; readonly file: ContentFile | null; readonly url: string | null; readonly poster: ContentFile | null }
  | { readonly mode: "none" };

export function showingOf(entry: { readonly kind: string; readonly files: readonly ContentFile[]; readonly externalVideoUrl: string | null }): Showing {
  const pages = pagesOf(entry.files);
  if (pages.length > 0) return { mode: "pages", pages };
  if (entry.kind === "pdf") {
    const doc = entry.files.find((f) => f.role === "document");
    return doc === undefined ? { mode: "none" } : { mode: "pdf", file: doc };
  }
  if (entry.kind === "video") {
    return {
      mode: "video",
      file: entry.files.find((f) => f.role === "video") ?? null,
      url: entry.externalVideoUrl,
      poster: entry.files.find((f) => f.role === "poster") ?? null,
    };
  }
  return { mode: "none" };
}

/** The files a device must hold to show a version with no network: every one it has. */
export function filesToHold(entry: { readonly files: readonly ContentFile[] }): readonly ContentFile[] {
  return entry.files.filter((f) => f.complete);
}

export function bytesOf(files: readonly ContentFile[]): number {
  return files.reduce((n, f) => n + f.byteSize, 0);
}

/** A page of a version, or the version as a whole (`page` null): the unit time is counted in. */
export interface SlideKey {
  readonly versionId: string;
  readonly page: number | null;
}

const keyOf = (k: SlideKey): string => `${k.versionId}#${k.page === null ? "-" : String(k.page)}`;

/**
 * The presenter's stopwatch. Time accrues to whatever is on the screen, and to nothing while
 * the screen is hidden — a tablet put face-down on the desk is not detailing — and pages come
 * back in the order they were FIRST shown, which is the order a rep walked a doctor through
 * them. A page shown twice is one line with both stretches of time.
 */
export class PresentationClock {
  private readonly order: SlideKey[] = [];
  private readonly totals = new Map<string, number>();
  private current: SlideKey | null = null;
  private since: number | null = null;
  readonly startedAt: number;
  private endedAt: number | null = null;

  constructor(startedAt: number) {
    this.startedAt = startedAt;
  }

  private bank(now: number): void {
    if (this.current !== null && this.since !== null) {
      const k = keyOf(this.current);
      this.totals.set(k, (this.totals.get(k) ?? 0) + Math.max(0, now - this.since));
    }
    this.since = null;
  }

  show(key: SlideKey, now: number): void {
    this.bank(now);
    this.current = key;
    this.since = now;
    if (!this.order.some((k) => keyOf(k) === keyOf(key))) this.order.push(key);
  }

  pause(now: number): void {
    this.bank(now);
  }

  resume(now: number): void {
    if (this.current !== null && this.since === null) this.since = now;
  }

  finish(now: number): void {
    this.bank(now);
    this.current = null;
    this.endedAt = now;
  }

  /** Everything shown, with its time; slides on screen for under half a second are dropped as flicks. */
  slides(): readonly { readonly versionId: string; readonly page: number | null; readonly shownMs: number }[] {
    return this.order
      .map((k) => ({ versionId: k.versionId, page: k.page, shownMs: Math.round(this.totals.get(keyOf(k)) ?? 0) }))
      .filter((s) => s.shownMs >= 500);
  }

  /** The outbox body, or null when nothing was shown long enough to be worth a record. */
  body(id: string, visitId: string): PresentationBody | null {
    const slides = this.slides();
    if (slides.length === 0) return null;
    const ended = this.endedAt ?? this.startedAt;
    return {
      id,
      visitId,
      startedAt: new Date(this.startedAt).toISOString(),
      endedAt: new Date(Math.max(ended, this.startedAt)).toISOString(),
      slides: slides.map((s) => ({ versionId: s.versionId, page: s.page, shownMs: Math.min(s.shownMs, 43_200_000) })),
    };
  }
}

/** Lowercase hex of a digest, the form 0141 declares a file's SHA-256 in. */
export function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Base64 without `btoa`'s argument-length limit: a 512 KiB chunk is too long for one call. */
export function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function bytesFromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** Megabytes for a person, one decimal. */
export function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** The visits a presentation may be recorded at: 0142 refuses a cancelled or missed one. */
export function visitTakesPresentation(status: string): boolean {
  return status !== "cancelled" && status !== "missed";
}
