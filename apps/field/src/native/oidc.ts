import type { AuthStorage, CallbackParams } from "../auth.js";
import { readCallback } from "../auth.js";

/**
 * Signing in from the native app (ADR-0006): the same authorization code + PKCE as the web, with
 * two differences.
 *
 * 1. THE REDIRECT IS A PRIVATE-USE URI SCHEME (RFC 8252 §7.1), `com.crossengin.crm:/oauth/callback`
 *    by default — the reverse of the app id, so no other app can plausibly claim it. The web
 *    app's redirect is its own page; the native app's page is `capacitor://localhost` or
 *    `https://localhost`, which no identity provider can send a browser back to. The login runs
 *    in the system browser (Custom Tabs / SFSafariViewController), never in the WebView, so the
 *    identity provider's cookies and password manager are the device's and not this app's.
 * 2. THE VERIFIER IS KEPT IN localStorage, not sessionStorage. The WebView can be killed while
 *    the system browser is in front, and a cold start must still find the verifier to complete
 *    the exchange. It is removed by `completeLogin` once used, and it is useless without the
 *    code, which only arrives at this app's scheme.
 */

export function localStorageAuth(storage: Storage | null = safeLocalStorage()): AuthStorage {
  return {
    get: (k) => {
      try {
        return storage?.getItem(k) ?? null;
      } catch {
        return null;
      }
    },
    set: (k, v) => {
      try {
        storage?.setItem(k, v);
      } catch {
        /* storage blocked: the login will fail at the callback and say so */
      }
    },
    remove: (k) => {
      try {
        storage?.removeItem(k);
      } catch {
        /* nothing to undo */
      }
    },
  };
}

function safeLocalStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * The callback, if `url` is one — that is, if it is exactly the configured redirect URI plus a
 * query. Any other URL opening the app (a future deep link, a hostile one) is not a login and
 * returns null, so it cannot be fed to the token exchange.
 */
export function callbackFromUrl(url: string, redirectUri: string): CallbackParams | null {
  const q = url.indexOf("?");
  const base = q === -1 ? url : url.slice(0, q);
  if (base !== redirectUri) return null;
  const params = readCallback(q === -1 ? "" : url.slice(q + 1).split("#")[0] ?? "");
  return params.code !== undefined || params.error !== undefined ? params : null;
}

/** Private-use scheme: `scheme:/path`, the scheme containing a dot (a reverse domain name). */
export function isPrivateUseRedirect(uri: string): boolean {
  return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:\/[^/]/.test(uri);
}
