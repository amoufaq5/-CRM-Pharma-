import { withAttribution, withTenantContext } from "@crm/db";
import { translateRoleError } from "@crm/role";
import {
  Admission,
  DerivationBusyError,
  PasskeyError,
  Passkeys,
  PasswordRuleError,
  SESSION_AUDIENCE,
  SignInService,
  SignInStateError,
  SmtpResetMailer,
  SsoError,
  SsoFlow,
  generateTemporaryPassword,
  issuerProblem,
  linkSsoSubject,
  SIGN_IN_EVENT_METHODS,
  SIGN_IN_EVENTS_EXPORT_MAX,
  SIGN_IN_OUTCOMES,
  listSignInEvents,
  normaliseEmail,
  recordSignInEvent,
  signInEventsCsv,
  type SignInEventMethod,
  type SignInOutcome,
  openSsoLinkWindow,
  pepperRingFromEnv,
  readPolicy,
  redirectUriProblem,
  sessionKeysFromEnv,
  unlinkSso,
  type AssertionResponseJSON,
  type OidcClient,
  type PasswordScryptParams,
  type RegistrationResponseJSON,
  type RelyingParty,
  type ResetMailer,
  type SessionSigningKey,
  type TokenResponse,
} from "@crm/signin";
import { readFileSync } from "node:fs";

import { loadDkimSigner } from "@crm/notify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

import type { JwksKey } from "../jwt.js";
import { requireRole, type Principal } from "../principal.js";
import { ApiError, forbidden, notFound, toProblem, unauthenticated, validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import { FetchOidcClient } from "./oidc-client.js";

/**
 * The CRM's own sign-in, over HTTP (docs/ADR-0007).
 *
 * Public routes are few and deliberately boring: every one answers the same way whether or not
 * an account exists, and every one that checks a password spends one derivation on every path,
 * so neither the body nor the clock tells a stranger which emails are reps. The account and
 * administration routes are ordinary authenticated routes — the tenant always comes from the
 * caller's own session, never from a parameter.
 *
 * NOTHING HERE TOUCHES THE ERP. A rep's session is a CRM session, signed by the API's own key
 * and verified by nobody else; the isolation contract (`erp-isolation.contract.test.ts`) still
 * reads this file and finds no ERP client, credential or variable in it.
 */

export interface SignInDeps {
  readonly issuer: string;
  readonly audience: string;
  /** The public halves of the session keys, for the request path's verifier. */
  readonly verifyKeys: readonly JwksKey[];
  readonly service: SignInService;
  readonly passkeys: Passkeys;
  /** Null when no public URL is configured, so no IdP could be told where to return to. */
  readonly sso: SsoFlow | null;
  readonly passwordResetEmail: boolean;
  /** The API's environment, to check an SSO secret is present before a policy names it. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * Builds the sign-in from the environment. Null when `CRM_SESSION_KEY` is unset: the deployment
 * then signs reps in only through its external IdP, exactly as before this existed.
 */
export function signInDepsFromEnv(
  pool: Pool,
  env: Readonly<Record<string, string | undefined>>,
  overrides: {
    readonly scrypt?: PasswordScryptParams;
    readonly oidc?: OidcClient;
    readonly resetMailer?: ResetMailer;
    readonly now?: () => Date;
  } = {},
): SignInDeps | null {
  if ((env["CRM_SESSION_KEY"] ?? "") === "") return null;
  const keys = sessionKeysFromEnv(env);
  const pepper = pepperRingFromEnv(env);
  const publicUrl = (env["CRM_PUBLIC_URL"] ?? "").replace(/\/+$/, "");
  const issuer = env["CRM_SESSION_ISSUER"] ?? (publicUrl !== "" ? publicUrl : "urn:crm-pharma:session");

  const rpId = env["CRM_WEBAUTHN_RP_ID"] ?? "";
  const relyingParty: RelyingParty | null =
    rpId === ""
      ? null
      : {
          id: rpId,
          name: env["CRM_WEBAUTHN_RP_NAME"] ?? "CRM",
          origins: (env["CRM_WEBAUTHN_ORIGINS"] ?? (publicUrl !== "" ? publicUrl : `https://${rpId}`))
            .split(",")
            .map((o) => o.trim())
            .filter((o) => o !== ""),
        };

  const resetOn = env["CRM_PASSWORD_RESET_EMAIL"] === "on";
  let resetMailer: ResetMailer | null = overrides.resetMailer ?? null;
  if (resetOn && resetMailer === null) {
    // An empty variable is unset: compose passes `${X:-}` for every optional one.
    const val = (name: string): string | undefined => {
      const v = env[name];
      return v === undefined || v === "" ? undefined : v;
    };
    const host = val("SMTP_HOST");
    const from = val("SMTP_FROM");
    if (host === undefined || from === undefined) {
      throw new Error("CRM_PASSWORD_RESET_EMAIL=on needs SMTP_HOST and SMTP_FROM: the reset link travels over the CRM's SMTP relay");
    }
    if (publicUrl === "") throw new Error("CRM_PASSWORD_RESET_EMAIL=on needs CRM_PUBLIC_URL, which the link opens");
    const transport = val("SMTP_TRANSPORT");
    if (transport !== undefined && transport !== "starttls" && transport !== "implicit_tls" && transport !== "plaintext") {
      throw new Error(`SMTP_TRANSPORT must be starttls, implicit_tls or plaintext, not ${JSON.stringify(transport)}`);
    }
    const username = val("SMTP_USERNAME");
    resetMailer = new SmtpResetMailer(
      {
        host,
        port: Number(val("SMTP_PORT") ?? (transport === "implicit_tls" ? "465" : "587")),
        from,
        ...(transport !== undefined ? { transport } : {}),
        ...(username !== undefined ? { username } : {}),
      },
      val("SMTP_PASSWORD"),
      undefined,
      // The scheduler's DKIM key and variables (docs/ADR-0008), read the same way: absent is no
      // signing, half-configured refuses the boot.
      loadDkimSigner(env, from, (path) => readFileSync(path, "utf8")),
    );
  }

  const service = new SignInService({
    pool,
    issuer,
    signingKey: keys.current,
    pepper,
    relyingParty,
    resetMailer: resetOn ? resetMailer : null,
    appUrl: publicUrl !== "" ? `${publicUrl}/` : null,
    admission: new Admission(Number(env["CRM_SIGNIN_CONCURRENCY"] ?? "3"), 64),
    ...(overrides.scrypt !== undefined ? { scrypt: overrides.scrypt } : {}),
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
  });
  const verifyKeys = [keys.current, ...(keys.previous !== null ? [keys.previous] : [])].map((k: SessionSigningKey) => ({
    kid: k.kid,
    alg: "EdDSA" as const,
    key: k.publicKey,
  }));
  return {
    issuer,
    audience: SESSION_AUDIENCE,
    verifyKeys,
    service,
    passkeys: new Passkeys(service),
    sso:
      publicUrl === ""
        ? null
        : new SsoFlow(service, overrides.oidc ?? new FetchOidcClient(), { callbackUrl: `${publicUrl}/v1/auth/sso/callback`, env }),
    passwordResetEmail: resetOn,
    env,
  };
}

type Ctx = RequestContext<Principal>;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const errors: Record<string, string> = {};
  for (const issue of result.error.issues) errors[issue.path.join(".") || "_"] = issue.message;
  throw validationFailed("the request body is not valid", errors);
}

const COMPANY = z.string().trim().min(1).max(64);
const EMAIL = z.string().trim().min(3).max(254).regex(/^[^\s@]{1,64}@[^\s@]{1,190}$/, "not an email address");
const PASSWORD = z.string().min(1).max(1024);
const DEVICE = z.string().trim().min(1).max(120).optional();
const REASON = z.string().trim().min(10).max(1000);
const UUID = z.string().uuid();

/** Every refusal of a sign-in is this one sentence. See the module header. */
const SIGN_IN_REFUSED =
  "Sign-in failed. Check the company code, email and password. After several failed attempts sign-in pauses for 15 minutes.";

function deviceLabel(ctx: Ctx | RequestContext<null>, fromBody: string | undefined): string | null {
  if (fromBody !== undefined) return fromBody;
  const ua = ctx.headers["user-agent"];
  const value = Array.isArray(ua) ? ua[0] : ua;
  return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 120) : null;
}

function tokensBody(tokens: TokenResponse): TokenResponse {
  return tokens;
}

/** Maps this module's typed refusals to problems; anything else is the caller's to map. */
/**
 * The sign-in refusals, turned into problems by `toProblem` — the same function every other
 * route uses, so this table and `problems.test.ts`' audit cannot come to disagree. Anything
 * that is not one of the package's refusals is rethrown untouched.
 */
const SIGN_IN_REFUSALS = new Set([
  DerivationBusyError,
  PasswordRuleError,
  SignInStateError,
  PasskeyError,
  SsoError,
]);

function mapSignInError(err: unknown): never {
  for (const Cls of SIGN_IN_REFUSALS) {
    if (err instanceof Cls) throw toProblem(err);
  }
  throw err;
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    return mapSignInError(err);
  }
}

function requireSignIn(deps: { readonly signIn?: SignInDeps }): SignInDeps {
  if (deps.signIn === undefined) throw notFound("this deployment does not run the CRM's own sign-in");
  return deps.signIn;
}

export interface SignInRouteDeps {
  readonly pool: Pool;
  readonly signIn?: SignInDeps;
}

async function inTenant<T>(deps: SignInRouteDeps, p: Principal, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await deps.pool.connect();
  try {
    return await withTenantContext(client, p.tenantId, fn);
  } finally {
    client.release();
  }
}

export function addSignInRoutes(router: Router<Principal>, deps: SignInRouteDeps): void {
  // ---- public: which ways in ----------------------------------------------------------------

  /**
   * What the sign-in screen offers, for a company code. An UNKNOWN code answers as a tenant with
   * the defaults would, rather than 404: telling a stranger which codes exist is the same leak as
   * telling them which emails do, one level up.
   */
  router.add({
    method: "GET",
    pattern: "/v1/auth/methods",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = deps.signIn;
      if (signIn === undefined) {
        return { status: 200, body: { builtIn: false, password: false, passkey: false, sso: null, passwordReset: false } };
      }
      const company = ctx.query.get("company") ?? "";
      const tenantId = company === "" ? null : await signIn.service.resolveCompany(company);
      const policy = tenantId === null ? null : await signIn.service.inTenant(tenantId, (tx) => readPolicy(tx, tenantId));
      const passkeyOn = signIn.service.config.relyingParty !== null;
      return {
        status: 200,
        body: {
          builtIn: true,
          password: policy?.allowPassword ?? true,
          passkey: passkeyOn && (policy?.allowPasskey ?? true),
          sso:
            policy !== null && policy.allowSso && signIn.sso !== null
              ? { label: policy.ssoDisplayName ?? "your company account" }
              : null,
          passwordReset: signIn.passwordResetEmail && (policy?.allowPassword ?? true),
        },
      };
    },
  });

  // ---- public: password ----------------------------------------------------------------------

  router.add({
    method: "POST",
    pattern: "/v1/auth/sign-in",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const body = parse(z.object({ company: COMPANY, email: EMAIL, password: PASSWORD, device: DEVICE }).strict(), ctx.body);
      return guarded(async () => {
        const tenantId = await signIn.service.resolveCompany(body.company);
        if (tenantId === null) {
          // An unknown company costs what an unknown email does.
          await signIn.service.spendWork(body.password);
          throw unauthenticated(SIGN_IN_REFUSED);
        }
        const result = await signIn.service.passwordSignIn({
          tenantId,
          email: body.email,
          password: body.password,
          deviceLabel: deviceLabel(ctx, body.device),
        });
        if (result.kind === "refused") throw unauthenticated(SIGN_IN_REFUSED);
        if (result.kind === "password_change_required") {
          return {
            status: 200,
            body: { status: "password_change_required", ticket: result.ticket, expiresAt: result.expiresAt.toISOString() },
          };
        }
        return { status: 200, body: { status: "signed_in", ...tokensBody(result.tokens) } };
      });
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/auth/password/setup",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const body = parse(z.object({ ticket: z.string().min(1).max(200), newPassword: PASSWORD, device: DEVICE }).strict(), ctx.body);
      return guarded(async () => {
        const tokens = await signIn.service.setPasswordWithTicket({
          ticket: body.ticket,
          newPassword: body.newPassword,
          deviceLabel: deviceLabel(ctx, body.device),
        });
        return { status: 200, body: { status: "signed_in", ...tokens } };
      });
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/auth/password/forgot",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      if (!signIn.passwordResetEmail) throw notFound("this deployment does not send reset links; ask your administrator for a new password");
      const body = parse(z.object({ company: COMPANY, email: EMAIL }).strict(), ctx.body);
      const tenantId = await signIn.service.resolveCompany(body.company);
      if (tenantId !== null) await signIn.service.requestReset({ tenantId, email: body.email });
      // The same answer whatever happened: see the module header.
      return {
        status: 202,
        body: { detail: "If that account exists and has a confirmed email address, a reset link is on its way. It works once, for an hour." },
      };
    },
  });

  // ---- public: tokens ------------------------------------------------------------------------

  /**
   * RFC 6749 §6 refresh and §4.1.3 code redemption (the end of an SSO sign-in), as JSON. The
   * problem shape is this API's one error shape; `detail` carries the OAuth error code a native
   * library expects (`invalid_grant`).
   */
  router.add({
    method: "POST",
    pattern: "/v1/auth/token",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const body = parse(
        z.discriminatedUnion("grant_type", [
          z.object({ grant_type: z.literal("refresh_token"), refresh_token: z.string().min(1).max(200) }).strict(),
          z
            .object({
              grant_type: z.literal("authorization_code"),
              code: z.string().min(1).max(200),
              code_verifier: z.string().min(43).max(128),
              redirect_uri: z.string().min(1).max(500),
            })
            .strict(),
        ]),
        ctx.body,
      );
      if (body.grant_type === "authorization_code") {
        const tokens = await signIn.service.redeemSsoCode({
          code: body.code,
          codeVerifier: body.code_verifier,
          redirectUri: body.redirect_uri,
        });
        if (tokens === null) throw unauthenticated("invalid_grant: the code is unknown, used, expired, or not for this verifier");
        return { status: 200, body: tokens };
      }
      const result = await signIn.service.refresh(body.refresh_token);
      switch (result.kind) {
        case "refreshed":
          return { status: 200, body: result.tokens };
        case "in_flight":
          // Another request with the same token got there first. Not a theft and not a failure:
          // the client reads the session its other request stored, and does not sign out.
          throw new ApiError("conflict", "refresh_in_flight: this refresh token was just used by another request; use the session it returned");
        case "reused":
          throw unauthenticated("invalid_grant: this refresh token was already used, so the session has been ended — sign in again");
        case "invalid":
          throw unauthenticated("invalid_grant: the refresh token is unknown, expired or revoked — sign in again");
      }
    },
  });

  // ---- public: passkey sign-in ---------------------------------------------------------------

  router.add({
    method: "POST",
    pattern: "/v1/auth/passkey/options",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const body = parse(z.object({ company: COMPANY }).strict(), ctx.body);
      return guarded(async () => {
        const tenantId = await signIn.service.resolveCompany(body.company);
        if (tenantId === null) throw unauthenticated(SIGN_IN_REFUSED);
        return { status: 200, body: await signIn.passkeys.authenticationOptions(tenantId) };
      });
    },
  });

  const ASSERTION = z.object({
    id: z.string().min(16).max(1400),
    rawId: z.string().min(16).max(1400),
    type: z.literal("public-key"),
    response: z.object({
      clientDataJSON: z.string().min(1).max(4096),
      authenticatorData: z.string().min(1).max(4096),
      signature: z.string().min(1).max(2048),
      userHandle: z.string().max(128).nullable().optional(),
    }),
  });

  router.add({
    method: "POST",
    pattern: "/v1/auth/passkey/sign-in",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const body = parse(z.object({ company: COMPANY, credential: ASSERTION, device: DEVICE }).strict(), ctx.body);
      return guarded(async () => {
        const tenantId = await signIn.service.resolveCompany(body.company);
        if (tenantId === null) throw unauthenticated("the passkey could not be used to sign in");
        const tokens = await signIn.passkeys.authenticate({
          tenantId,
          response: body.credential as AssertionResponseJSON,
          deviceLabel: deviceLabel(ctx, body.device),
        });
        return { status: 200, body: { status: "signed_in", ...tokens } };
      });
    },
  });

  // ---- public: per-company SSO ---------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/auth/sso/start",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      if (signIn.sso === null) throw notFound("single sign-on needs CRM_PUBLIC_URL, which this deployment has not set");
      const q = (name: string): string => ctx.query.get(name) ?? "";
      const location = await guarded(() =>
        signIn.sso!.start({
          company: q("company"),
          redirectUri: q("redirect_uri"),
          state: q("state"),
          codeChallenge: q("code_challenge"),
          codeChallengeMethod: q("code_challenge_method"),
        }),
      );
      return { status: 302, headers: { location } };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/auth/sso/callback",
    public: true,
    handler: async (ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      if (signIn.sso === null) throw notFound("single sign-on is not configured");
      const get = (name: string): string | undefined => ctx.query.get(name) ?? undefined;
      const result = await signIn.sso.callback({
        code: get("code"),
        state: get("state"),
        error: get("error"),
        errorDescription: get("error_description"),
        crmIssuer: signIn.issuer,
      });
      if (result.kind === "redirect") return { status: 302, headers: { location: result.location } };
      // Nothing safe to redirect to: an unknown or replayed state never names an app.
      throw unauthenticated("this sign-in link has expired or was already used — start the sign-in again from the app");
    },
  });

  // ---- the signed-in rep's own sign-in -------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/me/sign-in",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const p = ctx.principal;
      const data = await inTenant(deps, p, async (tx) => {
        const policy = await readPolicy(tx, p.tenantId);
        const { rows } = await tx.query<{ email: string; password_set_at: Date | null; must_change_password: boolean }>(
          `SELECT email, password_set_at, must_change_password FROM crm.rep_login WHERE tenant_id = $1 AND rep_profile_id = $2`,
          [p.tenantId, p.repProfileId],
        );
        const { rows: sso } = await tx.query<{ issuer: string; linked_at: Date }>(
          `SELECT issuer, linked_at FROM crm.rep_sso_identity WHERE tenant_id = $1 AND rep_profile_id = $2`,
          [p.tenantId, p.repProfileId],
        );
        const { rows: sessions } = await tx.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM crm.rep_session
            WHERE tenant_id = $1 AND rep_profile_id = $2 AND revoked_at IS NULL AND expires_at > now() AND idle_expires_at > now()`,
          [p.tenantId, p.repProfileId],
        );
        return { policy, login: rows[0] ?? null, sso, sessions: Number(sessions[0]?.n ?? "0") };
      });
      const passkeys = signIn.service.config.relyingParty === null ? [] : await signIn.passkeys.list(p.tenantId, p.repProfileId);
      return {
        status: 200,
        body: {
          email: data.login?.email ?? null,
          hasPassword: data.login?.password_set_at !== null && data.login?.password_set_at !== undefined,
          passwordSetAt: data.login?.password_set_at?.toISOString() ?? null,
          passwordAllowed: data.policy.allowPassword,
          passkeysAllowed: data.policy.allowPasskey && signIn.service.config.relyingParty !== null,
          passkeys: passkeys.map((k) => ({
            id: k.id,
            label: k.label,
            createdAt: k.created_at.toISOString(),
            lastUsedAt: k.last_used_at?.toISOString() ?? null,
            synced: k.backup_eligible,
          })),
          ssoLinked: data.sso.length > 0,
          activeSessions: data.sessions,
          session:
            p.session === undefined
              ? null
              : { method: p.session.method, authenticatedAt: p.session.authenticatedAt.toISOString() },
        },
      };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/auth/sign-out",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const p = ctx.principal;
      if (p.session === undefined) throw forbidden("this token is not a CRM session; sign out at the identity provider that issued it");
      await signIn.service.signOut(p.tenantId, p.session.id, p.repProfileId);
      return { status: 204 };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/auth/password",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const p = ctx.principal;
      const body = parse(z.object({ currentPassword: PASSWORD, newPassword: PASSWORD }).strict(), ctx.body);
      return guarded(async () => {
        const result = await signIn.service.changePassword({
          tenantId: p.tenantId,
          repProfileId: p.repProfileId,
          sessionId: p.session?.id ?? null,
          currentPassword: body.currentPassword,
          newPassword: body.newPassword,
        });
        return { status: 200, body: result };
      });
    },
  });

  // ---- the signed-in rep's passkeys ----------------------------------------------------------

  router.add({
    method: "POST",
    pattern: "/v1/auth/passkeys/options",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const p = ctx.principal;
      if (p.session === undefined) throw forbidden("add a passkey from a CRM session: sign in with your password first");
      return guarded(async () => ({
        status: 200,
        body: await signIn.passkeys.registrationOptions({
          tenantId: p.tenantId,
          repProfileId: p.repProfileId,
          displayName: p.displayName,
          authenticatedAt: p.session!.authenticatedAt,
        }),
      }));
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/auth/passkeys",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const p = ctx.principal;
      if (p.session === undefined) throw forbidden("add a passkey from a CRM session: sign in with your password first");
      const body = parse(
        z
          .object({
            label: z.string().trim().min(1).max(80),
            credential: z.object({
              id: z.string().min(16).max(1400),
              rawId: z.string().min(16).max(1400),
              type: z.literal("public-key"),
              response: z.object({
                clientDataJSON: z.string().min(1).max(4096),
                attestationObject: z.string().min(1).max(16384),
                transports: z.array(z.string().max(20)).max(10).optional(),
              }),
            }),
          })
          .strict(),
        ctx.body,
      );
      return guarded(async () => {
        const row = await signIn.passkeys.register({
          tenantId: p.tenantId,
          repProfileId: p.repProfileId,
          response: body.credential as RegistrationResponseJSON,
          label: body.label,
        });
        return {
          status: 201,
          body: { id: row.id, label: row.label, createdAt: row.created_at.toISOString(), lastUsedAt: null, synced: row.backup_eligible },
        };
      });
    },
  });

  router.add({
    method: "DELETE",
    pattern: "/v1/auth/passkeys/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const id = parse(UUID, ctx.params["id"]);
      const removed = await signIn.passkeys.remove(ctx.principal.tenantId, ctx.principal.repProfileId, id);
      if (!removed) throw notFound("no such passkey");
      return { status: 204 };
    },
  });

  // ---- administration ------------------------------------------------------------------------

  const POLICY_BODY = z
    .object({
      companyCode: z.string().trim().toLowerCase().regex(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/, "2–40 letters, digits or hyphens").nullable(),
      allowPassword: z.boolean(),
      allowPasskey: z.boolean(),
      allowSso: z.boolean(),
      sso: z
        .object({
          issuer: z.string().trim().min(8).max(500),
          clientId: z.string().trim().min(1).max(300),
          clientSecretEnv: z.string().regex(/^CRM_SSO_SECRET_[A-Z0-9_]{1,60}$/, "must name a CRM_SSO_SECRET_… variable"),
          scopes: z.string().trim().max(300).optional(),
          displayName: z.string().trim().min(1).max(80).optional(),
        })
        .nullable(),
      appRedirectUris: z.array(z.string().trim().min(1).max(500)).max(20),
      reason: REASON,
    })
    .strict();

  router.add({
    method: "GET",
    pattern: "/v1/admin/sign-in/policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireSignIn(deps);
      const p = ctx.principal;
      requireRole(p, "administrator");
      const data = await inTenant(deps, p, async (tx) => {
        const policy = await readPolicy(tx, p.tenantId);
        const { rows } = await tx.query<{ sign_in_code: string | null }>(`SELECT sign_in_code FROM crm.tenant WHERE tenant_id = $1`, [
          p.tenantId,
        ]);
        return { policy, code: rows[0]?.sign_in_code ?? null };
      });
      const signIn = deps.signIn!;
      return {
        status: 200,
        body: {
          companyCode: data.code,
          allowPassword: data.policy.allowPassword,
          allowPasskey: data.policy.allowPasskey,
          allowSso: data.policy.allowSso,
          sso:
            data.policy.ssoIssuer === null
              ? null
              : {
                  issuer: data.policy.ssoIssuer,
                  clientId: data.policy.ssoClientId,
                  clientSecretEnv: data.policy.ssoClientSecretEnv,
                  secretPresent: data.policy.ssoClientSecretEnv !== null && (signIn.env[data.policy.ssoClientSecretEnv] ?? "") !== "",
                  scopes: data.policy.ssoScopes,
                  displayName: data.policy.ssoDisplayName,
                },
          appRedirectUris: data.policy.appRedirectUris,
          ssoCallbackUrl: signIn.sso === null ? null : `${signIn.issuer.replace(/\/+$/, "")}/v1/auth/sso/callback`,
          passkeysConfigured: signIn.service.config.relyingParty !== null,
        },
      };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/sign-in/policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const p = ctx.principal;
      requireRole(p, "administrator");
      const body = parse(POLICY_BODY, ctx.body);
      const errors: Record<string, string> = {};
      if (!body.allowPassword && !body.allowSso) errors["allowPassword"] = "no_primary_method";
      if (body.allowSso && body.sso === null) errors["sso"] = "required";
      if (body.sso !== null) {
        const issuer = issuerProblem(body.sso.issuer);
        if (issuer !== null) errors["sso.issuer"] = issuer;
        // Refused while it would not work: a policy naming a variable this process does not hold
        // switches on a way in that fails for everybody, at the moment somebody needs it.
        if ((signIn.env[body.sso.clientSecretEnv] ?? "") === "") {
          errors["sso.clientSecretEnv"] = "not_set";
        }
        if (body.sso.scopes !== undefined && !/(^| )openid( |$)/.test(body.sso.scopes)) errors["sso.scopes"] = "openid_required";
      }
      body.appRedirectUris.forEach((uri, i) => {
        const problem = redirectUriProblem(uri);
        if (problem !== null) errors[`appRedirectUris.${i}`] = problem;
      });
      if (body.allowSso && signIn.sso === null) errors["allowSso"] = "no_public_url";
      if (Object.keys(errors).length > 0) throw validationFailed("the sign-in policy is not valid", errors);

      await inTenant(deps, p, (tx) =>
        withAttribution(tx, { repProfileId: p.repProfileId, reason: body.reason }, async (inner) => {
          await inner.query(
            `INSERT INTO crm.sign_in_policy
               (tenant_id, allow_password, allow_passkey, allow_sso, sso_issuer, sso_client_id, sso_client_secret_env,
                sso_scopes, sso_display_name, app_redirect_uris)
             VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, 'openid email profile'), $9, $10)
             ON CONFLICT (tenant_id) DO UPDATE SET
               allow_password = EXCLUDED.allow_password, allow_passkey = EXCLUDED.allow_passkey,
               allow_sso = EXCLUDED.allow_sso, sso_issuer = EXCLUDED.sso_issuer, sso_client_id = EXCLUDED.sso_client_id,
               sso_client_secret_env = EXCLUDED.sso_client_secret_env, sso_scopes = EXCLUDED.sso_scopes,
               sso_display_name = EXCLUDED.sso_display_name, app_redirect_uris = EXCLUDED.app_redirect_uris,
               updated_at = now()`,
            [
              p.tenantId,
              body.allowPassword,
              body.allowPasskey,
              body.allowSso,
              body.sso?.issuer.replace(/\/+$/, "") ?? null,
              body.sso?.clientId ?? null,
              body.sso?.clientSecretEnv ?? null,
              body.sso?.scopes ?? null,
              body.sso?.displayName ?? null,
              [...new Set(body.appRedirectUris)],
            ],
          );
          try {
            await inner.query(`UPDATE crm.tenant SET sign_in_code = $2, updated_at = now() WHERE tenant_id = $1`, [
              p.tenantId,
              body.companyCode,
            ]);
          } catch (err) {
            if ((err as { code?: string }).code === "23505") {
              throw validationFailed("that company code is taken", { companyCode: "taken" });
            }
            throw err;
          }
        }),
      );
      return { status: 200, body: { saved: true } };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/sign-in/reps",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireSignIn(deps);
      const p = ctx.principal;
      requireRole(p, "administrator");
      const rows = await inTenant(deps, p, async (tx) => {
        const { rows } = await tx.query<{
          id: string;
          display_name: string;
          employee_number: string;
          status: string;
          email: string | null;
          has_password: boolean;
          must_change_password: boolean;
          locked_until: Date | null;
          sso_link_until: Date | null;
          sso_linked: boolean;
          passkeys: string;
          sessions: string;
          last_sign_in: Date | null;
        }>(
          `SELECT r.id::text AS id, r.display_name, r.employee_number, r.status, l.email,
                  (l.password_hash IS NOT NULL) AS has_password,
                  COALESCE(l.must_change_password, false) AS must_change_password,
                  CASE WHEN l.locked_until > now() THEN l.locked_until END AS locked_until,
                  CASE WHEN l.sso_link_until > now() THEN l.sso_link_until END AS sso_link_until,
                  EXISTS (SELECT 1 FROM crm.rep_sso_identity i WHERE i.tenant_id = r.tenant_id AND i.rep_profile_id = r.id) AS sso_linked,
                  (SELECT count(*) FROM crm.rep_passkey k WHERE k.tenant_id = r.tenant_id AND k.rep_profile_id = r.id)::text AS passkeys,
                  (SELECT count(*) FROM crm.rep_session s WHERE s.tenant_id = r.tenant_id AND s.rep_profile_id = r.id
                      AND s.revoked_at IS NULL AND s.expires_at > now() AND s.idle_expires_at > now())::text AS sessions,
                  (SELECT max(e.at) FROM crm.sign_in_event e WHERE e.tenant_id = r.tenant_id AND e.rep_profile_id = r.id
                      AND e.outcome = 'signed_in') AS last_sign_in
             FROM crm.rep_profile r
             LEFT JOIN crm.rep_login l ON l.tenant_id = r.tenant_id AND l.rep_profile_id = r.id
            WHERE r.tenant_id = $1
            ORDER BY r.display_name, r.id`,
          [p.tenantId],
        );
        return rows;
      });
      return {
        status: 200,
        body: {
          reps: rows.map((r) => ({
            repProfileId: r.id,
            displayName: r.display_name,
            employeeNumber: r.employee_number,
            status: r.status,
            email: r.email,
            hasPassword: r.has_password,
            mustChangePassword: r.must_change_password,
            lockedUntil: r.locked_until?.toISOString() ?? null,
            ssoLinkOpenUntil: r.sso_link_until?.toISOString() ?? null,
            ssoLinked: r.sso_linked,
            passkeys: Number(r.passkeys),
            activeSessions: Number(r.sessions),
            lastSignInAt: r.last_sign_in?.toISOString() ?? null,
          })),
        },
      };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/sign-in/reps",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const p = ctx.principal;
      requireRole(p, "administrator");
      const body = parse(
        z
          .object({
            displayName: z.string().trim().min(1).max(200),
            employeeNumber: z.string().trim().min(1).max(64),
            email: EMAIL,
            issuePassword: z.boolean().default(true),
          })
          .strict(),
        ctx.body,
      );
      return guarded(async () => {
        const temporaryPassword = body.issuePassword ? generateTemporaryPassword() : null;
        const created = await inTenant(deps, p, async (tx) => {
          const dup = await tx.query(`SELECT 1 FROM crm.rep_profile WHERE tenant_id = $1 AND employee_number = $2`, [
            p.tenantId,
            body.employeeNumber,
          ]);
          if ((dup.rowCount ?? 0) > 0) throw new ApiError("conflict", "a rep with that employee number already exists");
          const { repProfileId } = await signIn.service.createRep(tx, {
            tenantId: p.tenantId,
            actorRepProfileId: p.repProfileId,
            displayName: body.displayName,
            employeeNumber: body.employeeNumber,
            email: body.email,
          });
          if (temporaryPassword !== null) {
            await signIn.service.issueTemporaryPassword(tx, {
              tenantId: p.tenantId,
              repProfileId,
              actorRepProfileId: p.repProfileId,
              password: temporaryPassword,
            });
          }
          return repProfileId;
        });
        return {
          status: 201,
          body: { repProfileId: created, email: normaliseEmail(body.email), temporaryPassword },
          // The one response that carries a password; nothing between here and the screen may keep it.
          headers: { "cache-control": "no-store" },
        };
      });
    },
  });

  const repRoute = (
    method: "POST" | "PUT" | "DELETE",
    suffix: string,
    fn: (ctx: Ctx, signIn: SignInDeps, repProfileId: string, tx: PoolClient) => Promise<HandlerResult>,
  ): void => {
    router.add({
      method,
      pattern: `/v1/admin/sign-in/reps/:id${suffix}`,
      handler: async (ctx: Ctx): Promise<HandlerResult> => {
        const signIn = requireSignIn(deps);
        const p = ctx.principal;
        requireRole(p, "administrator");
        const repProfileId = parse(UUID, ctx.params["id"]);
        return guarded(() =>
          inTenant(deps, p, async (tx) => {
            const { rowCount } = await tx.query(`SELECT 1 FROM crm.rep_profile WHERE tenant_id = $1 AND id = $2`, [p.tenantId, repProfileId]);
            if ((rowCount ?? 0) === 0) throw notFound("no such rep");
            return fn(ctx, signIn, repProfileId, tx);
          }),
        );
      },
    });
  };

  repRoute("PUT", "/email", async (ctx, signIn, rep, tx) => {
    const body = parse(z.object({ email: EMAIL }).strict(), ctx.body);
    await signIn.service.setLoginEmail(tx, ctx.principal.tenantId, rep, body.email);
    return { status: 200, body: { email: normaliseEmail(body.email) } };
  });

  repRoute("POST", "/password", async (ctx, signIn, rep, tx) => {
    const temporaryPassword = generateTemporaryPassword();
    await signIn.service.issueTemporaryPassword(tx, {
      tenantId: ctx.principal.tenantId,
      repProfileId: rep,
      actorRepProfileId: ctx.principal.repProfileId,
      password: temporaryPassword,
    });
    return { status: 201, body: { temporaryPassword }, headers: { "cache-control": "no-store" } };
  });

  for (const [suffix, active] of [["/disable", false], ["/enable", true]] as const) {
    repRoute("POST", suffix, async (ctx, signIn, rep, tx) => {
      if (!active && rep === ctx.principal.repProfileId) throw forbidden("you cannot disable yourself");
      try {
        await tx.query("SAVEPOINT disable_rep");
        await signIn.service.setRepActive(tx, {
          tenantId: ctx.principal.tenantId,
          repProfileId: rep,
          actorRepProfileId: ctx.principal.repProfileId,
          active,
        });
      } catch (err) {
        // The last-administrator guard (0023) is the database's; it reaches the client with its
        // own sentence, as it does from the role routes.
        throw translateRoleError(err);
      }
      return { status: 200, body: { status: active ? "active" : "suspended" } };
    });
  }

  repRoute("POST", "/unlock", async (ctx, signIn, rep, tx) => {
    await signIn.service.unlock(tx, ctx.principal.tenantId, rep);
    return { status: 200, body: { unlocked: true } };
  });

  repRoute("POST", "/sessions/revoke", async (ctx, signIn, rep, tx) => {
    const revoked = await signIn.service.revokeSessions(tx, ctx.principal.tenantId, rep, "admin_revoked");
    return { status: 200, body: { revoked } };
  });

  /**
   * docs/ADR-0016: one session at a time. The lost phone can be signed out without signing the rep
   * out of the laptop they are reporting it from. A session id that is not this rep's — or is
   * already over — is 404, so an id from another rep or tenant revokes nothing and says so.
   */
  repRoute("POST", "/sessions/:sessionId/revoke", async (ctx, signIn, rep, tx) => {
    const sessionId = parse(UUID, ctx.params["sessionId"]);
    const revoked = await signIn.service.revokeSession(tx, ctx.principal.tenantId, rep, sessionId);
    if (!revoked) throw notFound("no live session with that id for this rep");
    await recordSignInEvent(tx, {
      tenantId: ctx.principal.tenantId,
      repProfileId: rep,
      method: "admin",
      outcome: "signed_out",
      reason: "admin_revoked_one",
      actorRepProfileId: ctx.principal.repProfileId,
    });
    return { status: 200, body: { revoked: 1 } };
  });

  repRoute("POST", "/sso-link", async (ctx, signIn, rep, tx) => {
    const body = parse(
      z
        .object({
          hours: z.number().int().min(1).max(168).optional(),
          subject: z.string().trim().min(1).max(255).optional(),
        })
        .strict(),
      ctx.body ?? {},
    );
    if (body.subject !== undefined) {
      const policy = await readPolicy(tx, ctx.principal.tenantId);
      if (policy.ssoIssuer === null) throw validationFailed("configure single sign-on before linking an account", { subject: "no_issuer" });
      await linkSsoSubject(signIn.service, tx, {
        tenantId: ctx.principal.tenantId,
        repProfileId: rep,
        issuer: policy.ssoIssuer,
        subject: body.subject,
        actorRepProfileId: ctx.principal.repProfileId,
      }).catch((err: unknown) => {
        if ((err as { code?: string }).code === "23505") throw new ApiError("conflict", "that account, or an account at that provider for this rep, is already linked");
        throw err;
      });
      return { status: 200, body: { linked: true } };
    }
    const until = await openSsoLinkWindow(signIn.service, tx, {
      tenantId: ctx.principal.tenantId,
      repProfileId: rep,
      hours: body.hours ?? 72,
      actorRepProfileId: ctx.principal.repProfileId,
    });
    return { status: 200, body: { linkOpenUntil: until.toISOString() } };
  });

  repRoute("DELETE", "/sso-link", async (ctx, signIn, rep, tx) => {
    const removed = await unlinkSso(signIn.service, tx, {
      tenantId: ctx.principal.tenantId,
      repProfileId: rep,
      actorRepProfileId: ctx.principal.repProfileId,
    });
    await tx.query(`UPDATE crm.rep_login SET sso_link_until = NULL WHERE tenant_id = $1 AND rep_profile_id = $2`, [
      ctx.principal.tenantId,
      rep,
    ]);
    return { status: 200, body: { unlinked: removed } };
  });

  /**
   * docs/ADR-0016: a rep's live sessions, one by one — method, device label, when it started and was
   * last used, when it ends. Never a token. Read under the same administrator gate as every other
   * route here.
   */
  router.add({
    method: "GET",
    pattern: "/v1/admin/sign-in/reps/:id/sessions",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const signIn = requireSignIn(deps);
      const p = ctx.principal;
      requireRole(p, "administrator");
      const repProfileId = parse(UUID, ctx.params["id"]);
      const sessions = await inTenant(deps, p, async (tx) => {
        const { rowCount } = await tx.query(`SELECT 1 FROM crm.rep_profile WHERE tenant_id = $1 AND id = $2`, [p.tenantId, repProfileId]);
        if ((rowCount ?? 0) === 0) throw notFound("no such rep");
        return signIn.service.listLiveSessions(tx, p.tenantId, repProfileId);
      });
      return {
        status: 200,
        body: {
          sessions: sessions.map((s) => ({
            id: s.id,
            method: s.method,
            deviceLabel: s.device_label,
            authenticatedAt: s.authenticated_at.toISOString(),
            createdAt: s.created_at.toISOString(),
            lastUsedAt: s.last_used_at.toISOString(),
            idleExpiresAt: s.idle_expires_at.toISOString(),
            expiresAt: s.expires_at.toISOString(),
            current: s.id === p.session?.id,
          })),
        },
      };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/sign-in/events",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireSignIn(deps);
      const p = ctx.principal;
      requireRole(p, "administrator");
      const rep = ctx.query.get("rep");
      if (rep !== null) parse(UUID, rep);
      // docs/ADR-0016: narrowed by outcome (repeatable or comma-separated), method and a [from, to)
      // window, and exported as CSV with `format=csv`. Each value is checked against 0100's
      // vocabulary, so a typo is a 422 naming it rather than an empty list that reads as "nothing".
      const format = ctx.query.get("format") ?? "json";
      if (format !== "json" && format !== "csv") throw validationFailed("format must be json or csv", { format: "unknown" });
      const max = format === "csv" ? SIGN_IN_EVENTS_EXPORT_MAX : 500;
      const limit = Number(ctx.query.get("limit") ?? (format === "csv" ? String(max) : "100"));
      if (!Number.isInteger(limit) || limit < 1 || limit > max) throw validationFailed(`limit must be 1..${String(max)}`, { limit: "range" });
      const outcomes = ctx.query
        .getAll("outcome")
        .flatMap((v) => v.split(","))
        .map((v) => v.trim())
        .filter((v) => v !== "");
      for (const o of outcomes) {
        if (!(SIGN_IN_OUTCOMES as readonly string[]).includes(o)) throw validationFailed(`unknown outcome ${o}`, { outcome: "unknown" });
      }
      const method = ctx.query.get("method");
      if (method !== null && !(SIGN_IN_EVENT_METHODS as readonly string[]).includes(method)) {
        throw validationFailed(`unknown method ${method}`, { method: "unknown" });
      }
      const when = (name: "from" | "to"): Date | null => {
        const raw = ctx.query.get(name);
        if (raw === null || raw === "") return null;
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) throw validationFailed(`${name} is not a date`, { [name]: "not_a_date" });
        return d;
      };
      const from = when("from");
      const to = when("to");
      if (from !== null && to !== null && from >= to) throw validationFailed("from must be before to", { from: "after_to" });
      const rows = await inTenant(deps, p, (tx) =>
        listSignInEvents(tx, p.tenantId, {
          repProfileId: rep,
          limit,
          maxLimit: max,
          outcomes: outcomes as SignInOutcome[],
          method: method as SignInEventMethod | null,
          from,
          to,
        }),
      );
      if (format === "csv") {
        return {
          status: 200,
          body: signInEventsCsv(rows),
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="sign-in-activity.csv"',
          },
        };
      }
      return {
        status: 200,
        body: {
          events: rows.map((e) => ({
            id: e.id,
            repProfileId: e.rep_profile_id,
            displayName: e.display_name,
            method: e.method,
            outcome: e.outcome,
            reason: e.reason,
            actorDisplayName: e.actor_display_name,
            at: e.at.toISOString(),
          })),
        },
      };
    },
  });
}
