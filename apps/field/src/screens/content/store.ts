import { ContentChunk, ContentLibrary, type ContentFile, type LibraryEntry } from "@crm/client";

import type { ApiTransport } from "../../transport.js";
import { bytesFromBase64, filesToHold, hex } from "./model.js";

/**
 * Approved material on the device (docs/ADR-0014 §4): the last library the server answered,
 * and the bytes of every file the rep made available offline.
 *
 * A database of its own, NOT the service worker's cache and NOT `crm-field`:
 *
 *   - the service worker caches the shell and never an API answer, and that rule stays; these
 *     bytes are fetched through the API with a token and verified against the SHA-256 the
 *     server declared before they are kept, which a cache-on-fetch could not do;
 *   - a withdrawn brochure must LEAVE the device at the next sync, which means deleting by file
 *     id — easy here, and impossible to do reliably to an HTTP cache;
 *   - `crm-field` holds the outbox, and its version bump would be a migration every slice
 *     touching it has to coordinate. Material is not an outbox, and a full disk refusing a 20 MB
 *     brochure must not be the same transaction that refuses a visit.
 */
const DB_NAME = "crm-content";
const DB_VERSION = 1;
const FILES = "files";
const META = "meta";
const LIBRARY_KEY = "library";

export interface StoredFile {
  readonly fileId: string;
  readonly versionId: string;
  readonly sha256: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly blob: Blob;
  readonly storedAt: number;
}

let opening: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (): void => {
      const db = request.result;
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES, { keyPath: "fileId" });
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    request.onsuccess = (): void => resolve(request.result);
    request.onerror = (): void => {
      opening = null;
      reject(new Error(request.error?.message ?? "the material store would not open"));
    };
  });
  return opening;
}

function wrap<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = (): void => resolve(request.result);
    request.onerror = (): void => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = (): void => resolve();
    tx.onerror = (): void => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = (): void => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export async function readLibraryCache(): Promise<ContentLibrary | null> {
  const db = await openDb();
  const raw = await wrap(db.transaction(META, "readonly").objectStore(META).get(LIBRARY_KEY) as IDBRequest<unknown>);
  const parsed = ContentLibrary.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function writeLibraryCache(library: ContentLibrary): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(META, "readwrite");
  tx.objectStore(META).put(library, LIBRARY_KEY);
  await done(tx);
}

/** Every stored file's id and size — not its bytes, which stay on disk until shown. */
export async function storedFiles(): Promise<ReadonlyMap<string, { versionId: string; byteSize: number }>> {
  const db = await openDb();
  const out = new Map<string, { versionId: string; byteSize: number }>();
  await new Promise<void>((resolve, reject) => {
    const request = db.transaction(FILES, "readonly").objectStore(FILES).openCursor();
    request.onsuccess = (): void => {
      const cursor = request.result;
      if (cursor === null) return resolve();
      const v = cursor.value as StoredFile;
      out.set(v.fileId, { versionId: v.versionId, byteSize: v.byteSize });
      cursor.continue();
    };
    request.onerror = (): void => reject(request.error ?? new Error("could not list stored material"));
  });
  return out;
}

export async function storedBlob(fileId: string): Promise<Blob | null> {
  const db = await openDb();
  const v = await wrap(db.transaction(FILES, "readonly").objectStore(FILES).get(fileId) as IDBRequest<StoredFile | undefined>);
  return v?.blob ?? null;
}

export async function deleteStored(fileIds: readonly string[]): Promise<void> {
  if (fileIds.length === 0) return;
  const db = await openDb();
  const tx = db.transaction(FILES, "readwrite");
  for (const id of fileIds) tx.objectStore(FILES).delete(id);
  await done(tx);
}

async function putStored(file: StoredFile): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(FILES, "readwrite");
  tx.objectStore(FILES).put(file);
  await done(tx);
}

/** Why a file did not come down. `full` stops the whole pass; the rest stop only that file. */
export type DownloadFailure = "offline" | "full" | "hash" | "refused";

export class DownloadFailed extends Error {
  constructor(readonly reason: DownloadFailure, detail: string) {
    super(detail);
  }
}

function isQuotaError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === "QuotaExceededError" || err.code === 22);
}

/**
 * One file, chunk by chunk, verified, then kept. Nothing is kept unless the whole file hashes to
 * what the server declared — a half-downloaded brochure shown to a doctor would be worse than
 * none, and a corrupted one would be the CRM showing something compliance never approved.
 */
export async function downloadFile(transport: ApiTransport, file: ContentFile, versionId: string, onChunk?: (n: number) => void): Promise<void> {
  const parts: Uint8Array[] = [];
  for (let n = 0; n < file.chunkCount; n += 1) {
    const result = await transport.request("GET", `/v1/content/files/${encodeURIComponent(file.id)}/chunks/${String(n)}`);
    if (result.kind === "network") throw new DownloadFailed("offline", result.detail ?? "offline");
    if (result.kind !== "ok") throw new DownloadFailed("refused", result.detail ?? String(result.status));
    const chunk = ContentChunk.safeParse(result.body);
    if (!chunk.success) throw new DownloadFailed("refused", "an unreadable chunk");
    parts.push(bytesFromBase64(chunk.data.base64));
    onChunk?.(n + 1);
  }
  const blob = new Blob(parts as BlobPart[], { type: file.contentType });
  const digest = hex(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  if (digest !== file.sha256) throw new DownloadFailed("hash", "the downloaded bytes do not match");
  try {
    await putStored({
      fileId: file.id,
      versionId,
      sha256: file.sha256,
      contentType: file.contentType,
      byteSize: file.byteSize,
      blob,
      storedAt: Date.now(),
    });
  } catch (err) {
    if (isQuotaError(err)) throw new DownloadFailed("full", "this device has no room left");
    throw err;
  }
}

/** Room left, when the browser will say; null when it will not, which is not the same as none. */
export async function roomLeft(): Promise<number | null> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.quota === undefined || estimate.usage === undefined) return null;
    return estimate.quota - estimate.usage;
  } catch {
    return null;
  }
}

/**
 * Ask the browser not to evict this origin's storage under pressure. A refusal is not an error:
 * the material is re-downloadable, and the library says what is and is not on the device.
 */
export async function askToKeep(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}

export interface LibrarySyncResult {
  readonly library: ContentLibrary;
  /** Files deleted because their version left the library: withdrawn, superseded or expired. */
  readonly removed: number;
}

/**
 * Refresh the library from the server and enforce it on the device: any stored file whose
 * version is no longer in the answer is DELETED. That is how a withdrawal reaches a tablet — at
 * its next sync, not at the next time somebody opens the brochure.
 */
export async function refreshLibrary(transport: ApiTransport): Promise<LibrarySyncResult | { readonly failed: string; readonly offline: boolean }> {
  const result = await transport.request("GET", "/v1/content/library");
  if (result.kind !== "ok") {
    return { failed: result.kind === "network" ? (result.detail ?? "offline") : (result.detail ?? String(result.status)), offline: result.kind === "network" };
  }
  const parsed = ContentLibrary.safeParse(result.body);
  if (!parsed.success) return { failed: "an unreadable library", offline: false };
  await writeLibraryCache(parsed.data);
  const keep = new Set(parsed.data.data.flatMap((e) => filesToHold(e).map((f) => f.id)));
  const stored = await storedFiles();
  const stale = [...stored.keys()].filter((id) => !keep.has(id));
  await deleteStored(stale);
  return { library: parsed.data, removed: stale.length };
}

/** For a reviewer's preview: a file's bytes straight from the server, never kept. */
export async function fetchBlob(transport: ApiTransport, file: ContentFile): Promise<Blob> {
  const parts: Uint8Array[] = [];
  for (let n = 0; n < file.chunkCount; n += 1) {
    const result = await transport.request("GET", `/v1/content/files/${encodeURIComponent(file.id)}/chunks/${String(n)}`);
    if (result.kind !== "ok") throw new DownloadFailed(result.kind === "network" ? "offline" : "refused", result.detail ?? "");
    const chunk = ContentChunk.safeParse(result.body);
    if (!chunk.success) throw new DownloadFailed("refused", "an unreadable chunk");
    parts.push(bytesFromBase64(chunk.data.base64));
  }
  return new Blob(parts as BlobPart[], { type: file.contentType });
}

export type { LibraryEntry };
