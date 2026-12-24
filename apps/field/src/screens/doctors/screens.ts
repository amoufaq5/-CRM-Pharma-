import { state } from "../../app/state.js";
import { ago, formatDate, formatDateTime } from "../../i18n/format.js";
import { locale } from "../../i18n/index.js";
import { say } from "../../ui/toast.js";
import { href, type RouteContext } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
import { runtime } from "../../app/runtime.js";
import { visitStatusLabel, visitTypeLabel } from "../visits/view.js";
import { rememberDoctors } from "./directory.js";
import { t, th } from "./i18n.js";
import {
  DoctorDetail,
  DoctorPage,
  doctorName,
  doctorQuery,
  doctorsPath,
  filtersFrom,
  filtersQuery,
  freshnessLine,
  SpecialtyList,
  specialtyName,
  type Doctor,
  type DoctorFilters,
  type Freshness,
  type Specialty,
} from "./model.js";

/**
 * The doctor list and one doctor's page (docs/ADR-0017).
 *
 * Read from the server on entry and kept in memory for the session; nothing here is stored on the
 * device. The list is the CRM's mirror of the ERP's contacts at the accounts the caller covers,
 * so every screen says how fresh that mirror is.
 */

type Failure = { readonly offline: boolean; readonly message: string };

const listView: {
  key: string;
  loading: boolean;
  failure: Failure | null;
  page: DoctorPage | null;
  rows: Doctor[];
} = { key: "", loading: false, failure: null, page: null, rows: [] };

/** The company's specialty list (0226), read once per session for the filter and the form. */
const specialties: { loaded: boolean; data: readonly Specialty[] } = { loaded: false, data: [] };

async function ensureSpecialties(): Promise<void> {
  if (specialties.loaded) return;
  const r = await get("/v1/specialties?includeRetired=true");
  if (!r.ok) return;
  const parsed = SpecialtyList.safeParse(r.body);
  if (!parsed.success) return;
  specialties.data = parsed.data.data;
  specialties.loaded = true;
}

const detailView: {
  id: string;
  loading: boolean;
  failure: Failure | null;
  notFound: boolean;
  data: DoctorDetail | null;
} = { id: "", loading: false, failure: null, notFound: false, data: null };

/** For tests: forget both screens. */
export function resetDoctorScreensForTest(): void {
  listView.key = "";
  listView.loading = false;
  listView.failure = null;
  listView.page = null;
  listView.rows = [];
  detailView.id = "";
  detailView.loading = false;
  detailView.failure = null;
  detailView.notFound = false;
  detailView.data = null;
  specialties.loaded = false;
  specialties.data = [];
}

async function get(path: string): Promise<{ ok: true; body: unknown } | { ok: false; status: number | null; failure: Failure }> {
  const transport = runtime.transport;
  if (transport === null) return { ok: false, status: null, failure: { offline: true, message: t("offline") } };
  const r = await transport.request("GET", path);
  if (r.kind === "ok") return { ok: true, body: r.body };
  if (r.kind === "network") return { ok: false, status: null, failure: { offline: true, message: t("noNetwork") } };
  return { ok: false, status: r.status, failure: { offline: false, message: t("serverSaid", { detail: r.detail ?? String(r.status) }) } };
}

/** The freshness line every doctor screen opens with, plus the last refresh's error if any. */
export function renderFreshness(f: Freshness, now: number): string {
  const line = freshnessLine(f);
  const sentence = th(line.key, { when: ago(line.at, now) });
  const error = f.lastError !== null && f.level !== "fresh" ? notice("error", th("lastError", { error: f.lastError })) : "";
  return line.tone === "note" ? `<p class="meta">${sentence}</p>${error}` : `${notice(line.tone, sentence)}${error}`;
}

function doctorNameHtml(d: Doctor): string {
  const name = doctorName(d);
  return name !== null ? `<bdi>${escapeHtml(name)}</bdi>` : `${th("nameWithheld")} · <bdi dir="ltr">${escapeHtml(d.contactId)}</bdi>`;
}

/**
 * What a row says the doctor does: the CRM's specialty when one is filed (0226), otherwise the
 * ERP's title, which in practice often holds it.
 */
function specialtyOrTitle(d: Doctor): string | null {
  if (d.specialty !== null && d.specialty !== undefined) return `<bdi>${escapeHtml(specialtyName(d.specialty, locale()))}</bdi>`;
  return d.title !== null ? `<bdi>${escapeHtml(d.title)}</bdi>` : null;
}

/** One row of the list: name, then specialty (or title), account and primary flag. Exported for the tests. */
export function doctorRow(d: Doctor): string {
  const what = specialtyOrTitle(d);
  const meta = [
    ...(what !== null ? [what] : []),
    `<bdi>${escapeHtml(text(d.accountName, d.accountId))}</bdi>`,
    ...(d.isPrimary === true ? [th("primaryContact")] : []),
  ].join(" · ");
  return listItem({
    name: `<a href="${escapeHtml(href("/doctors/:contactId", { contactId: d.contactId }))}">${doctorNameHtml(d)}</a>`,
    meta,
  });
}

// ---- the list ----------------------------------------------------------------------------------

export async function loadList(ctx: RouteContext): Promise<void> {
  const filters = filtersFrom(ctx.query);
  const key = JSON.stringify(filters);
  listView.key = key;
  listView.loading = true;
  listView.failure = null;
  listView.rows = [];
  listView.page = null;
  render();
  const [r] = await Promise.all([get(doctorsPath(filters)), ensureSpecialties()]);
  if (listView.key !== key) return;
  listView.loading = false;
  if (!r.ok) {
    listView.failure = r.failure;
  } else {
    const parsed = DoctorPage.safeParse(r.body);
    if (parsed.success) {
      listView.page = parsed.data;
      listView.rows = [...parsed.data.data];
      rememberDoctors(parsed.data.data, parsed.data.freshness);
    } else {
      listView.failure = { offline: false, message: t("serverSaid", { detail: parsed.error.issues[0]?.message ?? "" }) };
    }
  }
  render();
}

async function loadMore(filters: DoctorFilters): Promise<void> {
  const offset = listView.page?.nextOffset ?? null;
  if (offset === null || listView.loading) return;
  const key = listView.key;
  listView.loading = true;
  render();
  const r = await get(doctorsPath(filters, offset));
  if (listView.key !== key) return;
  listView.loading = false;
  if (r.ok) {
    const parsed = DoctorPage.safeParse(r.body);
    if (parsed.success) {
      listView.page = parsed.data;
      listView.rows.push(...parsed.data.data);
      rememberDoctors(parsed.data.data, parsed.data.freshness);
    }
  } else {
    listView.failure = r.failure;
  }
  render();
}

function selectOptions(options: readonly { value: string; label: string }[], selected: string, allLabel: string): string {
  return `<option value="">${allLabel}</option>${options
    .map((o) => `<option value="${escapeHtml(o.value)}"${o.value === selected ? " selected" : ""}>${escapeHtml(o.label)}</option>`)
    .join("")}`;
}

export function renderList(ctx: RouteContext): string {
  const filters = filtersFrom(ctx.query);
  const territories = listView.page?.territories ?? [];
  const accounts = state.accounts.map((a) => ({ value: a.erp_account_id, label: text(a.name, a.erp_account_id) }));
  const form = `<form id="doctor-search" role="search">
    ${field(
      th("searchLabel"),
      `<input type="search" name="q" dir="auto" maxlength="200" autocomplete="off" value="${escapeHtml(filters.q)}" placeholder="${escapeHtml(t("searchPlaceholder"))}" />`,
    )}
    <div class="row">
      ${
        territories.length > 1 || filters.territory !== ""
          ? field(
              th("territoryLabel"),
              `<select name="territory">${selectOptions(
                territories.map((x) => ({ value: x.id, label: x.name })),
                filters.territory,
                th("allTerritories"),
              )}</select>`,
            )
          : ""
      }
      ${field(th("accountLabel"), `<select name="account">${selectOptions(accounts, filters.account, th("allAccounts"))}</select>`)}
      ${
        specialties.data.length > 0 || (filters.specialty ?? "") !== ""
          ? field(
              th("specialtyLabel"),
              `<select name="specialty">${selectOptions(
                [
                  { value: "none", label: t("specialtyNoneFiled") },
                  ...specialties.data
                    .filter((x) => x.active || x.id === filters.specialty)
                    .map((x) => ({ value: x.id, label: specialtyName(x, locale()) })),
                ],
                filters.specialty ?? "",
                th("allSpecialties"),
              )}</select>`,
            )
          : ""
      }
    </div>
    ${actions(
      button({ id: "doctor-search-go", type: "submit", label: th("search") }),
      filters.q !== "" || filters.territory !== "" || filters.account !== "" || (filters.specialty ?? "") !== ""
        ? `<a class="button secondary" href="${escapeHtml(href("/doctors"))}">${th("clear")}</a>`
        : "",
    )}
  </form>`;

  let body: string;
  if (listView.failure !== null && listView.page === null) {
    body = listView.failure.offline && !state.online ? offlineState() : errorState(escapeHtml(listView.failure.message), "doctor-list-retry");
  } else if (listView.page === null) {
    body = loadingState();
  } else {
    const fresh = renderFreshness(listView.page.freshness, ctx.now);
    const rows = listView.rows;
    const empty =
      listView.page.freshness.level === "never_synced"
        ? ""
        : notice("note", filters.q !== "" ? th("noMatches", { q: filters.q }) : th("noDoctors"));
    const count = rows.length > 0 ? `<p class="meta">${th("resultCount", { count: rows.length })}</p>` : "";
    const more =
      listView.page.nextOffset !== null
        ? actions(button({ id: "doctor-list-more", label: th("more"), variant: "secondary", disabled: listView.loading }))
        : "";
    body = `${fresh}${rows.length === 0 ? empty : `${count}${list(rows.map(doctorRow))}${more}`}`;
  }
  return `${section({ body: form })}${section({ body })}`;
}

export function wireList(ctx: RouteContext, root: HTMLElement): void {
  const filters = filtersFrom(ctx.query);
  root.querySelector("#doctor-search")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.target as HTMLFormElement);
    const next: DoctorFilters = {
      q: String(data.get("q") ?? "").trim(),
      territory: String(data.get("territory") ?? ""),
      account: String(data.get("account") ?? ""),
      specialty: String(data.get("specialty") ?? ""),
    };
    globalThis.location.hash = href("/doctors", {}, filtersQuery(next));
  });
  root.querySelector("#doctor-list-more")?.addEventListener("click", () => void loadMore(filters));
  root.querySelector("#doctor-list-retry")?.addEventListener("click", () => void loadList(ctx));
}

// ---- one doctor --------------------------------------------------------------------------------

export async function loadDetail(contactId: string): Promise<void> {
  detailView.id = contactId;
  detailView.loading = true;
  detailView.failure = null;
  detailView.notFound = false;
  detailView.data = null;
  render();
  const [r] = await Promise.all([get(`/v1/doctors/${encodeURIComponent(contactId)}`), ensureSpecialties()]);
  if (detailView.id !== contactId) return;
  detailView.loading = false;
  if (r.ok) {
    const parsed = DoctorDetail.safeParse(r.body);
    if (parsed.success) {
      detailView.data = parsed.data;
      rememberDoctors([parsed.data.doctor], parsed.data.freshness);
    } else {
      detailView.failure = { offline: false, message: t("serverSaid", { detail: parsed.error.issues[0]?.message ?? "" }) };
    }
  } else if (r.status === 404) {
    detailView.notFound = true;
    detailView.failure = r.failure;
  } else {
    detailView.failure = r.failure;
  }
  render();
}

/** The links that carry this doctor to the screens that act on one. Exported for the tests. */
export function doctorLinks(d: Doctor): {
  readonly recordVisit: string;
  readonly planVisit: string;
  readonly marketing: string;
  readonly contactPin: string;
  readonly accountPin: string;
} {
  const carry = doctorQuery(d);
  const name = doctorName(d);
  return {
    recordVisit: href("/visits/new", {}, carry),
    planVisit: href("/visits/new", {}, { ...carry, mode: "planned" }),
    marketing: href("/doctors/:accountId/:contactId", { accountId: d.accountId, contactId: d.contactId }, name !== null ? { name } : {}),
    contactPin: href("/places/accounts/:id", { id: d.accountId }, { contact: d.contactId }),
    accountPin: href("/places/accounts/:id", { id: d.accountId }),
  };
}

export function renderDetail(contactId: string, now: number): string {
  const back = `<p><a href="${escapeHtml(href("/doctors"))}">${th("back")}</a></p>`;
  if (detailView.id !== contactId || (detailView.loading && detailView.data === null)) return loadingState();
  if (detailView.data === null) {
    if (detailView.notFound) return `${back}${notice("warn", escapeHtml(detailView.failure?.message ?? t("notFound")))}`;
    if (detailView.failure !== null) {
      return detailView.failure.offline && !state.online
        ? offlineState()
        : errorState(escapeHtml(detailView.failure.message), "doctor-detail-retry");
    }
    return loadingState();
  }
  const { doctor: d, territories, visits, freshness } = detailView.data;
  const links = doctorLinks(d);
  const filed = detailView.data.specialty ?? null;
  const facts = list([
    listItem({ name: th("account"), meta: `<bdi>${escapeHtml(text(d.accountName, d.accountId))}</bdi>` }),
    listItem({
      name: th("specialty"),
      meta:
        filed === null
          ? th("specialtyNone")
          : [
              `<bdi>${escapeHtml(specialtyName(filed, locale()))}</bdi>${filed.active ? "" : ` · ${th("specialtyRetired")}`}`,
              ...(filed.setBy !== null && filed.setAt !== null
                ? [th("specialtySetBy", { name: filed.setBy, when: formatDateTime(filed.setAt) })]
                : []),
              ...(filed.reason !== null ? [th("specialtyReason", { reason: filed.reason })] : []),
            ],
    }),
    listItem({ name: th("title"), meta: d.title !== null ? `<bdi>${escapeHtml(d.title)}</bdi>` : th("titleNone") }),
    ...(d.isPrimary === true ? [listItem({ name: th("primaryContact") })] : []),
    listItem({
      name: th("territories"),
      meta: territories.length === 0 ? th("noTerritories") : territories.map((x) => `<bdi>${escapeHtml(x.name)}</bdi>`).join(" · "),
    }),
    listItem({ name: th("erpId"), meta: `<bdi dir="ltr">${escapeHtml(d.contactId)}</bdi>` }),
  ]);
  const head = section({
    heading: doctorNameHtml(d),
    body: `${renderFreshness(freshness, now)}${d.nameWithheld ? notice("note", th("nameWithheldHelp")) : ""}${facts}`,
  });
  const act = section({
    heading: th("actionsHeading"),
    body: `${actions(
      `<a class="button" href="${escapeHtml(links.recordVisit)}">${th("recordVisit")}</a>`,
      `<a class="button secondary" href="${escapeHtml(links.planVisit)}">${th("planVisit")}</a>`,
    )}${list([
      listItem({ name: `<a href="${escapeHtml(links.marketing)}">${th("marketingPage")}</a>` }),
      listItem({ name: `<a href="${escapeHtml(links.contactPin)}">${th("practicePin")}</a>`, meta: th("pinHelp") }),
      listItem({ name: `<a href="${escapeHtml(links.accountPin)}">${th("accountPin")}</a>` }),
    ])}`,
  });
  const history = section({
    heading: th("visitsHeading"),
    body:
      visits.length === 0
        ? notice("note", th("noVisits"))
        : list(
            visits.map((v) =>
              listItem({
                name: `<a href="${escapeHtml(href("/visits/:id", { id: v.id }))}">${th("visitLine", {
                  date: v.occurredAt !== null ? formatDate(v.occurredAt.slice(0, 10)) : v.plannedFor !== null ? formatDate(v.plannedFor) : "—",
                  type: visitTypeLabel(v.visitType),
                  status: visitStatusLabel(v.status),
                })}</a>`,
              }),
            ),
          ),
  });
  return `${back}${head}${renderSpecialtyForm(detailView.data.canSetSpecialty === true, filed)}${act}${history}`;
}

/**
 * Filing the doctor under a specialty, for the people who keep the doctor register (compliance and
 * administrators, 0226). Every filing states why, and the reason is shown with it.
 */
function renderSpecialtyForm(canSet: boolean, filed: { readonly id: string } | null): string {
  if (!canSet) return "";
  const options = specialties.data.filter((x) => x.active || x.id === filed?.id);
  if (options.length === 0) return section({ heading: th("specialtyHeading"), body: notice("note", th("specialtyListEmpty")) });
  return section({
    heading: th("specialtyHeading"),
    body: `<form id="doctor-specialty-form">
      ${field(
        th("specialty"),
        `<select name="specialtyId"><option value="">${th("specialtyClear")}</option>${options
          .map(
            (x) =>
              `<option value="${escapeHtml(x.id)}"${x.id === filed?.id ? " selected" : ""}${x.active ? "" : " disabled"}>${escapeHtml(specialtyName(x, locale()))}</option>`,
          )
          .join("")}</select>`,
      )}
      ${field(th("specialtyReasonLabel"), `<input type="text" name="reason" maxlength="1000" dir="auto" placeholder="${escapeHtml(t("specialtyReasonPlaceholder"))}" />`)}
      ${actions(button({ id: "doctor-specialty-save", type: "submit", label: th("specialtySave"), disabled: !state.online }))}
    </form>`,
  });
}

async function saveSpecialty(contactId: string, form: HTMLFormElement): Promise<void> {
  const data = new FormData(form);
  const specialtyId = String(data.get("specialtyId") ?? "");
  const reason = String(data.get("reason") ?? "").trim();
  if (reason.length < 10) {
    say("error", t("specialtyNeedsReason"));
    render();
    return;
  }
  const transport = runtime.transport;
  if (transport === null || !state.online) {
    say("warn", t("noNetwork"));
    render();
    return;
  }
  const r = await transport.request("PUT", `/v1/doctors/${encodeURIComponent(contactId)}/specialty`, {
    specialtyId: specialtyId === "" ? null : specialtyId,
    reason,
  });
  if (r.kind !== "ok") {
    say("error", r.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: r.detail ?? String(r.status) }));
    render();
    return;
  }
  say("good", t("specialtySaved"));
  await loadDetail(contactId);
}

export function wireDetail(contactId: string, root: HTMLElement): void {
  root.querySelector("#doctor-detail-retry")?.addEventListener("click", () => void loadDetail(contactId));
  root.querySelector("#doctor-specialty-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveSpecialty(contactId, event.target as HTMLFormElement);
  });
}
