import { enqueueVisit, VisitBody } from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { mintId } from "../../app/mint.js";
import { authorId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { href, navigate } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, notice, section } from "../../ui/components.js";
import { escapeHtml, text } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { doctorLabel, ensureDoctorNames, ensureDoctorsAt, knownDoctorsAt } from "../doctors/directory.js";
import { doctorName } from "../doctors/model.js";
import { readResult, VisitDetail, type VisitLine, type VisitRow } from "./api.js";
import { t, th } from "./i18n.js";
import { defaultMinutes, isoFromPg, localDay, productLinesFrom, visitBodyFrom, type RecordFormInput } from "./model.js";
import { currentCycle, ensureProducts, loadCycles, loadMyPlans, loadPlan, loadVisit, myLivePlanFor, visits } from "./store.js";
import {
  accountName,
  failureText,
  OUTCOME_VALUES,
  outcomeLabel,
  productName,
  REACTION_VALUES,
  reactionLabel,
  VISIT_TYPE_VALUES,
  visitTypeLabel,
} from "./view.js";

/**
 * Record a visit: what happened at a call, or a call put in the diary.
 *
 * Reached in one tap from wherever a call starts — a target on the plan, a planned call on the
 * Today block, an account — with the account already chosen. `?visit=<id>` completes a visit the
 * server already has (a planned call), under ITS id, so the plan's record and the call report
 * are one row; `?account=<id>` starts a new one; `?mode=planned` opens it as a diary entry.
 *
 * ONLINE FIRST, OFFLINE WITHOUT FUSS. With a network it is written straight to `POST /v1/visits`
 * and the answer — including a refusal, in the server's own words — is shown at once. With none,
 * or if the request cannot get out, it goes to the outbox under the same device-minted id and
 * `POST /v1/sync/visits` delivers it later; the id is what makes a write that DID land and was
 * then queued anyway collapse into one row rather than two call reports.
 */

/** Which visit the open form is for, so its id is minted once however often it is saved. */
const form = { key: "", id: "" };

export interface RecordParams {
  readonly visitId: string | null;
  readonly accountId: string | null;
  readonly mode: "completed" | "planned";
  readonly plannedFor: string | null;
  /** The doctor carried from a doctor's page or a plan target (`?contact=`), if any (ADR-0017). */
  readonly contactId: string | null;
  /** The name the link carried, shown until the directory answers. */
  readonly contactName: string | null;
}

export function recordParams(query: URLSearchParams): RecordParams {
  const visit = query.get("visit");
  const mode = query.get("mode") === "planned" ? "planned" : "completed";
  const on = query.get("on");
  const contact = query.get("contact");
  const name = query.get("name");
  return {
    visitId: visit !== null && /^[0-9a-f-]{36}$/i.test(visit) ? visit : null,
    accountId: query.get("account"),
    mode: visit !== null ? "completed" : mode,
    plannedFor: on !== null && /^\d{4}-\d{2}-\d{2}$/.test(on) ? on : null,
    contactId: contact !== null && /^[A-Za-z0-9_-]{1,200}$/.test(contact) ? contact : null,
    contactName: name !== null && name.trim() !== "" ? name.trim().slice(0, 400) : null,
  };
}

/** The visit being completed, from whichever slot holds it — the detail, the open list, the list. */
function existingVisit(id: string): { readonly visit: VisitRow; readonly lines: readonly VisitLine[] } | null {
  const detail = visits.detail.get(id).data;
  if (detail !== null) return { visit: detail.visit, lines: detail.products };
  const row = [...(visits.open.data ?? []), ...(visits.list.data ?? [])].find((v) => v.id === id);
  return row !== undefined ? { visit: row, lines: [] } : null;
}

/** The products the form offers, in order: already on the visit, the plan's emphasis, then extras. */
export function offeredProducts(existing: readonly string[], emphasis: readonly string[], extras: readonly string[]): readonly string[] {
  return [...new Set([...existing, ...emphasis, ...extras])];
}

function planEmphasis(now: number): readonly string[] {
  const cycle = currentCycle(now);
  const plan = cycle !== null ? myLivePlanFor(cycle.id) : null;
  return plan !== null ? (visits.plan.get(plan.id).data?.products ?? []).map((p) => p.erp_item_id) : [];
}

export function renderRecordForm(params: RecordParams, now: number): string {
  const existing = params.visitId !== null ? existingVisit(params.visitId) : null;
  if (params.visitId !== null && existing === null) {
    return visits.detail.get(params.visitId).loading || visits.detail.get(params.visitId).failure === null
      ? `<p class="booting" role="status">${th("loadingVisit")}</p>`
      : section({ heading: th("visitNotFound"), body: notice("error", escapeHtml(failureText(visits.detail.get(params.visitId).failure!))) });
  }
  const accountId = existing?.visit.erp_account_id ?? params.accountId ?? "";
  const existingLines = existing?.lines ?? [];
  const emphasis = planEmphasis(now);
  const offered = offeredProducts(existingLines.map((l) => l.erp_item_id), emphasis, visits.extraProducts);
  const reactionOf = (id: string): string => existingLines.find((l) => l.erp_item_id === id)?.reaction ?? "";
  const ticked = new Set(existingLines.map((l) => l.erp_item_id));

  const accountControl =
    existing !== null || (params.accountId !== null && state.accounts.some((a) => a.erp_account_id === params.accountId))
      ? `<input type="hidden" name="erpAccountId" value="${escapeHtml(accountId)}" /><p class="lead">${escapeHtml(accountName(accountId))}</p>`
      : `<label>${th("account")}
          <select name="erpAccountId" required>
            ${state.accounts.length === 0 ? `<option value="">${th("noAccountsCached")}</option>` : ""}
            ${state.accounts
              .map((a) => `<option value="${escapeHtml(a.erp_account_id)}"${a.erp_account_id === accountId ? " selected" : ""}>${escapeHtml(text(a.name, a.erp_account_id))}</option>`)
              .join("")}
          </select>
        </label>`;

  const doctorControl = renderDoctorControl(accountId, existing?.visit.erp_contact_id ?? params.contactId, params.contactName);

  const modeControl =
    existing !== null
      ? `<input type="hidden" name="mode" value="completed" />`
      : `<label>${th("recordAs")}
          <select name="mode">
            <option value="completed"${params.mode === "completed" ? " selected" : ""}>${th("modeCompleted")}</option>
            <option value="planned"${params.mode === "planned" ? " selected" : ""}>${th("modePlanned")}</option>
          </select>
        </label>
        <label data-mode-only="planned">${th("plannedDate")}
          <input name="plannedFor" type="date" value="${escapeHtml(params.plannedFor ?? localDay(now))}" />
        </label>`;

  const type = existing?.visit.visit_type ?? "detailing";
  const productRows = offered.map((id) => {
    const isEmphasis = emphasis.includes(id);
    return `<div class="product-line">
        <label class="check"><input type="checkbox" name="p:${escapeHtml(id)}"${ticked.has(id) ? " checked" : ""} />
          <span>${escapeHtml(productName(id))}${isEmphasis ? ` <span class="tag">${th("planFocus")}</span>` : ""}</span></label>
        <select name="r:${escapeHtml(id)}" aria-label="${escapeHtml(t("reactionFor", { product: productName(id) }))}">
          <option value="">${th("reactionNone")}</option>
          ${REACTION_VALUES.map((r) => `<option value="${r}"${reactionOf(id) === r ? " selected" : ""}>${escapeHtml(reactionLabel(r))}</option>`).join("")}
        </select>
      </div>`;
  });
  const addable = (visits.products.data ?? []).filter((p) => !offered.includes(p.erp_item_id) && (p.status === null || p.status === "active"));
  const addControl =
    addable.length === 0
      ? ""
      : `<div class="row add-product">
          <label>${th("otherProduct")}
            <select name="addProduct">
              ${addable.map((p) => `<option value="${escapeHtml(p.erp_item_id)}">${escapeHtml(text(p.name ?? p.sku, p.erp_item_id))}</option>`).join("")}
            </select>
          </label>
          ${button({ id: "add-product", label: th("addProduct"), variant: "secondary" })}
        </div>`;

  return section({
    heading: existing !== null ? th("finishHeading", { account: accountName(accountId) }) : th("recordHeading"),
    body: `<form id="visit-record">
      ${accountControl}
      ${doctorControl}
      ${modeControl}
      <div class="row">
        <label>${th("type")}
          <select name="visitType">
            ${VISIT_TYPE_VALUES.map((v) => `<option value="${v}"${v === type ? " selected" : ""}>${escapeHtml(visitTypeLabel(v))}</option>`).join("")}
          </select>
        </label>
        <label data-mode-only="completed">${th("outcome")}
          <select name="outcome">
            ${OUTCOME_VALUES.map((o) => `<option value="${o}">${escapeHtml(outcomeLabel(o))}</option>`).join("")}
          </select>
        </label>
        <label data-mode-only="completed">${th("minutes")}
          <input name="durationMinutes" type="number" min="0" max="1440" inputmode="numeric" value="${defaultMinutes(isoFromPg(existing?.visit.occurred_at), now)}" />
        </label>
      </div>
      <fieldset class="products">
        <legend>${th("productsDetailed")}</legend>
        ${productRows.length === 0 ? notice("note", visits.products.data === null ? th("catalogueNotLoaded") : th("noFocusProducts")) : productRows.join("")}
        ${addControl}
      </fieldset>
      <label>${th("notes")}
        <textarea name="notes" maxlength="10000" placeholder="${escapeHtml(t("notesPlaceholder"))}"></textarea>
      </label>
      <label class="check"><input name="useLocation" type="checkbox" /> ${th("attachLocation")}</label>
      ${actions(
        button({ id: "save-visit-record", type: "submit", label: th("saveVisit"), disabled: visits.busy }),
        `<a class="button secondary" href="${existing !== null ? href("/visits/:id", { id: existing.visit.id }) : href("/visits")}">${th("cancel")}</a>`,
      )}
      ${notice("note", state.online ? th("recordNoteOnline") : th("recordNoteOffline"))}
    </form>`,
  });
}

export function wireRecordForm(params: RecordParams, root: HTMLElement): void {
  // A planned visit has no outcome or length, and a visit recorded as done has no "planned for"
  // date to choose: show only the fields the chosen mode sends. Applied once the shell has put
  // back the rep's typing (it restores the draft after the wires run), and again on each change.
  const applyMode = (): void => {
    const mode = root.querySelector<HTMLSelectElement | HTMLInputElement>('#visit-record [name="mode"]')?.value ?? "completed";
    for (const el of root.querySelectorAll<HTMLElement>("#visit-record [data-mode-only]")) el.hidden = el.dataset["modeOnly"] !== mode;
  };
  root.querySelector('#visit-record select[name="mode"]')?.addEventListener("change", applyMode);
  queueMicrotask(applyMode);
  root.querySelector("#add-product")?.addEventListener("click", () => {
    const select = root.querySelector<HTMLSelectElement>('select[name="addProduct"]');
    const id = select?.value ?? "";
    if (id !== "" && !visits.extraProducts.includes(id)) visits.extraProducts.push(id);
    render();
  });
  root.querySelector("#visit-record")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveRecord(params, event.target as HTMLFormElement);
  });
}

/** Entering the form: a fresh draft, the catalogue, the plan's emphasis, and the visit if any. */
export async function enterRecordForm(params: RecordParams, key: string, now: number): Promise<void> {
  if (form.key !== key) {
    form.key = key;
    form.id = params.visitId ?? mintId();
    visits.extraProducts = [];
    clearFormDraft();
  }
  const tasks: Promise<void>[] = [ensureProducts()];
  if (params.visitId !== null && visits.detail.get(params.visitId).data === null) tasks.push(loadVisit(params.visitId));
  if (visits.cycles.data === null) tasks.push(loadCycles());
  if (visits.myPlans.data === null) tasks.push(loadMyPlans());
  await Promise.all(tasks);
  // The doctor the form names, and the doctors at the account for the picker — quietly, since the
  // form works with ids alone (ADR-0017).
  const visit = params.visitId !== null ? existingVisit(params.visitId)?.visit : undefined;
  const account = visit?.erp_account_id ?? params.accountId;
  void ensureDoctorNames([visit?.erp_contact_id ?? params.contactId]);
  if (account !== null && account !== undefined && account !== "") void ensureDoctorsAt(account);
  const cycle = currentCycle(now);
  const plan = cycle !== null ? myLivePlanFor(cycle.id) : null;
  if (plan !== null && visits.plan.get(plan.id).data === null) await loadPlan(plan.id);
}

/**
 * Which doctor the visit is with (ADR-0017). A doctor carried by the link — or already on the visit
 * being completed — is named and kept in a hidden field, so the form does not ask again; otherwise
 * the doctors the mirror holds at the account are offered, and "no particular doctor" is a choice.
 */
export function renderDoctorControl(accountId: string, contactId: string | null | undefined, typedName: string | null): string {
  if (contactId !== null && contactId !== undefined && contactId !== "") {
    const label = doctorLabel(contactId, typedName);
    return `<input type="hidden" name="erpContactId" value="${escapeHtml(contactId)}" /><p class="meta">${th("doctor")}: <bdi>${escapeHtml(label)}</bdi></p>`;
  }
  if (accountId === "") return "";
  const doctors = knownDoctorsAt(accountId);
  if (doctors.length === 0) return "";
  return `<label>${th("doctor")}
      <select name="erpContactId">
        <option value="">${th("doctorNone")}</option>
        ${doctors.map((d) => `<option value="${escapeHtml(d.contactId)}">${escapeHtml(doctorName(d) ?? `${d.contactId}`)}</option>`).join("")}
      </select>
    </label>
    <p class="meta">${th("doctorPickHint")} <a href="${href("/doctors", {}, { account: accountId })}">${th("doctorListLink")}</a></p>`;
}

async function saveRecord(params: RecordParams, el: HTMLFormElement): Promise<void> {
  const store = runtime.store;
  if (store === null || visits.busy) return;
  const data = new FormData(el);
  const fields = new Map<string, string>();
  for (const [k, v] of data.entries()) fields.set(k, String(v));

  const existing = params.visitId !== null ? existingVisit(params.visitId) : null;
  const now = Date.now();
  const offered = offeredProducts(existing?.lines.map((l) => l.erp_item_id) ?? [], planEmphasis(now), visits.extraProducts);
  const mode = fields.get("mode") === "planned" ? "planned" : "completed";
  const input: RecordFormInput = {
    id: form.id === "" ? mintId() : form.id,
    accountId: fields.get("erpAccountId") ?? "",
    mode,
    // A completed visit keeps the day it was planned for; a new one planned takes the date typed.
    plannedFor: existing !== null ? existing.visit.planned_for : mode === "planned" ? (fields.get("plannedFor") ?? null) || null : null,
    visitType: fields.get("visitType") ?? "detailing",
    outcome: fields.get("outcome") ?? "successful",
    minutes: fields.get("durationMinutes") ?? "",
    notes: fields.get("notes") ?? "",
    products: productLinesFrom(fields, offered),
    // A visit that was STARTED keeps the moment it started; anything else happened now.
    contactId: fields.get("erpContactId") ?? "",
    occurredAt: isoFromPg(existing?.visit.occurred_at) ?? new Date(now).toISOString(),
    checkin: mode === "completed" && fields.get("useLocation") === "on" ? await currentPosition() : null,
  };

  // Validated against the API's own schema first: a body the server would refuse must never
  // enter the queue, where it comes back hours later as a refusal nobody can act on.
  const parsed = VisitBody.safeParse(visitBodyFrom(input));
  if (!parsed.success) {
    say("error", t("cannotSave", { issues: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") }));
    render();
    return;
  }
  const author = authorId();
  if (author === null) {
    say("error", t("unknownAuthor"));
    render();
    return;
  }

  visits.busy = true;
  render();
  const transport = runtime.transport;
  if (state.online && transport !== null) {
    const answer = readResult(await transport.request("POST", "/v1/visits", parsed.data), VisitDetail);
    if (answer.ok) {
      visits.busy = false;
      visits.detail.get(answer.data.visit.id).data = answer.data;
      visits.detail.get(answer.data.visit.id).at = Date.now();
      afterSave(answer.data.visit.id, t(mode === "planned" ? "plannedSaid" : "recordedSaid"));
      return;
    }
    if (answer.kind !== "offline") {
      // Refused, in the server's words, and NOT queued: the queue would only send it again.
      visits.busy = false;
      say("error", t("refusedSaid", { detail: failureText(answer) }));
      render();
      return;
    }
    // The request could not get out: queue it, under the same id.
  }

  state.outbox = enqueueVisit(state.outbox, parsed.data, Date.now(), { createdBy: author });
  await store.replaceOutbox(state.outbox);
  visits.busy = false;
  afterSave(parsed.data.id, t("queuedSaid"));
  void drain({ manual: false });
}

function afterSave(id: string, message: string): void {
  form.key = "";
  visits.extraProducts = [];
  // What the Today block and the list showed is now out of date.
  visits.open.at = null;
  clearFormDraft();
  say("good", message);
  navigate("/visits/:id", { id });
  render();
}

async function currentPosition(): Promise<{ latitude: number; longitude: number; accuracyM?: number } | null> {
  if (!("geolocation" in navigator)) return null;
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) =>
        resolve({
          latitude: p.coords.latitude,
          longitude: p.coords.longitude,
          ...(Number.isFinite(p.coords.accuracy) ? { accuracyM: p.coords.accuracy } : {}),
        }),
      // A refused or unavailable fix never blocks a visit: the visit matters, the fix is extra.
      () => resolve(null),
      { timeout: 8000, maximumAge: 60_000 },
    );
  });
}
