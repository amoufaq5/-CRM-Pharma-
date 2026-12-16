import { MAX_ATTACHMENT_BYTES } from "@crm/client";

import type { Digester } from "../auth.js";
import { sha256Hex, toBase64 } from "../signature.js";

/**
 * A photo of a receipt or a paper signature, from the camera (ADR-0006).
 *
 * Shaped like `SignatureCapture` on purpose: bytes, their digest and their base64 come back
 * together from one `Uint8Array`, so a caller cannot pair a digest with the wrong image. In the
 * native app the camera is the native one (`@capacitor/camera`); in a browser it is a file input
 * with `capture="environment"`, which opens the camera on a phone and a file picker elsewhere.
 *
 * Bytes are refused above the server's attachment cap here, at the camera, rather than as a 413
 * behind the queue. Native photos are asked for at 1600 px and quality 70, which keeps a receipt
 * legible and well under the cap.
 */
export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type PhotoType = (typeof PHOTO_TYPES)[number];

export interface PhotoCapture {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly base64: string;
  readonly contentType: PhotoType;
}

export class PhotoRefused extends Error {
  constructor(
    readonly reason: "empty" | "too_large" | "unsupported_type",
    message: string,
  ) {
    super(message);
    this.name = "PhotoRefused";
  }
}

/** The type the bytes ARE, from their first bytes — not what a file name or a header claims. */
export function sniffPhotoType(bytes: Uint8Array): PhotoType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export async function photoCapture(bytes: Uint8Array, subtle: Digester = crypto.subtle): Promise<PhotoCapture> {
  if (bytes.length === 0) throw new PhotoRefused("empty", "the photo is empty");
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new PhotoRefused(
      "too_large",
      `this photo is ${Math.round(bytes.length / 1024)} KB, and the server accepts at most ${Math.round(MAX_ATTACHMENT_BYTES / 1024)} KB`,
    );
  }
  const contentType = sniffPhotoType(bytes);
  if (contentType === null) throw new PhotoRefused("unsupported_type", "that file is not a JPEG, PNG or WebP image");
  return { bytes, sha256: await sha256Hex(bytes, subtle), base64: toBase64(bytes), contentType };
}

/**
 * Take a photo. Resolves null when the person backs out — cancelling is not an error.
 *
 * The native and web halves are passed in, so this function is the decision and both halves are
 * testable without a camera.
 */
export async function takePhoto(deps: {
  readonly native: boolean;
  readonly nativeCapture: () => Promise<Uint8Array | null>;
  readonly webCapture: () => Promise<Uint8Array | null>;
  readonly subtle?: Digester;
}): Promise<PhotoCapture | null> {
  const bytes = deps.native ? await deps.nativeCapture() : await deps.webCapture();
  if (bytes === null) return null;
  return photoCapture(bytes, deps.subtle ?? crypto.subtle);
}

/** The native capture: `takePhoto`, then the WebView fetches the file it points at. */
export async function nativeCameraBytes(): Promise<Uint8Array | null> {
  const { Camera } = await import("./bridge.js");
  let result;
  try {
    result = await Camera.takePhoto({ quality: 70, targetWidth: 1600, correctOrientation: true, encodingType: 0, saveToGallery: false });
  } catch (err) {
    // The plugin rejects a cancel with a message rather than a code; treat any rejection that
    // says so as the person backing out, and anything else as the failure it is.
    if (/cancel/i.test((err as Error).message ?? "")) return null;
    throw err;
  }
  if (result.webPath === undefined) return null;
  const response = await fetch(result.webPath);
  return new Uint8Array(await response.arrayBuffer());
}

/** The web capture: a one-off file input. */
export function webCameraBytes(doc: Document = document): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const input = doc.createElement("input");
    input.type = "file";
    input.accept = "image/jpeg,image/png,image/webp";
    input.setAttribute("capture", "environment");
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file === undefined) {
        resolve(null);
        return;
      }
      file.arrayBuffer().then((b) => resolve(new Uint8Array(b)), reject);
    });
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}
