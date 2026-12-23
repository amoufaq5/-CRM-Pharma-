/**
 * The app id is written in six places, and the sign-in redirect only works if they agree.
 *
 * `com.crossengin.crm` (a placeholder the owner may change) is the Android applicationId and
 * namespace, the iOS bundle identifier, Capacitor's appId, and — as a URL scheme — the Android
 * intent filter and the iOS URL type that bring the identity provider's redirect back to the app.
 * Changing one and not the others produces an app that opens the system browser to sign in and
 * never comes back. This reads all of them from disk and fails if they disagree, and checks the
 * permissions the camera, push and the position (a visit's check-in, a pin — docs/ADR-0020) need
 * are declared.
 *
 *   node scripts/check-native.mjs      exits 1 and names every disagreement
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { APP_ID, DEFAULT_REDIRECT_URI } from "./native-config.mjs";

/**
 * @param {Readonly<Record<string, string>>} files  path (relative to apps/mobile) → contents
 * @returns {string[]} what disagrees; empty when everything does
 */
export function nativeProblems(files) {
  const problems = [];
  const get = (p) => files[p] ?? "";
  const expect = (what, found) => {
    if (found !== APP_ID) problems.push(`${what} is ${JSON.stringify(found)}, expected ${APP_ID}`);
  };

  expect("capacitor.config.ts appId", /appId:\s*"([^"]+)"/.exec(get("capacitor.config.ts"))?.[1] ?? null);
  const gradle = get("android/app/build.gradle");
  expect("android applicationId", /applicationId\s+"([^"]+)"/.exec(gradle)?.[1] ?? null);
  expect("android namespace", /namespace\s*=\s*"([^"]+)"/.exec(gradle)?.[1] ?? null);
  const strings = get("android/app/src/main/res/values/strings.xml");
  expect("android custom_url_scheme", /name="custom_url_scheme">([^<]+)</.exec(strings)?.[1] ?? null);
  const pbx = get("ios/App/App.xcodeproj/project.pbxproj");
  const bundleIds = [...pbx.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/g)].map((m) => m[1]);
  if (bundleIds.length === 0) problems.push("ios bundle identifier not found");
  for (const id of bundleIds) expect("ios PRODUCT_BUNDLE_IDENTIFIER", id);

  const scheme = DEFAULT_REDIRECT_URI.split(":")[0];
  if (scheme !== APP_ID) problems.push(`the default redirect's scheme ${scheme} is not the app id`);

  const manifest = get("android/app/src/main/AndroidManifest.xml");
  if (!/<data android:scheme="@string\/custom_url_scheme"\s*\/>/.test(manifest)) {
    problems.push("AndroidManifest.xml has no intent filter for the custom URL scheme (the sign-in redirect)");
  }
  if (!/android\.intent\.category\.BROWSABLE/.test(manifest)) problems.push("the intent filter is not BROWSABLE");
  for (const permission of ["CAMERA", "POST_NOTIFICATIONS", "INTERNET", "ACCESS_COARSE_LOCATION", "ACCESS_FINE_LOCATION"]) {
    if (!manifest.includes(`android.permission.${permission}`)) problems.push(`AndroidManifest.xml lacks ${permission}`);
  }

  const plist = get("ios/App/App/Info.plist");
  const schemes = /<key>CFBundleURLSchemes<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
  if (!schemes.includes(`<string>${APP_ID}</string>`)) problems.push(`Info.plist CFBundleURLSchemes does not list ${APP_ID}`);
  for (const key of ["NSCameraUsageDescription", "NSPhotoLibraryUsageDescription", "NSLocationWhenInUseUsageDescription"]) {
    if (!plist.includes(`<key>${key}</key>`)) problems.push(`Info.plist lacks ${key}`);
  }
  return problems;
}

export const CHECKED_FILES = [
  "capacitor.config.ts",
  "android/app/build.gradle",
  "android/app/src/main/res/values/strings.xml",
  "android/app/src/main/AndroidManifest.xml",
  "ios/App/App.xcodeproj/project.pbxproj",
  "ios/App/App/Info.plist",
];

export async function readNativeFiles(root) {
  const files = {};
  for (const p of CHECKED_FILES) files[p] = await readFile(resolve(root, p), "utf8").catch(() => "");
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const problems = nativeProblems(await readNativeFiles(root));
  if (problems.length > 0) {
    for (const p of problems) console.error(`✗ ${p}`);
    process.exit(1);
  }
  console.log(`native projects agree on ${APP_ID}`);
}
