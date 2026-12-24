import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/names.js";
import { state } from "../../app/state.js";
import { href } from "../../router.js";
import { ago } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { link } from "./doctor.js";
import { t, th } from "./i18n.js";
import type { Pharmacy, Place } from "./model.js";
import {
  cachedPharmacyPage,
  cachedPin,
  cachePharmacyPage,
  entriesForPharmacy,
  placeEntries,
  queuePharmacy,
  renderDeviceSection,
  wireDevice,
} from "./offline.js";
import { decideChange, rememberPin, renderPin, savePin, type PinShown } from "./pin.js";
import { call, checked, failed, needsNetwork, pinBody, pinFields, seg, value, wireFill } from "./shared.js";

/**
 * The pharmacy register (0135): one list for the whole company, searchable, with the pharmacies
 * in the rep's own territories marked; and one pharmacy's page.
 *
 * A rep adds a pharmacy they found in the field; it waits for somebody else (their manager, or an
 * administrator) to confirm it before it is in everyone's list. The server refuses a second
 * pharmacy with the same licence outright, and one with the same name within 75 m unless the rep
 * says it really is a different one — so a 409 from an add is shown with the server's sentence
 * and the "it is a different pharmacy" box is offered.
 */

const register: {
  loaded: boolean;
  failed: string | null;
  search: string;
  mine: boolean;
  data: readonly Pharmacy[];
  offerDistinct: boolean;
} = { loaded: false, failed: null, search: "", mine: false, data: [], offerDistinct: false };

export const isAdministrator = (): boolean => state.roles.includes("administrator");

export async function loadRegister(): Promise<void> {
  const q = new URLSearchParams({ limit: "200" });
  if (register.search !== "") q.set("q", register.search);
  if (register.mine) q.set("mine", "true");
  const answer = await call<{ data: Pharmacy[] }>("GET", `/v1/pharmacies?${q.toString()}`);
  if (!answer.ok) {
    register.failed = answer.text;
    render();
    return;
  }
  register.data = answer.body.data;
  register.failed = null;
  register.loaded = true;
  render();
}

function statusTag(p: Pharmacy): string {
  if (p.status === "pending") return ` · ${th("pending")}`;
  if (p.status === "rejected") return ` · ${th("rejected")}`;
  if (p.status === "closed") return ` · ${th("closed")}`;
  return "";
}

export function renderRegister(now: number = Date.now()): string {
  const links = actions(
    `<a class="button secondary" href="${escapeHtml(href("/places/approvals"))}">${th("approvalsLink")}</a>`,
    `<a class="button secondary" href="${escapeHtml(href("/places/checks"))}">${th("checksLink")}</a>`,
    ...(isAdministrator() ? [`<a class="button secondary" href="${escapeHtml(href("/places/admin"))}">${th("adminLink")}</a>`] : []),
  );
  const search = `<form id="places-search-form">${field(
    th("searchLabel"),
    `<input type="search" name="places-search" maxlength="100" dir="auto" value="${escapeHtml(register.search)}" />`,
  )}<label><input type="checkbox" name="places-mine"${register.mine ? " checked" : ""} /> ${th("onlyMine")}</label>${actions(
    button({ id: "places-search", label: th("search"), type: "submit", disabled: !state.online }),
  )}</form>`;
  let body: string;
  if (register.failed !== null) body = state.online ? errorState(escapeHtml(register.failed), "places-register-retry") : offlineState();
  else if (!register.loaded) body = loadingState();
  else if (register.data.length === 0) body = notice("note", th("noPharmacies"));
  else
    body = list(
      register.data.map((p) =>
        listItem({
          name: `<a href="${escapeHtml(href("/places/pharmacies/:id", { id: p.id }))}">${escapeHtml(p.name)}</a>`,
          meta: [
            `${[p.chain, p.city].filter((x): x is string => x !== null).map((x) => `<bdi>${escapeHtml(x)}</bdi>`).join(" · ")}${statusTag(p)}${
              p.mine ? ` · ${th("mineTag")}` : ""
            }`,
            ...(p.licenceNumber !== null ? [`<bdi>${escapeHtml(p.licenceNumber)}</bdi>`] : []),
          ],
        }),
      ),
    );
  // Pharmacies, pins and links this device is still holding, and any the server refused, with its
  // sentence (ADR-0020). Shown first: a refusal is the one thing on this page the rep must act on.
  return `${links}${renderDeviceSection(placeEntries(), now)}${section({ heading: th("registerTitle"), body: `${search}${body}` })}${renderAdd()}`;
}

function renderAdd(): string {
  const distinct = register.offerDistinct
    ? `<label><input type="checkbox" name="pharmacy-distinct" /> ${th("confirmDistinct")}</label>`
    : "";
  return section({
    heading: th("addHeading"),
    body: `${isAdministrator() ? "" : notice("note", th("pendingNote"))}<form id="places-add-form">
      ${field(th("name"), `<input type="text" name="pharmacy-name" maxlength="200" dir="auto" />`)}
      ${field(th("licence"), `<input type="text" name="pharmacy-licence" maxlength="64" dir="ltr" autocomplete="off" />`)}
      ${field(th("chain"), `<input type="text" name="pharmacy-chain" maxlength="120" dir="auto" />`)}
      ${field(th("phone"), `<input type="tel" name="pharmacy-phone" maxlength="32" dir="ltr" />`)}
      ${field(th("city"), `<input type="text" name="pharmacy-city" maxlength="120" dir="auto" />`)}
      <fieldset><legend>${th("includePosition")}</legend>${pinFields("pharmacy-pin", { withReason: false })}</fieldset>
      ${
        state.accounts.length === 0
          ? ""
          : field(
              th("dispensesFor"),
              `<select name="pharmacy-link-account"><option value="">${th("noDoctorOption")}</option>${state.accounts
                .map((a) => `<option value="${escapeHtml(a.erp_account_id)}">${escapeHtml(a.name ?? a.erp_account_id)}</option>`)
                .join("")}</select>`,
            )
      }
      ${distinct}
      ${state.online ? "" : notice("note", th("addOffline"))}
      ${actions(button({ id: "places-add", label: th("add") }))}
    </form>`,
  });
}

async function addPharmacy(): Promise<void> {
  const name = value("pharmacy-name");
  if (name === "") {
    failed({ text: t("fillName"), status: 0 });
    return;
  }
  const opt = (k: string, v: string): Record<string, string> => (v === "" ? {} : { [k]: v });
  const pin = pinBody("pharmacy-pin");
  const location =
    pin === null
      ? undefined
      : {
          latitude: pin["latitude"],
          longitude: pin["longitude"],
          ...(pin["accuracyM"] !== undefined ? { accuracyM: pin["accuracyM"] } : {}),
          ...(pin["address"] !== undefined ? { address: pin["address"] } : {}),
        };
  const body = {
    id: mintId(),
    name,
    ...opt("licenceNumber", value("pharmacy-licence")),
    ...opt("chain", value("pharmacy-chain")),
    ...opt("phone", value("pharmacy-phone")),
    ...opt("city", value("pharmacy-city")),
    ...(pin?.["address"] !== undefined ? { address: pin["address"] } : {}),
    ...(location !== undefined ? { location } : {}),
    ...(checked("pharmacy-distinct") ? { confirmDistinct: true } : {}),
  };
  const linkTo = value("pharmacy-link-account");
  // With no signal, the pharmacy (and the link the rep chose) is queued and decided when it
  // arrives, against the register as it is then (ADR-0020).
  if (!state.online) {
    if (await queuePharmacy(body, linkTo === "" ? null : linkTo)) register.offerDistinct = false;
    return;
  }
  const answer = await call<{ created: boolean; pharmacy: Pharmacy }>("POST", "/v1/pharmacies", body);
  if (!answer.ok && answer.status === null) {
    if (await queuePharmacy(body, linkTo === "" ? null : linkTo)) register.offerDistinct = false;
    return;
  }
  if (!answer.ok) {
    // The namesake refusal is the one a rep can overrule; offer the box with the server's words.
    register.offerDistinct = answer.status === 409;
    failed(answer);
    return;
  }
  register.offerDistinct = false;
  clearFormDraft();
  say("good", answer.body.pharmacy.status === "active" ? t("addedActive") : t("added"));
  if (linkTo !== "") {
    const linked = await call("POST", `/v1/accounts/${seg(linkTo)}/pharmacy-links`, { id: mintId(), pharmacyId: answer.body.pharmacy.id });
    if (!linked.ok) say("warn", t("addedNotLinked", { detail: linked.text }));
  }
  await loadRegister();
}

export function wireRegister(root: HTMLElement): void {
  wireFill(root);
  wireDevice(root);
  root.querySelector("#places-register-retry")?.addEventListener("click", () => void loadRegister());
  root.querySelector("#places-search-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    register.search = value("places-search");
    register.mine = checked("places-mine");
    register.loaded = false;
    render();
    void loadRegister();
  });
  root.querySelector("#places-add")?.addEventListener("click", () => void addPharmacy());
}

// ---- one pharmacy ---------------------------------------------------------------------------

interface DoctorAtPharmacy {
  readonly id: string;
  readonly erpAccountId: string;
  readonly accountName: string | null;
  readonly sharePct: number | null;
}

const one: {
  id: string | null;
  loaded: boolean;
  failed: string | null;
  pharmacy: Pharmacy | null;
  place: Place | null;
  doctors: readonly DoctorAtPharmacy[];
  /** When the page shown is the device's copy (docs/ADR-0022): when it was saved; null when live. */
  offlineAt: number | null;
} = { id: null, loaded: false, failed: null, pharmacy: null, place: null, doctors: [], offlineAt: null };

export async function loadPharmacy(id: string): Promise<void> {
  if (one.id !== id) {
    one.id = id;
    one.loaded = false;
    one.offlineAt = null;
  }
  const answer = await call<{ pharmacy: Pharmacy; place: Place | null; doctors: DoctorAtPharmacy[] }>("GET", `/v1/pharmacies/${seg(id)}`);
  if (!answer.ok) {
    // No signal (the request never reached the server): open the page this device saved the last
    // time it was opened online, if there is one (docs/ADR-0022). A refusal from the server is
    // shown as it is — a copy must not stand in for "you may not see this".
    const saved = answer.status === null ? cachedPharmacyPage(id) : undefined;
    if (saved !== undefined) {
      one.pharmacy = saved.pharmacy;
      one.place = null;
      one.doctors = saved.doctors;
      one.offlineAt = saved.at;
      one.failed = null;
      one.loaded = true;
    } else {
      one.failed = answer.text;
    }
    render();
    return;
  }
  one.pharmacy = answer.body.pharmacy;
  one.place = answer.body.place;
  rememberPin({ kind: "pharmacy", pharmacyId: id }, one.place);
  one.doctors = answer.body.doctors;
  cachePharmacyPage({ pharmacy: one.pharmacy, doctors: one.doctors });
  one.offlineAt = null;
  one.failed = null;
  one.loaded = true;
  render();
}

/** What the pin card shows: the server's pin, or — offline — the device's copy of it. */
function pharmacyPin(id: string): PinShown {
  if (one.offlineAt === null) return { from: "server", place: one.place };
  const cached = cachedPin({ kind: "pharmacy", pharmacyId: id });
  return cached === undefined ? { from: "unknown" } : { from: "device", pin: cached.pin, at: cached.at };
}

export function renderPharmacy(id: string, now: number = Date.now()): string {
  if (one.id !== id || (!one.loaded && one.failed === null)) return loadingState();
  if (one.failed !== null || one.pharmacy === null) {
    return state.online ? errorState(escapeHtml(one.failed ?? t("loadFailed")), "places-pharmacy-retry") : offlineState();
  }
  const p = one.pharmacy;
  const facts = [
    [t("licence"), p.licenceNumber],
    [t("chain"), p.chain],
    [t("phone"), p.phone],
    [t("address"), p.address],
    [t("city"), p.city],
    [t("territory"), p.territoryCode],
    [t("erpCustomer"), p.erpAccountId],
  ].filter((f): f is [string, string] => f[1] !== null);
  const factList = `<dl class="facts">${facts.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd><bdi>${escapeHtml(v)}</bdi></dd>`).join("")}</dl>`;
  const status = p.status === "active" ? "" : notice(p.status === "pending" ? "warn" : "note", `${escapeHtml(p.name)}${statusTag(p)}${p.decisionReason !== null ? ` — <bdi>${escapeHtml(p.decisionReason)}</bdi>` : ""}`);
  const offline = one.offlineAt !== null;
  const decide = p.canDecide && !offline
    ? `<form id="places-pharmacy-decide">${field(th("decisionReason"), `<input type="text" name="pharmacy-decision-reason" maxlength="1000" />`)}${actions(
        button({ label: th("confirm"), data: { placesPharmacyDecide: "approve" }, disabled: !state.online }),
        button({ label: th("reject"), variant: "secondary", data: { placesPharmacyDecide: "reject" }, disabled: !state.online }),
      )}</form>`
    : "";
  const doctors =
    one.doctors.length === 0
      ? notice("note", th("noDoctors"))
      : list(
          one.doctors.map((d) =>
            listItem({
              name: `<a href="${escapeHtml(href("/places/accounts/:id", { id: d.erpAccountId }))}">${escapeHtml(d.accountName ?? d.erpAccountId)}</a>`,
              ...(d.sharePct !== null ? { meta: th("sharePct", { share: String(d.sharePct) }) } : {}),
            }),
          ),
        );
  // Link this pharmacy to a doctor from the rep's own cached accounts — the way in when the rep
  // found the pharmacy by search rather than from the doctor's nearby list.
  const accounts = state.accounts;
  const linkForm =
    accounts.length === 0 || p.status === "rejected" || p.status === "closed"
      ? ""
      : `<form id="places-link-form">${field(
          th("link"),
          `<select name="places-link-account">${accounts
            .map((a) => `<option value="${escapeHtml(a.erp_account_id)}">${escapeHtml(a.name ?? a.erp_account_id)}</option>`)
            .join("")}</select>`,
        )}${field(th("shareLabel"), `<input type="number" name="places-link-share" min="0" max="100" step="1" inputmode="numeric" />`)}${field(
          th("noteLabel"),
          `<input type="text" name="places-link-note" maxlength="1000" dir="auto" />`,
        )}${actions(button({ id: "places-pharmacy-link", label: th("link") }))}</form>`;
  const admin = isAdministrator() && !offline
    ? actions(`<a class="button secondary" href="${escapeHtml(href("/places/pharmacies/:id/admin", { id: p.id }))}">${th("adminPharmacyLink")}</a>`)
    : "";
  const savedNote = offline ? notice("warn", th("pharmacyFromDevice", { when: ago(one.offlineAt, now) })) : "";
  return `<p><strong>${escapeHtml(p.name)}</strong></p>${savedNote}${status}${decide}${admin}${section({ body: factList })}${renderPin(
    pharmacyPin(id),
    "pharmacy-place",
    th("pharmacyTitle"),
    now,
  )}${renderDeviceSection(entriesForPharmacy(id), now)}${section({ heading: th("doctorsHeading"), body: `${doctors}${linkForm}` })}`;
}

export function wirePharmacy(id: string, root: HTMLElement): void {
  wireFill(root);
  wireDevice(root);
  root.querySelector("#places-pharmacy-retry")?.addEventListener("click", () => void loadPharmacy(id));
  root.querySelector("#pharmacy-place-save")?.addEventListener("click", () => {
    void savePin("pharmacy-place", `/v1/pharmacies/${seg(id)}/location`, pharmacyPin(id), { kind: "pharmacy", pharmacyId: id }, () =>
      loadPharmacy(id),
    );
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-withdraw]")) {
    b.addEventListener("click", () => void decideChange(b.dataset["placesWithdraw"] ?? "", "withdraw", "", () => loadPharmacy(id)));
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-pharmacy-decide]")) {
    b.addEventListener("click", () => void decidePharmacy(id, b.dataset["placesPharmacyDecide"] === "approve", value("pharmacy-decision-reason"), () => loadPharmacy(id)));
  }
  root.querySelector("#places-pharmacy-link")?.addEventListener("click", () => {
    const accountId = value("places-link-account");
    if (accountId !== "") void link(accountId, id, () => loadPharmacy(id));
  });
}

export async function decidePharmacy(id: string, approve: boolean, reason: string, reload: () => Promise<void>): Promise<void> {
  if (needsNetwork()) return;
  const answer = await call("POST", `/v1/pharmacies/${seg(id)}/${approve ? "approve" : "reject"}`, reason !== "" ? { reason } : {});
  if (!answer.ok) {
    failed(answer);
    return;
  }
  clearFormDraft();
  say("good", t("decided"));
  await reload();
}

/** For tests: forget the area's state. */
export function resetRegisterForTest(): void {
  register.loaded = false;
  register.failed = null;
  register.data = [];
  register.offerDistinct = false;
  one.id = null;
  one.loaded = false;
  one.offlineAt = null;
}
