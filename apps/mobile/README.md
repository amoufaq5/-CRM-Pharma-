# apps/mobile — the field app on iOS and Android

The phone app is the field app (`apps/field`) inside a [Capacitor](https://capacitorjs.com) shell.
There is one app, not two: the web bundle a browser loads is the bundle the native app carries, and
everything a rep does offline (the IndexedDB outbox, the signature pad, the reference cache) works
the same in both. The decisions are in [docs/ADR-0006](../../docs/ADR-0006-the-phone-app.md).

| | |
|---|---|
| App id | `com.crossengin.crm` — **a placeholder** the owner may change before the first store submission (see *Changing the app id*) |
| App name | CrossEngin CRM |
| Content | the field app's production bundle, copied into `www/` per build |
| WebView origin | iOS `capacitor://localhost`, Android `https://localhost` |
| Sign-in redirect | `com.crossengin.crm:/oauth/callback` (RFC 8252 private-use scheme, PKCE) |
| Plugins | App, Browser (sign-in), Camera (receipts, signatures), PushNotifications, SplashScreen |
| Push | FCM HTTP v1 for both platforms (FCM relays to APNs); the server sends, the app only registers |
| Android | minSdk 26, compile/target SDK 37, AGP 9, Gradle 9 wrapper |
| iOS | iOS 16+, Swift Package Manager (no CocoaPods) |

Nothing here is published, and no store account exists. The projects are committed so a build is
reproducible; the generated pieces (`www/`, the web assets copied into the native projects, the
Firebase files) are not.

## Build, per environment

One build per environment: a packaged app has no server to hand it a config file, so the API and
the identity provider are baked in when it is built (`scripts/build-web.mjs`).

| Variable | |
|---|---|
| `CRM_API_BASE_URL` | **required**, absolute, https: `https://crm-api.example.com` (plain http only for `localhost` / `10.0.2.2`) |
| `CRM_OIDC_ISSUER` | the identity provider |
| `CRM_OIDC_CLIENT_ID` | default `crm-field` — a public client: PKCE, no secret |
| `CRM_OIDC_SCOPE` | default `openid profile email offline_access` |
| `CRM_OIDC_AUDIENCE` | optional (Auth0, Entra) |
| `CRM_REDIRECT_URI` | default `com.crossengin.crm:/oauth/callback` |

Nothing in that list is a secret, by design (an app on a phone is a public client).

The Capacitor CLI needs **Node 24 or later**; the rest of the repository builds on Node 22.

```bash
pnpm install
pnpm -C apps/mobile check                 # the app id agrees in all six places
CRM_API_BASE_URL=https://crm-api.example.com CRM_OIDC_ISSUER=https://idp.example.com \
  pnpm -C apps/mobile web                 # builds apps/field and copies it into www/
pnpm -C apps/mobile exec cap sync         # copies www/ and the plugins into both projects
```

### Android

Needs a JDK 21 and the Android SDK (`platforms;android-37.0`, `build-tools;37.0.0`,
`platform-tools`), with `ANDROID_HOME` set or `android/local.properties` saying `sdk.dir=…`.

```bash
cd apps/mobile/android
./gradlew assembleDebug                   # app/build/outputs/apk/debug/app-debug.apk
./gradlew bundleRelease                   # an .aab for the Play Store — needs a signing config (below)
```

This was built here: `assembleDebug` produced a 12 MB debug APK (`com.crossengin.crm`, target SDK
37, permissions INTERNET, CAMERA, POST_NOTIFICATIONS, the push receiver's), with the sign-in intent
filter and the launcher icons in place. The location permissions (ACCESS_COARSE_LOCATION,
ACCESS_FINE_LOCATION, and `NSLocationWhenInUseUsageDescription` on iOS) were added afterwards for a
visit's check-in and "Use my position" (docs/ADR-0020); that APK predates them.

For a release build, create an upload keystore **outside the repository**
(`keytool -genkeypair -v -keystore crm-upload.jks -keyalg RSA -keysize 4096 -validity 10000 -alias crm`)
and give Gradle its path and passwords through `~/.gradle/gradle.properties` or environment
variables, never a committed file. `*.jks` and `*.keystore` are ignored here.

### iOS

Needs a Mac with a current Xcode (the project targets iOS 16). It was not built here (no Xcode on Linux); the project is
generated and synced.

```bash
pnpm -C apps/mobile exec cap open ios     # opens ios/App/App.xcodeproj
```

In Xcode: set the Team under *Signing & Capabilities*, add the **Push Notifications** capability
and **Background Modes → Remote notifications**, then build. Add `ar.lproj/InfoPlist.strings` and
`en.lproj/InfoPlist.strings` (already in `ios/App/App/`) to the App target so the camera and location prompts are
shown in Arabic to an Arabic-speaking rep — drag them into the project navigator with *Copy items if
needed* off.

## Push notifications

The server sends through FCM HTTP v1; the app registers the token FCM gives it at
`PUT /v1/me/devices/:installationId` after sign-in and revokes it on sign-out. What a push carries is
a fixed title per notification kind (in the rep's language) and the notification id — never a name,
an account or a patient. Tapping it opens `#/push/<id>`, which reads the full notification from the
rep's inbox through the signed-in session.

1. Create (or reuse) a Firebase project and register two apps in it with the id `com.crossengin.crm`.
2. **Android:** download `google-services.json` into `apps/mobile/android/app/`. The Gradle build
   applies the Google services plugin only when the file is there; without it the app builds and
   says push is unavailable.
3. **iOS:** download `GoogleService-Info.plist` into `apps/mobile/ios/App/App/` and add it to the
   target. In Xcode, *File → Add Package Dependencies…* → `https://github.com/firebase/firebase-ios-sdk`,
   add **FirebaseMessaging** to the App target. Upload an APNs authentication key to the Firebase
   project (*Project settings → Cloud Messaging*). `AppDelegate.swift` hands the APNs token to
   Firebase and reports the FCM token to the app; without FirebaseMessaging linked it reports
   registration as failed rather than registering an APNs token the server cannot address.
4. **Server:** create a service account with the *Firebase Cloud Messaging API Admin* role, download
   its JSON key, and give it to the scheduler as `FCM_SERVICE_ACCOUNT_FILE` (a mounted secret) or
   `FCM_SERVICE_ACCOUNT_JSON`, with `FCM_PROJECT_ID` if it differs from the key's. Nothing about it
   enters the repository or the app.

## The API needs CORS for the app

The app's origin is not the API's. Set on the API:

```
CORS_ALLOW_NATIVE_APP=true          # allows capacitor://localhost and https://localhost
CORS_ALLOWED_ORIGINS=               # other web origins, comma-separated, if any
```

The identity provider's **token endpoint** is called from the same origins, so it must allow them
too (most IdPs: list `capacitor://localhost` and `https://localhost` as allowed web origins for the
`crm-field` client), and the redirect `com.crossengin.crm:/oauth/callback` must be registered for
that client.

## Icons and splash

Generated from the CrossEngin mark (`assets/mark.svg`, a copy of the brand master), by
`scripts/render-brand.mjs` and `@capacitor/assets`:

```bash
pnpm -C apps/mobile assets
```

The icon is the mark on white; the Android adaptive icon keeps it inside the 66% safe zone; the
splash is a small mark on white, and on the brand ink (`#0F1B2D`) with the mark redrawn in white in
dark mode.

## Changing the app id

It is written in six places, and the sign-in redirect only works when they agree:
`capacitor.config.ts`, `android/app/build.gradle` (`namespace`, `applicationId`), the Android
`custom_url_scheme` string, the iOS bundle identifier, the iOS URL type in `Info.plist`, and
`APP_ID` in `scripts/native-config.mjs`. Move the Android `MainActivity` package to match.
`pnpm -C apps/mobile check` fails, naming each place, until they agree. Then register the new
redirect with the identity provider and the new app ids with Firebase.

## Tests

```bash
pnpm vitest run apps/mobile               # the build config's refusals, the six-place check, the mark
```
