import { createSign } from "node:crypto";

import type { FetchLike } from "@crm/notify";

/**
 * Firebase Cloud Messaging, HTTP v1, with no SDK.
 *
 * ONE PROVIDER FOR BOTH PLATFORMS. FCM relays to APNs for an iOS device whose app was built
 * with the Firebase SDK and an APNs key uploaded to the Firebase project, so the server talks
 * to one API with one credential and never holds an Apple key. The cost is a dependency on
 * Google for iPhone delivery, which ADR-0006 accepts: the alternative is a second provider,
 * a second credential and a second failure vocabulary for the same push.
 *
 * NO SDK, for the reason the rest of this repo has none: `firebase-admin` pulls in a large
 * dependency tree to make one POST. What it does for us is two things, both here: sign a JWT
 * with the service account's key to get an OAuth access token, and call `messages:send`.
 *
 * CREDENTIALS COME FROM THE ENVIRONMENT, NEVER THE REPOSITORY OR THE DATABASE. The sender reads
 * the service-account JSON from an environment variable it is given the NAME of — the same rule
 * `WebhookSender` applies to its HMAC secret — and nothing below ever puts the key, the access
 * token or the JSON into an error message.
 */

export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
export const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
export const FCM_ENDPOINT = "https://fcm.googleapis.com";

export interface ServiceAccount {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKey: string;
  readonly privateKeyId?: string | undefined;
  readonly tokenUri: string;
}

export class InvalidServiceAccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidServiceAccountError";
  }
}

/**
 * Parses a Google service-account key file. The message on failure names the FIELD that is
 * wrong and never quotes the input, because the input is a private key.
 */
export function parseServiceAccount(raw: string, projectOverride?: string): ServiceAccount {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidServiceAccountError("the FCM service account is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new InvalidServiceAccountError("the FCM service account is not a JSON object");
  }
  const r = parsed as Record<string, unknown>;
  const str = (k: string): string | undefined => (typeof r[k] === "string" && r[k] !== "" ? (r[k] as string) : undefined);
  if (r["type"] !== undefined && r["type"] !== "service_account") {
    throw new InvalidServiceAccountError(`the FCM credential is a ${String(r["type"])}, not a service_account key`);
  }
  const clientEmail = str("client_email");
  const privateKey = str("private_key");
  const projectId = projectOverride ?? str("project_id");
  if (clientEmail === undefined) throw new InvalidServiceAccountError("the FCM service account has no client_email");
  if (privateKey === undefined || !privateKey.includes("PRIVATE KEY")) {
    throw new InvalidServiceAccountError("the FCM service account has no PEM private_key");
  }
  if (projectId === undefined) throw new InvalidServiceAccountError("the FCM service account has no project_id");
  const tokenUri = str("token_uri") ?? DEFAULT_TOKEN_URI;
  if (!/^https:\/\//.test(tokenUri)) throw new InvalidServiceAccountError("the FCM service account's token_uri is not https");
  return { projectId, clientEmail, privateKey, privateKeyId: str("private_key_id"), tokenUri };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** The signed assertion exchanged for an access token (RFC 7523). Exported for the test. */
export function signAssertion(account: ServiceAccount, nowSeconds: number): string {
  const header = { alg: "RS256", typ: "JWT", ...(account.privateKeyId !== undefined ? { kid: account.privateKeyId } : {}) };
  const claims = {
    iss: account.clientEmail,
    scope: FCM_SCOPE,
    aud: account.tokenUri,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = createSign("RSA-SHA256").update(input).sign(account.privateKey);
  return `${input}.${b64url(signature)}`;
}

/** One message to one device token. Only these fields exist, which is part of the privacy rule. */
export interface FcmMessage {
  readonly token: string;
  readonly title: string;
  readonly body: string;
  /** String values only: FCM's `data` map is string to string. */
  readonly data: Readonly<Record<string, string>>;
  /** Seconds the push is worth holding for an offline phone. */
  readonly ttlSeconds: number;
}

export type FcmResult =
  | { readonly kind: "delivered"; readonly status: number }
  | {
      readonly kind: "retry" | "dead";
      readonly status?: number;
      readonly error: string;
      /** FCM's own code, when it gave one: UNREGISTERED, QUOTA_EXCEEDED, … */
      readonly errorCode?: string;
      /**
       * The token will never work again, so the registration must be revoked — not retried
       * and not left live to be retried by the next notification.
       */
      readonly deviceGone?: "unregistered" | "rejected";
    };

export interface FcmClientOptions {
  readonly account: ServiceAccount;
  readonly fetch: FetchLike;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** Overridable for a test double or an emulator; https in production. */
  readonly endpoint?: string;
}

/** The body FCM's v1 API is sent. Exported so a test can read exactly what leaves. */
export function fcmRequestBody(message: FcmMessage): Record<string, unknown> {
  return {
    message: {
      token: message.token,
      notification: { title: message.title, body: message.body },
      data: message.data,
      android: {
        priority: "high",
        ttl: `${message.ttlSeconds}s`,
        notification: { channel_id: "crm_default", tag: message.data["notificationId"] ?? undefined },
      },
      apns: {
        headers: {
          "apns-priority": "10",
          "apns-push-type": "alert",
        },
        payload: { aps: { sound: "default", "thread-id": message.data["kind"] ?? "crm" } },
      },
    },
  };
}

interface CachedToken {
  readonly value: string;
  readonly expiresAt: number;
}

export class FcmClient {
  private cached: CachedToken | null = null;
  private inflight: Promise<string> | null = null;

  constructor(private readonly opts: FcmClientOptions) {}

  get projectId(): string {
    return this.opts.account.projectId;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * An access token, cached until a minute before it expires and shared by concurrent callers.
   * Throws `FcmAuthError` with a message that never contains the key or the token.
   */
  async accessToken(): Promise<string> {
    const now = this.now();
    if (this.cached !== null && this.cached.expiresAt - 60_000 > now) return this.cached.value;
    if (this.inflight !== null) return this.inflight;
    this.inflight = this.fetchToken(now).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** Forgets the cached token, after FCM said it is no longer accepted. */
  invalidate(): void {
    this.cached = null;
  }

  private async fetchToken(now: number): Promise<string> {
    const assertion = signAssertion(this.opts.account, Math.floor(now / 1000));
    let res: { status: number; text(): Promise<string> };
    try {
      res = await this.opts.fetch(this.opts.account.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }).toString(),
      });
    } catch (err) {
      throw new FcmAuthError(`the OAuth token endpoint could not be reached: ${errorText(err)}`, true);
    }
    const text = await res.text().catch(() => "");
    if (res.status < 200 || res.status >= 300) {
      // Google's error body is `{error, error_description}` and carries no secret; it is the
      // one thing that tells an operator the key was revoked rather than mistyped.
      throw new FcmAuthError(`the OAuth token endpoint answered ${res.status}: ${oauthError(text)}`, res.status >= 500 || res.status === 429);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new FcmAuthError("the OAuth token endpoint answered with something that is not JSON", true);
    }
    const token = (body as { access_token?: unknown }).access_token;
    const expiresIn = (body as { expires_in?: unknown }).expires_in;
    if (typeof token !== "string" || token === "") {
      throw new FcmAuthError("the OAuth token endpoint answered without an access_token", false);
    }
    const lifetime = typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : 3600;
    this.cached = { value: token, expiresAt: now + lifetime * 1000 };
    return token;
  }

  async send(message: FcmMessage): Promise<FcmResult> {
    let access: string;
    try {
      access = await this.accessToken();
    } catch (err) {
      if (err instanceof FcmAuthError) {
        return { kind: err.retryable ? "retry" : "dead", error: err.message, errorCode: "OAUTH" };
      }
      throw err;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 10_000);
    const base = this.opts.endpoint ?? FCM_ENDPOINT;
    let res: { status: number; text(): Promise<string> };
    try {
      res = await this.opts.fetch(`${base}/v1/projects/${encodeURIComponent(this.projectId)}/messages:send`, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${access}`,
        },
        body: JSON.stringify(fcmRequestBody(message)),
        signal: controller.signal,
      });
    } catch (err) {
      return { kind: "retry", error: `FCM could not be reached: ${errorText(err)}` };
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text().catch(() => "");
    const result = classifyFcmResponse(res.status, text);
    if (result.kind !== "delivered" && result.errorCode === "UNAUTHENTICATED") this.invalidate();
    return result;
  }
}

export class FcmAuthError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "FcmAuthError";
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function oauthError(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: unknown; error_description?: unknown };
    const parts = [body.error, body.error_description].filter((v): v is string => typeof v === "string");
    return parts.length > 0 ? parts.join(": ").slice(0, 300) : "no detail";
  } catch {
    return "no detail";
  }
}

/**
 * What FCM's answer means for this delivery and for the device.
 *
 * Read from FCM's documented error codes rather than the HTTP status alone, because two of
 * them share a status and mean opposite things: `INVALID_ARGUMENT` is a bad MESSAGE (our bug,
 * dead, the device is fine) unless the detail says the registration TOKEN is bad, and
 * `UNREGISTERED` is a 404 that means the app was uninstalled — the device is gone and every
 * later push to it would be another 404.
 */
export function classifyFcmResponse(status: number, text: string): FcmResult {
  if (status >= 200 && status < 300) return { kind: "delivered", status };

  let code: string | undefined;
  let fcmCode: string | undefined;
  let message = "";
  try {
    const body = JSON.parse(text) as {
      error?: { status?: unknown; message?: unknown; details?: readonly { errorCode?: unknown }[] };
    };
    code = typeof body.error?.status === "string" ? body.error.status : undefined;
    message = typeof body.error?.message === "string" ? body.error.message : "";
    for (const d of body.error?.details ?? []) {
      if (typeof d.errorCode === "string") fcmCode = d.errorCode;
    }
  } catch {
    /* a proxy's HTML error page: classified by status below */
  }
  const errorCode = fcmCode ?? code;
  const error = `FCM answered ${status}${errorCode !== undefined ? ` ${errorCode}` : ""}${message !== "" ? `: ${message.slice(0, 300)}` : ""}`;

  if (errorCode === "UNREGISTERED") return { kind: "dead", status, error, errorCode, deviceGone: "unregistered" };
  // The token was issued for a different Firebase project, so this server can never reach it.
  if (errorCode === "SENDER_ID_MISMATCH") return { kind: "dead", status, error, errorCode, deviceGone: "rejected" };
  if (errorCode === "INVALID_ARGUMENT" && /registration token/i.test(message)) {
    return { kind: "dead", status, error, errorCode, deviceGone: "rejected" };
  }
  if (errorCode === "THIRD_PARTY_AUTH_ERROR") {
    // Rides a 401, and is not ours: Apple (or web push) refused the key uploaded to the Firebase
    // project. A new OAuth token cannot fix it, so it must not be read as the branch below.
    return { kind: "dead", status, error, errorCode };
  }
  if (errorCode === "UNAUTHENTICATED" || status === 401) {
    // Our access token expired early or was revoked; the next attempt mints a new one.
    return { kind: "retry", status, error, errorCode: "UNAUTHENTICATED" };
  }
  if (errorCode === "QUOTA_EXCEEDED" || errorCode === "UNAVAILABLE" || errorCode === "INTERNAL" || status === 429 || status >= 500) {
    return { kind: "retry", status, error, ...(errorCode !== undefined ? { errorCode } : {}) };
  }
  // PERMISSION_DENIED, THIRD_PARTY_AUTH_ERROR (the APNs key on the Firebase project), a bad
  // message: all configuration, all permanent for THIS push, none of them the device's fault.
  return { kind: "dead", status, error, ...(errorCode !== undefined ? { errorCode } : {}) };
}
