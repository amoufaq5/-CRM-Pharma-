import { clearFormDraft } from "../../app/draft.js";
import { authorId } from "../../app/names.js";
import { state } from "../../app/state.js";
import { formatDateTime, formatNumber } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { isManager } from "../team/state.js";
import { t, th } from "./i18n.js";
import {
  countOutcomes,
  daysBefore,
  IMPORT_OUTCOMES_TO_SHOW,
  moveTimes,
  type ChangeToDecide,
  type CheckSummaryRow,
  type ImportRow,
  type Pharmacy,
  type PlacePolicy,
  type Verdict,
  type VisitCheck,
} from "./model.js";
import { decideChange } from "./pin.js";
import { decidePharmacy, isAdministrator } from "./register.js";
import { call, distanceText, failed, mapsLink, needsNetwork, seg, value } from "./shared.js";

/**
 * The manager's side of places: the moves and pharmacies waiting for a decision, the check-in
 * verdicts of the team, and (for an administrator) the imports and thresholds.
 *
 * A verdict is a flag to look at, never a refusal: a rep whose phone said they were 2 km away
 * may have checked in from the car park of a hospital with one entrance on the far side. The
 * screen says so under every verdict.
 */

// ---- approvals --------------------------------------------------------------------------------

const approvals: { loaded: boolean; failed: string | null; changes: readonly ChangeToDecide[]; pharmacies: readonly Pharmacy[] } = {
  loaded: false,
  failed: null,
  changes: [],
  pharmacies: [],
};

export async function loadApprovals(): Promise<void> {
  const [changes, pharmacies] = await Promise.all([
    call<{ data: ChangeToDecide[] }>("GET", "/v1/team/place-changes"),
    call<{ data: Pharmacy[] }>("GET", "/v1/pharmacies?status=decidable&limit=200"),
  ]);
  if (!changes.ok || !pharmacies.ok) {
    approvals.failed = (!changes.ok ? changes : pharmacies.ok ? null : pharmacies)?.text ?? t("loadFailed");
    render();
    return;
  }
  approvals.changes = changes.body.data;
  approvals.pharmacies = pharmacies.body.data;
  approvals.failed = null;
  approvals.loaded = true;
  render();
}

export function renderApprovals(): string {
  if (approvals.failed !== null) return state.online ? errorState(escapeHtml(approvals.failed), "places-approvals-retry") : offlineState();
  if (!approvals.loaded) return loadingState();
  const reason = `<form id="places-approvals-form">${field(th("decisionReason"), `<input type="text" name="places-decision-reason" maxlength="1000" />`)}</form>`;
  const moves =
    approvals.changes.length === 0
      ? notice("note", th("noMoves"))
      : list(
          approvals.changes.map((c) =>
            listItem({
              name: c.place.kind === "pharmacy" && c.place.pharmacyId !== null
                ? `<a href="${escapeHtml(href("/places/pharmacies/:id", { id: c.place.pharmacyId }))}">${escapeHtml(c.placeName ?? "—")}</a>`
                : `<a href="${escapeHtml(href("/places/accounts/:id", { id: c.place.erpAccountId ?? "" }))}">${escapeHtml(c.placeName ?? c.place.erpAccountId ?? "—")}</a>`,
              meta: [
                th("moveLine", { name: c.proposedBy.name, distance: distanceText(c.distanceMovedM) }),
                `<bdi>${escapeHtml(c.reason)}</bdi>`,
                // When the point was captured, and when it arrived if it waited on a device (0226).
                ...(() => {
                  const times = moveTimes(c);
                  return [
                    th("historyMoveCaptured", { when: formatDateTime(times.capturedAt) }),
                    ...(times.receivedLater !== null ? [th("historyMoveReceived", { when: formatDateTime(times.receivedLater) })] : []),
                  ];
                })(),
              ],
              actions: actions(
                mapsLink(c.place.latitude, c.place.longitude),
                mapsLink(c.latitude, c.longitude),
                button({ label: th("approve"), data: { placesChange: `${c.id}:approve` }, disabled: !state.online }),
                button({ label: th("reject"), variant: "secondary", data: { placesChange: `${c.id}:reject` }, disabled: !state.online }),
              ),
            }),
          ),
        );
  const pharmacies =
    approvals.pharmacies.length === 0
      ? notice("note", th("noPendingPharmacies"))
      : list(
          approvals.pharmacies.map((p) =>
            listItem({
              name: `<a href="${escapeHtml(href("/places/pharmacies/:id", { id: p.id }))}">${escapeHtml(p.name)}</a>`,
              meta: [
                th("addedBy", { name: p.createdBy.name }),
                ...[p.licenceNumber, p.city].filter((x): x is string => x !== null).map((x) => `<bdi>${escapeHtml(x)}</bdi>`),
              ],
              actions: actions(
                ...(p.location !== null ? [mapsLink(p.location.latitude, p.location.longitude)] : []),
                button({ label: th("confirm"), data: { placesPharmacy: `${p.id}:approve` }, disabled: !state.online }),
                button({ label: th("reject"), variant: "secondary", data: { placesPharmacy: `${p.id}:reject` }, disabled: !state.online }),
              ),
            }),
          ),
        );
  const empty = approvals.changes.length === 0 && approvals.pharmacies.length === 0 ? notice("note", th("managerOnly")) : "";
  return `${empty}${reason}${section({ heading: th("movesHeading"), body: moves })}${section({ heading: th("pharmaciesHeading"), body: pharmacies })}`;
}

export function wireApprovals(root: HTMLElement): void {
  root.querySelector("#places-approvals-retry")?.addEventListener("click", () => void loadApprovals());
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-change]")) {
    b.addEventListener("click", () => {
      const [id = "", action] = (b.dataset["placesChange"] ?? "").split(":");
      if (action !== "approve" && action !== "reject") return;
      void decideChange(id, action, value("places-decision-reason"), loadApprovals);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-places-pharmacy]")) {
    b.addEventListener("click", () => {
      const [id = "", action] = (b.dataset["placesPharmacy"] ?? "").split(":");
      void decidePharmacy(id, action === "approve", value("places-decision-reason"), loadApprovals);
    });
  }
}

// ---- check-in verification --------------------------------------------------------------------

const verdictKey = (v: Verdict): `verdict_${Verdict}` => `verdict_${v}`;

/** What a verdict says, in lines: the label, then the measurement behind it. Trusted HTML. */
export function checkLines(c: VisitCheck): readonly string[] {
  return [
    th(verdictKey(c.verdict)),
    ...(c.distanceM !== null ? [th("checkDistance", { distance: distanceText(c.distanceM), threshold: distanceText(c.farThresholdM) })] : []),
    ...(c.checkinAccuracyM !== null
      ? [th("checkAccuracy", { distance: distanceText(c.checkinAccuracyM), max: distanceText(c.maxAccuracyM) })]
      : []),
  ];
}

const checks: {
  loaded: boolean;
  failed: string | null;
  from: string;
  to: string;
  scope: "own" | "team";
  policy: PlacePolicy | null;
  summary: readonly CheckSummaryRow[];
  flagged: readonly VisitCheck[];
} = { loaded: false, failed: null, from: "", to: "", scope: "own", policy: null, summary: [], flagged: [] };

export async function loadChecks(): Promise<void> {
  if (checks.to === "") {
    checks.to = new Date().toISOString().slice(0, 10);
    checks.from = daysBefore(checks.to, 30);
    checks.scope = isManager() ? "team" : "own";
  }
  const period = `from=${seg(checks.from)}&to=${seg(checks.to)}`;
  const me = authorId();
  const [summary, flagged] = await Promise.all([
    call<{ policy: PlacePolicy; data: CheckSummaryRow[] }>("GET", `/v1/reports/place-checks?${period}&scope=${checks.scope}`),
    call<{ data: VisitCheck[] }>("GET", `/v1/team/place-checks?${period}${checks.scope === "own" && me !== null ? `&repId=${seg(me)}` : ""}`),
  ]);
  if (!summary.ok || !flagged.ok) {
    checks.failed = (!summary.ok ? summary : flagged.ok ? null : flagged)?.text ?? t("loadFailed");
    render();
    return;
  }
  checks.policy = summary.body.policy;
  checks.summary = summary.body.data;
  checks.flagged = flagged.body.data;
  checks.failed = null;
  checks.loaded = true;
  render();
}

export function renderChecks(): string {
  const form = `<form id="places-checks-form">${field(th("from"), `<input type="date" name="checks-from" value="${escapeHtml(checks.from)}" />`)}${field(
    th("to"),
    `<input type="date" name="checks-to" value="${escapeHtml(checks.to)}" />`,
  )}${
    isManager()
      ? field(
          th("period"),
          `<select name="checks-scope"><option value="team"${checks.scope === "team" ? " selected" : ""}>${th("scopeTeam")}</option><option value="own"${
            checks.scope === "own" ? " selected" : ""
          }>${th("scopeOwn")}</option></select>`,
        )
      : ""
  }${actions(button({ type: "submit", label: th("show"), disabled: !state.online }))}</form>`;
  if (checks.failed !== null) return `${form}${state.online ? errorState(escapeHtml(checks.failed), "places-checks-retry") : offlineState()}`;
  if (!checks.loaded) return `${form}${loadingState()}`;
  const policy =
    checks.policy === null
      ? ""
      : notice(
          "note",
          `${th("policyLine", { threshold: distanceText(checks.policy.farThresholdM), max: distanceText(checks.policy.maxAccuracyM) })} ${th("checkNotFlagged")}`,
        );
  const summary = list(
    checks.summary.map((r) =>
      listItem({
        name: escapeHtml(r.repName),
        meta: th("summaryLine", {
          visits: formatNumber(r.visits),
          near: formatNumber(r.near),
          far: formatNumber(r.farFromPlace),
          low: formatNumber(r.lowAccuracy),
          none: formatNumber(r.noCheckin),
          noPlace: formatNumber(r.noPlace),
        }),
      }),
    ),
  );
  const flagged =
    checks.flagged.length === 0
      ? notice("good", th("noFlagged"))
      : list(
          checks.flagged.map((c) =>
            listItem({
              name: `<a href="${escapeHtml(href("/visits/:id", { id: c.visitId }))}">${escapeHtml(c.accountName ?? c.erpAccountId)}</a>`,
              meta: [`${escapeHtml(c.repName)}${c.occurredAt !== null ? ` · ${escapeHtml(formatDateTime(c.occurredAt))}` : ""}`, ...checkLines(c)],
              metaTone: c.verdict === "far_from_place" ? "error" : "",
              actions: actions(
                `<a class="button secondary" href="${escapeHtml(href("/places/accounts/:id", { id: c.erpAccountId }))}">${th("accountLink")}</a>`,
              ),
            }),
          ),
        );
  return `${form}${policy}${section({ heading: th("summaryHeading"), body: summary })}${section({ heading: th("flaggedHeading"), body: flagged })}`;
}

export function wireChecks(root: HTMLElement): void {
  root.querySelector("#places-checks-retry")?.addEventListener("click", () => void loadChecks());
  root.querySelector("#places-checks-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const from = value("checks-from");
    const to = value("checks-to");
    if (from !== "" && to !== "") {
      checks.from = from;
      checks.to = to;
    }
    const scope = value("checks-scope");
    if (scope === "team" || scope === "own") checks.scope = scope;
    checks.loaded = false;
    render();
    void loadChecks();
  });
}

// ---- the verdict on one visit (shown inside the visit screen) ---------------------------------

const visitChecks = new Map<string, VisitCheck | null | "failed">();

/** Fetches a visit's verdict for the visit screen. Never throws; a failure just hides the block. */
export async function loadVisitPlaceCheck(visitId: string): Promise<void> {
  const answer = await call<{ check: VisitCheck | null }>("GET", `/v1/visits/${seg(visitId)}/place-check`);
  visitChecks.set(visitId, answer.ok ? answer.body.check : "failed");
  render();
}

/** The check-in block of a visit screen, or nothing when the server has not answered. */
export function renderVisitPlaceCheck(visitId: string): string {
  const c = visitChecks.get(visitId);
  if (c === undefined || c === "failed") return "";
  if (c === null) return section({ heading: th("checkHeading"), body: notice("note", th("noCheck")) });
  const tone = c.verdict === "near" ? "good" : c.verdict === "no_place" ? "note" : "warn";
  const [label = "", ...rest] = checkLines(c);
  return section({
    heading: th("checkHeading"),
    body: `${notice(tone, label)}${rest.map((r) => `<p class="meta">${r}</p>`).join("")}${
      c.verdict === "near" ? "" : `<p class="meta">${th("checkNotFlagged")}</p>`
    }${actions(
      ...(c.place !== null ? [mapsLink(c.place.latitude, c.place.longitude)] : []),
      `<a class="button secondary" href="${escapeHtml(href("/places/accounts/:id", { id: c.erpAccountId }))}">${th("accountLink")}</a>`,
    )}`,
  });
}

// ---- administration ---------------------------------------------------------------------------

const admin: { policy: PlacePolicy | null; failed: string | null; result: string | null } = { policy: null, failed: null, result: null };

export async function loadAdmin(): Promise<void> {
  const answer = await call<PlacePolicy>("GET", "/v1/place-policy");
  if (!answer.ok) {
    admin.failed = answer.text;
    render();
    return;
  }
  admin.policy = answer.body;
  admin.failed = null;
  render();
}

export function renderAdmin(): string {
  if (!isAdministrator()) return notice("warn", th("adminOnly"));
  if (admin.failed !== null) return state.online ? errorState(escapeHtml(admin.failed), "places-admin-retry") : offlineState();
  if (admin.policy === null) return loadingState();
  const reason = field(th("yourReason"), `<input type="text" name="places-admin-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`);
  const result = admin.result !== null ? notice("note", admin.result) : "";
  const importer = (id: string, heading: "importPharmaciesHeading" | "importPlacesHeading", hint: "importPharmaciesHint" | "importPlacesHint"): string =>
    section({
      heading: th(heading),
      body: `${notice("note", th(hint))}${field(th("chooseFile"), `<input type="file" accept=".csv,text/csv" name="${id}-file" />`)}${actions(
        button({ id: `${id}-go`, label: th("importButton"), disabled: !state.online }),
      )}`,
    });
  const p = admin.policy;
  return `<form id="places-admin-form">${reason}</form>${result}${importer("places-import-pharmacies", "importPharmaciesHeading", "importPharmaciesHint")}${importer(
    "places-import-places",
    "importPlacesHeading",
    "importPlacesHint",
  )}${section({
    heading: th("policyHeading"),
    body: `${p.isDefault ? notice("note", th("defaultPolicy")) : ""}<form id="places-policy-form">${field(
      th("farThreshold"),
      `<input type="number" name="policy-far" min="25" max="10000" step="1" value="${escapeHtml(String(p.farThresholdM))}" />`,
    )}${field(th("maxAccuracy"), `<input type="number" name="policy-acc" min="5" max="5000" step="1" value="${escapeHtml(String(p.maxAccuracyM))}" />`)}${actions(
      button({ id: "places-policy-save", label: th("savePolicy"), disabled: !state.online }),
    )}</form>`,
  })}`;
}

/** The result of an import as the administrator reads it: counts, then the rows to look at. */
function importSummary(rows: readonly ImportRow[]): string {
  const outcome = (o: string): string => {
    const key = `outcome_${o}`;
    const said = t(key as "outcome_added");
    return said === key ? o : said;
  };
  const counts = countOutcomes(rows)
    .map(([o, n]) => `${outcome(o)}: ${formatNumber(n)}`)
    .join(", ");
  const detail = rows
    .filter((r) => IMPORT_OUTCOMES_TO_SHOW.has(r.outcome))
    .slice(0, 50)
    .map((r) => `<br/>${th("rowLine", { row: formatNumber(r.row), outcome: outcome(r.outcome) })}${r.detail !== undefined ? ` — <bdi>${escapeHtml(r.detail)}</bdi>` : ""}`)
    .join("");
  return `${th("importResult", { summary: counts })}${detail}`;
}

async function runImport(id: string, path: string): Promise<void> {
  if (needsNetwork()) return;
  const input = document.querySelector(`[name="${id}-file"]`);
  const file = input instanceof HTMLInputElement ? input.files?.[0] : undefined;
  if (file === undefined) {
    failed({ text: t("noFile"), status: 0 });
    return;
  }
  const reason = value("places-admin-reason");
  if (reason.length < 10) {
    failed({ text: t("needReason"), status: 0 });
    return;
  }
  const csv = await file.text();
  const answer = await call<{ data: ImportRow[] }>("POST", path, { csv, reason });
  if (!answer.ok) {
    failed(answer);
    return;
  }
  admin.result = importSummary(answer.body.data);
  say("good", t("saved"));
  render();
}

async function savePolicy(): Promise<void> {
  if (needsNetwork()) return;
  const reason = value("places-admin-reason");
  if (reason.length < 10) {
    failed({ text: t("needReason"), status: 0 });
    return;
  }
  const answer = await call<PlacePolicy>("PUT", "/v1/admin/place-policy", {
    farThresholdM: Number(value("policy-far")),
    maxAccuracyM: Number(value("policy-acc")),
    reason,
  });
  if (!answer.ok) {
    failed(answer);
    return;
  }
  clearFormDraft();
  admin.policy = answer.body;
  say("good", t("saved"));
  render();
}

export function wireAdmin(root: HTMLElement): void {
  root.querySelector("#places-admin-retry")?.addEventListener("click", () => void loadAdmin());
  root.querySelector("#places-import-pharmacies-go")?.addEventListener("click", () => void runImport("places-import-pharmacies", "/v1/admin/pharmacies/import"));
  root.querySelector("#places-import-places-go")?.addEventListener("click", () => void runImport("places-import-places", "/v1/admin/places/import"));
  root.querySelector("#places-policy-save")?.addEventListener("click", () => void savePolicy());
}

/** For tests: forget the area's state. */
export function resetReviewForTest(): void {
  approvals.loaded = false;
  approvals.failed = null;
  checks.loaded = false;
  checks.to = "";
  visitChecks.clear();
  admin.policy = null;
  admin.failed = null;
  admin.result = null;
}
