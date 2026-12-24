import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { formatDate } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { call } from "./screens.js";

/**
 * The absence calendar (0230, docs/ADR-0023 §1).
 *
 * While somebody is away their stock-count approvals go to the person they name, or straight to
 * the next level up. Recorded by the person, a manager over them or an administrator; never edited,
 * only cancelled with a reason. Read from the server and kept nowhere, like the queue: who may
 * record whose absence is decided there.
 */

export interface Absence {
  readonly id: string;
  readonly rep_profile_id: string;
  readonly rep_name: string;
  readonly starts_on: string;
  readonly ends_on: string;
  readonly delegate_rep_profile_id: string | null;
  readonly delegate_name: string | null;
  readonly reason: string;
  readonly recorded_by_name: string;
  readonly recorded_at: string;
  readonly cancelled_at: string | null;
  readonly cancel_reason: string | null;
  readonly current: boolean;
}

export interface AbsencePerson {
  readonly rep_profile_id: string;
  readonly display_name: string;
  readonly may_record: boolean;
}

const view: {
  failed: string | null;
  loaded: boolean;
  subject: string | null;
  people: readonly AbsencePerson[];
  items: readonly Absence[];
} = { failed: null, loaded: false, subject: null, people: [], items: [] };

export function resetAbsencesForTest(): void {
  view.failed = null;
  view.loaded = false;
  view.subject = null;
  view.people = [];
  view.items = [];
}

export async function loadAbsences(): Promise<void> {
  const people = await call<{ data: AbsencePerson[] }>("GET", "/v1/absences/people");
  if (!people.ok) {
    view.failed = people.message;
    view.loaded = true;
    render();
    return;
  }
  view.people = people.body.data;
  const subject = view.subject ?? (state.me?.repProfileId ?? null);
  const path = subject === null || subject === (state.me?.repProfileId ?? null) ? "/v1/absences" : `/v1/absences?rep=${encodeURIComponent(subject)}`;
  const r = await call<{ data: Absence[] }>("GET", path);
  if (r.ok) {
    view.items = r.body.data;
    view.failed = null;
  } else view.failed = r.message;
  view.loaded = true;
  render();
}

function personOption(p: AbsencePerson, selected: string | null): string {
  return `<option value="${escapeHtml(p.rep_profile_id)}"${p.rep_profile_id === selected ? " selected" : ""}>${escapeHtml(p.display_name)}</option>`;
}

function absenceLine(a: Absence): string {
  const meta = [
    a.delegate_name === null ? th("noDelegate") : th("delegateIs", { name: a.delegate_name }),
    th("recordedBy", { name: a.recorded_by_name, reason: a.reason }),
  ];
  if (a.cancelled_at !== null) meta.push(th("cancelledBecause", { reason: a.cancel_reason ?? "" }));
  const status = a.cancelled_at !== null ? th("absenceCancelled") : a.current ? th("absenceCurrent") : "";
  return listItem({
    name: `${th("absenceDates", { from: formatDate(a.starts_on), to: formatDate(a.ends_on) })}${status === "" ? "" : ` · ${status}`}`,
    meta,
    extra:
      a.cancelled_at === null
        ? field(th("cancelReasonLabel"), `<input type="text" name="ab-cancel-${escapeHtml(a.id)}" maxlength="500" />`)
        : "",
    actions:
      a.cancelled_at === null
        ? actions(button({ label: th("cancelAbsence"), variant: "secondary", data: { abCancel: a.id }, disabled: !state.online }))
        : "",
  });
}

export function renderAbsences(): string {
  if (view.failed !== null) return state.online ? errorState(escapeHtml(view.failed)) : offlineState();
  if (!view.loaded) return loadingState();
  const subject = view.subject ?? (state.me?.repProfileId ?? null);
  const recordable = view.people.filter((p) => p.may_record);
  const others = view.people.filter((p) => p.rep_profile_id !== subject);
  const form = `<form id="ab-form">
    ${field(th("whoseAbsence"), `<select name="ab-subject">${recordable.map((p) => personOption(p, subject)).join("")}</select>`)}
    ${field(th("fromDate"), `<input type="date" name="ab-from" dir="ltr" />`)}
    ${field(th("toDate"), `<input type="date" name="ab-to" dir="ltr" />`)}
    ${field(
      th("delegateLabel"),
      `<select name="ab-delegate"><option value="">${escapeHtml(t("delegateNone"))}</option>${others.map((p) => personOption(p, null)).join("")}</select>`,
    )}
    ${field(th("absenceReasonLabel"), `<input type="text" name="ab-reason" maxlength="500" placeholder="${escapeHtml(t("absenceReasonPlaceholder"))}" />`)}
    ${actions(button({ label: th("recordAbsence"), id: "ab-save", disabled: !state.online }))}
  </form>`;
  return section({
    heading: th("absencesHeading"),
    body: `${notice("note", th("absencesIntro"))}${form}${
      view.items.length === 0 ? emptyState(th("noAbsences")) : list(view.items.map(absenceLine))
    }`,
  });
}

/** The body the form sends, or the reason it cannot be sent. */
export function absenceBody(
  subject: string,
  from: string,
  to: string,
  delegate: string,
  reason: string,
  self: string | null,
): { body: Record<string, unknown> } | { error: string } {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(from) || !day.test(to)) return { error: t("absenceDatesNeeded") };
  if (to < from) return { error: t("absenceDatesOrder") };
  if (reason.length < 3) return { error: t("absenceSayWhy") };
  if (delegate !== "" && delegate === subject) return { error: t("absenceOwnDelegate") };
  return {
    body: {
      ...(subject !== "" && subject !== self ? { repProfileId: subject } : {}),
      startsOn: from,
      endsOn: to,
      ...(delegate === "" ? {} : { delegateRepProfileId: delegate }),
      reason,
    },
  };
}

function value(root: ParentNode, name: string): string {
  const el = root.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

export async function cancel(id: string, reason: string): Promise<void> {
  if (reason.length < 3) {
    captureFormDraft();
    say("error", t("absenceSayWhy"));
    render();
    return;
  }
  const r = await call<unknown>("POST", `/v1/absences/${encodeURIComponent(id)}/cancel`, { reason });
  if (!r.ok) {
    captureFormDraft();
    say("error", r.message);
    render();
    return;
  }
  clearFormDraft();
  say("good", t("absenceCancelledToast"));
  await loadAbsences();
}

export function wireAbsences(root: HTMLElement): void {
  root.querySelector<HTMLSelectElement>('[name="ab-subject"]')?.addEventListener("change", (e) => {
    view.subject = (e.target as HTMLSelectElement).value;
    void loadAbsences();
  });
  root.querySelector("#ab-save")?.addEventListener("click", () => {
    const prepared = absenceBody(
      value(root, "ab-subject"),
      value(root, "ab-from"),
      value(root, "ab-to"),
      value(root, "ab-delegate"),
      value(root, "ab-reason"),
      (state.me?.repProfileId ?? null),
    );
    void (async () => {
      if ("error" in prepared) {
        captureFormDraft();
        say("error", prepared.error);
        render();
        return;
      }
      const r = await call<unknown>("POST", "/v1/absences", prepared.body);
      if (!r.ok) {
        captureFormDraft();
        say("error", r.message);
        render();
        return;
      }
      clearFormDraft();
      say("good", t("absenceRecorded"));
      await loadAbsences();
    })();
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-ab-cancel]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["abCancel"] ?? "";
      void cancel(id, value(root, `ab-cancel-${id}`));
    });
  }
}
