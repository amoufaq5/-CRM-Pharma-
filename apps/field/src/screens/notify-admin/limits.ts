import { clearFormDraft } from "../../app/draft.js";
import { send, valueOf } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { formatDateTime } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { button, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { say } from "../../ui/toast.js";
import { formValues, isReason, onSubmit, wholeNumber } from "../admin/forms.js";
import { t, th } from "./i18n.js";
import { loadLimits, notifyAdmin } from "./state.js";

/**
 * The five notification limits and the window past the prune guard, one form each.
 *
 * EACH FORM SENDS ONLY WHAT MOVED. The server records a configuration change only when a value
 * changes (0061), and a form that sent every field back would make "change the read horizon"
 * also re-assert the unread one. So a form compares what was typed against what it was shown and
 * sends the difference, and an unchanged form is refused here with "change at least one value"
 * rather than reaching the server as a no-op.
 *
 * The server is the judge of the ranges (a delivery horizon shorter than the unread one, a share
 * outside 1–99): its sentence is shown verbatim, because a second copy of the bounds here would be
 * one more place for the two to disagree.
 */

const words = (): RemoteWords => ({
  network: t("noNetworkRead"),
  forbidden: t("forAdministrators"),
  mismatch: t("mismatch"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

function numberField(name: string, label: string, value: number, min = 0): string {
  return `<label>${label}<input type="number" inputmode="numeric" name="${name}" min="${String(min)}" step="1" value="${String(value)}" /></label>`;
}

function reasonField(): string {
  return `<label>${th("yourReason")}<input type="text" name="reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" /></label>`;
}

function saveButton(label: string = th("save")): string {
  return `<div class="actions">${button({ label, type: "submit", disabled: !state.online })}</div>`;
}

/**
 * The fields that moved, as the body takes them, or the sentence saying why not. `fields` maps a
 * form field to its body key, its label and the value currently held. Exported for the test.
 */
export function changedNumbers(
  values: Record<string, string>,
  fields: readonly { readonly name: string; readonly key: string; readonly label: string; readonly current: number }[],
): { ok: true; body: Record<string, number> } | { ok: false; message: string } {
  const body: Record<string, number> = {};
  for (const f of fields) {
    const n = wholeNumber(values[f.name]);
    if (n === null) return { ok: false, message: t("wholeNumber", { field: f.label }) };
    if (n !== f.current) body[f.key] = n;
  }
  if (Object.keys(body).length === 0) return { ok: false, message: t("nothingToChange") };
  if (!isReason(values["reason"])) return { ok: false, message: t("sayWhy") };
  return { ok: true, body };
}

export function renderLimitsPage(): string {
  const retention = section({
    heading: th("retentionHeading"),
    body: renderRemote(
      notifyAdmin.retention,
      words(),
      (r) => `${notice("note", th("retentionNote"))}<form id="limit-retention-form">${numberField("read", th("retainRead"), r.retain_read_days, 1)}${numberField(
        "unread",
        th("retainUnread"),
        r.retain_unread_days,
        1,
      )}${reasonField()}${saveButton()}</form>`,
    ),
  });
  const probe = section({
    heading: th("probeHeading"),
    body: renderRemote(notifyAdmin.probeLimits, words(), (p) => {
      const used = notice("note", th("budgetUsed", { used: p.budget.used, max: p.budget.maxProbes }));
      const next = p.budget.nextSlotAt === null ? "" : notice("note", th("budgetNext", { when: formatDateTime(p.budget.nextSlotAt) }));
      return `${used}${next}<form id="limit-probe-form">${numberField("cooldown", th("cooldown"), p.cooldownSeconds)}${numberField(
        "maxProbes",
        th("maxProbes"),
        p.budget.maxProbes,
        1,
      )}${numberField("window", th("windowSeconds"), p.budget.windowSeconds, 1)}${reasonField()}${saveButton()}</form>`;
    }),
  });
  const cap = section({
    heading: th("capHeading"),
    body: renderRemote(
      notifyAdmin.cap,
      words(),
      (c) =>
        `${notice("note", th("capLine", { used: c.used, max: c.maxEndpoints }))}<form id="limit-cap-form">${numberField(
          "max",
          th("maxEndpoints"),
          c.maxEndpoints,
          1,
        )}${reasonField()}${saveButton()}</form>`,
    ),
  });
  const delivery = section({
    heading: th("deliveryHeading"),
    body: renderRemote(
      notifyAdmin.deliveryRetention,
      words(),
      (d) =>
        `${notice("note", th("deliveryNote"))}<form id="limit-delivery-form">${numberField(
          "days",
          th("retainDelivery"),
          d.retain_delivery_days,
          1,
        )}${reasonField()}${saveButton()}</form>`,
    ),
  });
  const guard = section({
    heading: th("guardHeading"),
    body: renderRemote(
      notifyAdmin.guard,
      words(),
      (g) =>
        `${notice("note", th("guardNote"))}<form id="limit-guard-form">${numberField("share", th("maxShare"), g.prune_max_share_percent, 1)}${numberField(
          "floor",
          th("floorRows"),
          g.prune_guard_floor_rows,
        )}${reasonField()}${saveButton()}</form>`,
    ),
  });
  const override = section({
    heading: th("overrideHeading"),
    body: renderRemote(notifyAdmin.guard, words(), (g) => {
      const open = g.prune_guard_override_until !== null && Date.parse(g.prune_guard_override_until) > Date.now();
      const line = open
        ? notice("warn", th("overrideLive", { until: formatDateTime(g.prune_guard_override_until ?? ""), by: g.prune_guard_override_by ?? "—" }))
        : notice("note", th("overrideClosed"));
      const form = open
        ? `<form id="override-close-form">${reasonField()}${saveButton(th("closeOverride"))}</form>`
        : `<form id="override-open-form"><label>${th("overrideHours")}<input type="number" inputmode="numeric" name="hours" min="1" max="168" step="1" value="12" /></label>${reasonField()}${saveButton(
            th("openOverride"),
          )}</form>`;
      return `${line}${form}`;
    }),
  });
  const refresh = `<div class="actions">${button({ label: th("refresh"), id: "limits-refresh", variant: "secondary", disabled: !state.online })}</div>`;
  return `${refresh}${retention}${probe}${cap}${delivery}${guard}${override}`;
}

async function change(method: "PUT" | "POST" | "DELETE", path: string, body: Record<string, unknown>, done: string): Promise<void> {
  const outcome = await send(method, path, body);
  if (outcome.kind !== "ok") {
    say(outcome.kind === "network" ? "warn" : "error", outcome.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: outcome.detail }));
    render();
    return;
  }
  clearFormDraft();
  say("good", done);
  await loadLimits();
}

function submitNumbers(
  root: HTMLElement,
  formId: string,
  path: string,
  fields: () => readonly { name: string; key: string; label: string; current: number }[] | null,
): void {
  onSubmit(root, formId, (form) => {
    const current = fields();
    if (current === null) return;
    const values = formValues(form);
    const built = changedNumbers(values, current);
    if (!built.ok) {
      say("error", built.message);
      render();
      return;
    }
    void change("PUT", path, { ...built.body, reason: values["reason"] }, t("saved"));
  });
}

export function wireLimits(root: HTMLElement): void {
  root.querySelector<HTMLButtonElement>("#limits-refresh")?.addEventListener("click", () => void loadLimits());
  submitNumbers(root, "limit-retention-form", "/v1/admin/notifications/retention", () => {
    const r = valueOf(notifyAdmin.retention);
    return r === null
      ? null
      : [
          { name: "read", key: "retainReadDays", label: t("retainRead"), current: r.retain_read_days },
          { name: "unread", key: "retainUnreadDays", label: t("retainUnread"), current: r.retain_unread_days },
        ];
  });
  submitNumbers(root, "limit-probe-form", "/v1/admin/notifications/probe-limits", () => {
    const p = valueOf(notifyAdmin.probeLimits);
    return p === null
      ? null
      : [
          { name: "cooldown", key: "cooldownSeconds", label: t("cooldown"), current: p.cooldownSeconds },
          { name: "maxProbes", key: "maxProbes", label: t("maxProbes"), current: p.budget.maxProbes },
          { name: "window", key: "windowSeconds", label: t("windowSeconds"), current: p.budget.windowSeconds },
        ];
  });
  submitNumbers(root, "limit-cap-form", "/v1/admin/notifications/endpoint-cap", () => {
    const c = valueOf(notifyAdmin.cap);
    return c === null ? null : [{ name: "max", key: "maxEndpoints", label: t("maxEndpoints"), current: c.maxEndpoints }];
  });
  submitNumbers(root, "limit-delivery-form", "/v1/admin/notifications/delivery-retention", () => {
    const d = valueOf(notifyAdmin.deliveryRetention);
    return d === null ? null : [{ name: "days", key: "retainDeliveryDays", label: t("retainDelivery"), current: d.retain_delivery_days }];
  });
  submitNumbers(root, "limit-guard-form", "/v1/admin/notifications/prune-guard", () => {
    const g = valueOf(notifyAdmin.guard);
    return g === null
      ? null
      : [
          { name: "share", key: "maxSharePercent", label: t("maxShare"), current: g.prune_max_share_percent },
          { name: "floor", key: "guardFloorRows", label: t("floorRows"), current: g.prune_guard_floor_rows },
        ];
  });
  onSubmit(root, "override-open-form", (form) => {
    const values = formValues(form);
    const hours = wholeNumber(values["hours"]);
    if (hours === null) {
      say("error", t("wholeNumber", { field: t("overrideHours") }));
      render();
      return;
    }
    if (!isReason(values["reason"])) {
      say("error", t("sayWhy"));
      render();
      return;
    }
    void change("POST", "/v1/admin/notifications/prune-guard/override", { hours, reason: values["reason"] }, t("overrideOpened"));
  });
  onSubmit(root, "override-close-form", (form) => {
    const values = formValues(form);
    if (!isReason(values["reason"])) {
      say("error", t("sayWhy"));
      render();
      return;
    }
    void change("DELETE", "/v1/admin/notifications/prune-guard/override", { reason: values["reason"] }, t("overrideClosedDone"));
  });
}
