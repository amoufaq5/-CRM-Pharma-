import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { formatDate, formatDateTime } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, emptyState, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { call } from "./screens.js";

/**
 * The absence calendar (0230, docs/ADR-0023 §1; 0250, docs/ADR-0025).
 *
 * While somebody is away, what waits for their approval — stock counts, marketing requests,
 * changes that take two people — goes to the person they name for that kind, else their default
 * delegate, else up a level — or, for a kind marked "nobody", to nobody (0280). Expense claims are a
 * fourth kind (0280). An absence is whole days or part of a day; part-day times are read in the
 * absent person's own time zone when they keep one, else the company's, which the screen names. Recorded by the person, a manager over them or
 * an administrator; never edited, only cancelled with a reason. Read from the server and kept
 * nowhere, like the queue: who may record whose absence is decided there.
 */

export interface Absence {
  readonly id: string;
  readonly rep_profile_id: string;
  readonly rep_name: string;
  readonly starts_on: string;
  readonly ends_on: string;
  /** Local wall-clock start and end (exclusive), `YYYY-MM-DDTHH:MM` in `time_zone` (0250). */
  readonly starts_local?: string;
  readonly ends_local?: string;
  readonly all_day?: boolean;
  readonly time_zone?: string;
  readonly delegate_rep_profile_id: string | null;
  readonly delegate_name: string | null;
  readonly delegate_stock_count_name?: string | null;
  readonly delegate_marketing_name?: string | null;
  readonly delegate_four_eyes_name?: string | null;
  readonly delegate_expense_name?: string | null;
  /** Kinds left with nobody standing in (0280). */
  readonly no_delegate_kinds?: readonly string[];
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
  /** 0280: the zone their part-day absences are read in, for the people the caller may record for. */
  readonly time_zone?: string | null;
  readonly own_time_zone?: boolean;
}

/** The four kinds an absence can route (0280), with the catalog key that names each. */
export const ABSENCE_KINDS = [
  ["stock_count", "kindStockCount"],
  ["marketing", "kindMarketing"],
  ["four_eyes", "kindFourEyes"],
  ["expense", "kindExpense"],
] as const;

/** The per-kind select's value for "nobody stands in" (0280); "" is "the person named above". */
export const NOBODY = "none";

/** One change of a person's own zone (0300, docs/ADR-0030). A null zone is the company's. */
export interface TimeZoneChange {
  readonly id: string;
  readonly previous_time_zone: string | null;
  readonly new_time_zone: string | null;
  readonly previous_known: boolean;
  readonly changed_by_name: string;
  readonly changed_at: string;
}

const view: {
  failed: string | null;
  loaded: boolean;
  subject: string | null;
  people: readonly AbsencePerson[];
  items: readonly Absence[];
  timeZone: string | null;
  /** The subject's zone history, newest first; null when the server did not answer it (an older server). */
  zoneHistory: readonly TimeZoneChange[] | null;
} = { failed: null, loaded: false, subject: null, people: [], items: [], timeZone: null, zoneHistory: null };

export function resetAbsencesForTest(): void {
  view.failed = null;
  view.loaded = false;
  view.subject = null;
  view.people = [];
  view.items = [];
  view.timeZone = null;
  view.zoneHistory = null;
}

export async function loadAbsences(): Promise<void> {
  const people = await call<{ data: AbsencePerson[]; timeZone?: string }>("GET", "/v1/absences/people");
  if (!people.ok) {
    view.failed = people.message;
    view.loaded = true;
    render();
    return;
  }
  view.people = people.body.data;
  view.timeZone = people.body.timeZone ?? null;
  const subject = view.subject ?? (state.me?.repProfileId ?? null);
  const path = subject === null || subject === (state.me?.repProfileId ?? null) ? "/v1/absences" : `/v1/absences?rep=${encodeURIComponent(subject)}`;
  const own = subject === null || subject === (state.me?.repProfileId ?? null);
  const [r, zone] = await Promise.all([
    call<{ data: Absence[] }>("GET", path),
    // 0300: who changed the subject's zone, when, and from what. Left out, not failed, when the
    // server does not answer it: the screen still records absences.
    call<{ history?: TimeZoneChange[] }>("GET", own ? "/v1/absences/time-zone" : `/v1/absences/time-zone?rep=${encodeURIComponent(subject ?? "")}`),
  ]);
  view.zoneHistory = zone.ok && Array.isArray(zone.body.history) ? zone.body.history : null;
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
    ...([
      ["kindStockCount", a.delegate_stock_count_name],
      ["kindMarketing", a.delegate_marketing_name],
      ["kindFourEyes", a.delegate_four_eyes_name],
      ["kindExpense", a.delegate_expense_name],
    ] as const)
      .filter(([, name]) => name !== null && name !== undefined)
      .map(([kind, name]) => th("delegateForKind", { kind: t(kind), name: name ?? "" })),
    ...((a.no_delegate_kinds ?? []).length === 0
      ? []
      : [
          th("nobodyForKinds", {
            kinds: (a.no_delegate_kinds ?? [])
              .map((k) => ABSENCE_KINDS.find(([kind]) => kind === k)?.[1])
              .filter((key): key is (typeof ABSENCE_KINDS)[number][1] => key !== undefined)
              .map((key) => t(key))
              .join(", "),
          }),
        ]),
    th("recordedBy", { name: a.recorded_by_name, reason: a.reason }),
  ];
  if (a.cancelled_at !== null) meta.push(th("cancelledBecause", { reason: a.cancel_reason ?? "" }));
  const status = a.cancelled_at !== null ? th("absenceCancelled") : a.current ? th("absenceCurrent") : "";
  return listItem({
    name: `${absenceWhen(a)}${status === "" ? "" : ` · ${status}`}`,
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

/** Whole days as dates; part of a day as local times with the zone they were read in (0250). */
function absenceWhen(a: Absence): string {
  if (a.all_day !== false || a.starts_local === undefined || a.ends_local === undefined) {
    return th("absenceDates", { from: formatDate(a.starts_on), to: formatDate(a.ends_on) });
  }
  const [fromDay, fromTime] = a.starts_local.split("T");
  const [toDay, toTime] = a.ends_local.split("T");
  return fromDay === toDay
    ? th("absenceHoursSameDay", { day: formatDate(fromDay ?? ""), from: fromTime ?? "", to: toTime ?? "", zone: a.time_zone ?? "UTC" })
    : th("absenceHours", {
        from: `${formatDate(fromDay ?? "")} ${fromTime ?? ""}`,
        to: `${formatDate(toDay ?? "")} ${toTime ?? ""}`,
        zone: a.time_zone ?? "UTC",
      });
}

function delegateSelect(name: string, none: string, others: readonly AbsencePerson[], nobody = false): string {
  const nobodyOption = nobody ? `<option value="${NOBODY}">${escapeHtml(t("delegateNobodyForKind"))}</option>` : "";
  return `<select name="${name}"><option value="">${escapeHtml(none)}</option>${nobodyOption}${others.map((p) => personOption(p, null)).join("")}</select>`;
}

/** A zone as a change line names it: its IANA name, or "the company's time zone" for none. */
function zoneName(zone: string | null): string {
  return zone === null ? t("zoneHistoryCompany") : zone;
}

/** Who changed the subject's zone, when, from what to what — newest first (0300, docs/ADR-0030). */
export function zoneHistory(history: readonly TimeZoneChange[] | null): string {
  if (history === null) return "";
  if (history.length === 0) return `<p class="meta" id="ab-zone-history">${th("zoneHistoryNone")}</p>`;
  const lines = history.map((h) => {
    const params = { when: formatDateTime(h.changed_at), from: zoneName(h.previous_time_zone), to: zoneName(h.new_time_zone), name: h.changed_by_name };
    return `<li>${h.previous_known ? th("zoneHistoryLine", params) : th("zoneHistoryFirstLine", params)}</li>`;
  });
  return `<details id="ab-zone-history"><summary>${th("zoneHistorySummary", { count: history.length })}</summary><ul>${lines.join("")}</ul></details>`;
}

/** The subject's zone, and the setting to keep one of their own (0280), with its history (0300). */
function zoneSection(subject: AbsencePerson | undefined, fallback: string): string {
  const zone = subject?.time_zone ?? fallback;
  const name = subject?.display_name ?? "";
  const own = subject?.own_time_zone === true;
  return `<div id="ab-zone">
    <p class="meta">${own ? th("zoneOwn", { name, zone }) : th("zoneCompany", { name, zone })}</p>
    ${field(th("personZoneLabel"), `<input type="text" name="ab-zone" dir="ltr" maxlength="64" value="${escapeHtml(own ? zone : "")}" />`)}
    ${actions(
      button({ label: th("savePersonZone"), id: "ab-zone-save", variant: "secondary", disabled: !state.online }) +
        (own ? button({ label: th("clearPersonZone"), id: "ab-zone-clear", variant: "secondary", disabled: !state.online }) : ""),
    )}
    ${zoneHistory(view.zoneHistory)}
  </div>`;
}

export function renderAbsences(): string {
  if (view.failed !== null) return state.online ? errorState(escapeHtml(view.failed)) : offlineState();
  if (!view.loaded) return loadingState();
  const subject = view.subject ?? (state.me?.repProfileId ?? null);
  const recordable = view.people.filter((p) => p.may_record);
  const others = view.people.filter((p) => p.rep_profile_id !== subject);
  const subjectPerson = view.people.find((p) => p.rep_profile_id === subject);
  const zone = subjectPerson?.time_zone ?? view.timeZone ?? "UTC";
  const form = `<form id="ab-form">
    ${field(th("whoseAbsence"), `<select name="ab-subject">${recordable.map((p) => personOption(p, subject)).join("")}</select>`)}
    ${field(th("fromDate"), `<input type="date" name="ab-from" dir="ltr" />`)}
    ${field(th("fromTime"), `<input type="time" name="ab-from-time" dir="ltr" />`)}
    ${field(th("toDate"), `<input type="date" name="ab-to" dir="ltr" />`)}
    ${field(th("toTime"), `<input type="time" name="ab-to-time" dir="ltr" />`)}
    <p class="meta">${th("timesNote", { zone })}</p>
    ${field(th("delegateLabel"), delegateSelect("ab-delegate", t("delegateNone"), others))}
    <details><summary>${th("perKindSummary")}</summary>
      ${field(th("delegateStockCountLabel"), delegateSelect("ab-delegate-stock-count", t("delegateSameAsDefault"), others, true))}
      ${field(th("delegateMarketingLabel"), delegateSelect("ab-delegate-marketing", t("delegateSameAsDefault"), others, true))}
      ${field(th("delegateFourEyesLabel"), delegateSelect("ab-delegate-four-eyes", t("delegateSameAsDefault"), others, true))}
      ${field(th("delegateExpenseLabel"), delegateSelect("ab-delegate-expense", t("delegateSameAsDefault"), others, true))}
      <p class="meta">${th("fourEyesDelegateNote")}</p>
      <p class="meta">${th("nobodyForKindsNote")}</p>
    </details>
    ${field(th("absenceReasonLabel"), `<input type="text" name="ab-reason" maxlength="500" placeholder="${escapeHtml(t("absenceReasonPlaceholder"))}" />`)}
    ${actions(button({ label: th("recordAbsence"), id: "ab-save", disabled: !state.online }))}
  </form>`;
  return section({
    heading: th("absencesHeading"),
    body: `${notice("note", th("absencesIntro"))}${form}${section({ heading: th("zoneHeading"), body: zoneSection(subjectPerson, view.timeZone ?? "UTC") })}${
      view.items.length === 0 ? emptyState(th("noAbsences")) : list(view.items.map(absenceLine))
    }`,
  });
}

/** What the absence form holds, as typed. */
export interface AbsenceForm {
  readonly subject: string;
  readonly from: string;
  readonly to: string;
  /** Empty for a whole day; `HH:MM` in the company's zone for part of a day (0250). */
  readonly fromTime?: string;
  readonly toTime?: string;
  readonly delegate: string;
  readonly stockCountDelegate?: string;
  readonly marketingDelegate?: string;
  readonly fourEyesDelegate?: string;
  /** 0280. A person, "" for the person named above, or `NOBODY`. */
  readonly expenseDelegate?: string;
  readonly reason: string;
  readonly self: string | null;
}

/** The body the form sends, or the reason it cannot be sent. */
export function absenceBody(f: AbsenceForm): { body: Record<string, unknown> } | { error: string } {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const time = /^\d{2}:\d{2}$/;
  const fromTime = f.fromTime ?? "";
  const toTime = f.toTime ?? "";
  if (!day.test(f.from) || !day.test(f.to)) return { error: t("absenceDatesNeeded") };
  const partDay = fromTime !== "" || toTime !== "";
  if (partDay && (!time.test(fromTime) || !time.test(toTime))) return { error: t("absenceTimesBoth") };
  if (partDay ? `${f.to}T${toTime}` <= `${f.from}T${fromTime}` : f.to < f.from) {
    return { error: partDay ? t("absenceTimesOrder") : t("absenceDatesOrder") };
  }
  if (f.reason.length < 3) return { error: t("absenceSayWhy") };
  const perKind = [
    ["stock_count", "stockCountDelegateRepProfileId", f.stockCountDelegate ?? ""],
    ["marketing", "marketingDelegateRepProfileId", f.marketingDelegate ?? ""],
    ["four_eyes", "fourEyesDelegateRepProfileId", f.fourEyesDelegate ?? ""],
    ["expense", "expenseDelegateRepProfileId", f.expenseDelegate ?? ""],
  ] as const;
  const delegates = [f.delegate, ...perKind.map(([, , v]) => v)];
  if (delegates.some((d) => d !== "" && d === f.subject)) return { error: t("absenceOwnDelegate") };
  const named = (key: string, v: string | undefined): Record<string, string> =>
    v === undefined || v === "" || v === NOBODY ? {} : { [key]: v };
  const nobody = perKind.filter(([, , v]) => v === NOBODY).map(([kind]) => kind);
  return {
    body: {
      ...(f.subject !== "" && f.subject !== f.self ? { repProfileId: f.subject } : {}),
      ...(partDay ? { startsAt: `${f.from}T${fromTime}`, endsAt: `${f.to}T${toTime}` } : { startsOn: f.from, endsOn: f.to }),
      ...named("delegateRepProfileId", f.delegate),
      ...named("stockCountDelegateRepProfileId", f.stockCountDelegate),
      ...named("marketingDelegateRepProfileId", f.marketingDelegate),
      ...named("fourEyesDelegateRepProfileId", f.fourEyesDelegate),
      ...named("expenseDelegateRepProfileId", f.expenseDelegate),
      ...(nobody.length > 0 ? { noDelegateFor: nobody } : {}),
      reason: f.reason,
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
    const prepared = absenceBody({
      subject: value(root, "ab-subject"),
      from: value(root, "ab-from"),
      to: value(root, "ab-to"),
      fromTime: value(root, "ab-from-time"),
      toTime: value(root, "ab-to-time"),
      delegate: value(root, "ab-delegate"),
      stockCountDelegate: value(root, "ab-delegate-stock-count"),
      marketingDelegate: value(root, "ab-delegate-marketing"),
      fourEyesDelegate: value(root, "ab-delegate-four-eyes"),
      expenseDelegate: value(root, "ab-delegate-expense"),
      reason: value(root, "ab-reason"),
      self: state.me?.repProfileId ?? null,
    });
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
  const saveZone = (timeZone: string | null): void => {
    void (async () => {
      const subject = view.subject ?? state.me?.repProfileId ?? null;
      const body = {
        ...(subject !== null && subject !== (state.me?.repProfileId ?? null) ? { repProfileId: subject } : {}),
        timeZone,
      };
      const r = await call<unknown>("PUT", "/v1/absences/time-zone", body);
      if (!r.ok) {
        captureFormDraft();
        say("error", r.message);
        render();
        return;
      }
      clearFormDraft();
      say("good", timeZone === null ? t("personZoneCleared") : t("personZoneSaved"));
      await loadAbsences();
    })();
  };
  root.querySelector("#ab-zone-save")?.addEventListener("click", () => {
    const zone = value(root, "ab-zone");
    if (zone === "") {
      say("error", t("badTimeZone"));
      render();
      return;
    }
    saveZone(zone);
  });
  root.querySelector("#ab-zone-clear")?.addEventListener("click", () => saveZone(null));
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-ab-cancel]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["abCancel"] ?? "";
      void cancel(id, value(root, `ab-cancel-${id}`));
    });
  }
}
