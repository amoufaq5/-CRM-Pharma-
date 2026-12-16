/**
 * The config.json a native build ships with, from the environment. Separate from the build so
 * the refusals below are tested without building anything (`native-config.test.ts`).
 */

export const APP_ID = "com.crossengin.crm";
export const DEFAULT_REDIRECT_URI = `${APP_ID}:/oauth/callback`;

/**
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {{ apiBaseUrl: string, oidc: { issuer: string, clientId: string, scope: string, audience?: string, nativeRedirectUri: string } }}
 */
export function nativeConfig(env) {
  const api = (env["CRM_API_BASE_URL"] ?? "").trim().replace(/\/+$/, "");
  if (api === "") {
    // Same origin means nothing inside a WebView whose origin is capacitor://localhost: every
    // request would go to the app's own bundle and come back as index.html.
    throw new Error("CRM_API_BASE_URL is required for a native build — the app has no same-origin API");
  }
  let url;
  try {
    url = new URL(api);
  } catch {
    throw new Error(`CRM_API_BASE_URL is not a URL: ${api}`);
  }
  const loopback = /^(localhost|127\.0\.0\.1|10\.0\.2\.2|\[::1\])$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    // A bearer token over plain http is a token anybody on the hotel Wi-Fi can replay.
    // Loopback and the Android emulator's host alias are allowed for development.
    throw new Error(`CRM_API_BASE_URL must be https (got ${url.protocol}) — plain http only for localhost or 10.0.2.2`);
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    // Allowed, but said: an API behind a path prefix is real, and a typo'd one is the usual cause.
    console.warn(`note: CRM_API_BASE_URL has a path (${url.pathname}); every request will be ${api}/v1/...`);
  }

  const redirect = (env["CRM_REDIRECT_URI"] ?? DEFAULT_REDIRECT_URI).trim();
  const scheme = redirect.split(":")[0] ?? "";
  if (!/^[a-z][a-z0-9.+-]*:\/[^/]/.test(redirect) || !scheme.includes(".")) {
    // RFC 8252 §7.1: a private-use scheme must be a reverse domain name the app controls, and
    // the redirect is `scheme:/path` (one slash). Anything else is either a web URL — which
    // would hand the code to a browser rather than the app — or a scheme another app can claim.
    throw new Error(`CRM_REDIRECT_URI must be a reverse-domain private-use scheme like ${DEFAULT_REDIRECT_URI}, not ${redirect}`);
  }

  const audience = (env["CRM_OIDC_AUDIENCE"] ?? "").trim();
  return {
    apiBaseUrl: api,
    oidc: {
      issuer: (env["CRM_OIDC_ISSUER"] ?? "").trim(),
      clientId: (env["CRM_OIDC_CLIENT_ID"] ?? "crm-field").trim(),
      scope: (env["CRM_OIDC_SCOPE"] ?? "openid profile email offline_access").trim(),
      ...(audience !== "" ? { audience } : {}),
      nativeRedirectUri: redirect,
    },
  };
}
