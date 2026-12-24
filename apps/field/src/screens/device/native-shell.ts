import { beginLogin, completeLogin } from "../../auth.js";
import type { FieldConfig } from "../../config.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { adoptSession, drain, refreshReference } from "../../app/sync.js";
import { locale } from "../../i18n/index.js";
import { App, Browser, PushNotifications, isNative, nativePlatform } from "../../native/bridge.js";
import { callbackFromUrl, localStorageAuth } from "../../native/oidc.js";
import { installationId, registrationPath, routeForPush } from "../../native/push.js";
import { forgetPlaceCaches } from "../../app/device-caches.js";
import { clearSession } from "../../session-store.js";
import { render } from "../../shell/render.js";
import { say } from "../../ui/toast.js";
import { oidcParams } from "../auth/login.js";
import { ensureFreshSession } from "../auth/session-keeper.js";
import { loadPolicy } from "./policy-sync.js";
import { device } from "./state.js";
import { t } from "./i18n.js";

/**
 * The native shell's half of the app (ADR-0006): sign-in through the system browser, push
 * registration, what a tapped push opens, and catching up when the app comes back to the front.
 * Every function here is a no-op in a browser.
 */

let pendingToken: string | null = null;

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Called once from boot. Installs the listeners; completes a login the app was cold-started by. */
export async function startNativeShell(): Promise<void> {
  if (!isNative()) return;
  const store = storage();
  if (store !== null) device.installation = installationId(store);

  await App.addListener("appUrlOpen", ({ url }) => void handleOpenedUrl(url));
  // A rep locks the phone mid-round and comes back in signal: send what is queued and, if the
  // reference data is getting old, read it again.
  // The CRM's own session (ADR-0007) renews its ten-minute access token first, as the web app's
  // `online` and `visibilitychange` listeners do, so a phone woken after an hour does not send
  // its queue with a token the API will refuse.
  await App.addListener("resume", () => {
    if (state.phase !== "ready") return;
    void ensureFreshSession().then((outcome) => {
      if (outcome === "ended") return;
      void drain({ manual: false, revive: true });
      void refreshReference().then(() => loadPolicy());
    });
  });

  await PushNotifications.addListener("registration", ({ value }) => void sendRegistration(value));
  await PushNotifications.addListener("registrationError", ({ error }) => {
    device.push = { kind: "unavailable", detail: error };
    render();
  });
  await PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
    const route = routeForPush(notification.data);
    if (route !== null) location.hash = `#${route}`;
  });
  // Android 8+: a notification needs a channel, and the server names `crm_default`.
  await PushNotifications.createChannel?.({ id: "crm_default", name: "CrossEngin CRM", importance: 4 }).catch(() => undefined);

  const launch = await App.getLaunchUrl().catch(() => undefined);
  if (launch?.url !== undefined) await handleOpenedUrl(launch.url);
}

async function handleOpenedUrl(url: string): Promise<void> {
  const config = state.config;
  if (config === null) return;
  const params = oidcParams(config);
  const callback = callbackFromUrl(url, params.redirectUri);
  if (callback === null) return;
  await Browser.close().catch(() => undefined);
  try {
    const session = await completeLogin(params, callback, { storage: localStorageAuth() });
    adoptSession(session);
  } catch (err) {
    state.phase = "login";
    state.message = { kind: "error", text: (err as Error).message };
    render();
  }
}

/** The login button, in the app: the system browser, never the WebView. */
export async function nativeSignIn(config: FieldConfig): Promise<void> {
  const url = await beginLogin(oidcParams(config), { storage: localStorageAuth() });
  await Browser.open({ url, presentationStyle: "popover" });
}

/**
 * Register this phone once per session. Run from a wire, so it happens after any sign-in —
 * boot's, the login screen's, a cold start's — without each of them having to remember to.
 */
export async function ensurePush(): Promise<void> {
  if (!isNative()) {
    device.push = { kind: "web" };
    return;
  }
  const session = state.session;
  if (session === null || device.pushAttemptedFor === session.accessToken) return;
  device.pushAttemptedFor = session.accessToken;
  device.push = { kind: "registering" };
  try {
    let permission = (await PushNotifications.checkPermissions()).receive;
    if (permission === "prompt" || permission === "prompt-with-rationale") {
      permission = (await PushNotifications.requestPermissions()).receive;
    }
    if (permission !== "granted") {
      device.push = { kind: "denied" };
      render();
      return;
    }
    await PushNotifications.register();
  } catch (err) {
    device.push = { kind: "unavailable", detail: (err as Error).message };
    render();
  }
}

async function sendRegistration(token: string): Promise<void> {
  pendingToken = token;
  const platform = nativePlatform();
  const transport = runtime.transport;
  const installation = device.installation;
  if (platform === null || transport === null || installation === null || state.session === null) return;
  if (!state.online) {
    device.push = { kind: "offline" };
    render();
    return;
  }
  const result = await transport.request("PUT", registrationPath(installation), { platform, token, locale: locale() });
  if (result.kind === "ok") {
    pendingToken = null;
    device.push = { kind: "registered", at: Date.now() };
  } else if (result.kind === "network") {
    device.push = { kind: "offline" };
  } else {
    device.push = { kind: "failed", detail: result.detail ?? `HTTP ${result.status}` };
  }
  render();
}

/** A token that arrived offline is sent when the network comes back. */
export function retryPendingRegistration(): void {
  if (pendingToken !== null) void sendRegistration(pendingToken);
}

/** Forget the push attempt, so the Try again button and a new sign-in register afresh. */
export function resetPush(): void {
  device.pushAttemptedFor = null;
}

/**
 * Sign out: the server stops sending this rep's pushes to this phone, then the session goes.
 * What is queued stays queued — the outbox is per author, so it waits for this rep's next
 * sign-in and is never sent under anybody else's name.
 */
export async function signOut(): Promise<void> {
  const transport = runtime.transport;
  const installation = device.installation;
  let reached = true;
  if (isNative() && transport !== null && installation !== null) {
    const result = state.online ? await transport.request("DELETE", registrationPath(installation)) : null;
    reached = result !== null && result.kind === "ok";
  }
  clearSession();
  // The places this rep's territory had, kept for offline, go with the session (docs/ADR-0026).
  forgetPlaceCaches();
  state.session = null;
  state.phase = "login";
  device.pushAttemptedFor = null;
  device.devices = null;
  say("good", reached ? t("signedOut") : t("signedOutOffline"));
  render();
}
