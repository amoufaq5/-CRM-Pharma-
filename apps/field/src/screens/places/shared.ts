import { captureFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatNumber } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { distanceParts, mapsUrl } from "./model.js";

/**
 * What every screen of the places area shares: one call to the server, a position from the
 * device, and the way a distance and a map link are written.
 *
 * The places screens write to the server directly when there is a connection. Without one (or
 * when a send fails on the network), a pin, a new pharmacy and a doctor-to-pharmacy link are
 * queued in the outbox instead (offline.ts, docs/ADR-0020), carrying what the device showed at
 * the time, and the server decides each against the register as it is when it arrives: a pin
 * somebody else set meanwhile wins and the queued one is refused with that reason, shown on the
 * device. Every other write here (deciding a move, an administrator's changes) needs a
 * connection and says so; reading a doctor's nearby list is cached for offline (doctor.ts).
 */

export type Answer<T> = { readonly ok: true; readonly status: number; readonly body: T } | { readonly ok: false; readonly text: string; readonly status: number | null };

export async function call<T>(method: string, path: string, body?: unknown): Promise<Answer<T>> {
  const transport = runtime.transport;
  if (transport === null) return { ok: false, text: t("noNetwork"), status: null };
  const result = await transport.request(method, path, body);
  if (result.kind === "ok") return { ok: true, status: result.status, body: result.body as T };
  if (result.kind === "network") return { ok: false, text: t("noNetwork"), status: null };
  return { ok: false, text: t("serverSaid", { detail: result.detail ?? String(result.status) }), status: result.status };
}

/** A write that failed: keep what was typed, say why, redraw. */
export function failed(answer: { readonly text: string; readonly status: number | null }): void {
  captureFormDraft();
  say(answer.status === null ? "warn" : "error", answer.text);
  render();
}

/** Refuse a write before trying it when there is no connection, keeping what was typed. */
export function needsNetwork(): boolean {
  if (state.online) return false;
  captureFormDraft();
  say("warn", t("needsNetwork"));
  render();
  return true;
}

export const seg = (s: string): string => encodeURIComponent(s);

export interface Position {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM?: number;
}

/**
 * One fix from the device, or null. Used for the moment it is asked for — a pin, a pharmacy
 * added where the rep stands, a nearby search — and never kept: the app records where a rep is
 * only through a visit's check-in (docs/ADR-0013).
 */
export async function currentPosition(): Promise<Position | null> {
  if (!("geolocation" in navigator)) return null;
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) =>
        resolve({
          latitude: p.coords.latitude,
          longitude: p.coords.longitude,
          ...(Number.isFinite(p.coords.accuracy) ? { accuracyM: Math.round(p.coords.accuracy) } : {}),
        }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 30_000 },
    );
  });
}

/** A distance in the reader's language: "320 m", "1.4 km". Plain text. */
export function distanceText(metres: number): string {
  const { value, unit } = distanceParts(metres);
  return t(unit === "m" ? "metres" : "kilometres", { distance: formatNumber(value) });
}

/** "Open in Maps" for a point: a link out, in a new tab, telling the target nothing about us. */
export function mapsLink(latitude: number, longitude: number): string {
  return `<a class="button secondary" href="${escapeHtml(mapsUrl(latitude, longitude))}" target="_blank" rel="noopener noreferrer">${th("openInMaps")}</a>`;
}

/** The value of a named control on the page, trimmed. */
export function value(name: string): string {
  const el = document.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

export function checked(name: string): boolean {
  const el = document.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement && el.checked;
}

/** The coordinates typed into a pair of fields, when both are numbers in range. */
export function typedPosition(prefix: string): Position | null {
  const lat = Number(value(`${prefix}-lat`));
  const lng = Number(value(`${prefix}-lng`));
  if (value(`${prefix}-lat`) === "" || value(`${prefix}-lng`) === "") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const acc = Number(value(`${prefix}-acc`));
  return { latitude: lat, longitude: lng, ...(value(`${prefix}-acc`) !== "" && Number.isFinite(acc) ? { accuracyM: Math.round(acc) } : {}) };
}

/**
 * The pin form: latitude, longitude, accuracy and address, with a "use my position" button that
 * fills them in. The rep sees the figures before they are sent, and can type them when the
 * device cannot give a fix (inside a building, or an administrator working from a desk).
 */
export function pinFields(prefix: string, opts: { readonly withReason: boolean }): string {
  return `<div class="actions"><button type="button" class="secondary" data-places-fill="${escapeHtml(prefix)}">${th("useMyPosition")}</button></div>
    <label>${th("latitude")}<input type="text" inputmode="decimal" dir="ltr" name="${prefix}-lat" autocomplete="off" /></label>
    <label>${th("longitude")}<input type="text" inputmode="decimal" dir="ltr" name="${prefix}-lng" autocomplete="off" /></label>
    <input type="hidden" name="${prefix}-acc" />
    <label>${th("address")}<input type="text" name="${prefix}-address" maxlength="400" dir="auto" /></label>
    ${
      opts.withReason
        ? `<label>${th("yourReason")}<input type="text" name="${prefix}-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" /></label>`
        : ""
    }`;
}

/** Wire every "use my position" button on the page to fill its own form's fields. */
export function wireFill(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-fill]")) {
    b.addEventListener("click", () => {
      const prefix = b.dataset["placesFill"] ?? "";
      b.disabled = true;
      void currentPosition().then((p) => {
        b.disabled = false;
        if (p === null) {
          say("warn", t("positionUnavailable"));
          render();
          return;
        }
        const set = (name: string, v: string): void => {
          const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
          if (el instanceof HTMLInputElement) el.value = v;
        };
        set(`${prefix}-lat`, p.latitude.toFixed(6));
        set(`${prefix}-lng`, p.longitude.toFixed(6));
        set(`${prefix}-acc`, p.accuracyM !== undefined ? String(p.accuracyM) : "");
      });
    });
  }
}

/** The body of a location write from the pin form, or null when the coordinates are missing. */
export function pinBody(prefix: string): Record<string, unknown> | null {
  const p = typedPosition(prefix);
  if (p === null) return null;
  const address = value(`${prefix}-address`);
  const reason = value(`${prefix}-reason`);
  return {
    latitude: p.latitude,
    longitude: p.longitude,
    ...(p.accuracyM !== undefined ? { accuracyM: p.accuracyM } : {}),
    ...(address !== "" ? { address } : {}),
    ...(reason !== "" ? { reason } : {}),
  };
}
