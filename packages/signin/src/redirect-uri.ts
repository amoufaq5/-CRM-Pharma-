/**
 * Which redirect URIs a tenant may register for its apps, and which issuers it may name.
 *
 * RFC 8252 (OAuth 2.0 for Native Apps) gives three kinds of redirect for a public client, and
 * these are exactly the three accepted:
 *
 *   * `https://…` — the web app, or a claimed HTTPS link (Android App Links, iOS universal links);
 *   * `http://127.0.0.1:<port>/…` or `http://localhost…` — a loopback redirect, for development
 *     and for desktop builds (§7.3); never another `http` host, which would hand the code to
 *     anybody on the network path;
 *   * `com.example.app:/callback` — a private-use URI scheme in REVERSE-DNS form (§7.1), which is
 *     how the phone app receives the code from the system browser. A bare `myapp:` is refused:
 *     §8.4 asks for a reverse domain name precisely so two apps cannot both claim one scheme.
 *
 * Compared WHOLE, byte for byte, at sign-in. A prefix or pattern match is how an open redirector
 * is built, and the allow-list is the only thing standing between an SSO sign-in and a code
 * delivered to an attacker.
 */

export type RedirectProblem =
  | "not_a_uri"
  | "has_fragment"
  | "insecure_http"
  | "scheme_not_reverse_dns"
  | "has_credentials";

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

export function redirectUriProblem(uri: string): RedirectProblem | null {
  if (uri.length > 500 || /\s/.test(uri)) return "not_a_uri";
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "not_a_uri";
  }
  if (url.hash !== "" || uri.includes("#")) return "has_fragment";
  if (url.username !== "" || url.password !== "") return "has_credentials";
  const scheme = url.protocol.slice(0, -1);
  if (scheme === "https") return url.hostname === "" ? "not_a_uri" : null;
  if (scheme === "http") return LOOPBACK.has(url.hostname) ? null : "insecure_http";
  // A private-use scheme: at least two dot-separated labels, each a DNS label.
  return /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(scheme) ? null : "scheme_not_reverse_dns";
}

/** An issuer must be https, except a loopback one so a test can run an identity provider. */
export function issuerProblem(issuer: string): "not_a_uri" | "insecure_http" | null {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return "not_a_uri";
  }
  if (url.hash !== "" || url.search !== "" || url.username !== "") return "not_a_uri";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return null;
  return url.protocol === "http:" ? "insecure_http" : "not_a_uri";
}

/** The redirect a code goes to, with RFC 6749 §4.1.2 parameters and RFC 9207's `iss`. */
export function redirectWith(uri: string, params: Readonly<Record<string, string>>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}
