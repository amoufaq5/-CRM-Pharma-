/**
 * The web content of the native app: the field app's production bundle, plus a config.json
 * that says where the API and the identity provider are for THIS build.
 *
 * PER BUILD, not per device. A packaged app has no server to hand it a config file, so the
 * answers are baked in when the app is built — one build per environment (staging, production),
 * each from its own environment variables:
 *
 *   CRM_API_BASE_URL        required — the API, absolute: https://crm-api.example.com
 *   CRM_OIDC_ISSUER         the identity provider (empty: the app says sign-in is not configured)
 *   CRM_OIDC_CLIENT_ID      default "crm-field" — a PUBLIC client (PKCE, no secret)
 *   CRM_OIDC_SCOPE          default "openid profile email offline_access"
 *   CRM_OIDC_AUDIENCE       optional, for IdPs that need it (Auth0, Entra)
 *   CRM_REDIRECT_URI        default "com.crossengin.crm:/oauth/callback" — must match the
 *                           app id's scheme, the Android intent filter and the iOS URL type
 *
 * Nothing here is a secret, and that is the design: an app on a phone is a public client
 * (RFC 8252), so everything in this file is readable by whoever holds the phone. The push
 * credential lives on the SERVER; the Firebase config files the native projects need
 * (google-services.json, GoogleService-Info.plist) identify the app and are not secrets either,
 * but are kept out of the repository because they belong to the owner's Firebase project.
 */
import { spawnSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { nativeConfig } from "./native-config.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const mobile = resolve(here, "..");
const field = resolve(mobile, "../field");
const www = resolve(mobile, "www");

const config = nativeConfig(process.env);

const built = spawnSync("node", ["build.mjs"], {
  cwd: field,
  stdio: "inherit",
  env: { ...process.env, NODE_ENV: "production", API_BASE_URL: config.apiBaseUrl },
});
if (built.status !== 0) process.exit(built.status ?? 1);

await rm(www, { recursive: true, force: true });
await mkdir(www, { recursive: true });
await cp(resolve(field, "dist"), www, { recursive: true });
await writeFile(resolve(www, "config.json"), `${JSON.stringify(config, null, 2)}\n`);

// The service worker is not part of the native app: the bundle is already on the device, and a
// worker caching it would serve the OLD shell after an app update installed a new one. main.ts
// does not register it in a native shell; removing the file makes that impossible to undo by
// accident.
await rm(resolve(www, "sw.js"), { force: true });

const index = await readFile(resolve(www, "index.html"), "utf8");
console.log(
  `built apps/mobile/www for ${config.apiBaseUrl} (${index.length} bytes of index.html; redirect ${config.oidc.nativeRedirectUri})`,
);
