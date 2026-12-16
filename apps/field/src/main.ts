import "./screens/registry.js";

import { completeLogin, isExpired, readCallback, sessionStorageAuth } from "./auth.js";
import { t } from "./app/i18n.js";
import { runtime } from "./app/runtime.js";
import { state } from "./app/state.js";
import { adoptSession, drain, refreshReference } from "./app/sync.js";
import { loadConfig } from "./config.js";
import { applyDocumentLocale, onLocaleChange } from "./i18n/index.js";
import { indexedDbStore, openDatabase } from "./idb.js";
import { startRouter } from "./router.js";
import {
  completeCompanyCallback,
  ensureFreshSession,
  keepsExpiredSession,
  oidcParams,
  startSessionKeeper,
} from "./screens/auth/index.js";
import { startNativeShell } from "./screens/device/native-shell.js";
import { isNative } from "./native/bridge.js";
import { clearSession, readSession } from "./session-store.js";
import { render } from "./shell/render.js";
import { ApiTransport } from "./transport.js";

declare const __API_BASE_URL__: string;

/**
 * Boot: open the device's database, adopt this rep's cache, find out who is signed in, and
 * start the router. Nothing else lives here — screens are under `screens/<area>/`, the shell
 * under `shell/`, the two loops every screen depends on in `app/sync.ts`. See README.md.
 *
 * Hand-rolled rather than framework-rendered, and the reason is the same one that drove the
 * rest of this repo to zero runtime dependencies: every library here would ship to a phone on
 * a rural 3G connection, and each screen is a list and a form. State lives in plain objects,
 * `render()` rebuilds from them, and the offline behaviour that actually matters lives in
 * `@crm/client` where it is tested without a browser.
 *
 * What the UI owes the rep, and the whole reason it is not just a form:
 *   - it never claims a visit is filed when it is queued;
 *   - it says how stale the account list is, rather than implying it is live;
 *   - a refused visit stays on screen with the server's own sentence attached.
 */
async function boot(): Promise<void> {
  applyDocumentLocale();
  onLocaleChange(() => render());
  render();

  try {
    state.config = await loadConfig(fetch, __API_BASE_URL__);
  } catch (err) {
    state.phase = "fatal";
    state.message = { kind: "error", text: t("configUnreadable", { detail: (err as Error).message }) };
    render();
    return;
  }

  let store;
  try {
    store = indexedDbStore(await openDatabase());
  } catch (err) {
    // Fatal, and said so. An app that runs without its local database would accept a
    // visit and lose it on the next navigation, which is worse than refusing to start.
    state.phase = "fatal";
    state.message = { kind: "error", text: (err as Error).message };
    render();
    return;
  }
  runtime.store = store;

  state.outbox = await store.readOutbox();
  if (state.outbox.some((e) => e.state === "blocked")) {
    state.blocked = state.outbox.find((e) => e.state === "blocked")?.lastReason ?? t("syncStoppedDefault");
  }
  const cached = await store.readCache();
  // WHOSE CACHE IS IT. A device is shared, and the cache holds one rep's identity, their
  // accounts, their stock and the transfers addressed to them. Adopting it for whoever
  // signs in next is wrong in two directions at once: it shows one rep another rep's
  // round, and `authorId()` would stamp anything recorded with the wrong
  // `repProfileId` — the exact misattribution the queue's author field exists to stop,
  // arriving through the cache instead of the queue. So it is adopted only when the
  // stored session says it was fetched for this session's rep, and a session that has
  // never reached `/v1/me` has no claim on it at all.
  const sessionOnDisk = readSession();
  const cacheIsOurs =
    cached !== null &&
    sessionOnDisk !== null &&
    sessionOnDisk.repProfileId !== undefined &&
    sessionOnDisk.repProfileId === cached.me.repProfileId;
  if (cached !== null && cacheIsOurs) {
    state.me = cached.me;
    state.accounts = cached.accounts;
    // `?? []` rather than a required field: a cache written before holdings existed is
    // still a usable cache, and refusing it would lose a rep's accounts on an upgrade.
    state.holdings = cached.holdings ?? [];
    state.issues = cached.issues ?? [];
    state.units = cached.units ?? [];
    state.incoming = cached.incoming ?? [];
    state.recallable = cached.recallable ?? [];
    state.peers = cached.peers ?? [];
    state.counts = cached.counts ?? [];
    state.obligations = cached.obligations ?? [];
    state.failedErpWrites = cached.failedErpWrites ?? [];
    state.warehouses = cached.warehouses ?? [];
    state.policy = cached.policy ?? null;
    state.policyChanges = cached.policyChanges ?? [];
    state.roles = cached.roles ?? [];
    state.cachedAt = cached.fetchedAt;
  }

  const config = state.config;
  runtime.transport = new ApiTransport({
    baseUrl: config.apiBaseUrl,
    accessToken: () => state.session?.accessToken ?? null,
    tenantId: () => state.session?.tenantId ?? null,
  });

  // The router starts before the session is settled so a deep link (`#/samples`) survives a
  // sign-in: the hash is kept, and the shell renders that route once the phase is `ready`.
  startRouter(() => render());

  // The native app (ADR-0006): its sign-in comes back to a URL scheme rather than this page,
  // so the listeners go on before anything decides whether somebody is signed in, and a cold
  // start by that redirect completes the login here.
  try {
    await startNativeShell();
  } catch (err) {
    state.message = { kind: "warn", text: (err as Error).message };
  }

  // A company sign-in this app started (docs/ADR-0007) comes back with a `state` only this
  // device holds. Asked first, so it is never mistaken for the external provider's callback.
  if (await completeCompanyCallback(location.search)) {
    startSessionKeeper();
    return;
  }

  // A callback from the identity provider, before anything else decides we are logged out.
  const callback = readCallback(location.search);
  if (callback.code !== undefined || callback.error !== undefined) {
    try {
      const session = await completeLogin(oidcParams(config), callback, { storage: sessionStorageAuth() });
      history.replaceState(null, "", new URL("./", location.href).toString());
      adoptSession(session);
      return;
    } catch (err) {
      state.phase = "login";
      state.message = { kind: "error", text: (err as Error).message };
      render();
      return;
    }
  }

  const existing = readSession();
  if (existing !== null && (!isExpired(existing, Date.now()) || keepsExpiredSession(existing))) {
    // A CRM session whose ten-minute access token has lapsed is still a session: its refresh
    // token renews it when there is signal, and until then the app opens on its cache.
    state.session = existing;
    state.phase = "ready";
    render();
    void ensureFreshSession()
      .then((outcome) => (outcome === "ended" ? undefined : refreshReference()))
      .then(() => drain({ manual: false }));
  } else {
    if (existing !== null) clearSession();
    state.phase = "login";
    render();
  }

  startSessionKeeper();
  window.addEventListener("online", () => {
    state.online = true;
    render();
    void ensureFreshSession().then(() => drain({ manual: false, revive: true }));
  });
  window.addEventListener("offline", () => {
    state.online = false;
    render();
  });
  // A rep locks the phone mid-round and comes back in signal. Nothing else would notice.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void ensureFreshSession().then(() => drain({ manual: false }));
  });

  // Not in the native app: its files are inside the app package already, and a service worker in
  // a WebView would cache API answers under the app's own scheme with nothing to gain.
  if ("serviceWorker" in navigator && !isNative()) {
    navigator.serviceWorker.register("./sw.js").catch(() => {
      // No service worker means no offline shell, which is worth knowing but not worth
      // blocking on: the outbox is IndexedDB and works either way.
      state.message = { kind: "warn", text: t("noOfflineShell") };
      render();
    });
  }
}

void boot();
