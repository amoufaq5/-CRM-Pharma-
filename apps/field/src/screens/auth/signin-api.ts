import { z } from "zod";

import type { Session } from "../../auth.js";

/**
 * The CRM's own sign-in, from the app's side (docs/ADR-0007): the PUBLIC routes, which run
 * before there is a session and so cannot go through the transport that stamps one on.
 *
 * Every answer is parsed. A captive portal answering 200 with an HTML page must not read as a
 * session, and an unknown problem must not read as a success — the same rule the transport
 * applies to the queue.
 */

export const Tokens = z.object({
  access_token: z.string().min(1),
  token_type: z.literal("Bearer"),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1),
  tenant: z.string().min(1),
  rep_profile_id: z.string().min(1),
  session_id: z.string().min(1),
});
export type Tokens = z.infer<typeof Tokens>;

export const Methods = z.object({
  builtIn: z.boolean(),
  password: z.boolean(),
  passkey: z.boolean(),
  sso: z.object({ label: z.string() }).nullable(),
  passwordReset: z.boolean(),
});
export type Methods = z.infer<typeof Methods>;

const SignInAnswer = z.union([
  Tokens.extend({ status: z.literal("signed_in") }),
  z.object({ status: z.literal("password_change_required"), ticket: z.string().min(1), expiresAt: z.string() }),
]);

const ProblemShape = z.object({
  detail: z.string().optional(),
  title: z.string().optional(),
  errors: z.record(z.string()).optional(),
});

export type Answer<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "refused"; readonly status: number; readonly detail: string; readonly errors: Readonly<Record<string, string>> }
  | { readonly kind: "network"; readonly detail: string };

/** A session from a token response, expiring a minute early so a request never races the clock. */
export function sessionFromTokens(tokens: Tokens, now: number = Date.now()): Session {
  return {
    accessToken: tokens.access_token,
    expiresAt: now + Math.max(tokens.expires_in - 60, 30) * 1000,
    refreshToken: tokens.refresh_token,
    tenantId: tokens.tenant,
    repProfileId: tokens.rep_profile_id,
  };
}

export class SignInClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  /**
   * An authenticated call that keeps the problem's per-field `errors`, which the sync transport
   * drops: an administrator's form needs to put each refusal beside the box it is about.
   */
  authorised<T>(token: string, method: string, path: string, schema: z.ZodType<T> | null, body?: unknown): Promise<Answer<T>> {
    return this.call(method, path, schema, body, token);
  }

  private async call<T>(method: string, path: string, schema: z.ZodType<T> | null, body?: unknown, token?: string): Promise<Answer<T>> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      return { kind: "network", detail: err instanceof Error ? err.message : "fetch failed" };
    }
    const text = await response.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const problem = ProblemShape.safeParse(parsed);
      return {
        kind: "refused",
        status: response.status,
        detail: problem.success ? (problem.data.detail ?? problem.data.title ?? `HTTP ${response.status}`) : `HTTP ${response.status}`,
        errors: problem.success ? (problem.data.errors ?? {}) : {},
      };
    }
    if (schema === null) return { kind: "ok", value: undefined as T };
    const value = schema.safeParse(parsed);
    return value.success
      ? { kind: "ok", value: value.data }
      : { kind: "network", detail: "the server's answer was not a sign-in response" };
  }

  methods(company: string): Promise<Answer<Methods>> {
    return this.call("GET", `/v1/auth/methods?company=${encodeURIComponent(company)}`, Methods);
  }

  signIn(company: string, email: string, password: string): Promise<Answer<z.infer<typeof SignInAnswer>>> {
    return this.call("POST", "/v1/auth/sign-in", SignInAnswer, { company, email, password });
  }

  setupPassword(ticket: string, newPassword: string): Promise<Answer<Tokens>> {
    return this.call("POST", "/v1/auth/password/setup", Tokens.passthrough(), { ticket, newPassword });
  }

  forgot(company: string, email: string): Promise<Answer<undefined>> {
    return this.call("POST", "/v1/auth/password/forgot", null, { company, email });
  }

  refresh(refreshToken: string): Promise<Answer<Tokens>> {
    return this.call("POST", "/v1/auth/token", Tokens, { grant_type: "refresh_token", refresh_token: refreshToken });
  }

  redeemCode(code: string, codeVerifier: string, redirectUri: string): Promise<Answer<Tokens>> {
    return this.call("POST", "/v1/auth/token", Tokens, {
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
    });
  }

  passkeyOptions(company: string): Promise<Answer<Record<string, unknown>>> {
    return this.call("POST", "/v1/auth/passkey/options", z.record(z.unknown()), { company });
  }

  passkeySignIn(company: string, credential: unknown): Promise<Answer<Tokens>> {
    return this.call("POST", "/v1/auth/passkey/sign-in", Tokens.passthrough(), { company, credential });
  }

  /** The URL that starts a company sign-in. The browser navigates to it; nothing is fetched. */
  ssoStartUrl(input: { company: string; redirectUri: string; state: string; codeChallenge: string }): string {
    const q = new URLSearchParams({
      company: input.company,
      redirect_uri: input.redirectUri,
      state: input.state,
      code_challenge: input.codeChallenge,
      code_challenge_method: "S256",
    });
    return `${this.baseUrl}/v1/auth/sso/start?${q.toString()}`;
  }
}
