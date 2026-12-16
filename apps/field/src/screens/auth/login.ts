import { beginLogin, sessionStorageAuth, type Session } from "../../auth.js";
import type { FieldConfig } from "../../config.js";
import { state } from "../../app/state.js";
import { isNative } from "../../native/bridge.js";
import { nativeSignIn } from "../device/native-shell.js";
import { adoptSession } from "../../app/sync.js";
import { render } from "../../shell/render.js";
import { actions, button, notice, section } from "../../ui/components.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

declare const __DEV_TOKEN_LOGIN__: boolean;

/**
 * The OIDC parameters for this deployment. Shared with boot, which completes the login.
 *
 * The redirect is the app's own directory (`./`), resolved against wherever it is served —
 * same origin behind Caddy, or a native shell's own scheme once it is packaged — and never a
 * hash route, because the identity provider must hand the code back to the page that boots.
 */
export function oidcParams(config: FieldConfig): Parameters<typeof beginLogin>[0] {
  return {
    issuer: config.oidc.issuer,
    clientId: config.oidc.clientId,
    // The native app's redirect is a private-use scheme the identity provider can hand the
    // code back to (ADR-0006); its own page (`capacitor://localhost/`) is one no browser can.
    redirectUri:
      isNative() && config.oidc.nativeRedirectUri !== undefined
        ? config.oidc.nativeRedirectUri
        : new URL("./", location.href).toString(),
    scope: config.oidc.scope,
    ...(config.oidc.audience !== undefined ? { audience: config.oidc.audience } : {}),
  };
}

export function renderLogin(): string {
  const issuer = state.config?.oidc.issuer ?? "";
  const canOidc = issuer !== "";
  const body = canOidc
    ? `${notice("note", th("redirectNote"))}${actions(button({ id: "login", label: th("signIn") }))}`
    : `${notice("warn", th("noIssuer"))}${notice("note", th("noIssuerHelp"))}`;
  const dev = __DEV_TOKEN_LOGIN__
    ? `<div class="dev">
         <strong>${th("devTitle")}</strong> ${th("devBody")}
         <label class="dev-first">${th("devToken")}
           <input id="dev-token" type="text" autocomplete="off" spellcheck="false" placeholder="eyJ…" dir="ltr" />
         </label>
         <label>${th("devTenant")}
           <input id="dev-tenant" type="text" autocomplete="off" spellcheck="false" placeholder="00000000-0000-0000-0000-000000000000" dir="ltr" />
         </label>
         ${actions(button({ id: "dev-login", label: th("devUse"), variant: "secondary" }))}
       </div>`
    : "";
  return section({ heading: th("heading"), body: `${body}${dev}` });
}

export function wireLogin(): void {
  document.getElementById("login")?.addEventListener("click", () => {
    void (async () => {
      const config = state.config;
      if (config === null) return;
      try {
        if (isNative()) {
          await nativeSignIn(config);
          return;
        }
        const url = await beginLogin(oidcParams(config), { storage: sessionStorageAuth() });
        location.assign(url);
      } catch (err) {
        say("error", t("startFailed", { detail: (err as Error).message }));
        render();
      }
    })();
  });

  if (__DEV_TOKEN_LOGIN__) {
    document.getElementById("dev-login")?.addEventListener("click", () => {
      const token = (document.getElementById("dev-token") as HTMLInputElement | null)?.value.trim() ?? "";
      const tenant = (document.getElementById("dev-tenant") as HTMLInputElement | null)?.value.trim() ?? "";
      if (token === "") {
        say("error", t("devPasteFirst"));
        render();
        return;
      }
      // One hour, arbitrarily: a dev token's real expiry is in the token, and this path
      // exists to drive the app in a test rather than to manage a session.
      const session: Session = {
        accessToken: token,
        expiresAt: Date.now() + 3_600_000,
        ...(tenant !== "" ? { tenantId: tenant } : {}),
      };
      adoptSession(session);
    });
  }
}
