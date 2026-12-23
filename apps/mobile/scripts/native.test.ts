import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain ES modules, no declarations
import { nativeProblems, readNativeFiles } from "./check-native.mjs";
// @ts-expect-error -- plain ES modules, no declarations
import { APP_ID, DEFAULT_REDIRECT_URI, nativeConfig } from "./native-config.mjs";
// @ts-expect-error -- plain ES modules, no declarations
import { darkMark, INK, PAPER } from "./render-brand.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = { CRM_API_BASE_URL: "https://crm-api.example.com", CRM_OIDC_ISSUER: "https://idp.example.com" };

describe("nativeConfig", () => {
  it("builds the app's config.json, with the private-use redirect", () => {
    const c = nativeConfig(base);
    expect(c.apiBaseUrl).toBe("https://crm-api.example.com");
    expect(c.oidc.nativeRedirectUri).toBe(DEFAULT_REDIRECT_URI);
    expect(c.oidc.clientId).toBe("crm-field");
    expect(DEFAULT_REDIRECT_URI).toBe(`${APP_ID}:/oauth/callback`);
  });

  it("strips a trailing slash from the API", () => {
    expect(nativeConfig({ ...base, CRM_API_BASE_URL: "https://crm-api.example.com/" }).apiBaseUrl).toBe("https://crm-api.example.com");
  });

  it("refuses a build with no API, a non-URL, or plain http to anything but loopback", () => {
    expect(() => nativeConfig({})).toThrow(/required/);
    expect(() => nativeConfig({ CRM_API_BASE_URL: "not a url" })).toThrow(/not a URL/);
    expect(() => nativeConfig({ CRM_API_BASE_URL: "http://crm-api.example.com" })).toThrow(/https/);
    expect(nativeConfig({ CRM_API_BASE_URL: "http://10.0.2.2:8080" }).apiBaseUrl).toBe("http://10.0.2.2:8080");
    expect(nativeConfig({ CRM_API_BASE_URL: "http://localhost:8080" }).apiBaseUrl).toBe("http://localhost:8080");
  });

  it("refuses a redirect that is a web URL or a scheme any app could claim", () => {
    expect(() => nativeConfig({ ...base, CRM_REDIRECT_URI: "https://crm.example.com/cb" })).toThrow(/private-use/);
    expect(() => nativeConfig({ ...base, CRM_REDIRECT_URI: "crm:/oauth/callback" })).toThrow(/private-use/);
    expect(() => nativeConfig({ ...base, CRM_REDIRECT_URI: "com.crossengin.crm://oauth/callback" })).toThrow(/private-use/);
  });

  it("puts nothing secret in the file: no field can carry a client secret", () => {
    expect(JSON.stringify(nativeConfig({ ...base, CRM_OIDC_CLIENT_SECRET: "s3cret" }))).not.toContain("s3cret");
  });
});

describe("the native projects", () => {
  it("agree on the app id, the redirect scheme and the permissions", async () => {
    expect(nativeProblems(await readNativeFiles(root))).toEqual([]);
  });

  it("names a disagreement", async () => {
    const files = await readNativeFiles(root);
    const broken = {
      ...files,
      "android/app/build.gradle": files["android/app/build.gradle"].replace(`applicationId "${APP_ID}"`, 'applicationId "com.example.other"'),
      "ios/App/App/Info.plist": files["ios/App/App/Info.plist"].replace("<key>NSCameraUsageDescription</key>", ""),
    };
    const problems = nativeProblems(broken);
    expect(problems.some((p: string) => p.includes("android applicationId"))).toBe(true);
    expect(problems.some((p: string) => p.includes("NSCameraUsageDescription"))).toBe(true);
  });

  it("names a missing location permission on either platform (docs/ADR-0020)", async () => {
    const files = await readNativeFiles(root);
    const broken = {
      ...files,
      "android/app/src/main/AndroidManifest.xml": files["android/app/src/main/AndroidManifest.xml"].replace(
        '<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />',
        "",
      ),
      "ios/App/App/Info.plist": files["ios/App/App/Info.plist"].replace("<key>NSLocationWhenInUseUsageDescription</key>", ""),
    };
    const problems = nativeProblems(broken);
    expect(problems.some((p: string) => p.includes("ACCESS_FINE_LOCATION"))).toBe(true);
    expect(problems.some((p: string) => p.includes("NSLocationWhenInUseUsageDescription"))).toBe(true);
  });

  it("asks for the position in Arabic as well as English", async () => {
    const { readFile } = await import("node:fs/promises");
    for (const lang of ["en", "ar"]) {
      const strings = await readFile(`${root}/ios/App/App/${lang}.lproj/InfoPlist.strings`, "utf8");
      expect(strings).toContain('"NSLocationWhenInUseUsageDescription"');
    }
  });
});

describe("the brand mark", () => {
  it("is redrawn for dark backgrounds by swapping ink for paper and keeping the accent", () => {
    const svg = `<circle stroke="${INK}"/><circle fill="#0E8A84"/>`;
    expect(darkMark(svg)).toBe(`<circle stroke="${PAPER}"/><circle fill="#0E8A84"/>`);
    expect(() => darkMark('<circle fill="#000"/>')).toThrow(/ink/);
  });
});
