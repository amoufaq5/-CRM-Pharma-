import { clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { formatDate, formatDateTime } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import type { Pharmacy } from "./model.js";
import { localDate } from "./offline.js";
import { isAdministrator } from "./register.js";
import { call, checked, failed, needsNetwork, seg, value } from "./shared.js";

/**
 * An administrator correcting one pharmacy (docs/ADR-0020): its facts (`PATCH
 * /v1/admin/pharmacies/:id`), closing it, and the territory it belongs to (`PUT
 * …/territory`), each with a reason (0061; the facts since 0226, docs/ADR-0022), and every
 * correction listed with who made it and why. Until this screen both were reachable only through the API
 * or an import.
 *
 * WHAT A FORM SENDS IS WHAT CHANGED. A field left as it was is not sent, so saving the details
 * never rewrites a fact somebody else corrected a minute ago with the copy this screen loaded; a
 * field emptied is sent as "none". A pharmacy that is an ERP customer takes its territory from
 * the account (0135), so the territory form is not offered for one and the screen says why.
 */

export interface TerritoryChoice {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** One correction of the pharmacy's facts, with who made it and why (0226, docs/ADR-0022). */
export interface Correction {
  readonly changedAt: string;
  readonly changedBy: { readonly id: string; readonly name: string };
  readonly reason: string;
  readonly changes: readonly { readonly field: string; readonly from: string | null; readonly to: string | null }[];
}

export interface Assignment {
  readonly id: string;
  readonly territoryId: string;
  readonly territoryCode: string;
  readonly territoryName: string;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly reason: string | null;
  readonly changedBy: string | null;
}

const screen: {
  id: string | null;
  loaded: boolean;
  failed: string | null;
  pharmacy: Pharmacy | null;
  territories: readonly TerritoryChoice[];
  assignments: readonly Assignment[];
  /** Null when the history could not be read; the rest of the page still works without it. */
  corrections: readonly Correction[] | null;
} = { id: null, loaded: false, failed: null, pharmacy: null, territories: [], assignments: [], corrections: [] };

export async function loadPharmacyAdmin(id: string): Promise<void> {
  if (screen.id !== id) {
    screen.id = id;
    screen.loaded = false;
  }
  const [ph, terr, corr] = await Promise.all([
    call<{ pharmacy: Pharmacy }>("GET", `/v1/pharmacies/${seg(id)}`),
    call<{ territories: TerritoryChoice[]; assignments: Assignment[] }>("GET", `/v1/admin/pharmacies/${seg(id)}/territory`),
    call<{ data: Correction[] }>("GET", `/v1/admin/pharmacies/${seg(id)}/corrections`),
  ]);
  if (!ph.ok || !terr.ok) {
    screen.failed = (!ph.ok ? ph : !terr.ok ? terr : null)?.text ?? t("loadFailed");
    render();
    return;
  }
  // The history is a record to read, not something the corrections need: a server older than
  // 0226 has no such route, and the page says so instead of refusing the form.
  screen.corrections = corr.ok ? corr.body.data : null;
  screen.pharmacy = ph.body.pharmacy;
  screen.territories = terr.body.territories;
  screen.assignments = terr.body.assignments;
  screen.failed = null;
  screen.loaded = true;
  render();
}

/** The fields the details form edits: name → the PATCH key and the pharmacy's current value. */
const DETAIL_FIELDS = [
  { name: "admin-name", key: "name", label: "name", max: 200, dir: "auto", required: true },
  { name: "admin-licence", key: "licenceNumber", label: "licence", max: 64, dir: "ltr", required: false },
  { name: "admin-chain", key: "chain", label: "chain", max: 120, dir: "auto", required: false },
  { name: "admin-phone", key: "phone", label: "phone", max: 32, dir: "ltr", required: false },
  { name: "admin-address", key: "address", label: "address", max: 400, dir: "auto", required: false },
  { name: "admin-city", key: "city", label: "city", max: 120, dir: "auto", required: false },
  { name: "admin-erp", key: "erpAccountId", label: "erpCustomer", max: 200, dir: "ltr", required: false },
] as const;

function currentOf(p: Pharmacy, key: (typeof DETAIL_FIELDS)[number]["key"]): string {
  return (p[key] ?? "") as string;
}

/**
 * The PATCH body for what the administrator changed: only the fields whose value differs from
 * the pharmacy as loaded, an emptied optional field as `null`. Pure, so the tests read it.
 */
export function detailChanges(p: Pharmacy, typed: Readonly<Record<string, string>>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of DETAIL_FIELDS) {
    const now = (typed[f.key] ?? "").trim();
    if (now === currentOf(p, f.key)) continue;
    out[f.key] = now === "" ? (f.required ? now : null) : now;
  }
  return out;
}

export function renderPharmacyAdmin(id: string): string {
  if (!isAdministrator()) return notice("warn", th("adminOnly"));
  if (screen.id !== id || (!screen.loaded && screen.failed === null)) return loadingState();
  if (screen.failed !== null || screen.pharmacy === null) {
    return state.online ? errorState(escapeHtml(screen.failed ?? t("loadFailed")), "places-padmin-retry") : offlineState();
  }
  const p = screen.pharmacy;
  const back = actions(`<a class="button secondary" href="${escapeHtml(href("/places/pharmacies/:id", { id }))}">${th("backToPharmacy")}</a>`);
  const closed = p.status === "closed" || p.status === "rejected";
  const details = section({
    heading: th("detailsHeading"),
    body: `${closed ? notice("note", th("pharmacyIsDecided", { status: p.status === "closed" ? t("closed") : t("rejected") })) : ""}<form id="places-padmin-details">${DETAIL_FIELDS.map((f) =>
      field(
        th(f.label),
        `<input type="text" name="${f.name}" maxlength="${String(f.max)}" dir="${f.dir}" value="${escapeHtml(currentOf(p, f.key))}" />`,
      ),
    ).join("")}${field(
      th("correctionReason"),
      `<input type="text" name="admin-details-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`,
    )}${actions(button({ id: "places-padmin-save", label: th("saveDetails"), disabled: !state.online || closed }))}</form>${
      closed
        ? ""
        : `<form id="places-padmin-close"><label><input type="checkbox" name="admin-close-confirm" /> ${th("closeConfirm")}</label>${field(
            th("closeReason"),
            `<input type="text" name="admin-close-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`,
          )}${actions(
            button({ id: "places-padmin-close-go", label: th("closePharmacy"), variant: "secondary", disabled: !state.online }),
          )}</form>`
    }`,
  });

  const current = screen.assignments.find((a) => a.validFrom <= localDate() && (a.validTo === null || a.validTo > localDate()));
  const assignmentList =
    screen.assignments.length === 0
      ? notice("note", th("noAssignments"))
      : list(
          screen.assignments.map((a) =>
            listItem({
              name: th(a.validTo === null ? "assignmentOpen" : "assignmentClosed", {
                code: a.territoryCode,
                name: a.territoryName,
                from: formatDate(a.validFrom),
                to: a.validTo === null ? "" : formatDate(a.validTo),
              }),
              meta: [
                ...(a.reason !== null ? [th("historyReason", { reason: a.reason })] : [th("assignmentNoReason")]),
                ...(a.changedBy !== null ? [th("assignmentBy", { name: a.changedBy })] : []),
              ],
            }),
          ),
        );
  const territoryForm =
    p.erpAccountId !== null
      ? notice("note", th("territoryFromAccount", { account: p.erpAccountId }))
      : closed
        ? ""
        : `<form id="places-padmin-territory">${field(
            th("territory"),
            `<select name="admin-territory">${screen.territories
              .map(
                (tr) =>
                  `<option value="${escapeHtml(tr.id)}"${current?.territoryId === tr.id ? " selected" : ""}>${escapeHtml(`${tr.code} — ${tr.name}`)}</option>`,
              )
              .join("")}</select>`,
          )}${field(th("validFromLabel"), `<input type="date" name="admin-valid-from" value="${escapeHtml(localDate())}" />`)}${field(
            th("yourReason"),
            `<input type="text" name="admin-territory-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`,
          )}${actions(button({ id: "places-padmin-assign", label: th("assignTerritory"), disabled: !state.online || screen.territories.length === 0 }))}</form>`;
  const territory = section({
    heading: th("territoryHeading"),
    body: `${notice("note", current === undefined ? th("territoryNone") : th("territoryNow", { code: current.territoryCode, name: current.territoryName }))}${territoryForm}<h3>${th(
      "assignmentsHeading",
    )}</h3>${assignmentList}`,
  });
  return `<p><strong>${escapeHtml(p.name)}</strong></p>${back}${details}${renderCorrections(screen.corrections)}${territory}`;
}

/** The field's label in the screen's language, for a correction's line. */
const FIELD_LABEL: Readonly<Record<string, Parameters<typeof t>[0]>> = {
  name: "name",
  licenceNumber: "licence",
  chain: "chain",
  phone: "phone",
  address: "address",
  city: "city",
  erpAccountId: "erpCustomer",
  status: "statusField",
};

/** Every correction of the pharmacy's facts, newest first, with who made it and why. Exported for the tests. */
export function renderCorrections(corrections: readonly Correction[] | null): string {
  if (corrections === null) {
    return section({ heading: th("correctionsHeading"), body: notice("warn", th("correctionsUnavailable")) });
  }
  const items = corrections.map((c) =>
    listItem({
      name: th("correctionLine", { name: c.changedBy.name, when: formatDateTime(c.changedAt) }),
      meta: [
        th("historyReason", { reason: c.reason }),
        ...c.changes.map((ch) =>
          th("correctionChange", {
            field: t(FIELD_LABEL[ch.field] ?? "name"),
            from: ch.from ?? t("correctionNone"),
            to: ch.to ?? t("correctionNone"),
          }),
        ),
      ],
    }),
  );
  return section({
    heading: th("correctionsHeading"),
    body: `${notice("note", th("correctionsNote"))}${items.length === 0 ? notice("note", th("noCorrections")) : list(items)}`,
  });
}

async function saveDetails(id: string): Promise<void> {
  if (needsNetwork() || screen.pharmacy === null) return;
  const typed: Record<string, string> = {};
  for (const f of DETAIL_FIELDS) typed[f.key] = value(f.name);
  const changes = detailChanges(screen.pharmacy, typed);
  if (Object.keys(changes).length === 0) {
    failed({ text: t("nothingChanged"), status: 0 });
    return;
  }
  if (changes["name"] === "") {
    failed({ text: t("fillName"), status: 0 });
    return;
  }
  const reason = value("admin-details-reason");
  if (reason.length < 10) {
    failed({ text: t("needReason"), status: 0 });
    return;
  }
  const answer = await call("PATCH", `/v1/admin/pharmacies/${seg(id)}`, { ...changes, reason });
  if (!answer.ok) {
    failed(answer);
    return;
  }
  clearFormDraft();
  say("good", t("detailsSaved"));
  await loadPharmacyAdmin(id);
}

async function closePharmacy(id: string): Promise<void> {
  if (needsNetwork()) return;
  if (!checked("admin-close-confirm")) {
    failed({ text: t("closeNeedsConfirm"), status: 0 });
    return;
  }
  const reason = value("admin-close-reason");
  if (reason.length < 10) {
    failed({ text: t("needReason"), status: 0 });
    return;
  }
  const answer = await call("PATCH", `/v1/admin/pharmacies/${seg(id)}`, { status: "closed", reason });
  if (!answer.ok) {
    failed(answer);
    return;
  }
  clearFormDraft();
  say("good", t("pharmacyClosed"));
  await loadPharmacyAdmin(id);
}

async function assignTerritory(id: string): Promise<void> {
  if (needsNetwork()) return;
  const territoryId = value("admin-territory");
  const validFrom = value("admin-valid-from");
  const reason = value("admin-territory-reason");
  if (reason.length < 10) {
    failed({ text: t("needReason"), status: 0 });
    return;
  }
  if (territoryId === "" || !/^\d{4}-\d{2}-\d{2}$/.test(validFrom)) {
    failed({ text: t("territoryNeedsChoice"), status: 0 });
    return;
  }
  const answer = await call("PUT", `/v1/admin/pharmacies/${seg(id)}/territory`, { territoryId, validFrom, reason });
  if (!answer.ok) {
    failed(answer);
    return;
  }
  clearFormDraft();
  say("good", t("territorySaved"));
  await loadPharmacyAdmin(id);
}

export function wirePharmacyAdmin(id: string, root: HTMLElement): void {
  root.querySelector("#places-padmin-retry")?.addEventListener("click", () => void loadPharmacyAdmin(id));
  root.querySelector("#places-padmin-save")?.addEventListener("click", () => void saveDetails(id));
  root.querySelector("#places-padmin-close-go")?.addEventListener("click", () => void closePharmacy(id));
  root.querySelector("#places-padmin-assign")?.addEventListener("click", () => void assignTerritory(id));
}

/** For tests: forget the screen. */
export function resetPharmacyAdminForTest(): void {
  screen.id = null;
  screen.loaded = false;
  screen.failed = null;
  screen.pharmacy = null;
  screen.corrections = [];
}
