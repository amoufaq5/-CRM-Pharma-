import type { CapacitorConfig } from "@capacitor/cli";

/**
 * The native shell around `apps/field` (docs/ADR-0006).
 *
 * THE APP ID IS A PLACEHOLDER the owner may change before the first store submission:
 * `com.crossengin.crm`. It is also the custom URL scheme the sign-in redirect comes back on
 * (`com.crossengin.crm:/oauth/callback`, RFC 8252's reverse-domain form), so changing it
 * means changing four things together — this file, `CRM_REDIRECT_URI` in the build, the
 * Android intent filter and the iOS URL type — and registering the new redirect with the
 * identity provider. `scripts/check-native.mjs` fails the build if they disagree.
 *
 * THE CONTENT IS THE FIELD APP'S PRODUCTION BUNDLE, copied into `www/` by
 * `scripts/build-web.mjs` with a `config.json` that points at the API by absolute URL — a
 * packaged app has no same-origin server to proxy `/v1`, so the API needs CORS for the two
 * WebView origins below (`CORS_ALLOW_NATIVE_APP=true` on the API).
 *
 *   iOS:     capacitor://localhost   (the default iOS scheme, kept)
 *   Android: https://localhost       (`androidScheme: "https"`, the default since Capacitor 6)
 *
 * Android's scheme is https rather than http so the WebView is a secure context: WebCrypto
 * (the PKCE challenge, the signature hash) and IndexedDB's persistence rules are those of an
 * https page, and an http origin would make `crypto.subtle` undefined.
 */
const config: CapacitorConfig = {
  appId: "com.crossengin.crm",
  appName: "CrossEngin CRM",
  webDir: "www",
  server: {
    androidScheme: "https",
    // No `url`: the app serves its own bundled files and never loads a remote page. A live
    // reload server for development is `CAP_SERVER_URL`, read by build-web.mjs, never shipped.
    ...(process.env["CAP_SERVER_URL"] !== undefined ? { url: process.env["CAP_SERVER_URL"], cleartext: true } : {}),
  },
  android: {
    // A release build must not be debuggable from Chrome; a debug build is, which is what
    // `assembleDebug` produces.
    webContentsDebuggingEnabled: process.env["CAP_DEBUG_WEBVIEW"] === "true",
  },
  ios: {
    contentInset: "never",
    limitsNavigationsToAppBoundDomains: false,
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 600,
      backgroundColor: "#FFFFFF",
      showSpinner: false,
    },
    PushNotifications: {
      // Shown by the OS while the app is in the foreground too, so a rep looking at another
      // screen still sees that something arrived; the content is a fixed title (no names).
      presentationOptions: ["badge", "sound", "alert"],
    },
  },
};

export default config;
