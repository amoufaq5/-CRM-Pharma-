import {
  PlaceLinkBody,
  PlacePharmacyBody,
  PlacePinBody,
  enqueue,
  enqueuePlaceLink,
  enqueuePlacePharmacy,
  enqueuePlacePin,
  placeTargetKey,
  type NewOutboxEntry,
  type OutboxEntry,
} from "@crm/client";

import { describeEntry } from "../../app/describe.js";
import { clearFormDraft } from "../../app/draft.js";
import { authorId, mintId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { ago } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import type { Pharmacy } from "./model.js";

/**
 * Places captured with no signal (docs/ADR-0020): pins, pharmacies found in the field, and links,
 * queued in the outbox and decided by the server when they arrive.
 *
 * WHAT THE DEVICE KEEPS. A practice's pin as the device last saw it — coordinates, accuracy and
 * address, the place's own facts, and never the name of the colleague who pinned it — so that a
 * rep with no signal sees whether the practice is pinned and the capture can say what it saw.
 * That `seen` is the only thing the server needs from the device to tell a first pin from a move
 * and refuse either when the register has changed meanwhile.
 *
 * WHAT THE DEVICE DOES NOT DECIDE. Whether a pin is first, whether a pharmacy is a duplicate,
 * whether a doctor is linked already: all decided by the server against the register as it is
 * when the item arrives. A refusal comes back to the outbox with the server's sentence and is
 * shown here and in the banner until the rep discards it.
 */

export type PinTarget = PlacePinBody["target"];

export interface SeenPin {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly address: string | null;
}

const PIN_CACHE_PREFIX = "crm.places.pin.";

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The device's key for one place, the server's `place_key`. */
export function pinCacheKey(target: PinTarget): string {
  return target.kind === "account" ? `account:${target.accountId}:${target.contactId ?? ""}` : `pharmacy:${target.pharmacyId}`;
}

/** Remember a place's pin (or that it has none) as the server answered it, for offline. */
export function cachePin(target: PinTarget, pin: SeenPin | null): void {
  try {
    storage()?.setItem(`${PIN_CACHE_PREFIX}${pinCacheKey(target)}`, JSON.stringify({ at: Date.now(), pin }));
  } catch {
    // A full or refused storage costs only the offline copy.
  }
}

/** What the device last saw of a place's pin, or `undefined` when it never saw the place. */
export function cachedPin(target: PinTarget): { readonly at: number; readonly pin: SeenPin | null } | undefined {
  const raw = storage()?.getItem(`${PIN_CACHE_PREFIX}${pinCacheKey(target)}`) ?? null;
  if (raw === null) return undefined;
  try {
    const v = JSON.parse(raw) as { at?: unknown; pin?: unknown };
    if (typeof v.at !== "number") return undefined;
    if (v.pin === null) return { at: v.at, pin: null };
    const p = v.pin as Partial<SeenPin>;
    if (typeof p.latitude !== "number" || typeof p.longitude !== "number") return undefined;
    return {
      at: v.at,
      pin: {
        latitude: p.latitude,
        longitude: p.longitude,
        accuracyM: typeof p.accuracyM === "number" ? p.accuracyM : null,
        address: typeof p.address === "string" ? p.address : null,
      },
    };
  } catch {
    return undefined;
  }
}

// ---- a pharmacy's page, for offline (docs/ADR-0022) -----------------------------------------

const PHARMACY_CACHE_PREFIX = "crm.places.pharmacy.";

/** What the device keeps of a pharmacy's page: the register's facts and the doctors linked to it. */
export interface CachedPharmacyPage {
  readonly at: number;
  readonly pharmacy: Pharmacy;
  readonly doctors: readonly { readonly id: string; readonly erpAccountId: string; readonly accountName: string | null; readonly sharePct: number | null }[];
}

/**
 * Remember a pharmacy's page as the server answered it, so it opens with no signal.
 *
 * WHAT IT KEEPS is the pharmacy's own facts — a business, not a person — and the institutions its
 * linked doctors practise at, which the device already holds as its accounts. It drops the name of
 * the colleague who added the pharmacy (the pin cache's rule), and what only the server can decide:
 * whether the caller may confirm it. Doctors' names are never on this page and so never kept.
 */
export function cachePharmacyPage(page: Omit<CachedPharmacyPage, "at">): void {
  const pharmacy: Pharmacy = { ...page.pharmacy, createdBy: { id: page.pharmacy.createdBy.id, name: "" }, canDecide: false };
  try {
    storage()?.setItem(
      `${PHARMACY_CACHE_PREFIX}${page.pharmacy.id}`,
      JSON.stringify({
        at: Date.now(),
        pharmacy,
        doctors: page.doctors.map((d) => ({ id: d.id, erpAccountId: d.erpAccountId, accountName: d.accountName, sharePct: d.sharePct })),
      }),
    );
  } catch {
    // A full or refused storage costs only the offline copy.
  }
}

/** What the device last saw of a pharmacy's page, or `undefined` when it never opened it online. */
export function cachedPharmacyPage(id: string): CachedPharmacyPage | undefined {
  const raw = storage()?.getItem(`${PHARMACY_CACHE_PREFIX}${id}`) ?? null;
  if (raw === null) return undefined;
  try {
    const v = JSON.parse(raw) as { at?: unknown; pharmacy?: unknown; doctors?: unknown };
    const ph = v.pharmacy as Partial<Pharmacy> | undefined;
    if (typeof v.at !== "number" || ph === undefined || ph === null || ph.id !== id || typeof ph.name !== "string" || !Array.isArray(v.doctors)) {
      return undefined;
    }
    return { at: v.at, pharmacy: ph as Pharmacy, doctors: v.doctors as CachedPharmacyPage["doctors"] };
  } catch {
    return undefined;
  }
}

/** Place items about one pharmacy: its pin and the links to it this device holds. */
export function entriesForPharmacy(pharmacyId: string): readonly OutboxEntry[] {
  return placeEntries(
    (e) =>
      (e.kind === "place_pin" && e.body.target.kind === "pharmacy" && e.body.target.pharmacyId === pharmacyId) ||
      (e.kind === "place_link" && e.body.pharmacyId === pharmacyId) ||
      (e.kind === "place_pharmacy" && e.id === pharmacyId),
  );
}

/** Today on the device's calendar, `YYYY-MM-DD` — the day a link recorded now holds from. */
export function localDate(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Validate and queue one place item. A body the server would refuse for its shape never enters
 * the outbox (the visit form's rule): inside a batch it would come back hours later as a refusal
 * the rep cannot act on.
 */
async function queue(
  build: (author: string, entries: readonly OutboxEntry[]) => readonly OutboxEntry[] | string,
  saidKey: Parameters<typeof t>[0],
): Promise<boolean> {
  const store = runtime.store;
  const author = authorId();
  if (store === null || author === null) {
    say("error", t("unknownAuthor"));
    render();
    return false;
  }
  const next = build(author, state.outbox);
  if (typeof next === "string") {
    say("error", t("cannotQueue", { issues: next }));
    render();
    return false;
  }
  state.outbox = next;
  await store.replaceOutbox(state.outbox);
  clearFormDraft();
  say("good", t(saidKey));
  render();
  void drain({ manual: false });
  return true;
}

const issues = (r: { error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] } }): string =>
  r.error.issues.map((i) => `${i.path.map(String).join(".")} ${i.message}`).join("; ");

/** Queue a pin (seen: null) or a proposed move (seen: the pin the screen showed, with a reason). */
export async function queuePin(input: {
  readonly id: string;
  readonly target: PinTarget;
  readonly location: Record<string, unknown>;
  readonly seen: SeenPin | null;
  readonly reason?: string | undefined;
}): Promise<boolean> {
  const parsed = PlacePinBody.safeParse({
    kind: "pin",
    id: input.id,
    target: input.target,
    location: input.location,
    capturedAt: new Date().toISOString(),
    seen: input.seen === null ? null : { latitude: input.seen.latitude, longitude: input.seen.longitude },
    ...(input.seen !== null && input.reason !== undefined ? { reason: input.reason } : {}),
  });
  return queue(
    (author, entries) => (parsed.success ? enqueuePlacePin(entries, parsed.data, Date.now(), { createdBy: author }) : issues(parsed)),
    input.seen === null ? "queuedPin" : "queuedMove",
  );
}

/** Queue a pharmacy found in the field, and — when the rep chose one — a link to a doctor. */
export async function queuePharmacy(body: Record<string, unknown>, linkTo: string | null): Promise<boolean> {
  const capturedAt = new Date().toISOString();
  const pharmacy = PlacePharmacyBody.safeParse({ kind: "pharmacy", ...body, capturedAt });
  const link =
    linkTo === null || !pharmacy.success
      ? null
      : PlaceLinkBody.safeParse({
          kind: "link",
          id: mintId(),
          accountId: linkTo,
          pharmacyId: pharmacy.data.id,
          validFrom: localDate(),
          capturedAt,
        });
  return queue((author, entries) => {
    if (!pharmacy.success) return issues(pharmacy);
    if (link !== null && !link.success) return issues(link);
    let next = enqueuePlacePharmacy(entries, pharmacy.data, Date.now(), { createdBy: author });
    if (link !== null && link.success) next = enqueuePlaceLink(next, link.data, Date.now(), { createdBy: author });
    return next;
  }, linkTo === null ? "queuedPharmacy" : "queuedPharmacyLinked");
}

/** Queue a doctor ↔ pharmacy link recorded with no signal; it holds from today on this device. */
export async function queueLink(input: {
  readonly id: string;
  readonly accountId: string;
  readonly contactId: string | null;
  readonly pharmacyId: string;
  readonly sharePct?: number | undefined;
  readonly note?: string | undefined;
}): Promise<boolean> {
  const parsed = PlaceLinkBody.safeParse({
    kind: "link",
    id: input.id,
    accountId: input.accountId,
    ...(input.contactId !== null ? { contactId: input.contactId } : {}),
    pharmacyId: input.pharmacyId,
    ...(input.sharePct !== undefined ? { sharePct: input.sharePct } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    validFrom: localDate(),
    capturedAt: new Date().toISOString(),
  });
  return queue(
    (author, entries) => (parsed.success ? enqueuePlaceLink(entries, parsed.data, Date.now(), { createdBy: author }) : issues(parsed)),
    "queuedLink",
  );
}

const PLACE_KINDS: ReadonlySet<string> = new Set(["place_pharmacy", "place_pin", "place_link"]);

/** The place items this device holds, oldest first. */
export function placeEntries(filter: (e: OutboxEntry) => boolean = () => true): readonly OutboxEntry[] {
  return state.outbox.filter((e) => PLACE_KINDS.has(e.kind) && filter(e)).sort((a, b) => a.queuedAt - b.queuedAt);
}

/** Place items about one doctor's practice: its pin and its links. */
export function entriesForAccount(accountId: string, contactId: string | null): readonly OutboxEntry[] {
  return placeEntries(
    (e) =>
      (e.kind === "place_pin" &&
        e.body.target.kind === "account" &&
        placeTargetKey(e.body) === `account:${accountId}:${contactId ?? ""}`) ||
      (e.kind === "place_link" && e.body.accountId === accountId),
  );
}

/**
 * A refusal the rep can overrule from the device: the namesake within 75 m. The server says so in
 * its sentence (`confirmDistinct`), and nothing else about a refused pharmacy is the rep's to
 * overrule — a licence already in the register is the same pharmacy, whatever the rep thinks.
 */
export function overrulableNamesake(e: OutboxEntry): boolean {
  return (
    e.kind === "place_pharmacy" &&
    e.state === "rejected" &&
    e.body.confirmDistinct !== true &&
    /confirmDistinct/.test(e.lastReason ?? "")
  );
}

/**
 * Send a refused pharmacy again, saying it is a different one from the namesake the server found,
 * and revive what was refused only because it waited on it (its pin, its links).
 */
export async function resendDistinct(id: string): Promise<void> {
  const store = runtime.store;
  const entry = state.outbox.find((e) => e.id === id);
  if (store === null || entry === undefined || entry.kind !== "place_pharmacy") return;
  const now = Date.now();
  let next = enqueuePlacePharmacy(state.outbox, { ...entry.body, confirmDistinct: true }, now, {
    createdBy: entry.createdBy ?? authorId() ?? "",
  });
  for (const dep of next.filter((e) => e.state === "rejected" && (e.dependsOn ?? []).includes(id))) {
    const { state: _s, attempts: _a, nextAttemptAt: _n, queuedAt: _q, lastReason: _r, lastType: _t, ...rest } = dep;
    next = enqueue(next, rest as NewOutboxEntry, now);
  }
  state.outbox = next;
  await store.replaceOutbox(state.outbox);
  say("good", t("resent"));
  render();
  void drain({ manual: false });
}

/** "Recorded on this device": the place items still here, refused ones with the server's sentence. */
export function renderDeviceSection(entries: readonly OutboxEntry[], now: number): string {
  if (entries.length === 0) return "";
  const items = entries.map((e) =>
    listItem({
      name: escapeHtml(describeEntry(e)),
      meta: [
        e.state === "rejected"
          ? th("deviceRefused", { reason: e.lastReason ?? t("noReason") })
          : e.state === "blocked"
            ? th("deviceBlocked", { reason: e.lastReason ?? t("noReason") })
            : th("deviceWaiting", { ago: ago(e.queuedAt, now) }),
        // A link whose pharmacy turned out to be one already in the register, re-pointed at it
        // rather than refused with it (docs/ADR-0022).
        ...(e.kind === "place_link" && e.redirectedFrom !== undefined
          ? [th("deviceRedirected", { reason: e.redirectedFrom.reason === "" ? t("noReason") : e.redirectedFrom.reason })]
          : []),
      ],
      ...(e.state === "rejected" ? { metaTone: "error" as const } : {}),
      ...(overrulableNamesake(e)
        ? { actions: actions(button({ label: th("resendDistinct"), variant: "secondary", data: { placesResend: e.id } })) }
        : {}),
    }),
  );
  return section({ heading: th("deviceHeading"), body: `${notice("note", th("deviceNote"))}${list(items)}` });
}

export function wireDevice(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-resend]")) {
    b.addEventListener("click", () => void resendDistinct(b.dataset["placesResend"] ?? ""));
  }
}
