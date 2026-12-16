import { webcrypto } from "node:crypto";

import { MAX_ATTACHMENT_BYTES } from "@crm/client";
import { describe, expect, it } from "vitest";

import { photoCapture, PhotoRefused, sniffPhotoType, takePhoto } from "./camera.js";

const subtle = webcrypto.subtle;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

describe("sniffPhotoType", () => {
  it("reads the type from the bytes", () => {
    expect(sniffPhotoType(JPEG)).toBe("image/jpeg");
    expect(sniffPhotoType(PNG)).toBe("image/png");
    expect(sniffPhotoType(WEBP)).toBe("image/webp");
    expect(sniffPhotoType(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBeNull();
  });
});

describe("photoCapture", () => {
  it("returns bytes, digest and base64 from one array", async () => {
    const photo = await photoCapture(JPEG, subtle);
    expect(photo.contentType).toBe("image/jpeg");
    expect(photo.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(photo.base64, "base64")).toEqual(Buffer.from(JPEG));
  });

  it("refuses an empty photo, one above the server's cap, and a file that is not an image", async () => {
    await expect(photoCapture(new Uint8Array(), subtle)).rejects.toMatchObject({ reason: "empty" });
    const big = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
    big.set(JPEG);
    await expect(photoCapture(big, subtle)).rejects.toMatchObject({ reason: "too_large" });
    await expect(photoCapture(new Uint8Array([1, 2, 3, 4]), subtle)).rejects.toBeInstanceOf(PhotoRefused);
  });
});

describe("takePhoto", () => {
  it("uses the native camera in the app and the file input in a browser", async () => {
    const calls: string[] = [];
    const deps = {
      nativeCapture: async () => (calls.push("native"), JPEG),
      webCapture: async () => (calls.push("web"), PNG),
      subtle,
    };
    expect((await takePhoto({ ...deps, native: true }))?.contentType).toBe("image/jpeg");
    expect((await takePhoto({ ...deps, native: false }))?.contentType).toBe("image/png");
    expect(calls).toEqual(["native", "web"]);
  });

  it("treats backing out as no photo, not an error", async () => {
    expect(await takePhoto({ native: true, nativeCapture: async () => null, webCapture: async () => null, subtle })).toBeNull();
  });
});
