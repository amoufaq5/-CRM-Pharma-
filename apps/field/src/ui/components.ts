import { escapeHtml } from "./html.js";
import { th } from "./i18n.js";

/**
 * The UI kit: functions from data to HTML strings, and nothing else.
 *
 * No state, no DOM, no events — a screen renders by joining these, and wires its own buttons
 * after the shell has put the HTML on the page (see `registerWire` in `shell/slots.ts`). Every
 * argument named `html` or `body` is TRUSTED markup the caller built; every argument named
 * `text` is escaped here. Build markup with the translators' `th`, which escapes parameters.
 *
 * The markup is the markup the app has always had — `section > h2`, `ul.list > li > span.grow >
 * span.name + span.meta`, `p.note|warn|error|good`, `div.actions` — because the browser gate
 * drives the app through those selectors. Keep them.
 */

export type Tone = "note" | "warn" | "error" | "good";

/** A screen of an area: an optional title, then its sections. The home screen has no title. */
export function page(opts: { readonly title?: string; readonly body: string }): string {
  return `${opts.title !== undefined ? `<h1 class="page-title">${escapeHtml(opts.title)}</h1>` : ""}${opts.body}`;
}

/** One block: a heading (`h2`, which the stylesheet sets small and quiet) and its contents. */
export function section(opts: { readonly heading?: string; readonly body: string; readonly id?: string }): string {
  return `<section${opts.id !== undefined ? ` id="${escapeHtml(opts.id)}"` : ""}>${
    opts.heading !== undefined ? `<h2>${opts.heading}</h2>` : ""
  }${opts.body}</section>`;
}

/** A sentence in one of four tones. `html` is trusted. */
export function notice(tone: Tone, html: string): string {
  return `<p class="${tone}">${html}</p>`;
}

export function list(items: readonly string[]): string {
  return `<ul class="list">${items.join("")}</ul>`;
}

/**
 * One row: a name, zero or more meta lines, and the row's buttons.
 *
 * `name` and `meta` are trusted HTML. Keep the name to one line of text with no surrounding
 * whitespace: the browser gate compares some names exactly.
 */
export function listItem(opts: {
  readonly name: string;
  readonly meta?: string | readonly string[];
  readonly metaTone?: "error" | "";
  readonly extra?: string;
  readonly actions?: string;
}): string {
  const metas = opts.meta === undefined ? [] : typeof opts.meta === "string" ? [opts.meta] : opts.meta;
  const tone = opts.metaTone === "error" ? " error" : "";
  return `<li><span class="grow"><span class="name">${opts.name}</span>${metas
    .map((m) => `<span class="meta${tone}">${m}</span>`)
    .join("")}${opts.extra ?? ""}</span>${opts.actions ?? ""}</li>`;
}

export interface ButtonOptions {
  /** Trusted HTML — usually `th(...)`. */
  readonly label: string;
  readonly id?: string;
  /** `data-*` attributes: `{ visit: id }` renders `data-visit="…"`, escaped. */
  readonly data?: Readonly<Record<string, string>>;
  readonly variant?: "primary" | "secondary";
  readonly disabled?: boolean;
  /**
   * Default `button`. A `<button>` inside a form with no type submits the form — the app has
   * shipped that defect twice — so the kit makes `submit` the thing you have to ask for.
   */
  readonly type?: "button" | "submit";
}

export function button(opts: ButtonOptions): string {
  const attrs: string[] = [`type="${opts.type ?? "button"}"`];
  if (opts.id !== undefined) attrs.push(`id="${escapeHtml(opts.id)}"`);
  if (opts.variant === "secondary") attrs.push(`class="secondary"`);
  for (const [name, value] of Object.entries(opts.data ?? {})) {
    attrs.push(`data-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${escapeHtml(value)}"`);
  }
  if (opts.disabled === true) attrs.push("disabled");
  return `<button ${attrs.join(" ")}>${opts.label}</button>`;
}

export function actions(...buttons: readonly string[]): string {
  return `<div class="actions">${buttons.join("")}</div>`;
}

/** A labelled control. `label` and `control` are trusted HTML. */
export function field(label: string, control: string): string {
  return `<label>${label}${control}</label>`;
}

// ---- the four states every data screen has ------------------------------------

export function loadingState(): string {
  return `<p class="booting" role="status">${th("loading")}</p>`;
}

export function emptyState(html: string = th("empty")): string {
  return `<p class="note empty">${html}</p>`;
}

/** Something failed. `retryId`, when given, is the id of a retry button the screen wires. */
export function errorState(html: string, retryId?: string): string {
  return section({
    heading: th("errorHeading"),
    body: `${notice("error", html)}${
      retryId !== undefined ? actions(button({ id: retryId, label: th("retry"), variant: "secondary" })) : ""
    }`,
  });
}

export function offlineState(): string {
  return section({ heading: th("offlineHeading"), body: notice("note", th("offlineBody")) });
}
