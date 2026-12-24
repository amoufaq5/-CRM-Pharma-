import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/names.js";
import { state } from "../../app/state.js";
import { ago, formatDate, formatNumber } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { doctorLabel, doctorLabelHtml, ensureDoctorNames } from "../doctors/directory.js";
import { t, th } from "./i18n.js";
import { widerRadius, type Link, type NearbyPharmacy, type Place } from "./model.js";
import { cachedPin, entriesForAccount, queueLink, renderDeviceSection, wireDevice, type PinTarget } from "./offline.js";
import { decideChange, rememberPin, renderPin, savePin, type PinShown } from "./pin.js";
import { call, currentPosition, distanceText, failed, mapsLink, needsNetwork, seg, value, wireFill } from "./shared.js";

/**
 * One doctor's practice (an ERP account): its pin, the pharmacies near it, and the ones linked
 * as dispensing its prescriptions.
 *
 * The nearby list is the one thing in this area kept for offline — a rep plans the walk from
 * the practice to the pharmacies before going in, often with no signal. It is cached per doctor
 * in the browser's storage and shown with how old it is. It holds pharmacy names and distances,
 * company data, and nothing about the rep.
 */

interface DoctorScreen {
  accountId: string | null;
  /** The one doctor at the account whose own practice this is (`?contact=`, ADR-0017), or null. */
  contactId: string | null;
  loaded: boolean;
  failed: string | null;
  forbidden: boolean;
  place: Place | null;
  links: readonly Link[];
  history: readonly Link[];
  nearby: readonly NearbyPharmacy[] | null;
  nearbyFrom: "doctor" | "here";
  radiusKm: number;
  nearbyAt: number | null;
  nearbyFailed: string | null;
  /** The page could not reach the server (ADR-0020): it shows the device's copy and queues. */
  offline: boolean;
}

const doctor: DoctorScreen = {
  accountId: null,
  contactId: null,
  loaded: false,
  failed: null,
  forbidden: false,
  place: null,
  links: [],
  history: [],
  nearby: null,
  nearbyFrom: "doctor",
  radiusKm: 2,
  nearbyAt: null,
  nearbyFailed: null,
  offline: false,
};

/** The place this screen pins: the account's practice, or one doctor's own (`?contact=`). */
function targetOf(accountId: string, contactId: string | null): PinTarget {
  return { kind: "account", accountId, ...(contactId !== null ? { contactId } : {}) };
}

const CACHE_PREFIX = "crm.places.nearby.";

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The device cache key: one per account, and one per doctor with a practice of their own. */
export function nearbyKey(accountId: string, contactId: string | null): string {
  return contactId === null ? accountId : `${accountId}:${contactId}`;
}

function cacheNearby(accountId: string, data: readonly NearbyPharmacy[], radiusKm: number): void {
  try {
    storage()?.setItem(`${CACHE_PREFIX}${accountId}`, JSON.stringify({ at: Date.now(), radiusKm, data }));
  } catch {
    // A full or refused storage only costs the offline copy.
  }
}

function cachedNearby(accountId: string): { at: number; radiusKm: number; data: NearbyPharmacy[] } | null {
  const raw = storage()?.getItem(`${CACHE_PREFIX}${accountId}`) ?? null;
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as { at?: unknown; radiusKm?: unknown; data?: unknown };
    if (typeof v.at !== "number" || typeof v.radiusKm !== "number" || !Array.isArray(v.data)) return null;
    return { at: v.at, radiusKm: v.radiusKm, data: v.data as NearbyPharmacy[] };
  } catch {
    return null;
  }
}

const accountLabel = (accountId: string): string =>
  state.accounts.find((a) => a.erp_account_id === accountId)?.name ?? accountId;

/** The query the screen's reads carry for the doctor, empty for the account's own pin. */
function contactQuery(prefix: "?" | "&"): string {
  return doctor.contactId === null ? "" : `${prefix}contact=${seg(doctor.contactId)}`;
}

export async function loadDoctor(accountId: string, contactId: string | null = null): Promise<void> {
  if (doctor.accountId !== accountId || doctor.contactId !== contactId) {
    doctor.accountId = accountId;
    doctor.contactId = contactId;
    doctor.loaded = false;
    doctor.nearby = null;
    doctor.nearbyAt = null;
    doctor.nearbyFrom = "doctor";
    doctor.radiusKm = 2;
  }
  doctor.failed = null;
  doctor.forbidden = false;
  doctor.offline = false;
  const [place, links] = await Promise.all([
    call<{ place: Place | null }>("GET", `/v1/places/accounts/${seg(accountId)}${contactQuery("?")}`),
    call<{ data: Link[] }>(
      "GET",
      `/v1/accounts/${seg(accountId)}/pharmacy-links?history=true${contactId === null ? "" : `&contactId=${seg(contactId)}`}`,
    ),
    ensureDoctorNames([contactId]),
  ]);
  if (!place.ok) {
    doctor.forbidden = place.status === 403 || place.status === 404;
    doctor.failed = place.text;
    doctor.offline = place.status === null;
    doctor.loaded = false;
    // Offline: the nearby list may still be on the device.
    const cached = cachedNearby(nearbyKey(accountId, contactId));
    if (place.status === null && cached !== null) {
      doctor.nearby = cached.data;
      doctor.nearbyAt = cached.at;
      doctor.radiusKm = cached.radiusKm;
    }
    render();
    return;
  }
  doctor.place = place.body.place;
  rememberPin(targetOf(accountId, contactId), doctor.place);
  const all = links.ok ? links.body.data : [];
  doctor.links = all.filter((l) => l.validTo === null);
  doctor.history = all.filter((l) => l.validTo !== null);
  doctor.loaded = true;
  render();
  if (doctor.place !== null && doctor.nearbyFrom === "doctor") await loadNearby();
}

async function loadNearby(from?: { latitude: number; longitude: number }): Promise<void> {
  const accountId = doctor.accountId;
  if (accountId === null) return;
  const key = nearbyKey(accountId, doctor.contactId);
  const q = new URLSearchParams({ accountId, radiusKm: String(doctor.radiusKm) });
  if (doctor.contactId !== null) q.set("contactId", doctor.contactId);
  if (from !== undefined) {
    q.set("lat", String(from.latitude));
    q.set("lng", String(from.longitude));
  }
  const answer = await call<{ data: NearbyPharmacy[] }>("GET", `/v1/pharmacies/nearby?${q.toString()}`);
  if (!answer.ok) {
    const cached = cachedNearby(key);
    if (answer.status === null && cached !== null) {
      doctor.nearby = cached.data;
      doctor.nearbyAt = cached.at;
      doctor.nearbyFailed = null;
    } else {
      doctor.nearbyFailed = answer.text;
    }
    render();
    return;
  }
  doctor.nearby = answer.body.data;
  doctor.nearbyAt = null;
  doctor.nearbyFailed = null;
  if (from === undefined) cacheNearby(key, answer.body.data, doctor.radiusKm);
  render();
}

export function renderDoctor(accountId: string, now: number, contactId: string | null = null): string {
  if (doctor.accountId !== accountId || doctor.contactId !== contactId) return loadingState();
  if (!doctor.loaded) {
    if (doctor.forbidden) return notice("warn", th("doctorNotCovered"));
    if (doctor.failed !== null && doctor.offline) return renderOfflineDoctor(accountId, now, contactId);
    if (doctor.failed !== null) {
      const offline = !state.online ? offlineState() : errorState(escapeHtml(doctor.failed), "places-doctor-retry");
      return doctor.nearby !== null ? `${offline}${renderNearby(now)}` : offline;
    }
    return loadingState();
  }
  const heading =
    contactId === null
      ? `<p><strong>${escapeHtml(accountLabel(accountId))}</strong></p>`
      : `<p><strong>${doctorLabelHtml(contactId)}</strong> · ${escapeHtml(accountLabel(accountId))}</p>${notice("note", th("contactPinHelp"))}`;
  const pinHeading = contactId === null ? th("practiceHeading") : th("contactPracticeHeading", { doctor: doctorLabel(contactId) });
  return `${heading}${renderPin(shownPin(), "doctor-pin", pinHeading, now)}${renderDeviceSection(
    entriesForAccount(accountId, contactId),
    now,
  )}${renderLinks()}${renderNearby(now)}`;
}

/** What the pin card shows and a capture is measured against: the server's pin, or the device's copy. */
function shownPin(): PinShown {
  if (!doctor.offline) return { from: "server", place: doctor.place };
  if (doctor.accountId === null) return { from: "unknown" };
  const cached = cachedPin(targetOf(doctor.accountId, doctor.contactId));
  return cached === undefined ? { from: "unknown" } : { from: "device", pin: cached.pin, at: cached.at };
}

/**
 * The doctor's page with no signal (ADR-0020): the pin as the device last saw it, the form that
 * queues a capture, what this device is still holding for the doctor, and the cached nearby list
 * with "Link" queuing too. Nothing here pretends to be the register as it is now.
 */
function renderOfflineDoctor(accountId: string, now: number, contactId: string | null): string {
  const heading =
    contactId === null
      ? `<p><strong>${escapeHtml(accountLabel(accountId))}</strong></p>`
      : `<p><strong>${doctorLabelHtml(contactId)}</strong> · ${escapeHtml(accountLabel(accountId))}</p>`;
  const pinHeading = contactId === null ? th("practiceHeading") : th("contactPracticeHeading", { doctor: doctorLabel(contactId) });
  return `${heading}${notice("warn", th("offlineCapture"))}${renderPin(shownPin(), "doctor-pin", pinHeading, now)}${renderDeviceSection(
    entriesForAccount(accountId, contactId),
    now,
  )}${doctor.nearby !== null ? renderNearby(now) : ""}`;
}

/** A link moved away from a refused duplicate says so once it has landed (docs/ADR-0026). */
export function redirectLine(l: Link): string[] {
  const r = l.redirectedFrom;
  if (r === undefined || r === null) return [];
  return [th("linkRedirected", { name: r.pharmacyName, reason: r.reason })];
}

function renderLinks(): string {
  const items = doctor.links.map((l) =>
    listItem({
      name: `<a href="${escapeHtml(href("/places/pharmacies/:id", { id: l.pharmacy.id }))}">${escapeHtml(l.pharmacy.name)}</a>`,
      meta: [
        th("linkLine", { from: formatDate(l.validFrom) }),
        ...(l.sharePct !== null ? [th("sharePct", { share: formatNumber(l.sharePct) })] : []),
        ...(l.note !== null ? [`<bdi>${escapeHtml(l.note)}</bdi>`] : []),
        ...redirectLine(l),
      ],
      actions: actions(button({ label: th("endLink"), variant: "secondary", data: { placesEndLink: l.id }, disabled: !state.online })),
    }),
  );
  const history =
    doctor.history.length === 0
      ? ""
      : `<h3>${th("historyHeading")}</h3>${list(
          doctor.history.map((l) =>
            listItem({
              name: escapeHtml(l.pharmacy.name),
              meta: [th("linkEnded", { from: formatDate(l.validFrom), to: formatDate(l.validTo ?? l.validFrom) }), ...redirectLine(l)],
            }),
          ),
        )}`;
  return section({
    heading: th("linksHeading"),
    body: `${items.length === 0 ? notice("note", th("noLinks")) : list(items)}${history}`,
  });
}

function renderNearby(now: number): string {
  const searchHere = actions(button({ id: "places-nearby-here", label: th("searchFromHere"), variant: "secondary", disabled: !state.online }));
  if (doctor.nearby === null) {
    const why = doctor.nearbyFailed !== null ? notice("error", escapeHtml(doctor.nearbyFailed)) : notice("note", th("nearbyNeedsPin"));
    return section({ heading: th("nearbyHeading"), body: `${why}${searchHere}` });
  }
  const linkedIds = new Set(doctor.links.map((l) => l.pharmacy.id));
  const queuedIds = new Set(
    doctor.accountId === null
      ? []
      : entriesForAccount(doctor.accountId, doctor.contactId).flatMap((e) => (e.kind === "place_link" && e.state === "pending" ? [e.body.pharmacyId] : [])),
  );
  const stale = doctor.nearbyAt !== null ? notice("warn", th("nearbyCached", { when: ago(doctor.nearbyAt, now) })) : "";
  const shareForm = `<form id="places-link-form">${field(
    th("shareLabel"),
    `<input type="number" name="places-link-share" min="0" max="100" step="1" inputmode="numeric" />`,
  )}${field(th("noteLabel"), `<input type="text" name="places-link-note" maxlength="1000" dir="auto" />`)}</form>`;
  const items = doctor.nearby.map((p) => {
    const linked = p.linked || linkedIds.has(p.id);
    return listItem({
      name: `<a href="${escapeHtml(href("/places/pharmacies/:id", { id: p.id }))}">${escapeHtml(p.name)}</a>`,
      meta: [
        `${escapeHtml(distanceText(p.distanceM))}${p.city !== null ? ` · <bdi>${escapeHtml(p.city)}</bdi>` : ""}${
          p.status === "pending" ? ` · ${th("pending")}` : ""
        }`,
        ...(p.address !== null ? [`<bdi>${escapeHtml(p.address)}</bdi>`] : []),
      ],
      actions: actions(
        ...(p.location !== null ? [mapsLink(p.location.latitude, p.location.longitude)] : []),
        linked
          ? `<span class="meta">${th("linked")}</span>`
          : queuedIds.has(p.id)
            ? `<span class="meta">${th("linkQueued")}</span>`
            : button({ label: th("link"), data: { placesLink: p.id } }),
      ),
    });
  });
  const wider = widerRadius(doctor.radiusKm);
  const widen =
    wider !== null
      ? button({ id: "places-nearby-wider", label: th("widen", { distance: distanceText(wider * 1000) }), variant: "secondary", disabled: !state.online })
      : "";
  return section({
    heading: `${th("nearbyHeading")} — ${th("nearbyRadius", { distance: distanceText(doctor.radiusKm * 1000) })}`,
    body: `${stale}${items.length === 0 ? notice("note", th("nearbyNone")) : `${shareForm}${list(items)}`}${actions(widen)}${searchHere}`,
  });
}

export function wireDoctor(accountId: string, root: HTMLElement, contactId: string | null = null): void {
  wireFill(root);
  wireDevice(root);
  const reload = (): Promise<void> => loadDoctor(accountId, contactId);
  root.querySelector("#places-doctor-retry")?.addEventListener("click", () => void reload());
  root.querySelector("#doctor-pin-save")?.addEventListener("click", () => {
    void savePin("doctor-pin", `/v1/places/accounts/${seg(accountId)}/location`, shownPin(), targetOf(accountId, contactId), reload);
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-withdraw]")) {
    b.addEventListener("click", () => void decideChange(b.dataset["placesWithdraw"] ?? "", "withdraw", "", reload));
  }
  root.querySelector("#places-nearby-wider")?.addEventListener("click", () => {
    const wider = widerRadius(doctor.radiusKm);
    if (wider === null) return;
    doctor.radiusKm = wider;
    void loadNearby();
  });
  root.querySelector("#places-nearby-here")?.addEventListener("click", () => {
    void currentPosition().then((p) => {
      if (p === null) {
        say("warn", t("positionUnavailable"));
        render();
        return;
      }
      doctor.nearbyFrom = "here";
      void loadNearby(p);
    });
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-link]")) {
    b.addEventListener("click", () => void link(accountId, b.dataset["placesLink"] ?? "", reload, contactId));
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-end-link]")) {
    b.addEventListener("click", () => void endLink(b.dataset["placesEndLink"] ?? "", reload));
  }
}

export async function link(
  accountId: string,
  pharmacyId: string,
  reload: () => Promise<void> = () => loadDoctor(accountId),
  contactId: string | null = null,
): Promise<void> {
  const share = value("places-link-share");
  const note = value("places-link-note");
  const id = mintId();
  const sharePct = share !== "" && Number.isFinite(Number(share)) ? Number(share) : undefined;
  const queueIt = async (): Promise<void> => {
    await queueLink({
      id,
      accountId,
      contactId,
      pharmacyId,
      ...(sharePct !== undefined ? { sharePct } : {}),
      ...(note !== "" ? { note } : {}),
    });
  };
  // With no signal the link is queued and decided when it arrives (ADR-0020).
  if (!state.online) {
    await queueIt();
    return;
  }
  const answer = await call("POST", `/v1/accounts/${seg(accountId)}/pharmacy-links`, {
    id,
    pharmacyId,
    ...(contactId !== null ? { contactId } : {}),
    ...(sharePct !== undefined ? { sharePct } : {}),
    ...(note !== "" ? { note } : {}),
  });
  if (!answer.ok) {
    if (answer.status === null) {
      await queueIt();
      return;
    }
    failed(answer);
    return;
  }
  clearFormDraft();
  say("good", t("linkedSay"));
  await reload();
}

async function endLink(linkId: string, reload: () => Promise<void>): Promise<void> {
  if (needsNetwork()) return;
  const answer = await call("POST", `/v1/pharmacy-links/${seg(linkId)}/end`, {});
  if (!answer.ok) {
    failed(answer);
    return;
  }
  say("good", t("endedSay"));
  await reload();
}

/** For tests: forget the screen. */
export function resetDoctorForTest(): void {
  doctor.accountId = null;
  doctor.contactId = null;
  doctor.loaded = false;
  doctor.nearby = null;
  doctor.offline = false;
}
