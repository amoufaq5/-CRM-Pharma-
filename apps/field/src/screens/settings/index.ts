import { send } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { LOCALE_CODES, LOCALES, locale, setLocale, type LocaleCode } from "../../i18n/index.js";
import { href, menuRoutes, registerRoute } from "../../router.js";
import { list, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { icons } from "../../ui/icons.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * The More screen: every route an area listed with `menu`, the language, and who is signed in.
 *
 * It is the place a new screen goes when it does not earn one of the five tabs a phone can
 * fit. An area adds `menu: { order, label }` to its route and appears here; nothing in this
 * file changes.
 */
function renderMenu(): string {
  const items = menuRoutes().map((route) => {
    const menu = route.menu;
    if (menu === undefined) return "";
    const description = menu.description?.();
    return `<li><a class="menu-link grow" href="${href(route.path)}"><span class="name">${escapeHtml(menu.label())}</span>${
      description !== undefined ? `<span class="meta">${escapeHtml(description)}</span>` : ""
    }</a></li>`;
  });
  return section({ heading: th("sectionsHeading"), body: list(items) });
}

function renderLanguage(): string {
  const current = locale();
  // Each choice is written in its own language and marked as such, so a reader who cannot
  // read the current one can still find theirs.
  const buttons = LOCALE_CODES.map((code) => {
    const info = LOCALES[code];
    const active = code === current;
    return `<button type="button" class="${active ? "" : "secondary"}" data-set-locale="${code}" lang="${code}" dir="${info.dir}"
      aria-pressed="${active ? "true" : "false"}">${escapeHtml(info.label)}${active ? ` <span class="meta">(${th("current")})</span>` : ""}</button>`;
  });
  return section({
    heading: th("languageHeading"),
    body: `<div class="actions">${buttons.join("")}</div>${notice("note", th("languageNote"))}`,
  });
}

function renderSignedIn(): string {
  const me = state.me;
  const body =
    me === null
      ? notice("note", th("notKnown"))
      : `<p><strong>${escapeHtml(me.displayName)}</strong></p>
         <p class="meta">${th("territoryCount", { count: me.territories.length })} · ${th("accountCount", { count: me.accountCount })}</p>`;
  return section({ heading: th("signedInHeading"), body });
}

function renderServer(): string {
  const base = state.config?.apiBaseUrl ?? "";
  const shown = base === "" ? th("sameOrigin") : `<bdi dir="ltr">${escapeHtml(base)}</bdi>`;
  return section({ heading: th("serverHeading"), body: `<p class="meta">${shown}</p>` });
}

/**
 * Tells the server the language this person just chose, so the notices it raises for them are
 * written in it (`PUT /v1/me/language`).
 *
 * Only an EXPLICIT choice is sent, never the language a device happened to boot in: a person who
 * never chose keeps the company's default, which an administrator can change for everyone. A
 * failed send leaves the device's choice in place and says the server's notices are unchanged —
 * the two are separate facts and only one of them happened.
 */
export async function sendLanguageChoice(code: LocaleCode): Promise<"sent" | "skipped" | "failed"> {
  if (state.phase !== "ready" || state.session === null) return "skipped";
  const outcome = await send("PUT", "/v1/me/language", { locale: code });
  if (outcome.kind === "ok") return "sent";
  say("warn", t("languageNotSent"));
  return "failed";
}

registerRoute({
  path: "/more",
  area: "settings",
  title: () => t("title"),
  render: () => `${renderMenu()}${renderLanguage()}${renderSignedIn()}${renderServer()}`,
  wire: (_ctx, root) => {
    for (const el of root.querySelectorAll<HTMLButtonElement>("button[data-set-locale]")) {
      el.addEventListener("click", () => {
        const code = el.dataset["setLocale"];
        if (code === "en" || code === "ar") {
          setLocale(code);
          void sendLanguageChoice(code);
        }
      });
    }
  },
  tab: { order: 40, label: () => t("tab"), icon: icons.more },
});
