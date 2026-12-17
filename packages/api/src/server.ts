import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Pool } from "pg";

import { applyCors, type CorsPolicy } from "./cors.js";
import { buildRouter, type HandlerDeps } from "./handlers/routes.js";
import { JwksCache, verifyJwt, type JwksKey } from "./jwt.js";
import { resolvePrincipal, type Principal, type SessionClaim } from "./principal.js";
import { unauthenticated } from "./problems.js";
import { dispatch, type RequestContext } from "./router.js";
import { enforceBilling, isLoginChange, reportBandResult } from "./handlers/billing.js";

export interface AuthConfig {
  readonly issuer: string;
  readonly audience: string;
  /** A JWKS endpoint, or a fixed key set for tests and for an offline deployment. */
  readonly jwks: JwksCache | readonly JwksKey[];
  readonly now?: () => number;
}

export interface ApiServerOptions extends HandlerDeps {
  /**
   * An external OpenID Connect provider for the whole deployment — the path the CRM had before
   * it had its own sign-in (docs/ADR-0007). Optional now: a deployment that signs reps in only
   * with the CRM's own credentials, passkeys and per-company SSO configures none.
   */
  readonly auth?: AuthConfig;
  /**
   * Cross-origin access (docs/ADR-0006). Absent is no CORS at all — the web deployment behind
   * Caddy is same-origin — and an empty set is the same thing said explicitly.
   */
  readonly cors?: CorsPolicy;
  readonly onError?: (err: unknown, ctx: { correlationId: string; path: string }) => void;
  /** Where the billing hook's band results are said (0120). Defaults to the console. */
  readonly onBillingLog?: (level: "info" | "warn", line: string) => void;
}

/** The `iss` of a token, unverified, to choose which verifier to hand it to. Nothing else. */
function peekIssuer(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { iss?: unknown };
    return typeof payload.iss === "string" ? payload.iss : undefined;
  } catch {
    return undefined;
  }
}

const AMR_METHOD: Readonly<Record<string, SessionClaim["method"]>> = { pwd: "password", hwk: "passkey", fed: "sso" };

function bearer(headers: RequestContext<null>["headers"]): string {
  const raw = headers["authorization"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || !/^Bearer /i.test(value)) {
    throw unauthenticated("expected an Authorization: Bearer <token> header");
  }
  return value.slice(7).trim();
}

/**
 * Builds the request handler: verify the token, resolve the rep, dispatch.
 *
 * The two steps are separate on purpose. Verification proves the token is
 * genuine; resolution decides whether that identity is a rep in this tenant, and
 * refuses a suspended one. A genuine token from the right IdP is NOT by itself
 * authorisation — which is the entire reason the CRM authorises rather than
 * delegating to the ERP, whose row-level scoping does not exist (report R2).
 */
export function buildRequestListener(options: ApiServerOptions) {
  const router = buildRouter(options);

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Before dispatch: a preflight is answered here and never reaches the router (which would
    // call OPTIONS a 405), and an allowed origin's headers are set on the response first so
    // every answer the router writes — a refusal included — carries them.
    if (options.cors !== undefined && applyCors(options.cors, req, res)) return;
    // The principal this request resolved, if any: the billing hook after dispatch needs its tenant.
    let resolved: Principal | null = null;
    await dispatch<Principal>(req, res, {
      router,
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
      // 0120 (docs/ADR-0010): after the caller is known and before any handler runs, the company's
      // CRM subscription decides whether the request may proceed. Absent when billing is off.
      authenticate: async (ctx) => {
        const principal = await authenticate(ctx);
        resolved = principal;
        await enforceBilling(options.billing, principal, ctx.method, ctx.path);
        return principal;
      },
    });
    // An enabled login can move the company's band. Counted after the write has committed and
    // answered, so going over a band never delays or refuses the administrator's request.
    const billing = options.billing;
    const who = resolved as Principal | null;
    if (billing !== undefined && who !== null && res.statusCode < 300 && isLoginChange(req.method ?? "", new URL(req.url ?? "/", "http://localhost").pathname)) {
      const log = options.onBillingLog ?? ((level, line) => (level === "warn" ? console.warn(line) : console.log(line)));
      billing.loginsChanged(
        who.tenantId,
        (r) => reportBandResult(r, log),
        (err) => log("warn", `[billing] the band could not be counted for tenant ${who.tenantId}: ${err instanceof Error ? err.message : String(err)}; the hourly pass will`),
      );
    }
  };

  async function authenticate(ctx: Omit<RequestContext<null>, "principal">): Promise<Principal> {
    const token = bearer(ctx.headers);

    // The kid is read from the unverified header ONLY to select a key. Its
    // claims are still untrusted until the signature checks out.
    const kid = ((): string | undefined => {
      try {
        const header = JSON.parse(
          Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8"),
        ) as { kid?: unknown };
        return typeof header.kid === "string" ? header.kid : undefined;
      } catch {
        return undefined;
      }
    })();

    // A CRM-minted session token (docs/ADR-0007) or the deployment's external IdP. The
    // issuer is read unverified ONLY to pick the verifier; each verifier then checks the
    // signature, and a token claiming the CRM's issuer is checked against the CRM's keys and
    // nothing else, so it cannot be smuggled past one verifier by naming the other.
    const crm = options.signIn;
    if (crm !== undefined && peekIssuer(token) === crm.issuer) {
      let claims;
      try {
        claims = verifyJwt(token, {
          issuer: crm.issuer,
          audience: crm.audience,
          keys: crm.verifyKeys,
          ...(options.auth?.now !== undefined ? { now: options.auth.now } : {}),
        });
      } catch (err) {
        throw unauthenticated((err as Error).message);
      }
      const sid = claims["sid"];
      const amr = Array.isArray(claims["amr"]) ? (claims["amr"] as unknown[]) : [];
      const method = AMR_METHOD[String(amr[0])];
      if (typeof sid !== "string" || typeof claims.tenant !== "string" || method === undefined || typeof claims["auth_time"] !== "number") {
        throw unauthenticated("a CRM session token must carry sid, tenant, amr and auth_time");
      }
      const client = await options.pool.connect();
      try {
        // The tenant comes from the token and only the token: the CRM signed it, and an
        // `x-tenant-id` header beside it would be a second, unsigned answer to one question.
        return await resolvePrincipal(client, claims, null, {
          id: sid,
          method,
          authenticatedAt: new Date((claims["auth_time"] as number) * 1000),
        });
      } finally {
        client.release();
      }
    }

    const external = options.auth;
    if (external === undefined) throw unauthenticated("this token was not issued by this CRM");

    const keys =
      external.jwks instanceof JwksCache
        ? await external.jwks.get(kid)
        : external.jwks;

    let claims;
    try {
      claims = verifyJwt(token, {
        issuer: external.issuer,
        audience: external.audience,
        keys,
        ...(external.now !== undefined ? { now: external.now } : {}),
      });
    } catch (err) {
      // The reason is echoed because it is diagnostic, not sensitive: a
      // client that cannot tell an expired token from a wrong audience will
      // retry the wrong thing forever.
      throw unauthenticated((err as Error).message);
    }

    const header = ctx.headers["x-tenant-id"];
    const tenantHint = Array.isArray(header) ? (header[0] ?? null) : (header ?? null);

    const client = await options.pool.connect();
    try {
      return await resolvePrincipal(client, claims, tenantHint);
    } finally {
      client.release();
    }
  }
}

export interface RunningApi {
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

export async function startApi(options: ApiServerOptions & { port?: number }): Promise<RunningApi> {
  const listener = buildRequestListener(options);
  const server = createServer((req, res) => {
    void listener(req, res);
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : (options.port ?? 0);
  return {
    port,
    server,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err !== undefined && err !== null ? reject(err) : resolve())),
      ),
  };
}

export type { Pool };
