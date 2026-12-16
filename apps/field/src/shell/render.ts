import { summariseOutbox } from "@crm/client";

import { captureFormDraft, restoreFormDraft } from "../app/draft.js";
import { state } from "../app/state.js";
import { LOCALE_CODES, locale, LOCALES, setLocale } from "../i18n/index.js";
import { here, href, matchRoute, tabs, type RouteContext } from "../router.js";
import { actions, notice, page, section } from "../ui/components.js";
import { escapeHtml } from "../ui/html.js";
import { t, th } from "./i18n.js";
import { slots } from "./slots.js";

/**
 * The app shell: one function that turns `state` and the current route into the page.
 *
 * STILL ONE RENDER, deliberately. Everything below `#app` is rebuilt from state on every change,
 * as the single-file app did — it is a list and a form on a phone, and the cost that matters
 * (losing what the rep typed, or the signature on a canvas) is handled once, here, rather than
 * per screen: `beforeRender` hooks snapshot what lives only in the DOM, `captureFormDraft`
 * keeps every form's typing, and `restoreFormDraft` puts it back.
 *
 * What a signed-in screen is, top to bottom:
 *   header (name, who, online/offline, stopped, language)
 *   tab bar (fixed to the bottom on a phone, under the header on a wide screen)
 *   the flash message, then the "syncing has stopped" notice if it applies
 *   banners (the sync status)
 *   an open takeover form, OR the route's own content
 */
const root = (): HTMLElement => {
  const el = document.getElementById("app");
  if (el === null) throw new Error("the page has no #app to render into");
  return el;
};

/** Which route's `load` has run, so it runs once per visit rather than once per render. */
let loadedFor: string | null = null;

export function render(): void {
  const now = Date.now();
  // BEFORE the DOM goes. Synchronous, because anything async would resolve after the
  // elements it was reading had been replaced.
  for (const hook of slots.beforeRender()) hook();
  captureFormDraft();
  const el = root();
  el.setAttribute("aria-busy", state.phase === "booting" ? "true" : "false");

  if (state.phase === "booting") {
    el.innerHTML = `<p class="booting">${th("starting")}</p>`;
    return;
  }
  if (state.phase === "fatal") {
    el.innerHTML = section({
      heading: th("fatalHeading"),
      body: `${notice("error", escapeHtml(state.message?.text ?? t("fatalUnknown")))}${notice("note", th("fatalNote"))}`,
    });
    return;
  }

  const parts: string[] = [renderHeader()];
  if (state.phase === "ready") parts.push(renderTabBar());

  if (state.message !== null) {
    parts.push(notice(state.message.kind, escapeHtml(state.message.text)));
  }

  if (state.blocked !== null) {
    // The one condition that is not a transient failure: the ERP deleted this tenant.
    // Said plainly, with the queue frozen, because retrying is what the API asked this
    // client not to do.
    const summary = summariseOutbox(state.outbox, now);
    parts.push(
      section({
        heading: th("blockedHeading"),
        body: `${notice("error", escapeHtml(state.blocked))}${notice("note", th("blockedNote", { count: summary.blocked }))}`,
      }),
    );
  }

  if (state.phase === "login") {
    const login = slots.loginScreen();
    if (login !== null) parts.push(login.render());
    el.innerHTML = parts.join("");
    wireShell(el);
    login?.wire();
    return;
  }

  for (const banner of slots.banners()) parts.push(banner.render(now));

  const takeover = slots.takeovers().find((x) => x.isOpen());
  const at = here();
  const match = matchRoute(at.path);
  const ctx: RouteContext = { params: match?.params ?? {}, query: at.query, path: at.path, now };
  if (takeover !== undefined) {
    parts.push(takeover.render(now));
  } else if (match === null) {
    parts.push(
      section({
        heading: th("notFoundHeading"),
        body: `${notice("note", th("notFoundBody", { path: at.path }))}${actions(`<a class="button secondary" href="#/">${th("goHome")}</a>`)}`,
      }),
    );
  } else {
    const title = match.route.title?.();
    parts.push(page({ ...(title !== undefined ? { title } : {}), body: match.route.render(ctx) }));
  }

  el.innerHTML = parts.join("");
  wireShell(el);
  for (const wire of slots.wires()) wire.wire(el);
  if (takeover === undefined && match !== null) match.route.wire?.(ctx, el);
  // After the DOM is back and before the rep can type into it.
  restoreFormDraft();

  // A route's data is fetched when it is entered, not on every render.
  const key = `${at.path}?${at.query.toString()}`;
  if (match !== null && loadedFor !== key) {
    loadedFor = key;
    if (match.route.load !== undefined) void match.route.load(ctx);
  }
}

function renderHeader(): string {
  const other = LOCALE_CODES.find((code) => code !== locale()) ?? "en";
  const otherInfo = LOCALES[other];
  // The switch is labelled in the language it switches TO, and marked as that language, so a
  // reader who cannot read the current one can still find their own.
  const switcher = `<button type="button" id="locale-toggle" class="secondary locale" lang="${otherInfo.code}" dir="${otherInfo.dir}"
      data-locale="${otherInfo.code}" aria-label="${escapeHtml(t("switchLanguageTo", { language: otherInfo.label }))}">${escapeHtml(otherInfo.label)}</button>`;
  return `<header class="bar">
    <h1>${th("appName")}</h1>
    ${state.me !== null ? `<span class="who">${escapeHtml(state.me.displayName)}</span>` : ""}
    <span class="pill ${state.online ? "online" : "offline"}">${state.online ? th("online") : th("offline")}</span>
    ${state.blocked !== null ? `<span class="pill blocked">${th("stopped")}</span>` : ""}
    ${switcher}
  </header>`;
}

/**
 * The tabs. Not a list (`ul`/`li`): the browser gate counts list items on the page and a tab bar
 * is navigation, not content. `aria-current` marks where the rep is.
 */
function renderTabBar(): string {
  const path = here().path;
  const items = tabs().map((route) => {
    const tab = route.tab;
    if (tab === undefined) return "";
    const active = route.path === "/" ? path === "/" : path === route.path || path.startsWith(`${route.path}/`);
    return `<a class="tab" href="${href(route.path)}"${active ? ` aria-current="page"` : ""}>
      <span class="tab-icon" aria-hidden="true">${tab.icon}</span><span class="tab-label">${escapeHtml(tab.label())}</span>${renderTabBadge(route.path)}</a>`;
  });
  return `<nav class="tabbar" aria-label="${escapeHtml(t("navLabel"))}">${items.join("")}</nav>`;
}

/**
 * The badges on one tab, summed. A visible digit and a spoken sentence: the digit is
 * `aria-hidden` and the sentence is what a screen reader reads, because "3" alone after
 * "More" says nothing about what there are three of.
 */
export function renderTabBadge(tabPath: string): string {
  const badges = slots.tabBadges().filter((b) => b.tabPath === tabPath);
  let total = 0;
  const labels: string[] = [];
  for (const badge of badges) {
    const count = badge.count();
    if (count === null || count <= 0) continue;
    total += count;
    labels.push(badge.label(count));
  }
  if (total === 0) return "";
  const shown = total > 99 ? "99+" : String(total);
  return `<span class="tab-badge" aria-hidden="true">${escapeHtml(shown)}</span><span class="visually-hidden">${escapeHtml(labels.join(", "))}</span>`;
}

function wireShell(el: HTMLElement): void {
  el.querySelector<HTMLButtonElement>("#locale-toggle")?.addEventListener("click", (event) => {
    const code = (event.currentTarget as HTMLButtonElement).dataset["locale"];
    if (code === "en" || code === "ar") setLocale(code);
  });
}
