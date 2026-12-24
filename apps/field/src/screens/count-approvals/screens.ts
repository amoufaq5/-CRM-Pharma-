import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { ago, formatDate, formatDecimal } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * A stock count's difference waits for a manager (0180, docs/ADR-0018).
 *
 * Read from the server on entry and kept nowhere: an approval is decided there, against the
 * approver chain as it stands, so a decision queued offline could be made by someone the chain
 * no longer names. The screen says "no network" and sends nothing instead.
 */

type Reply<T> = { readonly ok: true; readonly status: number; readonly body: T } | { readonly ok: false; readonly message: string };

export async function call<T>(method: string, path: string, body?: unknown): Promise<Reply<T>> {
  const transport = runtime.transport;
  if (transport === null) return { ok: false, message: t("offline") };
  const result = body === undefined ? await transport.request(method, path) : await transport.request(method, path, body);
  if (result.kind === "ok") return { ok: true, status: result.status, body: result.body as T };
  if (result.kind === "network") return { ok: false, message: t("noNetwork") };
  return { ok: false, message: t("serverSaid", { detail: result.detail ?? String(result.status) }) };
}

export interface AdjustmentLine {
  readonly lotId: string;
  readonly lotNumber: string;
  readonly controlled: boolean;
  readonly counted: string;
  readonly expected: string;
  readonly variance: string;
  readonly missingSerials: readonly string[];
}

export interface QueuedAdjustment {
  readonly id: string;
  readonly count_id: string;
  readonly rep_profile_id: string;
  readonly requested_at: string;
  readonly reasons: readonly ("over_threshold" | "controlled_lot")[];
  readonly lines: readonly AdjustmentLine[];
  readonly standing: "supervisor" | "escalated" | "administrator" | "delegate";
}

interface Policy {
  readonly auto_approve_units: string;
  readonly controlled_always: boolean;
  readonly escalate_after_hours: number;
  readonly configured: boolean;
}

const queue: { failed: string | null; loaded: boolean; items: readonly QueuedAdjustment[] } = { failed: null, loaded: false, items: [] };
const policyView: { failed: string | null; loaded: boolean; policy: Policy | null; timeZone: string | null } = {
  failed: null,
  loaded: false,
  policy: null,
  timeZone: null,
};

export function resetCountApprovalsForTest(): void {
  queue.failed = null;
  queue.loaded = false;
  queue.items = [];
  policyView.failed = null;
  policyView.loaded = false;
  policyView.policy = null;
  policyView.timeZone = null;
}

// ---- the queue --------------------------------------------------------------------------------

export async function loadQueue(): Promise<void> {
  const r = await call<{ data: QueuedAdjustment[] }>("GET", "/v1/team/samples/count-adjustments");
  if (r.ok) {
    queue.items = r.body.data;
    queue.failed = null;
  } else queue.failed = r.message;
  queue.loaded = true;
  render();
}

function renderLines(lines: readonly AdjustmentLine[]): string {
  return lines
    .map((l) => {
      const parts = [
        th("lineMeta", {
          lot: l.lotNumber,
          counted: formatDecimal(l.counted),
          expected: formatDecimal(l.expected),
          variance: formatDecimal(l.variance),
        }),
      ];
      if (l.controlled) parts.push(th("controlled"));
      if (l.missingSerials.length > 0) parts.push(th("lineMissing", { serials: l.missingSerials.join(", ") }));
      return `<li>${parts.join(" · ")}</li>`;
    })
    .join("");
}

export function renderQueue(now: number): string {
  if (queue.failed !== null) return state.online ? errorState(escapeHtml(queue.failed)) : offlineState();
  if (!queue.loaded) return loadingState();
  if (queue.items.length === 0) return section({ heading: th("queueHeading"), body: emptyState(th("queueEmpty")) });
  return section({
    heading: th("queueHeading"),
    body: `${notice("note", th("queueIntro"))}${list(
      queue.items.map((a) =>
        listItem({
          name: th("requestLine", { date: formatDate(a.requested_at), lots: a.lines.length }),
          meta: [
            th("requestMeta", { ago: ago(Date.parse(a.requested_at), now), standing: th(`standing_${a.standing}`) }),
            a.reasons.map((r) => th(`reason_${r}`)).join(" · "),
          ],
          extra: `<ul class="lines">${renderLines(a.lines)}</ul>
            ${field(th("noteLabel"), `<input type="text" name="ca-note-${escapeHtml(a.id)}" maxlength="1000" placeholder="${escapeHtml(t("notePlaceholder"))}" />`)}
            ${field(th("rejectLabel"), `<input type="text" name="ca-reason-${escapeHtml(a.id)}" maxlength="1000" placeholder="${escapeHtml(t("rejectPlaceholder"))}" />`)}`,
          actions: actions(
            button({ label: th("approve"), data: { caApprove: a.id }, disabled: !state.online }),
            button({ label: th("reject"), variant: "secondary", data: { caReject: a.id }, disabled: !state.online }),
          ),
        }),
      ),
    )}`,
  });
}

function value(root: ParentNode, name: string): string {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

export async function decide(id: string, decision: "approve" | "reject", text: string): Promise<void> {
  if (decision === "reject" && text.length < 10) {
    captureFormDraft();
    say("error", t("rejectWhy"));
    render();
    return;
  }
  const r =
    decision === "approve"
      ? await call<{ adjustments: number }>("POST", `/v1/team/samples/count-adjustments/${encodeURIComponent(id)}/approve`, text === "" ? {} : { note: text })
      : await call<unknown>("POST", `/v1/team/samples/count-adjustments/${encodeURIComponent(id)}/reject`, { reason: text });
  if (!r.ok) {
    captureFormDraft();
    say("error", r.message);
    render();
    return;
  }
  clearFormDraft();
  say("good", decision === "approve" ? t("approved", { count: (r.body as { adjustments: number }).adjustments }) : t("rejected"));
  await loadQueue();
}

export function wireQueue(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-ca-approve]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["caApprove"] ?? "";
      void decide(id, "approve", value(root, `ca-note-${id}`));
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-ca-reject]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["caReject"] ?? "";
      void decide(id, "reject", value(root, `ca-reason-${id}`));
    });
  }
}

// ---- the policy -------------------------------------------------------------------------------

const isAdmin = (): boolean => state.roles.includes("administrator");

export async function loadPolicy(): Promise<void> {
  if (!isAdmin()) {
    policyView.loaded = true;
    render();
    return;
  }
  const [r, zone] = await Promise.all([
    call<Policy>("GET", "/v1/admin/samples/count-approval-policy"),
    call<{ time_zone: string }>("GET", "/v1/admin/company-calendar"),
  ]);
  if (r.ok) {
    policyView.policy = r.body;
    policyView.failed = null;
  } else policyView.failed = r.message;
  // An older server has no calendar: the zone section is left out rather than failing the screen.
  policyView.timeZone = zone.ok ? zone.body.time_zone : null;
  policyView.loaded = true;
  render();
}

export function renderPolicy(): string {
  if (!isAdmin()) return notice("note", th("notAdmin"));
  if (policyView.failed !== null) return state.online ? errorState(escapeHtml(policyView.failed)) : offlineState();
  if (!policyView.loaded || policyView.policy === null) return loadingState();
  const p = policyView.policy;
  return section({
    heading: th("policyHeading"),
    body: `${notice("note", th("policyIntro"))}${p.configured ? "" : notice("warn", th("notConfigured"))}
    <form id="ca-policy-form">
      ${field(th("autoApprove"), `<input type="text" inputmode="decimal" name="ca-p-units" dir="ltr" value="${escapeHtml(p.auto_approve_units)}" />`)}
      <label class="check"><input type="checkbox" name="ca-p-controlled"${p.controlled_always ? " checked" : ""} /> ${th("controlledAlways")}</label>
      ${field(th("escalateHours"), `<input type="text" inputmode="numeric" name="ca-p-hours" dir="ltr" value="${escapeHtml(String(p.escalate_after_hours))}" />`)}
      ${field(th("yourReason"), `<input type="text" name="ca-p-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`)}
      ${actions(button({ label: th("savePolicy"), id: "ca-p-save", disabled: !state.online }))}
    </form>${renderTimeZone()}`,
  });
}

/**
 * The company's time zone (docs/ADR-0025): the zone a part-day absence's times are read in.
 * Changing it moves no absence already recorded — each keeps the zone it was read in.
 */
function renderTimeZone(): string {
  if (policyView.timeZone === null) return "";
  return `<h3>${th("timeZoneHeading")}</h3>${notice("note", th("timeZoneIntro"))}
    <form id="ca-tz-form">
      ${field(th("timeZoneLabel"), `<input type="text" name="ca-tz" dir="ltr" maxlength="64" value="${escapeHtml(policyView.timeZone)}" />`)}
      ${field(th("yourReason"), `<input type="text" name="ca-tz-reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`)}
      ${actions(button({ label: th("saveTimeZone"), id: "ca-tz-save", disabled: !state.online }))}
    </form>`;
}

/** The body the time-zone form sends, or the reason it cannot be sent. */
export function timeZoneBody(zone: string, reason: string): { body: Record<string, unknown> } | { error: string } {
  if (!/^[A-Za-z][A-Za-z0-9_+\-]*(\/[A-Za-z0-9_+\-]+)*$/.test(zone)) return { error: t("badTimeZone") };
  if (reason.length < 10) return { error: t("sayWhy") };
  return { body: { timeZone: zone, reason } };
}

/** The body the policy form sends, or null with the reason when it cannot be sent. */
export function policyBody(units: string, controlled: boolean, hours: string, reason: string): { body: Record<string, unknown> } | { error: string } {
  const u = Number(units.replace(",", "."));
  const h = Number(hours);
  if (units === "" || !Number.isFinite(u) || u < 0 || !Number.isInteger(h) || h < 1 || h > 720) return { error: t("badNumber") };
  if (reason.length < 10) return { error: t("sayWhy") };
  return { body: { autoApproveUnits: u, controlledAlways: controlled, escalateAfterHours: h, reason } };
}

export function wirePolicy(root: HTMLElement): void {
  root.querySelector("#ca-p-save")?.addEventListener("click", () => {
    const controlled = root.querySelector<HTMLInputElement>('[name="ca-p-controlled"]')?.checked === true;
    const prepared = policyBody(value(root, "ca-p-units"), controlled, value(root, "ca-p-hours"), value(root, "ca-p-reason"));
    void (async () => {
      if ("error" in prepared) {
        captureFormDraft();
        say("error", prepared.error);
        render();
        return;
      }
      const r = await call<Policy>("PUT", "/v1/admin/samples/count-approval-policy", prepared.body);
      if (!r.ok) {
        captureFormDraft();
        say("error", r.message);
        render();
        return;
      }
      clearFormDraft();
      // 202: the change lets more through, so it waits for a second administrator (docs/ADR-0023).
      say("good", r.status === 202 ? t("proposed") : t("saved"));
      await loadPolicy();
    })();
  });
  root.querySelector("#ca-tz-save")?.addEventListener("click", () => {
    const prepared = timeZoneBody(value(root, "ca-tz"), value(root, "ca-tz-reason"));
    void (async () => {
      if ("error" in prepared) {
        captureFormDraft();
        say("error", prepared.error);
        render();
        return;
      }
      const r = await call<unknown>("PUT", "/v1/admin/company-calendar", prepared.body);
      if (!r.ok) {
        captureFormDraft();
        say("error", r.message);
        render();
        return;
      }
      clearFormDraft();
      say("good", t("timeZoneSaved"));
      await loadPolicy();
    })();
  });
}
