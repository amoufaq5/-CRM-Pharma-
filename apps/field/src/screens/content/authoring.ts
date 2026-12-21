import { CONTENT_CHUNK_SIZE, contentMaxBytes, type ContentFile } from "@crm/client";

import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatDate, formatDateTime } from "../../i18n/format.js";
import { href, navigate } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { base64Of, hex, megabytes } from "./model.js";
import { openPresenter } from "./presenter.js";

/**
 * Authoring and review (docs/ADR-0014 §2–3): marketing writes an item and its versions and
 * uploads the files; compliance approves or returns a version. Online only and read fresh on
 * entry — this is a desk's working surface, and a stale queue offline would offer a decision
 * about a version somebody else has already decided.
 *
 * The server enforces every rule here (four-eyes, frozen substance, the file caps, the SHA-256
 * of every file); this screen says the same things earlier, in words, and never instead.
 */

export interface VersionView {
  readonly id: string;
  readonly itemId: string;
  readonly versionNo: number;
  readonly status: string;
  readonly state: string;
  readonly title: string;
  readonly description: string | null;
  readonly changeSummary: string | null;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly audience: readonly string[];
  readonly externalVideoUrl: string | null;
  readonly createdBy: string;
  readonly createdByName: string;
  readonly decidedByName: string | null;
  readonly reviewNote: string | null;
  readonly withdrawnReason: string | null;
  readonly products: ReadonlyArray<{ readonly erpItemId: string; readonly name: string | null }>;
  readonly files: readonly ContentFile[];
  readonly unready: string | null;
}

export interface ItemView {
  readonly id: string;
  readonly code: string;
  readonly kind: string;
  readonly language: string;
  readonly versions: readonly VersionView[];
  readonly events?: Readonly<Record<string, ReadonlyArray<{ event: string; actorName: string | null; note: string | null; at: string }>>>;
}

interface ListedItem {
  readonly id: string;
  readonly code: string;
  readonly kind: string;
  readonly language: string;
  readonly latest: VersionView | null;
  readonly current: VersionView | null;
}

interface QueueEntry extends VersionView {
  readonly code: string;
  readonly kind: string;
  readonly language: string;
  readonly mayDecide: boolean;
}

export const authoring: {
  items: readonly ListedItem[] | null;
  item: ItemView | null;
  queue: readonly QueueEntry[] | null;
  failed: string | null;
  busy: boolean;
  /** File name → chunks sent / chunks wanted, while an upload is running. */
  uploading: { name: string; done: number; total: number } | null;
  /**
   * The files chosen in the upload form, held HERE rather than read from the input at click time:
   * the shell rebuilds the page on every render (a sync finishing is enough), and a rebuilt file
   * input is an empty one.
   */
  chosen: readonly File[];
} = { items: null, item: null, queue: null, failed: null, busy: false, uploading: null, chosen: [] };

const isMarketing = (): boolean => state.roles.includes("marketing");
const isCompliance = (): boolean => state.roles.includes("compliance");
export const authors = (): boolean => isMarketing() || isCompliance();

function failure(result: { readonly kind: string; readonly status?: number | undefined; readonly detail?: string | undefined }): string {
  return result.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status ?? "") });
}

export async function loadItems(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || !authors()) return;
  const result = await transport.request("GET", "/v1/content/items");
  if (result.kind === "ok") {
    authoring.items = ((result.body as { data?: ListedItem[] }).data ?? []) as ListedItem[];
    authoring.failed = null;
  } else {
    authoring.failed = failure(result);
  }
  render();
}

export async function loadItem(id: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || !authors()) return;
  if (authoring.item?.id !== id) authoring.item = null;
  const result = await transport.request("GET", `/v1/content/items/${encodeURIComponent(id)}`);
  if (result.kind === "ok") {
    authoring.item = result.body as ItemView;
    authoring.failed = null;
  } else {
    authoring.failed = failure(result);
  }
  render();
}

export async function loadQueue(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || !isCompliance()) return;
  const result = await transport.request("GET", "/v1/content/review-queue");
  if (result.kind === "ok") {
    authoring.queue = ((result.body as { data?: QueueEntry[] }).data ?? []) as QueueEntry[];
    authoring.failed = null;
  } else {
    authoring.failed = failure(result);
  }
  render();
}

export function stateLabel(s: string): string {
  return t(`state_${s}` as "state_draft");
}

function value(name: string): string {
  const el = document.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

const listOf = (s: string): string[] =>
  s
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter((x) => x !== "");

/** One write, and the item re-read on success. A refusal keeps what was typed. */
async function write(method: string, path: string, body: unknown, ok: string, after: () => Promise<void>): Promise<boolean> {
  const transport = runtime.transport;
  if (transport === null) return false;
  authoring.busy = true;
  render();
  const result = await transport.request(method, path, body);
  authoring.busy = false;
  if (result.kind !== "ok") {
    captureFormDraft();
    say(result.kind === "network" ? "warn" : "error", failure(result));
    render();
    return false;
  }
  clearFormDraft();
  say("good", ok);
  await after();
  return true;
}

// ---- the list ----------------------------------------------------------------------

function forRole(html: string): string {
  if (!authors()) return section({ body: notice("note", th("notForYou")) });
  if (!state.online) return offlineState();
  return html;
}

export function renderManage(): string {
  if (authoring.failed !== null && authoring.items === null) return errorState(escapeHtml(authoring.failed), "content-manage-retry");
  if (authoring.items === null) return forRole(loadingState());
  const rows = authoring.items.map((i) => {
    const v = i.latest;
    return listItem({
      name: `<a class="item-link" href="${escapeHtml(href("/content/items/:id", { id: i.id }))}"><span dir="auto">${escapeHtml(v?.title ?? i.code)}</span></a>`,
      meta: [
        `<bdi>${escapeHtml(i.code)}</bdi> · ${th(`kind_${i.kind}` as "kind_pdf")} · ${th(i.language === "ar" ? "langAr" : "langEn")}`,
        v === null ? "" : `${th("versionShort", { n: v.versionNo })} · ${escapeHtml(stateLabel(v.state))}`,
        i.current !== null && i.current.id !== v?.id ? th("currentlyLive", { n: i.current.versionNo }) : "",
      ].filter((m) => m !== ""),
    });
  });
  const create = isMarketing() ? renderCreate() : "";
  return forRole(
    [
      section({ heading: th("itemsHeading", { count: rows.length }), body: rows.length === 0 ? emptyState(th("noItems")) : list(rows) }),
      create,
    ].join(""),
  );
}

function versionFieldsHtml(prefix: string, v: Partial<VersionView>): string {
  const products = (v.products ?? []).map((p) => p.erpItemId).join(", ");
  return `${field(th("fieldTitle"), `<input type="text" name="${prefix}-title" maxlength="200" dir="auto" value="${escapeHtml(v.title ?? "")}" />`)}
    ${field(th("fieldDescription"), `<textarea name="${prefix}-description" maxlength="2000" dir="auto">${escapeHtml(v.description ?? "")}</textarea>`)}
    <div class="row">${field(th("fieldValidFrom"), `<input type="date" name="${prefix}-from" value="${escapeHtml(v.validFrom ?? "")}" />`)}${field(
      th("fieldValidUntil"),
      `<input type="date" name="${prefix}-until" value="${escapeHtml(v.validUntil ?? "")}" />`,
    )}</div>
    ${field(th("fieldProducts"), `<input type="text" name="${prefix}-products" dir="ltr" value="${escapeHtml(products)}" placeholder="item_..." />`)}
    ${field(th("fieldAudience"), `<input type="text" name="${prefix}-audience" dir="ltr" value="${escapeHtml((v.audience ?? []).join(", "))}" placeholder="cardiology, gp" />`)}
    ${field(th("fieldVideoUrl"), `<input type="url" name="${prefix}-video" dir="ltr" value="${escapeHtml(v.externalVideoUrl ?? "")}" placeholder="https://" />`)}
    ${field(th("fieldChangeSummary"), `<input type="text" name="${prefix}-change" maxlength="2000" dir="auto" value="${escapeHtml(v.changeSummary ?? "")}" />`)}`;
}

function renderCreate(): string {
  const kinds = ["pdf", "slides", "image", "video"].map((k) => `<option value="${k}">${th(`kind_${k}` as "kind_pdf")}</option>`).join("");
  return section({
    heading: th("newItemHeading"),
    body: `<form id="content-new-form">
      <div class="row">${field(th("fieldCode"), `<input type="text" name="new-code" maxlength="40" dir="ltr" autocomplete="off" spellcheck="false" />`)}
      ${field(th("fieldKind"), `<select name="new-kind">${kinds}</select>`)}
      ${field(th("fieldLanguage"), `<select name="new-language"><option value="en">${th("langEn")}</option><option value="ar">${th("langAr")}</option></select>`)}</div>
      ${versionFieldsHtml("new", {})}
      ${actions(button({ label: th("createItem"), id: "content-create", disabled: authoring.busy || !state.online }))}
    </form>`,
  });
}

function versionBody(prefix: string): Record<string, unknown> {
  const video = value(`${prefix}-video`);
  const description = value(`${prefix}-description`);
  const change = value(`${prefix}-change`);
  return {
    title: value(`${prefix}-title`),
    description: description === "" ? null : description,
    changeSummary: change === "" ? null : change,
    validFrom: value(`${prefix}-from`),
    validUntil: value(`${prefix}-until`),
    audience: listOf(value(`${prefix}-audience`)).map((a) => a.toLowerCase()),
    products: listOf(value(`${prefix}-products`)),
    externalVideoUrl: video === "" ? null : video,
  };
}

// ---- one item ---------------------------------------------------------------------

export function renderItem(id: string): string {
  const item = authoring.item;
  if (authoring.failed !== null && item === null) return errorState(escapeHtml(authoring.failed), "content-item-retry");
  if (item === null || item.id !== id) return forRole(loadingState());
  const open = item.versions.find((v) => v.status === "draft" || v.status === "in_review");
  const live = item.versions.find((v) => v.status === "approved");
  const parts = [
    section({
      heading: `<bdi>${escapeHtml(item.code)}</bdi> · ${th(`kind_${item.kind}` as "kind_pdf")}`,
      body: list(item.versions.map((v) => versionRow(item, v))),
    }),
  ];
  if (open?.status === "draft" && isMarketing()) parts.push(renderDraft(open));
  if (open === undefined && isMarketing()) {
    parts.push(
      section({
        heading: th("newVersionHeading"),
        body: `<form id="content-version-form">${field(th("fieldChangeSummary"), `<input type="text" name="nv-change" maxlength="2000" dir="auto" />`)}${actions(
          button({ label: th("newVersion"), id: "content-new-version", disabled: authoring.busy || !state.online }),
        )}</form>`,
      }),
    );
  }
  if (live !== undefined) {
    parts.push(
      section({
        heading: th("withdrawHeading"),
        body: `<form id="content-withdraw-form">${notice("warn", th("withdrawExplain"))}${field(
          th("yourReason"),
          `<input type="text" name="withdraw-reason" maxlength="1000" dir="auto" />`,
        )}${actions(button({ label: th("withdraw"), id: "content-withdraw", data: { version: live.id }, disabled: authoring.busy || !state.online }))}</form>`,
      }),
    );
  }
  return forRole(parts.join(""));
}

function versionRow(item: ItemView, v: VersionView): string {
  const events = (item.events?.[v.id] ?? []).map(
    (e) => `${escapeHtml(stateLabel(e.event))} · ${escapeHtml(e.actorName ?? "")} · ${escapeHtml(formatDateTime(e.at))}${e.note !== null ? ` — <span dir="auto">${escapeHtml(e.note)}</span>` : ""}`,
  );
  return listItem({
    name: `${th("versionShort", { n: v.versionNo })} — <span dir="auto">${escapeHtml(v.title)}</span>`,
    meta: [
      `${escapeHtml(stateLabel(v.state))} · ${th("validRange", { from: formatDate(v.validFrom), until: formatDate(v.validUntil) })}`,
      th("byLine", { name: escapeHtml(v.createdByName) }),
      ...(v.reviewNote !== null ? [`${th("reviewNote")}: <span dir="auto">${escapeHtml(v.reviewNote)}</span>`] : []),
      ...(v.withdrawnReason !== null ? [`${th("withdrawnBecause")}: <span dir="auto">${escapeHtml(v.withdrawnReason)}</span>`] : []),
      ...events,
    ],
    actions: v.files.length > 0 ? actions(button({ label: th("preview"), variant: "secondary", data: { contentPreviewVersion: v.id } })) : "",
  });
}

function renderDraft(v: VersionView): string {
  const files = v.files.map((f) =>
    listItem({
      name: `${escapeHtml(f.fileName ?? f.role)} <span class="meta">(${th(`role_${f.role}` as "role_page")}${f.role === "page" ? ` ${String(f.position)}` : ""})</span>`,
      meta: [
        `${megabytes(f.byteSize)} MB · ${escapeHtml(f.contentType)}`,
        f.complete ? th("fileComplete") : th("fileIncomplete", { done: f.chunksUploaded, total: f.chunkCount }),
      ],
      actions: actions(button({ label: th("removeFile"), variant: "secondary", data: { contentRemoveFile: f.id }, disabled: authoring.busy })),
    }),
  );
  const nextPage = v.files.filter((f) => f.role === "page").length + 1;
  const up = authoring.uploading;
  return [
    section({
      heading: th("draftHeading", { n: v.versionNo }),
      body: `<form id="content-draft-form">${versionFieldsHtml("draft", v)}${actions(
        button({ label: th("saveDraft"), id: "content-save-draft", data: { version: v.id }, disabled: authoring.busy || !state.online }),
      )}</form>`,
    }),
    section({
      heading: th("filesHeading"),
      body: `${files.length === 0 ? emptyState(th("noFiles")) : list(files)}
        <form id="content-upload-form">
          ${notice("note", th("uploadHelp"))}
          <div class="row">${field(
            th("fieldRole"),
            `<select name="upload-role">${["document", "page", "video", "poster"].map((r) => `<option value="${r}">${th(`role_${r}` as "role_page")}</option>`).join("")}</select>`,
          )}${field(th("fieldPosition"), `<input type="number" name="upload-position" min="1" max="200" value="${String(nextPage)}" />`)}</div>
        </form>
        <div class="upload-picker">${field(
          th("fieldFiles"),
          // Outside the form on purpose: the shell's draft capture restores every input of a form
          // after a render, and a file input refuses a value it did not choose itself.
          `<input type="file" name="upload-files" multiple accept="application/pdf,image/png,image/jpeg,image/webp,video/mp4,video/webm" />`,
        )}
          ${authoring.chosen.length > 0 ? `<p class="meta">${th("chosenFiles", { names: authoring.chosen.map((f) => f.name).join(", ") })}</p>` : ""}
          ${up !== null ? `<p class="meta" role="status">${th("uploadingLine", { name: escapeHtml(up.name), done: up.done, total: up.total })}</p>` : ""}
          ${actions(button({ label: th("upload"), id: "content-upload", data: { version: v.id }, disabled: authoring.busy || !state.online }))}
        </div>`,
    }),
    section({
      heading: th("submitHeading"),
      body: `${v.unready !== null ? notice("warn", escapeHtml(t("unready", { why: v.unready }))) : notice("good", th("readyToSubmit"))}${actions(
        button({ label: th("submit"), id: "content-submit", data: { version: v.id }, disabled: authoring.busy || !state.online || v.unready !== null }),
      )}`,
    }),
  ].join("");
}

/**
 * One file: hashed here, declared, sent in 512 KiB chunks, completed. The server re-hashes what
 * arrived and refuses the completion if it differs, so this hash is a promise it checks.
 */
async function uploadOne(versionId: string, file: File, role: string, position: number): Promise<boolean> {
  const transport = runtime.transport;
  if (transport === null) return false;
  if (file.size > contentMaxBytes(file.type)) {
    say("error", t("tooBig", { name: file.name, mb: megabytes(contentMaxBytes(file.type)) }));
    return false;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha256 = hex(await crypto.subtle.digest("SHA-256", bytes));
  const declared = await transport.request("POST", `/v1/content/versions/${encodeURIComponent(versionId)}/files`, {
    role,
    position: role === "page" ? position : 1,
    fileName: file.name.slice(0, 200),
    contentType: file.type,
    byteSize: file.size,
    sha256,
  });
  if (declared.kind !== "ok") {
    say("error", failure(declared));
    return false;
  }
  const fileId = (declared.body as { id: string }).id;
  const total = Math.ceil(file.size / CONTENT_CHUNK_SIZE);
  authoring.uploading = { name: file.name, done: 0, total };
  render();
  for (let n = 0; n < total; n += 1) {
    const part = bytes.subarray(n * CONTENT_CHUNK_SIZE, (n + 1) * CONTENT_CHUNK_SIZE);
    const put = await transport.request("PUT", `/v1/content/files/${encodeURIComponent(fileId)}/chunks/${String(n)}`, { base64: base64Of(part) });
    if (put.kind !== "ok") {
      say("error", failure(put));
      return false;
    }
    authoring.uploading = { name: file.name, done: n + 1, total };
    render();
  }
  const complete = await transport.request("POST", `/v1/content/files/${encodeURIComponent(fileId)}/complete`, {});
  if (complete.kind !== "ok") {
    say("error", failure(complete));
    return false;
  }
  return true;
}

async function uploadSelected(versionId: string): Promise<void> {
  const files = authoring.chosen;
  if (files.length === 0) {
    say("error", t("pickFiles"));
    render();
    return;
  }
  const role = value("upload-role");
  let position = Number(value("upload-position")) || 1;
  authoring.busy = true;
  render();
  let ok = 0;
  for (const f of files) {
    if (await uploadOne(versionId, f, role, position)) ok += 1;
    else break;
    position += 1;
  }
  authoring.busy = false;
  authoring.uploading = null;
  authoring.chosen = [];
  if (ok > 0) say("good", t("uploaded", { count: ok }));
  if (authoring.item !== null) await loadItem(authoring.item.id);
  else render();
}

export function wireAuthoring(root: HTMLElement, itemId: string | null): void {
  root.querySelector("#content-manage-retry")?.addEventListener("click", () => void loadItems());
  root.querySelector("#content-item-retry")?.addEventListener("click", () => itemId !== null && void loadItem(itemId));
  root.querySelector("#content-create")?.addEventListener("click", () => {
    const body = { code: value("new-code"), kind: value("new-kind"), language: value("new-language"), ...versionBody("new") };
    void (async () => {
      const transport = runtime.transport;
      if (transport === null) return;
      authoring.busy = true;
      const result = await transport.request("POST", "/v1/content/items", body);
      authoring.busy = false;
      if (result.kind !== "ok") {
        captureFormDraft();
        say("error", failure(result));
        render();
        return;
      }
      clearFormDraft();
      say("good", t("created"));
      navigate("/content/items/:id", { id: (result.body as { id: string }).id });
    })();
  });
  const versionOf = (sel: string): string => root.querySelector<HTMLElement>(sel)?.dataset["version"] ?? "";
  const reload = async (): Promise<void> => {
    if (itemId !== null) await loadItem(itemId);
  };
  root.querySelector("#content-save-draft")?.addEventListener("click", () => {
    void write("PATCH", `/v1/content/versions/${encodeURIComponent(versionOf("#content-save-draft"))}`, versionBody("draft"), t("saved"), reload);
  });
  const picker = root.querySelector<HTMLInputElement>('input[name="upload-files"]');
  picker?.addEventListener("change", () => {
    authoring.chosen = [...(picker.files ?? [])];
    render();
  });
  root.querySelector("#content-upload")?.addEventListener("click", () => void uploadSelected(versionOf("#content-upload")));
  root.querySelector("#content-submit")?.addEventListener("click", () => {
    void write("POST", `/v1/content/versions/${encodeURIComponent(versionOf("#content-submit"))}/submit`, {}, t("submitted"), reload);
  });
  root.querySelector("#content-new-version")?.addEventListener("click", () => {
    const change = value("nv-change");
    void write("POST", `/v1/content/items/${encodeURIComponent(itemId ?? "")}/versions`, change === "" ? {} : { changeSummary: change }, t("versionStarted"), reload);
  });
  root.querySelector("#content-withdraw")?.addEventListener("click", () => {
    const reason = value("withdraw-reason");
    if (reason.length < 10) {
      captureFormDraft();
      say("error", t("sayWhy"));
      render();
      return;
    }
    void write("POST", `/v1/content/versions/${encodeURIComponent(versionOf("#content-withdraw"))}/withdraw`, { reason }, t("withdrawn"), reload);
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-content-remove-file]")) {
    b.addEventListener("click", () => {
      void write("DELETE", `/v1/content/files/${encodeURIComponent(b.dataset["contentRemoveFile"] ?? "")}`, undefined, t("fileRemoved"), reload);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-content-preview-version]")) {
    b.addEventListener("click", () => {
      const v = authoring.item?.versions.find((x) => x.id === b.dataset["contentPreviewVersion"]);
      if (v === undefined || authoring.item === null) return;
      void openPresenter({
        entries: [{ versionId: v.id, title: v.title, kind: authoring.item.kind, files: v.files, externalVideoUrl: v.externalVideoUrl, code: authoring.item.code }],
        visitId: null,
        source: "server",
      });
    });
  }
}

// ---- the review queue --------------------------------------------------------------

export function renderReview(): string {
  if (!isCompliance()) return section({ body: notice("note", th("notForYou")) });
  if (!state.online) return offlineState();
  if (authoring.failed !== null && authoring.queue === null) return errorState(escapeHtml(authoring.failed), "content-review-retry");
  if (authoring.queue === null) return loadingState();
  if (authoring.queue.length === 0) return section({ heading: th("reviewHeading", { count: 0 }), body: emptyState(th("queueEmpty")) });
  const rows = authoring.queue.map((v) =>
    listItem({
      name: `<span dir="auto">${escapeHtml(v.title)}</span> · ${th("versionShort", { n: v.versionNo })}`,
      meta: [
        `<bdi>${escapeHtml(v.code)}</bdi> · ${th(`kind_${v.kind}` as "kind_pdf")} · ${th(v.language === "ar" ? "langAr" : "langEn")}`,
        th("byLine", { name: escapeHtml(v.createdByName) }),
        th("validRange", { from: formatDate(v.validFrom), until: formatDate(v.validUntil) }),
        escapeHtml([...v.products.map((p) => p.name ?? p.erpItemId), ...v.audience].join(" · ")),
        ...(v.changeSummary !== null ? [`<span dir="auto">${escapeHtml(v.changeSummary)}</span>`] : []),
        ...(v.mayDecide ? [] : [`<span class="warn">${th("cannotDecideOwn")}</span>`]),
      ],
      extra: v.mayDecide
        ? `<label>${th("noteOrReason")}<input type="text" name="decide-${escapeHtml(v.id)}" maxlength="2000" dir="auto" /></label>`
        : "",
      actions: actions(
        button({ label: th("preview"), variant: "secondary", data: { reviewPreview: v.id } }),
        ...(v.mayDecide
          ? [
              button({ label: th("approve"), data: { reviewApprove: v.id }, disabled: authoring.busy }),
              button({ label: th("returnToAuthor"), variant: "secondary", data: { reviewReturn: v.id }, disabled: authoring.busy }),
            ]
          : []),
      ),
    }),
  );
  return section({ heading: th("reviewHeading", { count: rows.length }), body: `<form id="content-review-form">${list(rows)}</form>` });
}

export function wireReview(root: HTMLElement): void {
  root.querySelector("#content-review-retry")?.addEventListener("click", () => void loadQueue());
  root.querySelector("#content-review-form")?.addEventListener("submit", (e) => e.preventDefault());
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-review-approve]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["reviewApprove"] ?? "";
      const note = value(`decide-${id}`);
      void write("POST", `/v1/content/versions/${encodeURIComponent(id)}/approve`, note === "" ? {} : { note }, t("approved"), loadQueue);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-review-return]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["reviewReturn"] ?? "";
      const reason = value(`decide-${id}`);
      if (reason.length < 10) {
        captureFormDraft();
        say("error", t("sayWhy"));
        render();
        return;
      }
      void write("POST", `/v1/content/versions/${encodeURIComponent(id)}/return`, { reason }, t("returned"), loadQueue);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-review-preview]")) {
    b.addEventListener("click", () => {
      const v = authoring.queue?.find((x) => x.id === b.dataset["reviewPreview"]);
      if (v === undefined) return;
      void openPresenter({
        entries: [{ versionId: v.id, title: v.title, kind: v.kind, files: v.files, externalVideoUrl: v.externalVideoUrl, code: v.code }],
        visitId: null,
        source: "server",
      });
    });
  }
}

export function resetAuthoringForTest(): void {
  authoring.items = null;
  authoring.item = null;
  authoring.queue = null;
  authoring.failed = null;
  authoring.busy = false;
  authoring.uploading = null;
  authoring.chosen = [];
}
