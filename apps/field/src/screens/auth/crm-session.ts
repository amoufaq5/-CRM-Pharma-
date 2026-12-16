import { challengeFor, randomVerifier, type Session } from "../../auth.js";
import { readSession, writeSession } from "../../session-store.js";
import { SignInClient, sessionFromTokens } from "./signin-api.js";

/**
 * Keeping a CRM session alive, and finishing a company sign-in that came back to the app.
 *
 * ACCESS TOKENS LIVE TEN MINUTES; the refresh token is what lets a rep stay signed in for
 * weeks without the access token being worth stealing. Refreshing is SINGLE-FLIGHT and
 * re-reads storage before it starts, because the server treats a refresh token as single-use:
 * two tabs refreshing with the same one would look exactly like a stolen token being replayed,
 * and the server would end the session (0100's reuse detection). The server forgives a second
 * use within ten seconds — answering 409 with no tokens — and when that happens this reads the
 * session the other request stored rather than signing the rep out.
 *
 * OFFLINE IS NOT SIGNED OUT. A network failure leaves the session exactly as it was: the queue
 * waits, and the next refresh happens when the phone has signal again.
 */

export type RefreshOutcome = "refreshed" | "still_valid" | "no_refresh_token" | "ended" | "offline";

export interface SessionDeps {
  readonly client: SignInClient;
  readonly read: () => Session | null;
  readonly write: (session: Session) => void;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
}

/** Refresh when less than this much is left, so a request never leaves with a dying token. */
export const REFRESH_AHEAD_MS = 2 * 60_000;

let inFlight: Promise<{ outcome: RefreshOutcome; session: Session | null }> | null = null;

export function refreshSession(deps: SessionDeps, force = false): Promise<{ outcome: RefreshOutcome; session: Session | null }> {
  if (inFlight !== null) return inFlight;
  inFlight = (async () => {
    const now = deps.now?.() ?? Date.now();
    const current = deps.read();
    if (current === null) return { outcome: "ended" as const, session: null };
    if (current.refreshToken === undefined) return { outcome: "no_refresh_token" as const, session: current };
    if (!force && current.expiresAt - now > REFRESH_AHEAD_MS) return { outcome: "still_valid" as const, session: current };

    const answer = await deps.client.refresh(current.refreshToken);
    if (answer.kind === "network") return { outcome: "offline" as const, session: current };
    if (answer.kind === "ok") {
      const next = sessionFromTokens(answer.value, now);
      deps.write(next);
      return { outcome: "refreshed" as const, session: next };
    }
    if (answer.status === 409) {
      // Another tab or request used this token a moment ago; its answer is in storage soon.
      await (deps.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(800);
      const reread = deps.read();
      if (reread !== null && reread.refreshToken !== current.refreshToken) return { outcome: "refreshed" as const, session: reread };
      return { outcome: "offline" as const, session: current };
    }
    return { outcome: "ended" as const, session: null };
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

export function browserSessionDeps(baseUrl: string): SessionDeps {
  return { client: new SignInClient(baseUrl), read: () => readSession(), write: (s) => writeSession(s) };
}

// ---- a company sign-in, in a browser ---------------------------------------------------------

const PENDING_KEY = "crm.signin.sso";

interface PendingSso {
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly company: string;
}

export interface PendingStore {
  get(): string | null;
  set(value: string): void;
  clear(): void;
}

export function sessionStoragePending(): PendingStore {
  return {
    get: () => {
      try {
        return sessionStorage.getItem(PENDING_KEY);
      } catch {
        return null;
      }
    },
    set: (v) => {
      try {
        sessionStorage.setItem(PENDING_KEY, v);
      } catch {
        /* a blocked storage cannot finish the round trip; the sign-in then simply fails */
      }
    },
    clear: () => {
      try {
        sessionStorage.removeItem(PENDING_KEY);
      } catch {
        /* nothing to undo */
      }
    },
  };
}

/**
 * Starts a company sign-in: a fresh PKCE verifier and state, kept on this device, and the URL
 * to send the browser to. The API, not this app, talks to the company's identity provider;
 * this app only proves at the end that it is the one that started.
 */
export async function beginCompanySignIn(
  client: SignInClient,
  company: string,
  redirectUri: string,
  store: PendingStore,
): Promise<string> {
  const verifier = randomVerifier();
  const state = randomVerifier();
  const pending: PendingSso = { state, verifier, redirectUri, company };
  store.set(JSON.stringify(pending));
  return client.ssoStartUrl({ company, redirectUri, state, codeChallenge: await challengeFor(verifier) });
}

export type CompanyCallback =
  | { readonly kind: "not_ours" }
  | { readonly kind: "signed_in"; readonly session: Session }
  | { readonly kind: "failed"; readonly detail: string };

/**
 * Finishes a company sign-in if THIS app started it. A callback whose `state` is not the one
 * stored here is not ours — it may be the external identity provider's own flow — and is left
 * alone, which is what keeps the two sign-ins from stealing each other's callbacks.
 */
export async function completeCompanySignIn(
  client: SignInClient,
  search: string,
  store: PendingStore,
): Promise<CompanyCallback> {
  const params = new URLSearchParams(search);
  const raw = store.get();
  if (raw === null) return { kind: "not_ours" };
  let pending: PendingSso;
  try {
    pending = JSON.parse(raw) as PendingSso;
  } catch {
    store.clear();
    return { kind: "not_ours" };
  }
  if (params.get("state") !== pending.state) return { kind: "not_ours" };
  store.clear();
  const error = params.get("error");
  if (error !== null) return { kind: "failed", detail: params.get("error_description") ?? error };
  const code = params.get("code");
  if (code === null) return { kind: "failed", detail: "no code" };
  const answer = await client.redeemCode(code, pending.verifier, pending.redirectUri);
  if (answer.kind === "ok") return { kind: "signed_in", session: sessionFromTokens(answer.value) };
  return { kind: "failed", detail: answer.detail };
}
