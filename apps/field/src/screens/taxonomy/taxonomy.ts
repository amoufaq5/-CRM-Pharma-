import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { locale } from "../../i18n/index.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * The therapeutic taxonomy (0094, docs/ADR-0008): areas, the classes in them, and the products
 * not yet filed under one. Every rep can read it; only an administrator changes it, and every
 * change carries a reason the server records with the author (0061).
 *
 * Read from the server on entry and NOT cached on the device: the taxonomy is an
 * administrator's working surface, and a stale copy offline would show a filing that has
 * since moved.
 */

interface Named {
  readonly id: string;
  readonly code: string;
  readonly nameEn: string;
  readonly nameAr: string;
  readonly active: boolean;
}
interface ClassView extends Named {
  readonly areaId: string;
  readonly products: number;
}
interface AreaView extends Named {
  readonly products: number;
  readonly classes: readonly ClassView[];
}
interface UnfiledProduct {
  readonly erpItemId: string;
  readonly sku: string | null;
  readonly name: string | null;
}

const UNFILED_LIMIT = 100;

const taxonomy: {
  loaded: boolean;
  failed: string | null;
  areas: readonly AreaView[];
  unclassified: number;
  unfiled: readonly UnfiledProduct[];
} = { loaded: false, failed: null, areas: [], unclassified: 0, unfiled: [] };

const isAdmin = (): boolean => state.roles.includes("administrator");

/** The name in the reader's language; both are required by the server, so neither is missing. */
const nameOf = (n: Named): string => (locale() === "ar" ? n.nameAr : n.nameEn);

function asAreas(body: unknown): { areas: AreaView[]; unclassified: number } | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as { areas?: unknown; unclassified?: unknown };
  if (!Array.isArray(b.areas) || typeof b.unclassified !== "number") return null;
  return { areas: b.areas as AreaView[], unclassified: b.unclassified };
}

export async function loadTaxonomy(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const [tree, unfiled] = await Promise.all([
    transport.request("GET", "/v1/taxonomy"),
    transport.request("GET", `/v1/taxonomy/products?unclassified=true&limit=${String(UNFILED_LIMIT)}`),
  ]);
  if (tree.kind !== "ok") {
    taxonomy.failed = tree.kind === "network" ? t("offline") : t("serverSaid", { detail: tree.detail ?? String(tree.status) });
    taxonomy.loaded = false;
    render();
    return;
  }
  const parsed = asAreas(tree.body);
  if (parsed === null) {
    taxonomy.failed = t("loadFailed");
    render();
    return;
  }
  taxonomy.areas = parsed.areas;
  taxonomy.unclassified = parsed.unclassified;
  const data = unfiled.kind === "ok" ? (unfiled.body as { data?: unknown }).data : undefined;
  taxonomy.unfiled = Array.isArray(data) ? (data as UnfiledProduct[]) : [];
  taxonomy.failed = null;
  taxonomy.loaded = true;
  render();
}

export function renderTaxonomy(): string {
  if (taxonomy.failed !== null) {
    return state.online ? errorState(escapeHtml(taxonomy.failed), "taxonomy-retry") : offlineState();
  }
  if (!taxonomy.loaded) return loadingState();
  return `${renderAreas()}${renderUnfiled()}${isAdmin() ? `${renderAddArea()}${renderAddClass()}` : notice("note", th("readOnly"))}`;
}

function toggle(kind: "area" | "class", n: Named): string {
  if (!isAdmin()) return "";
  return actions(
    button({
      label: n.active ? th("retire") : th("reinstate"),
      variant: "secondary",
      data: { taxonomyToggle: `${kind}:${n.id}:${n.active ? "retire" : "reinstate"}` },
      disabled: !state.online,
    }),
  );
}

function renderAreas(): string {
  if (taxonomy.areas.length === 0) {
    return section({ heading: th("areasHeading"), body: notice("note", th("noAreas")) });
  }
  const items = taxonomy.areas.map((a) => {
    const classes =
      a.classes.length === 0
        ? [`<span class="meta">${th("noClasses")}</span>`]
        : a.classes.map(
            (c) =>
              `<span class="meta">${th("classLine", {
                code: c.code,
                name: nameOf(c),
                products: t("productCount", { count: c.products }),
              })}${c.active ? "" : ` · ${th("retired")}`}</span>${toggle("class", c)}`,
          );
    return listItem({
      name: `<bdi>${escapeHtml(a.code)}</bdi> — ${escapeHtml(nameOf(a))}${a.active ? "" : ` (${th("retired")})`}`,
      meta: th("productCount", { count: a.products }),
      extra: classes.join(""),
      actions: toggle("area", a),
    });
  });
  // One reason box for the retire / reinstate buttons on this list, so a round of tidying is
  // typed once. Inside a form with an id, so what was typed survives a re-render (app/draft.ts).
  const reason = isAdmin()
    ? `<form id="taxonomy-areas-form">${field(
        th("yourReason"),
        `<input type="text" name="taxonomy-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`,
      )}</form>`
    : "";
  return section({ heading: th("areasHeading"), body: `${reason}${list(items)}` });
}

function classOptions(): string {
  const options = taxonomy.areas
    .filter((a) => a.active)
    .flatMap((a) =>
      a.classes
        .filter((c) => c.active)
        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(`${nameOf(a)} › ${c.code} — ${nameOf(c)}`)}</option>`),
    );
  return `<option value="">${th("chooseClass")}</option>${options.join("")}`;
}

function renderUnfiled(): string {
  const heading = th("unfiledHeading", { count: taxonomy.unclassified });
  if (taxonomy.unclassified === 0) return section({ heading, body: notice("good", th("unfiledNone")) });
  const admin = isAdmin();
  const items = taxonomy.unfiled.map((p) =>
    listItem({
      name: `${escapeHtml(p.name ?? p.erpItemId)}`,
      meta: `<bdi>${escapeHtml(p.sku ?? p.erpItemId)}</bdi>`,
      ...(admin
        ? {
            extra: `<label>${th("chooseClass")}<select name="taxonomy-class-${escapeHtml(p.erpItemId)}">${classOptions()}</select></label>`,
            actions: actions(button({ label: th("file"), data: { taxonomyFile: p.erpItemId }, disabled: !state.online })),
          }
        : {}),
    }),
  );
  const reason = admin
    ? field(
        th("yourReason"),
        `<input type="text" name="taxonomy-file-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`,
      )
    : "";
  const more = taxonomy.unclassified > taxonomy.unfiled.length ? notice("note", th("unfiledMore", { shown: taxonomy.unfiled.length })) : "";
  return section({
    heading,
    body: `${notice("note", th("unfiledNote"))}<form id="taxonomy-file-form">${reason}${list(items)}</form>${more}`,
  });
}

function nameFields(prefix: string): string {
  return `${field(th("code"), `<input type="text" name="${prefix}-code" maxlength="32" dir="ltr" autocomplete="off" spellcheck="false" />`)}
    <p class="meta">${th("codeHint")}</p>
    ${field(th("nameEn"), `<input type="text" name="${prefix}-name-en" maxlength="120" dir="ltr" lang="en" />`)}
    ${field(th("nameAr"), `<input type="text" name="${prefix}-name-ar" maxlength="120" dir="rtl" lang="ar" />`)}
    ${field(th("yourReason"), `<input type="text" name="${prefix}-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`)}`;
}

function renderAddArea(): string {
  return section({
    heading: th("addAreaHeading"),
    body: `<form id="taxonomy-area-form">${nameFields("area")}${actions(
      button({ label: th("add"), id: "taxonomy-add-area", disabled: !state.online }),
    )}</form>`,
  });
}

function renderAddClass(): string {
  const areas = taxonomy.areas.filter((a) => a.active);
  if (areas.length === 0) return "";
  const select = `<select name="class-area">${areas
    .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(`${a.code} — ${nameOf(a)}`)}</option>`)
    .join("")}</select>`;
  return section({
    heading: th("addClassHeading"),
    body: `<form id="taxonomy-class-form">${field(th("area"), select)}${nameFields("class")}${actions(
      button({ label: th("add"), id: "taxonomy-add-class", disabled: !state.online }),
    )}</form>`,
  });
}

// ---- actions ---------------------------------------------------------------------------

function value(name: string): string {
  const el = document.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el.value.trim() : "";
}

/** One write, with the reason check every taxonomy write shares and a reload on success. */
async function write(method: string, path: string, body: Record<string, unknown>): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const reason = typeof body["reason"] === "string" ? body["reason"] : "";
  if (reason.length < 10) {
    captureFormDraft();
    say("error", t("sayWhy"));
    render();
    return;
  }
  const result = await transport.request(method, path, body);
  if (result.kind !== "ok") {
    captureFormDraft();
    say(
      result.kind === "network" ? "warn" : "error",
      result.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status) }),
    );
    render();
    return;
  }
  clearFormDraft();
  say("good", t("saved"));
  await loadTaxonomy();
}

function namedBody(prefix: string): Record<string, string> | null {
  const code = value(`${prefix}-code`).toUpperCase();
  const nameEn = value(`${prefix}-name-en`);
  const nameAr = value(`${prefix}-name-ar`);
  if (code === "" || nameEn === "" || nameAr === "") return null;
  return { code, nameEn, nameAr, reason: value(`${prefix}-reason`) };
}

export function wireTaxonomy(root: HTMLElement): void {
  root.querySelector("#taxonomy-retry")?.addEventListener("click", () => void loadTaxonomy());

  root.querySelector("#taxonomy-add-area")?.addEventListener("click", () => {
    const body = namedBody("area");
    if (body === null) {
      captureFormDraft();
      say("error", t("fillAll"));
      render();
      return;
    }
    void write("POST", "/v1/admin/taxonomy/areas", body);
  });

  root.querySelector("#taxonomy-add-class")?.addEventListener("click", () => {
    const body = namedBody("class");
    if (body === null) {
      captureFormDraft();
      say("error", t("fillAll"));
      render();
      return;
    }
    void write("POST", "/v1/admin/taxonomy/classes", { ...body, areaId: value("class-area") });
  });

  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-taxonomy-file]")) {
    b.addEventListener("click", () => {
      const item = b.dataset["taxonomyFile"];
      if (item === undefined) return;
      const classId = value(`taxonomy-class-${item}`);
      if (classId === "") {
        say("error", t("pickClass"));
        render();
        return;
      }
      void write("PUT", `/v1/admin/taxonomy/products/${encodeURIComponent(item)}`, {
        classId,
        reason: value("taxonomy-file-reason"),
      });
    });
  }

  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-taxonomy-toggle]")) {
    b.addEventListener("click", () => {
      const [kind, id, act] = (b.dataset["taxonomyToggle"] ?? "").split(":");
      if (id === undefined || (kind !== "area" && kind !== "class")) return;
      // A retirement is a change like any other and carries a reason, from the box above the list.
      void write("PATCH", `/v1/admin/taxonomy/${kind === "area" ? "areas" : "classes"}/${encodeURIComponent(id)}`, {
        active: act !== "retire",
        reason: value("taxonomy-reason"),
      });
    });
  }
}

/** For tests: the area's own state, reset. */
export function resetTaxonomyForTest(): void {
  taxonomy.loaded = false;
  taxonomy.failed = null;
  taxonomy.areas = [];
  taxonomy.unclassified = 0;
  taxonomy.unfiled = [];
}
