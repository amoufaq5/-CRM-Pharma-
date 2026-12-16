import type { DiscoveryDocument, IdTokenClaims, OidcClient } from "@crm/signin";
import { SsoError } from "@crm/signin";

import { JwksCache, JwtError, verifyJwt } from "../jwt.js";

/**
 * The network half of a company's single sign-on (docs/ADR-0007), over `fetch`.
 *
 * Three calls and nothing clever. The discovery document's `issuer` must equal the configured
 * one byte for byte (OIDC Discovery §4.3), because a document that names a different issuer is
 * a mix-up waiting to happen. The code exchange authenticates with `client_secret_basic`, which
 * every provider a pharma company uses supports. The ID token is verified with the API's own
 * JWT verifier over a per-JWKS cache, RS256 or EdDSA only — `alg: none` and HMAC cannot be
 * selected, since the verifier knows neither.
 *
 * Every call is bounded by a timeout, and every network failure is an `upstream` refusal so the
 * caller answers 503 rather than hanging a sign-in on a slow identity provider.
 */
export class FetchOidcClient implements OidcClient {
  private readonly discovery = new Map<string, { readonly doc: DiscoveryDocument; readonly at: number }>();
  private readonly jwks = new Map<string, JwksCache>();

  constructor(
    private readonly options: {
      readonly fetch?: typeof fetch;
      readonly timeoutMs?: number;
      readonly now?: () => number;
    } = {},
  ) {}

  private get fetchImpl(): typeof fetch {
    return this.options.fetch ?? fetch;
  }

  private async getJson(url: string, init: RequestInit = {}): Promise<{ readonly status: number; readonly body: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 10_000);
    try {
      const res = await this.fetchImpl(url, { ...init, signal: controller.signal, redirect: "error" });
      const text = await res.text();
      let body: unknown = null;
      try {
        body = text === "" ? null : JSON.parse(text);
      } catch {
        body = null;
      }
      return { status: res.status, body };
    } catch {
      throw new SsoError("upstream", "the company's identity provider could not be reached");
    } finally {
      clearTimeout(timer);
    }
  }

  async discover(issuer: string): Promise<DiscoveryDocument> {
    const cached = this.discovery.get(issuer);
    const now = this.options.now?.() ?? Date.now();
    if (cached !== undefined && now - cached.at < 60 * 60_000) return cached.doc;
    const { status, body } = await this.getJson(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`);
    const doc = body as Partial<DiscoveryDocument> | null;
    if (
      status !== 200 ||
      doc === null ||
      typeof doc.issuer !== "string" ||
      typeof doc.authorization_endpoint !== "string" ||
      typeof doc.token_endpoint !== "string" ||
      typeof doc.jwks_uri !== "string"
    ) {
      throw new SsoError("upstream", "the identity provider's discovery document is missing or incomplete");
    }
    if (doc.issuer.replace(/\/+$/, "") !== issuer.replace(/\/+$/, "")) {
      throw new SsoError("upstream", "the identity provider's discovery document names a different issuer");
    }
    for (const endpoint of [doc.authorization_endpoint, doc.token_endpoint, doc.jwks_uri]) {
      const u = new URL(endpoint);
      const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
      if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
        throw new SsoError("upstream", "the identity provider's endpoints must use https");
      }
    }
    const value: DiscoveryDocument = {
      issuer: doc.issuer,
      authorization_endpoint: doc.authorization_endpoint,
      token_endpoint: doc.token_endpoint,
      jwks_uri: doc.jwks_uri,
    };
    this.discovery.set(issuer, { doc: value, at: now });
    return value;
  }

  async exchangeCode(input: {
    readonly tokenEndpoint: string;
    readonly code: string;
    readonly redirectUri: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly codeVerifier: string;
  }): Promise<{ readonly idToken: string }> {
    // RFC 6749 §2.3.1: both halves form-urlencoded before the basic credential is built.
    const basic = Buffer.from(
      `${encodeURIComponent(input.clientId)}:${encodeURIComponent(input.clientSecret)}`,
      "utf8",
    ).toString("base64");
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    });
    const { status, body } = await this.getJson(input.tokenEndpoint, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    });
    const idToken = (body as { id_token?: unknown } | null)?.id_token;
    if (status !== 200 || typeof idToken !== "string") {
      throw new SsoError("idp_refused", "the identity provider did not issue a sign-in for that code");
    }
    return { idToken };
  }

  async verifyIdToken(
    idToken: string,
    input: { readonly issuer: string; readonly audience: string; readonly jwksUri: string },
  ): Promise<IdTokenClaims> {
    let cache = this.jwks.get(input.jwksUri);
    if (cache === undefined) {
      cache = new JwksCache(input.jwksUri, async (url) => (await this.getJson(url)).body);
      this.jwks.set(input.jwksUri, cache);
    }
    const kid = peekKid(idToken);
    const keys = await cache.get(kid);
    try {
      const claims = verifyJwt(idToken, { issuer: input.issuer, audience: input.audience, keys });
      return claims as unknown as IdTokenClaims;
    } catch (err) {
      if (err instanceof JwtError) throw new SsoError("token_invalid", `the identity provider's token was refused: ${err.reason}`);
      throw err;
    }
  }
}

function peekKid(token: string): string | undefined {
  try {
    const header = JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8")) as { kid?: unknown };
    return typeof header.kid === "string" ? header.kid : undefined;
  } catch {
    return undefined;
  }
}
