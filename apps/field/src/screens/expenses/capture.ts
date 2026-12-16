import { downscaleFactor, fitsAttachmentCap } from "./model.js";

/**
 * A receipt photo, made small enough to send.
 *
 * A phone camera produces 3-12 MB; the server takes 512 KiB (`MAX_ATTACHMENT_BYTES`). So every
 * photo is redrawn onto a canvas with its long side at most 1600 px and re-encoded as JPEG, with
 * the quality stepped down until it fits. Re-encoding is also what strips the camera's EXIF block,
 * which on most phones carries the GPS position the photo was taken at — a rep's location is not
 * part of an expense claim.
 *
 * Browser-only (canvas, `createImageBitmap`); the arithmetic it relies on is in `model.ts` and is
 * tested there.
 */
export type CaptureResult =
  | { readonly ok: true; readonly contentType: "image/jpeg"; readonly base64: string }
  | { readonly ok: false; readonly reason: "unreadable" | "too_big" };

const MAX_SIDE = 1600;
const QUALITIES = [0.82, 0.7, 0.58, 0.46, 0.35] as const;

export async function receiptFromFile(file: File): Promise<CaptureResult> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  // Two passes of sizes: the full 1600, then smaller, because some receipts (a long till roll)
  // do not compress below the cap at a readable quality and a smaller image at a higher quality
  // reads better than a large one full of artefacts.
  for (const side of [MAX_SIDE, 1200, 900]) {
    const scale = downscaleFactor(bitmap.width, bitmap.height, side);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (ctx === null) return { ok: false, reason: "unreadable" };
    // White behind a transparent PNG, which JPEG would otherwise render black.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of QUALITIES) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      if (fitsAttachmentCap(base64)) {
        bitmap.close();
        return { ok: true, contentType: "image/jpeg", base64 };
      }
    }
  }
  bitmap.close();
  return { ok: false, reason: "too_big" };
}
