import type { ChannelSender, EndpointConfig, FetchLike, SendOutcome, WebhookPayload } from "@crm/notify";

import { FcmClient, InvalidServiceAccountError, parseServiceAccount, type FcmResult } from "./fcm.js";
import { isPushLocale, pushText, type PushLocale } from "./titles.js";

/**
 * The push channel, behind @crm/notify's `ChannelSender` seam (docs/ADR-0006).
 *
 * The seam's shape is kept exactly: `send(payload, endpoint)`, where the endpoint is the
 * DESTINATION and the name of the environment variable holding the credential. For a push the
 * destination is a device token (`url` is `fcm:<token>`) and the credential is a Google
 * service-account key. That is the webhook sender's arrangement — the secret is read by name
 * at send time and never stored — applied to the one channel whose credential is a key file.
 *
 * WHAT IT READS FROM THE PAYLOAD IS THE WHOLE PRIVACY ARGUMENT, so it is listed: `kind` (to
 * choose a fixed title), `notificationId` (so the app can open it) and `payload.locale` (the
 * reader's chosen language, else the device's: dispatch.ts decides). It never reads `subject`, `body`, `recipient` or any other key of
 * `payload` — a subject names a doctor, a body names a lot, and a push is shown on a lock
 * screen after travelling through Google and Apple. `sender.test.ts` proves it by handing this
 * a payload full of personal data and reading the bytes that leave.
 *
 * Because of that, this sender is safe behind EITHER dispatcher: the push queue built for it
 * (`dispatch.ts`), or the endpoint dispatcher if a deployment ever routed a channel to it.
 */

export const PUSH_CHANNEL = "push";
export const PUSH_URL_PREFIX = "fcm:";
/** The environment variable the scheduler reads the key from, unless told otherwise. */
export const DEFAULT_PUSH_SECRET_ENV = "FCM_SERVICE_ACCOUNT_JSON";
/** How long FCM should hold a push for a phone that is off. A notification is news for a day. */
export const PUSH_TTL_SECONDS = 86_400;

/** A send outcome that can also say the device is gone for good. */
export interface PushOutcome extends SendOutcome {
  readonly deviceGone?: "unregistered" | "rejected";
}

export interface PushSenderOptions {
  readonly fetch: FetchLike;
  /** Reads the credential by variable name. Injected so a test need not mutate process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** FCM's base URL, for a test double or the emulator. */
  readonly endpoint?: string;
  /** A project id that overrides the key file's own, for a key shared across projects. */
  readonly projectId?: string;
}

/** The FCM data map the app reads when the push is tapped. Strings only, ids only. */
export function pushData(notificationId: string, kind: string): Record<string, string> {
  return { notificationId, kind, route: `/push/${notificationId}` };
}

export class PushSender implements ChannelSender {
  readonly channel = PUSH_CHANNEL;
  /** One client per credential, so the access token is cached across sends. */
  private readonly clients = new Map<string, FcmClient>();

  constructor(private readonly opts: PushSenderOptions) {}

  private client(raw: string): FcmClient {
    let client = this.clients.get(raw);
    if (client === undefined) {
      client = new FcmClient({
        account: parseServiceAccount(raw, this.opts.projectId),
        fetch: this.opts.fetch,
        ...(this.opts.now !== undefined ? { now: this.opts.now } : {}),
        ...(this.opts.timeoutMs !== undefined ? { timeoutMs: this.opts.timeoutMs } : {}),
        ...(this.opts.endpoint !== undefined ? { endpoint: this.opts.endpoint } : {}),
      });
      this.clients.set(raw, client);
    }
    return client;
  }

  async send(payload: WebhookPayload, endpoint: EndpointConfig): Promise<PushOutcome> {
    if (!endpoint.url.startsWith(PUSH_URL_PREFIX) || endpoint.url.length <= PUSH_URL_PREFIX.length) {
      return { kind: "dead", error: `a push destination is ${PUSH_URL_PREFIX}<token>, not something else` };
    }
    const token = endpoint.url.slice(PUSH_URL_PREFIX.length);

    const env = this.opts.env ?? process.env;
    const raw = env[endpoint.secretEnv];
    if (raw === undefined || raw === "") {
      // Dead rather than retried, the webhook sender's rule: a missing credential is a
      // configuration fault that will still be missing in ten minutes. The scheduler only
      // starts the push queue when the variable is set, so this is a narrow window.
      return { kind: "dead", error: `${endpoint.secretEnv} is not set in this process, so no push can be sent` };
    }
    let client: FcmClient;
    try {
      client = this.client(raw);
    } catch (err) {
      if (err instanceof InvalidServiceAccountError) return { kind: "dead", error: err.message };
      throw err;
    }

    const locale: PushLocale = isPushLocale(payload.payload["locale"]) ? payload.payload["locale"] : "en";
    const text = pushText(payload.kind, locale);
    const result: FcmResult = await client.send({
      token,
      title: text.title,
      body: text.body,
      data: pushData(payload.notificationId, payload.kind),
      ttlSeconds: PUSH_TTL_SECONDS,
    });
    if (result.kind === "delivered") return { kind: "delivered", status: result.status };
    return {
      kind: result.kind,
      error: result.error,
      ...(result.status !== undefined ? { status: result.status } : {}),
      ...(result.deviceGone !== undefined ? { deviceGone: result.deviceGone } : {}),
    };
  }
}
