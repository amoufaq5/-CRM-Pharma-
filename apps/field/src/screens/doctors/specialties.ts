import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { formatDate, formatNumber } from "../../i18n/format.js";
import { t, th } from "./i18n.js";
import { Specialty, SpecialtyImportAnswer, SpecialtyImportList, SpecialtyList, type SpecialtyImportRecord } from "./model.js";

/**
 * The company's list of doctor specialties (0226, docs/ADR-0022), under More.
 *
 * Everybody reads it — it is what the doctor list filters by. An administrator adds an entry in
 * English and Arabic, retires one or brings it back, or loads the standard list in one step; every
 * change states why, and the server records it with who made it (0061). An entry is retired, never
 * deleted, so a doctor filed under it keeps reading.
 */

const view: {
  loaded: boolean;
  failure: string | null;
  data: readonly Specialty[];
  busy: boolean;
  /** The file being imported, as text, and what the last check or import of it answered (ADR-0026). */
  importText: string | null;
  importFileName: string | null;
  checked: SpecialtyImportAnswer | null;
  imported: SpecialtyImportAnswer | null;
  imports: readonly SpecialtyImportRecord[];
  /** Whether the history leaves out the imports that changed nothing (ADR-0029). */
  hideNoChange: boolean;
} = {
  loaded: false,
  failure: null,
  data: [],
  busy: false,
  importText: null,
  importFileName: null,
  checked: null,
  imported: null,
  imports: [],
  hideNoChange: false,
};

const isAdministrator = (): boolean => state.roles.includes("administrator");
/** The keepers of the doctor register, who file doctors and so may import filings (ADR-0022, 0026). */
const isKeeper = (): boolean => state.roles.includes("administrator") || state.roles.includes("compliance");

/** For tests: forget the screen. */
export function resetSpecialtiesForTest(): void {
  view.loaded = false;
  view.failure = null;
  view.data = [];
  view.busy = false;
  view.importText = null;
  view.importFileName = null;
  view.checked = null;
  view.imported = null;
  view.imports = [];
}

export async function loadSpecialties(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) {
    view.failure = t("offline");
    render();
    return;
  }
  const r = await transport.request("GET", "/v1/specialties?includeRetired=true");
  if (r.kind !== "ok") {
    view.failure = r.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: r.detail ?? String(r.status) });
    render();
    return;
  }
  const parsed = SpecialtyList.safeParse(r.body);
  if (!parsed.success) {
    view.failure = t("serverSaid", { detail: parsed.error.issues[0]?.message ?? "" });
    render();
    return;
  }
  view.data = parsed.data.data;
  view.failure = null;
  view.loaded = true;
  if (isKeeper()) {
    const imports = await transport.request("GET", "/v1/admin/specialties/imports");
    const list = imports.kind === "ok" ? SpecialtyImportList.safeParse(imports.body) : null;
    view.imports = list !== null && list.success ? list.data.data : [];
  }
  render();
}

export function renderSpecialties(): string {
  if (view.failure !== null && !view.loaded) {
    return state.online ? errorState(escapeHtml(view.failure), "specialties-retry") : offlineState();
  }
  if (!view.loaded) return loadingState();
  const admin = isAdministrator();
  const items = view.data.map((s) =>
    listItem({
      name: `<bdi>${escapeHtml(s.nameEn)}</bdi> · <bdi dir="rtl" lang="ar">${escapeHtml(s.nameAr)}</bdi>`,
      meta: [`<bdi dir="ltr"><code>${escapeHtml(s.code)}</code></bdi>`, ...(s.active ? [] : [th("specialtyRetiredTag")])],
      ...(admin
        ? {
            actions: actions(
              button({
                label: s.active ? th("specialtyRetire") : th("specialtyRestore"),
                variant: "secondary",
                data: { specialtyToggle: `${s.id}:${s.active ? "retire" : "restore"}` },
                disabled: !state.online || view.busy,
              }),
            ),
          }
        : {}),
    }),
  );
  const listing = section({
    heading: th("specialtiesHeading"),
    body: `${notice("note", th("specialtiesNote"))}${items.length === 0 ? notice("note", th("specialtiesEmpty")) : list(items)}`,
  });
  const importer = isKeeper() ? renderImport() : "";
  if (!admin) return `${listing}${importer}`;
  const reason = field(
    th("specialtyReasonLabel"),
    `<input type="text" name="specialty-admin-reason" maxlength="1000" dir="auto" placeholder="${escapeHtml(t("specialtyAdminReasonPlaceholder"))}" />`,
  );
  const add = section({
    heading: th("specialtyAddHeading"),
    body: `<form id="specialty-add-form">
      ${field(th("specialtyCode"), `<input type="text" name="code" maxlength="32" dir="ltr" autocomplete="off" class="code-input" placeholder="CARDIO" />`)}
      ${field(th("specialtyNameEn"), `<input type="text" name="nameEn" maxlength="120" dir="ltr" />`)}
      ${field(th("specialtyNameAr"), `<input type="text" name="nameAr" maxlength="120" dir="rtl" lang="ar" />`)}
      ${actions(
        button({ id: "specialty-add", type: "submit", label: th("specialtyAdd"), disabled: !state.online || view.busy }),
        button({ id: "specialty-starter", label: th("specialtyStarter"), variant: "secondary", disabled: !state.online || view.busy }),
      )}
    </form>`,
  });
  return `${section({ body: `${notice("note", th("specialtyAdminReasonNote"))}${reason}` })}${add}${listing}${importer}`;
}

// ---- filing doctors from a file (docs/ADR-0026) -------------------------------------------------

/** Whether an import (or a check) filed and moved no doctor: the same rule as the server's (ADR-0029). */
export function changedNothing(a: { readonly filed: number; readonly changed: number }): boolean {
  return a.filed + a.changed === 0;
}

/** One answer's counts, then every line that is not plainly filed: changes and refusals first. */
export function importAnswerHtml(a: SpecialtyImportAnswer): string {
  const nothing = changedNothing(a);
  const counts = th(
    nothing ? (a.dryRun ? "specialtyImportWouldNothing" : "specialtyImportDidNothing") : a.dryRun ? "specialtyImportWould" : "specialtyImportDid",
    {
      rows: formatNumber(a.rows),
      filed: formatNumber(a.filed),
      changed: formatNumber(a.changed),
      unchanged: formatNumber(a.unchanged),
      refused: formatNumber(a.refused),
    },
  );
  const shown = [...a.lines.filter((l) => l.outcome === "refused"), ...a.lines.filter((l) => l.outcome === "changed")].slice(0, 200);
  const rows = shown.map((l) =>
    listItem({
      name: th("specialtyImportLine", { line: formatNumber(l.line), contact: l.erpContactId, code: l.specialtyCode }),
      meta:
        l.outcome === "refused"
          ? th("specialtyImportRefusedBecause", { reason: l.refusal ?? "" })
          : th("specialtyImportChangedFrom", { from: l.previousCode ?? "" }),
      ...(l.outcome === "refused" ? { metaTone: "error" as const } : {}),
    }),
  );
  return `${notice(a.refused > 0 ? "warn" : nothing ? "note" : "good", counts)}${rows.length === 0 ? "" : list(rows)}${
    shown.length < a.refused + a.changed ? notice("note", th("specialtyImportMore", { count: formatNumber(a.refused + a.changed - shown.length) })) : ""
  }`;
}

function renderImport(): string {
  const checkedThisFile = view.checked !== null && view.importText !== null;
  const shown = view.hideNoChange ? view.imports.filter((i) => !changedNothing(i)) : view.imports;
  const hidden = view.imports.length - shown.length;
  const toggle = view.imports.some((i) => changedNothing(i))
    ? actions(
        button({
          id: "specialty-import-history-toggle",
          label: th(view.hideNoChange ? "specialtyImportShowAll" : "specialtyImportHideNoChange"),
          variant: "secondary",
        }),
      )
    : "";
  const history =
    view.imports.length === 0
      ? ""
      : `<h3>${th("specialtyImportHistory")}</h3>${toggle}${
          hidden > 0 ? notice("note", th("specialtyImportHidden", { count: formatNumber(hidden) })) : ""
        }${list(
          shown.slice(0, 10).map((i) =>
            listItem({
              name: changedNothing(i)
                ? th("specialtyImportRecordNothing", {
                    when: formatDate(i.importedAt),
                    by: i.importedBy,
                    unchanged: formatNumber(i.unchanged),
                    refused: formatNumber(i.refused),
                  })
                : th("specialtyImportRecord", {
                    when: formatDate(i.importedAt),
                    by: i.importedBy,
                    filed: formatNumber(i.filed),
                    changed: formatNumber(i.changed),
                    refused: formatNumber(i.refused),
                  }),
              meta: th("specialtyReason", { reason: i.reason }),
            }),
          ),
        )}`;
  return section({
    heading: th("specialtyImportHeading"),
    body: `${notice("note", th("specialtyImportNote"))}<form id="specialty-import-form">
      ${field(th("chooseFile"), `<input type="file" name="specialty-import-file" accept=".csv,text/csv" />`)}
      ${view.importFileName !== null ? `<p class="meta">${th("specialtyImportFile", { name: view.importFileName })}</p>` : ""}
      ${field(
        th("specialtyReasonLabel"),
        `<input type="text" name="specialty-import-reason" maxlength="1000" dir="auto" placeholder="${escapeHtml(t("specialtyImportReasonPlaceholder"))}" />`,
      )}
      ${actions(
        button({ id: "specialty-import-check", label: th("specialtyImportCheck"), variant: "secondary", disabled: !state.online || view.busy }),
        button({ id: "specialty-import-apply", label: th("specialtyImportApply"), disabled: !state.online || view.busy || !checkedThisFile }),
      )}
    </form>${view.imported !== null ? importAnswerHtml(view.imported) : view.checked !== null ? importAnswerHtml(view.checked) : ""}${history}`,
  });
}

async function readImportFile(root: HTMLElement): Promise<void> {
  const input = root.querySelector<HTMLInputElement>('input[name="specialty-import-file"]');
  const file = input?.files?.[0];
  if (file === undefined) return;
  view.importText = await file.text();
  view.importFileName = file.name;
  // A new file has not been checked: the import button waits for a check of THIS file.
  view.checked = null;
  view.imported = null;
  render();
}

async function sendImport(root: HTMLElement, dryRun: boolean): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || !state.online) {
    say("warn", t("noNetwork"));
    render();
    return;
  }
  if (view.importText === null) {
    say("error", t("specialtyImportNoFile"));
    render();
    return;
  }
  const reason = (root.querySelector<HTMLInputElement>('input[name="specialty-import-reason"]')?.value ?? "").trim();
  if (reason.length < 10) {
    say("error", t("specialtyNeedsReason"));
    render();
    return;
  }
  view.busy = true;
  render();
  const r = await transport.request("POST", "/v1/admin/specialties/import", { csv: view.importText, reason, dryRun });
  view.busy = false;
  if (r.kind !== "ok") {
    say("error", r.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: r.detail ?? String(r.status) }));
    render();
    return;
  }
  const parsed = SpecialtyImportAnswer.safeParse(r.body);
  if (!parsed.success) {
    say("error", t("serverSaid", { detail: parsed.error.issues[0]?.message ?? "" }));
    render();
    return;
  }
  if (dryRun) {
    view.checked = parsed.data;
    view.imported = null;
    render();
    return;
  }
  view.imported = parsed.data;
  view.checked = null;
  view.importText = null;
  view.importFileName = null;
  say("good", t(changedNothing(parsed.data) ? "specialtyImportDoneNothing" : "specialtyImportDone"));
  await loadSpecialties();
}

function adminReason(root: HTMLElement): string | null {
  const reason = (root.querySelector<HTMLInputElement>('input[name="specialty-admin-reason"]')?.value ?? "").trim();
  if (reason.length < 10) {
    say("error", t("specialtyNeedsReason"));
    render();
    return null;
  }
  return reason;
}

async function send(method: string, path: string, body: unknown, done: Parameters<typeof t>[0]): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || !state.online) {
    say("warn", t("noNetwork"));
    render();
    return;
  }
  view.busy = true;
  render();
  const r = await transport.request(method, path, body);
  view.busy = false;
  if (r.kind !== "ok") {
    say("error", r.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: r.detail ?? String(r.status) }));
    render();
    return;
  }
  say("good", t(done));
  await loadSpecialties();
}

export function wireSpecialties(root: HTMLElement): void {
  root.querySelector("#specialties-retry")?.addEventListener("click", () => void loadSpecialties());
  root.querySelector('input[name="specialty-import-file"]')?.addEventListener("change", () => void readImportFile(root));
  root.querySelector("#specialty-import-check")?.addEventListener("click", () => void sendImport(root, true));
  root.querySelector("#specialty-import-apply")?.addEventListener("click", () => void sendImport(root, false));
  root.querySelector("#specialty-import-history-toggle")?.addEventListener("click", () => {
    view.hideNoChange = !view.hideNoChange;
    render();
  });
  root.querySelector("#specialty-add-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const reason = adminReason(root);
    if (reason === null) return;
    const data = new FormData(event.target as HTMLFormElement);
    const code = String(data.get("code") ?? "").trim().toUpperCase();
    const nameEn = String(data.get("nameEn") ?? "").trim();
    const nameAr = String(data.get("nameAr") ?? "").trim();
    if (!/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(code) || nameEn === "" || nameAr === "") {
      say("error", t("specialtyAddIncomplete"));
      render();
      return;
    }
    void send("POST", "/v1/admin/specialties", { code, nameEn, nameAr, reason }, "specialtyAdded");
  });
  root.querySelector("#specialty-starter")?.addEventListener("click", () => {
    const reason = adminReason(root);
    if (reason === null) return;
    void send("POST", "/v1/admin/specialties/starter", { reason }, "specialtyStarterLoaded");
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-specialty-toggle]")) {
    b.addEventListener("click", () => {
      const [id, action] = (b.dataset["specialtyToggle"] ?? "").split(":");
      const reason = adminReason(root);
      if (reason === null || id === undefined || id === "") return;
      void send("PATCH", `/v1/admin/specialties/${encodeURIComponent(id)}`, { active: action === "restore", reason }, "specialtyChanged");
    });
  }
}
