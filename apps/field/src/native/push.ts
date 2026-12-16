/**
 * Push notifications on the native app (ADR-0006): this phone's address, and what a tap opens.
 *
 * The server keeps one row per (rep, installation) in `crm.push_device`, so this module keeps a
 * stable INSTALLATION id on the device — minted once, never derived from anything personal — and
 * re-registers whenever the push service hands out a token, which it does on every launch and
 * whenever it rotates one. A rotated token arrives under the same installation id and replaces
 * the old one server-side; signing out revokes it.
 *
 * What a push may carry is decided on the server (`@crm/device`): a short title and an id. All
 * this module reads out of one is that id, and the route it opens is built here from it — never a
 * URL taken from the payload, so a push cannot send the app anywhere but a notification.
 */

export const INSTALLATION_KEY = "crm.device.installation";
const INSTALLATION_SHAPE = /^[A-Za-z0-9_-]{8,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function mintInstallationId(random: (into: Uint8Array) => void = (b) => crypto.getRandomValues(b)): string {
  const bytes = new Uint8Array(18);
  random(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** This installation's id, minted on first use. A stored value of the wrong shape is replaced. */
export function installationId(storage: KeyValue, random?: (into: Uint8Array) => void): string {
  try {
    const existing = storage.getItem(INSTALLATION_KEY);
    if (existing !== null && INSTALLATION_SHAPE.test(existing)) return existing;
  } catch {
    /* fall through and mint */
  }
  const minted = mintInstallationId(random);
  try {
    storage.setItem(INSTALLATION_KEY, minted);
  } catch {
    /* an id that does not survive a restart registers a second row next launch; harmless */
  }
  return minted;
}

export interface DeviceRegistration {
  readonly platform: "android" | "ios";
  readonly token: string;
  readonly locale: "en" | "ar";
  readonly appVersion?: string;
}

export function registrationPath(installation: string): string {
  return `/v1/me/devices/${encodeURIComponent(installation)}`;
}

/** The route a tapped push opens, or null when its data does not name a notification. */
export function routeForPush(data: Readonly<Record<string, unknown>> | undefined): string | null {
  const id = data?.["notificationId"];
  return typeof id === "string" && UUID.test(id) ? `/push/${id.toLowerCase()}` : null;
}

export type PushStatus =
  | { readonly kind: "web" }
  | { readonly kind: "denied" }
  | { readonly kind: "unavailable"; readonly detail: string }
  | { readonly kind: "registering" }
  | { readonly kind: "registered"; readonly at: number }
  | { readonly kind: "offline" }
  | { readonly kind: "failed"; readonly detail: string };
