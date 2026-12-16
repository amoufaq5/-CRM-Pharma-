# ADR-0006: The phone app — packaging, push, CORS and the offline policy

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-16) |
| **Date** | 2026-12-16 |
| **Related** | ADR-0001 (the field client, offline-first), ADR-0002 (credentials); migrations 0061 (config attribution) and 0062 (four-eyes) |
| **Migrations** | `db/migrations/0090_a_phone_is_a_destination.sql`, `db/migrations/0091_how_stale_a_phone_may_be.sql` |
| **Code** | `apps/mobile` (the shell), `apps/field/src/native`, `apps/field/src/offline`, `apps/field/src/screens/device`, `packages/device`, `packages/api/src/cors.ts`, `packages/api/src/handlers/mobile-routes.ts` |

## Context

The CRM will be used mainly as a phone app, and also in a browser. `apps/field` is already an
offline-first web app (IndexedDB outbox, PKCE sign-in, a canvas signature pad, a hash router) that
was written to be packaged: relative asset paths, a hash router so nothing has to rewrite paths, the
API's address read from `config.json` with a build-time default. What it lacked was the package,
a way to reach the phone when it is in a pocket, an API a second origin may call, and a rule for how
long a phone may work from data it has not refreshed.

## Decisions

### 1. One app, packaged with Capacitor (`apps/mobile`)

The native app is the field app's production bundle in a Capacitor 9 shell, not a second client.
Everything offline — the outbox, the signature pad, the reference cache — is the same code in both,
and IndexedDB works in both WebViews (Android System WebView, WKWebView). A separate native client
would double the surface that has to be right about a rep's queue.

- **App id `com.crossengin.crm`, a placeholder** the owner may change before the first store
  submission. It is written in six places; `apps/mobile/scripts/check-native.mjs` fails until they
  agree, because a disagreement produces an app that opens the browser to sign in and never returns.
- **Origins:** iOS `capacitor://localhost` (Capacitor's default), Android `https://localhost`
  (`androidScheme: "https"`). https rather than http on Android so the WebView is a secure context:
  `crypto.subtle` (the PKCE challenge, the signature hash) is undefined on an http origin.
- **Per-build configuration:** `scripts/build-web.mjs` builds the field app and writes `www/config.json`
  from `CRM_API_BASE_URL` (required, https except loopback), `CRM_OIDC_*` and `CRM_REDIRECT_URI`.
  One build per environment, since a packaged app has no server to hand it a config file. Nothing in
  it is a secret: an app on a phone is a public client (RFC 8252).
- **No service worker in the app.** The bundle is already on the device; a worker would serve the
  previous shell after an app update installed a new one. `main.ts` does not register it natively
  and the build removes `sw.js`.
- **Icons and splash** are generated from the CrossEngin mark (`brand/master/mark.svg`, copied, read
  only) by `scripts/render-brand.mjs` + `@capacitor/assets`; the dark splash redraws the mark the way
  the brand's own script does (ink swapped for white, accent kept).
- **Built here:** the Android project builds (`assembleDebug`, SDK 37, 12 MB APK with the intent
  filter, permissions and icons verified with `aapt2`). The iOS project is generated and synced but
  not built — there is no Xcode on Linux; `apps/mobile/README.md` has the exact steps. Nothing is
  signed for release and no store account exists.

### 2. Sign-in: system browser, private-use scheme, PKCE

The login runs in the **system browser** (Custom Tabs / SFSafariViewController via the Browser
plugin), never in the WebView, so the identity provider's session and the device's password manager
are the device's. The redirect is a **private-use URI scheme**, the reverse of the app id:
`com.crossengin.crm:/oauth/callback` (RFC 8252 §7.1, one slash). It is set as `oidc.nativeRedirectUri`
in the native build's config and used only when the app is running natively.

- The PKCE verifier is kept in `localStorage` in the app (sessionStorage on the web), because the
  WebView may be killed while the browser is in front and a cold start must still complete the
  exchange. It is removed once used and is useless without a code that only arrives at the scheme.
- `callbackFromUrl` accepts a URL only if its base is **exactly** the configured redirect, so a
  stray or hostile deep link cannot be fed to the token exchange. Both a warm `appUrlOpen` and a cold
  `getLaunchUrl` are handled.
- The identity provider must register the redirect and allow the two WebView origins on its token
  endpoint (the code exchange is a cross-origin request from the WebView).

### 3. CORS on the API: deny by default, exact origins, no credentials

`packages/api/src/cors.ts`. The web app needs none (Caddy serves app and API from one origin), so
the policy exists for the phone and is closed unless configured:

- `CORS_ALLOW_NATIVE_APP=true` allows exactly `capacitor://localhost` and `https://localhost`;
  `CORS_ALLOWED_ORIGINS` adds web origins, each an exact `scheme://host[:port]`. `*`, `null`, a path,
  a trailing slash and plain http to anything but localhost are refused at boot.
- An allowed origin gets `Access-Control-Allow-Origin: <that origin>` and `Vary: Origin`, a preflight
  204 naming the methods and the five request headers the client sends (`authorization`,
  `content-type`, `accept`, `x-tenant-id`, `x-correlation-id`), and two exposed headers
  (`x-correlation-id`, `retry-after`).
- **`Access-Control-Allow-Credentials` is never sent.** The API authenticates by bearer token only;
  allowing credentials would let a browser attach cookies a future change might add, which is a
  CSRF surface nothing here needs.
- A preflight from a disallowed origin is a 403 problem (`cors-refused`), so a misconfigured build
  fails loudly; an actual request from one is served without CORS headers, so the browser withholds
  the response — the server does not try to be the enforcement point the browser already is.

### 4. Push: per-device registration, FCM HTTP v1, no personal data

- **Registration** (`crm.push_device`, 0090): one row per (rep, installation), registered with
  `PUT /v1/me/devices/:installationId` after sign-in. The installation id is minted on the device
  and stored; it is not derived from anything personal. The same token from another rep or a rotated
  token for this installation supersedes the old row (`reassigned`, `token_rotated`); signing out
  revokes it (`DELETE`, `signed_out`); FCM saying the app is gone revokes it (`unregistered`). Only the
  token's last six characters are ever shown.
- **Fan-out** (`crm.push_fan_out`, a trigger on `crm.notification`): a notification already created
  for the in-app inbox — and so already eligible for email — also queues one `crm.push_delivery` per
  live device of its recipient. A trigger rather than a call in each raiser, because there are many
  raisers and a missed call is a silent omission.
- **Sending** (`packages/device`): `PushSender` implements `@crm/notify`'s `ChannelSender`, like the
  webhook and SMTP senders. FCM HTTP v1 for Android and iOS (FCM relays to APNs), a service-account
  JWT exchanged for an OAuth token and cached until a minute before expiry. The credential is the
  scheduler's environment only (`FCM_SERVICE_ACCOUNT_FILE` or `_JSON`, `FCM_PROJECT_ID`), parsed at
  boot so a malformed key stops the process; error messages never quote the key. With no credential
  the queue is still swept (expired after 24 h, pruned after 7 days) and nothing is sent.
- **Content:** a fixed title per notification kind in the rep's language, a fixed body ("Open the
  CRM to read it."), and data `{notificationId, kind, route}`. The sender receives a payload whose
  subject, body and recipient name are empty, and reads only the kind, the id and the locale — so no
  HCP, patient, account or rep name can reach Google's or Apple's servers or a lock screen. A test
  asserts it on the wire. The app builds the route it opens from the id alone (`#/push/<uuid>`) and
  never from the payload, then reads the full notification from the rep's own inbox.
- **Lifecycle:** a push for a notification the rep has already read, or whose device was revoked,
  is skipped; transient FCM failures back off like webhooks; `UNREGISTERED`/`SENDER_ID_MISMATCH`/an
  invalid token revoke the device and skip its other queued pushes.

### 5. The offline policy (0091, per tenant, four-eyed block)

The recommended defaults, each configurable per tenant in `crm.offline_policy` through the existing
config attribution (0061) and four-eyes (0062) mechanisms:

| | Default | Change takes |
|---|---|---|
| Warn when product, price and stock data has not synced for | **24 h** | one person (`compliance`), attributed with a reason |
| Block dependent actions (sample hand-outs) after | **168 h (7 days)** | two people: `reference_block_hours` is a `four_eyes_rule`; `PUT` answers 202 with the proposal |

The warning must come before the block (a table CHECK and the route both say so). Reading the policy
provisions nothing; the first change inserts the default row and then updates it, so the four-eyes
check — which exempts creation — still applies to the first real change.

On the device:

- **"Last synced" is always visible** — a line above the sync status on every signed-in screen,
  quiet when fresh, a warning past the first figure, an error past the second — and links to the
  device screen (`#/device`), which shows the exact time, the tenant's figures and whether they are
  the defaults. The device keeps the last policy it was told, per tenant, so it holds offline.
- **Sample hand-outs offline only against confirmed holdings, never above them.** "Confirmed" is
  the server's last answer in the device's cache, not the screen's optimistically decremented figure.
  Available = confirmed − everything queued out of that lot (hand-outs, transfers, write-offs,
  returns not yet refused), capped by the screen's own figure (which remembers movements accepted
  since the last refresh). A lot not in the confirmed cache is refused. Thousandths as integers,
  matching `numeric(16,3)`. The gate also refuses once the data is past the block figure, or if the
  phone has never synced.
- **Automatic sync on reconnect:** on `online` (and when the app returns to the front), the device
  re-reads the reference data and the policy and drains the outbox, and sends a push registration
  that arrived while offline.

The gate is applied to hand-outs (`screens/samples/disburse.ts`) because that is the action whose
correctness depends on stale data today: the field app shows no prices yet. `freshness()` /
`referenceUsable()` (`apps/field/src/offline/policy.ts`) are the check any future price- or
product-dependent action uses.

### 6. Camera

Receipts and signatures can be photographed: `apps/field/src/native/camera.ts` uses the native camera
(`@capacitor/camera`, `takePhoto`, 1600 px, quality 70) in the app and a `capture="environment"` file
input in a browser, returns bytes + SHA-256 + base64 from one array (the signature module's shape),
sniffs the type from the bytes, and refuses above the API's 512 KiB attachment cap at the camera
rather than as a 413 behind the queue. The drawn signature pad is unchanged and works in both.

## Consequences

- The API must be configured (`CORS_ALLOW_NATIVE_APP=true`) before the app can reach it, and the
  identity provider must register the redirect and allow the origins. Both are deliberate: nothing
  is reachable cross-origin by default.
- A push is useless on its own — it says something arrived. That is the price of sending no names.
- The block can stop a rep from handing out samples in a long dead zone. That is the policy's
  purpose; the figure is the tenant's, and raising it takes two people.
- iOS push needs the FirebaseMessaging package added in Xcode (the AppDelegate is written for it and
  reports push as unavailable without it), and an APNs key uploaded to Firebase.

## Not done / follow-ups

- The iOS app has not been built (no Xcode here); the Android app has, but neither has been run on a
  device or emulator against a real identity provider and FCM.
- No release signing, store listing or store account.
- The field app has no receipt-capture screen yet (expenses are another area); the camera module is
  ready and exercised from the device screen's "Check the camera".
- Notification preferences per kind (mute pushes for some kinds) are not built; every inbox
  notification pushes to every live device of its recipient.
