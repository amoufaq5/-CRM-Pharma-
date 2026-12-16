import type { IncomingMessage, ServerResponse } from "node:http";

import { PROBLEM_BASE } from "./problems.js";

/**
 * Cross-origin requests, for the phone app and for any web origin an operator names
 * (docs/ADR-0006).
 *
 * Until the app was packaged nothing here needed CORS: Caddy serves the web app and proxies
 * `/v1`, so the browser only ever talked to one origin. A Capacitor app's WebView has its own
 * origin — `capacitor://localhost` on iOS, `https://localhost` on Android — and calls the API
 * across origins, so the browser engine asks first.
 *
 * DENY BY DEFAULT. An origin that is not on the list gets no `Access-Control-Allow-Origin` and
 * its preflight is refused with a 403; nothing ever answers `*`. The list is exact strings,
 * compared whole: no wildcards, no suffix matching, no regular expressions, because every one
 * of those has been how somebody's `evil-example.com` was let in.
 *
 * NO CREDENTIALS MODE, deliberately. This API authenticates with a bearer token in the
 * `Authorization` header and never with a cookie, so `Access-Control-Allow-Credentials` is
 * never sent and a browser will refuse to attach cookies to these requests. That is the
 * stronger position: with no ambient credential, a page on an allowed origin can only make
 * requests with a token it already holds — which is exactly what the app is. Allowing
 * credentials would buy nothing and would turn the allow list into a CSRF boundary.
 *
 * `https://localhost` IS ON THE NATIVE LIST, and that is worth stating because it looks wide.
 * Android's WebView serves the app from it, so there is no other choice; and because there are
 * no cookies, a different page on a developer's own https://localhost gains only the ability
 * to send requests carrying no token, which the API refuses with a 401 like any other.
 */

/** The origins the packaged app's WebView uses. Allowed only when the deployment says so. */
export const NATIVE_APP_ORIGINS = ["capacitor://localhost", "https://localhost"] as const;

/** Request headers the app sends. Anything else in a preflight is refused. */
export const CORS_ALLOWED_HEADERS = ["authorization", "content-type", "accept", "x-tenant-id", "x-correlation-id"] as const;

/** Response headers a client may read: the correlation id is how a rep's support call is traced. */
export const CORS_EXPOSED_HEADERS = ["x-correlation-id", "retry-after"] as const;

export const CORS_ALLOWED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** How long a browser may cache a preflight answer. Ten minutes: a revoked origin stops soon. */
export const CORS_MAX_AGE_SECONDS = 600;

export interface CorsPolicy {
  readonly origins: ReadonlySet<string>;
}

export class InvalidCorsOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCorsOriginError";
  }
}

/**
 * Validates one configured origin: `scheme://host[:port]`, nothing after it.
 *
 * Refused at startup rather than silently never matching, because the mistake is always the
 * same — a trailing slash or a path copied from the address bar — and the symptom (the app
 * cannot reach the API) is a long way from the cause.
 */
export function normaliseOrigin(raw: string): string {
  const value = raw.trim();
  if (value === "" ) throw new InvalidCorsOriginError("an empty origin");
  if (value === "*" || value.includes("*")) {
    throw new InvalidCorsOriginError(`${JSON.stringify(value)}: wildcards are not allowed — name each origin`);
  }
  if (value === "null") {
    throw new InvalidCorsOriginError('"null" is the origin of a sandboxed frame or a file, and cannot be allowed safely');
  }
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\s]+)$/i.exec(value);
  if (match === null) {
    throw new InvalidCorsOriginError(
      `${JSON.stringify(value)} is not an origin — expected scheme://host[:port] with no path, query or trailing slash`,
    );
  }
  const scheme = match[1]!.toLowerCase();
  if (scheme === "http" && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(match[2]!)) {
    throw new InvalidCorsOriginError(`${JSON.stringify(value)}: a plain-http origin is only allowed for localhost`);
  }
  return `${scheme}://${match[2]!.toLowerCase()}`;
}

/**
 * The policy from the environment.
 *
 *   CORS_ALLOWED_ORIGINS — comma-separated web origins, exact;
 *   CORS_ALLOW_NATIVE_APP — `true` adds the packaged app's two WebView origins.
 *
 * Both unset is no CORS at all, which is the web deployment behind Caddy: same origin, so the
 * browser never asks.
 */
export function corsPolicyFromEnv(env: Readonly<Record<string, string | undefined>>): CorsPolicy {
  const origins = new Set<string>();
  for (const part of (env["CORS_ALLOWED_ORIGINS"] ?? "").split(",")) {
    if (part.trim() === "") continue;
    origins.add(normaliseOrigin(part));
  }
  const native = (env["CORS_ALLOW_NATIVE_APP"] ?? "").trim().toLowerCase();
  if (native === "true" || native === "1" || native === "yes") {
    for (const o of NATIVE_APP_ORIGINS) origins.add(o);
  } else if (native !== "" && native !== "false" && native !== "0" && native !== "no") {
    throw new InvalidCorsOriginError(`CORS_ALLOW_NATIVE_APP must be true or false, not ${JSON.stringify(env["CORS_ALLOW_NATIVE_APP"])}`);
  }
  return { origins };
}

export type CorsDecision =
  /** No Origin header, or the same origin: not a CORS request; carry on with no CORS headers. */
  | { readonly kind: "not_cors" }
  /** An allowed origin's actual request: carry on, with these headers on the response. */
  | { readonly kind: "allowed"; readonly headers: Readonly<Record<string, string>> }
  /** An allowed origin's preflight: answer 204 with these headers and stop. */
  | { readonly kind: "preflight"; readonly headers: Readonly<Record<string, string>> }
  /** A preflight the policy refuses: answer 403 and stop. */
  | { readonly kind: "refused"; readonly reason: string }
  /** A disallowed origin's actual request: served, but with no CORS headers, so the browser withholds the answer. */
  | { readonly kind: "not_allowed" };

function header(req: Pick<IncomingMessage, "headers">, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * Decides what a request's Origin means. Pure, so the whole policy is tested without a socket.
 *
 * A disallowed origin's ordinary request is NOT refused here: a GET with no preflight is a
 * "simple request" the browser sends anyway, and answering it without the CORS header is what
 * stops the page reading the response. Refusing it with a 403 would change nothing a browser
 * enforces and would break a server-to-server caller that happens to send an Origin.
 */
export function decideCors(policy: CorsPolicy, req: Pick<IncomingMessage, "headers" | "method">): CorsDecision {
  const origin = header(req, "origin");
  if (origin === undefined) return { kind: "not_cors" };
  const method = (req.method ?? "GET").toUpperCase();
  const requested = header(req, "access-control-request-method");
  const isPreflight = method === "OPTIONS" && requested !== undefined;

  // An exact, case-sensitive match on the scheme and host as the browser serialises them,
  // which is lowercase — so a configured origin is lowercased once, at startup.
  if (!policy.origins.has(origin)) {
    return isPreflight ? { kind: "refused", reason: `origin ${origin} is not allowed to call this API` } : { kind: "not_allowed" };
  }

  // `Vary: Origin` on every answer that depends on it, so a cache in between never serves one
  // origin's CORS headers to another.
  const base = {
    "access-control-allow-origin": origin,
    vary: "Origin",
  };

  if (!isPreflight) {
    return { kind: "allowed", headers: { ...base, "access-control-expose-headers": CORS_EXPOSED_HEADERS.join(", ") } };
  }

  if (!(CORS_ALLOWED_METHODS as readonly string[]).includes(requested.toUpperCase())) {
    return { kind: "refused", reason: `${requested} is not a method this API allows across origins` };
  }
  const asked = (header(req, "access-control-request-headers") ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  const extra = asked.filter((h) => !(CORS_ALLOWED_HEADERS as readonly string[]).includes(h));
  if (extra.length > 0) {
    return { kind: "refused", reason: `request header(s) ${extra.join(", ")} are not allowed across origins` };
  }
  return {
    kind: "preflight",
    headers: {
      ...base,
      vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
      "access-control-allow-methods": CORS_ALLOWED_METHODS.join(", "),
      "access-control-allow-headers": CORS_ALLOWED_HEADERS.join(", "),
      "access-control-max-age": String(CORS_MAX_AGE_SECONDS),
    },
  };
}

/**
 * Applies the decision to the response. Returns true when the request has been answered (a
 * preflight, or a refused one) and must not be dispatched.
 *
 * Headers for an allowed actual request are set with `setHeader` before dispatch, which
 * `writeHead` then merges — so every response the router produces carries them, success and
 * `application/problem+json` refusal alike, without the router knowing CORS exists.
 */
export function applyCors(policy: CorsPolicy, req: IncomingMessage, res: ServerResponse): boolean {
  const decision = decideCors(policy, req);
  switch (decision.kind) {
    case "not_cors":
    case "not_allowed":
      if (decision.kind === "not_allowed") res.setHeader("vary", "Origin");
      return false;
    case "allowed":
      for (const [k, v] of Object.entries(decision.headers)) res.setHeader(k, v);
      return false;
    case "preflight":
      res.writeHead(204, { ...decision.headers, "content-length": "0", "cache-control": "no-store" });
      res.end();
      return true;
    case "refused":
      res.writeHead(403, {
        "content-type": "application/problem+json",
        "cache-control": "no-store",
        vary: "Origin",
      });
      res.end(
        JSON.stringify({
          type: `${PROBLEM_BASE}/cors-refused`,
          title: "Cross-origin request refused",
          status: 403,
          detail: decision.reason,
        }),
      );
      return true;
  }
}
