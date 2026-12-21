import type { Session } from "../../auth.js";
import { state } from "../../app/state.js";
import { adoptSession, setSessionRefresher } from "../../app/sync.js";
import { clearSession } from "../../session-store.js";
import { render } from "../../shell/render.js";
import {
  browserSessionDeps,
  completeCompanySignIn,
  refreshSession,
  sessionStoragePending,
  type RefreshOutcome,
} from "./crm-session.js";
import { login } from "./login.js";
import { t } from "./i18n.js";
import { SignInClient } from "./signin-api.js";

/**
 * The three things boot asks of the sign-in, kept here so `main.ts` gains three calls and no
 * knowledge of how a CRM session works.
 */

function apiBase(): string {
  return state.config?.apiBaseUrl ?? "";
}

/** Signs the rep out of the screen (not the server, which already said the session is over). */
function ended(message: string): void {
  clearSession();
  state.session = null;
  state.phase = "login";
  state.message = { kind: "warn", text: message };
  render();
}

/**
 * Refreshes the CRM session if it is close to expiry, and keeps `state.session` in step with
 * what was stored. Safe to call often: it does nothing while the token has minutes left, and
 * nothing at all for a session with no refresh token (an external identity provider's).
 */
export async function ensureFreshSession(force = false): Promise<RefreshOutcome> {
  if (state.session === null) return "ended";
  const { outcome, session } = await refreshSession(browserSessionDeps(apiBase()), force);
  if (outcome === "refreshed" && session !== null) {
    state.session = session;
  } else if (outcome === "ended" && state.session?.refreshToken !== undefined) {
    ended(t("sessionEnded"));
  }
  return outcome;
}

/**
 * At boot, for a stored session whose access token has expired: a CRM session with a refresh
 * token is kept, and refreshed when there is signal. Answers whether the app may open signed in.
 */
export function keepsExpiredSession(existing: Session): boolean {
  return existing.refreshToken !== undefined;
}

let keeper: ReturnType<typeof setInterval> | null = null;

/** Refreshes ahead of expiry while the app is open. Started once, at boot. */
export function startSessionKeeper(): void {
  if (keeper !== null) return;
  // The outbox tries a refresh before signing the rep out (docs/ADR-0016).
  setSessionRefresher((force) => ensureFreshSession(force));
  keeper = setInterval(() => {
    if (state.phase === "ready" && state.online) void ensureFreshSession();
  }, 30_000);
}

/**
 * A company sign-in that came back to the app (`?code=&state=&iss=`), if THIS app started it.
 * Answers `true` when it handled the callback, so boot does not hand it to the external
 * identity provider's flow.
 */
export async function completeCompanyCallback(search: string): Promise<boolean> {
  const params = new URLSearchParams(search);
  if (!params.has("state")) return false;
  const result = await completeCompanySignIn(new SignInClient(apiBase()), search, sessionStoragePending());
  if (result.kind === "not_ours") return false;
  history.replaceState(null, "", new URL("./", location.href).toString());
  if (result.kind === "signed_in") {
    adoptSession(result.session);
  } else {
    state.phase = "login";
    login.error = t("companySignInFailed", { detail: result.detail });
    render();
  }
  return true;
}
