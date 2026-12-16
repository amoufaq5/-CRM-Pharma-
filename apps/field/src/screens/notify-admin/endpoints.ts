import { z } from "zod";

import { clearFormDraft } from "../../app/draft.js";
import { send, valueOf } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { formatDate, formatDateTime } from "../../i18n/format.js";
import { href, navigate } from "../../router.js";
import { render } from "../../shell/render.js";
import { button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { say } from "../../ui/toast.js";
import { formValues, isReason, onSubmit } from "../admin/forms.js";
import { t, th } from "./i18n.js";
import { loadEndpointDetail, loadEndpoints, notifyAdmin } from "./state.js";
import { ENDPOINT_CHANNELS, SEVERITIES, type Endpoint, type EndpointChange, type Probe } from "./wire.js";

/**
 * Where this tenant's signals are pushed: the list, adding one, and one destination's page —
 * what it is, testing it, changing what it is sent, switching it off, and every change to it.
 *
 * THERE IS NO DELETE, by decision (0071): a destination is switched off and stays on record, and
 * the cap is the bound on how many a tenant holds. The screen says so where somebody would look
 * for a delete button, rather than leaving them to wonder.
 *
 * A TEST IS QUEUED, NOT ANSWERED. `POST …/test` answers 202 because the scheduler sends the probe
 * — the API process cannot see the secret the destination is signed with — so the screen says
 * "queued" and offers a refresh, and never shows a verdict it has not been given.
 */

const words = (): RemoteWords => ({
  network: t("noNetworkRead"),
  forbidden: t("forAdministrators"),
  mismatch: t("mismatch"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

export function channelLabel(channel: string): string {
  return channel === "webhook"
    ? t("channel_webhook")
    : channel === "email"
      ? t("channel_email")
      : channel === "email_recipient"
        ? t("channel_email_recipient")
        : channel;
}

export function severityLabel(severity: string): string {
  return severity === "info" ? t("severity_info") : severity === "warning" ? t("severity_warning") : severity === "urgent" ? t("severity_urgent") : severity;
}

function kindsLabel(kinds: readonly string[] | null): string {
  return kinds === null || kinds.length === 0 ? th("kindsAll") : th("kindsSome", { count: kinds.length });
}

function onOff(enabled: boolean): string {
  return `<span class="chip ${enabled ? "good" : ""}">${enabled ? th("on") : th("off")}</span>`;
}

/** Kinds typed as a comma list: trimmed, de-duplicated, empty means every kind. Exported for the test. */
export function parseKinds(value: string | undefined): string[] | null {
  const kinds = [...new Set((value ?? "").split(",").map((k) => k.trim()).filter((k) => k !== ""))];
  return kinds.length === 0 ? null : kinds;
}

function failure(outcome: { kind: "network" } | { kind: "refused"; detail: string }): void {
  say(outcome.kind === "network" ? "warn" : "error", outcome.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: outcome.detail }));
}

// ---- the list ---------------------------------------------------------------

export function renderEndpointsPage(): string {
  const cap = valueOf(notifyAdmin.cap);
  const capLine =
    cap === null
      ? ""
      : `${notice("note", th("capLine", { used: cap.used, max: cap.maxEndpoints }))}${cap.used >= cap.maxEndpoints ? notice("warn", th("capFull")) : ""}`;
  const add = `<div class="actions"><a class="button" href="${href("/admin/notifications/endpoints/new")}">${th("addEndpoint")}</a>${button({
    label: th("refresh"),
    id: "endpoints-refresh",
    variant: "secondary",
    disabled: !state.online,
  })}</div>`;
  return section({
    heading: th("endpointsHeading", { count: valueOf(notifyAdmin.endpoints)?.data.length ?? 0 }),
    body: `${capLine}${add}${renderRemote(notifyAdmin.endpoints, words(), (d) =>
      d.data.length === 0
        ? emptyState(th("endpointsNone"))
        : list(
            d.data.map(
              (e) =>
                `<li><a class="menu-link grow" href="${href("/admin/notifications/endpoints/:id", { id: e.id })}"><span class="name"><bdi dir="ltr">${escapeHtml(
                  e.url,
                )}</bdi></span><span class="meta">${onOff(e.enabled)}${escapeHtml(channelLabel(e.channel))} · ${th("fromSeverity", {
                  severity: severityLabel(e.min_severity),
                })} · ${kindsLabel(e.kinds)}</span>${
                  e.description !== null && e.description !== "" ? `<span class="meta">${escapeHtml(e.description)}</span>` : ""
                }</a></li>`,
            ),
          ),
    )}`,
  });
}

// ---- adding one ----------------------------------------------------------------

export function renderNewEndpointPage(): string {
  const channels = ENDPOINT_CHANNELS.map((c) => `<option value="${c}">${escapeHtml(channelLabel(c))}</option>`).join("");
  const severities = SEVERITIES.map((s) => `<option value="${s}"${s === "warning" ? " selected" : ""}>${escapeHtml(severityLabel(s))}</option>`).join("");
  return section({
    body: `<form id="endpoint-new-form">
      <label>${th("fieldChannel")}<select name="channel">${channels}</select></label>
      <label>${th("fieldUrl")}<input type="text" name="url" maxlength="2000" dir="ltr" autocomplete="off" spellcheck="false" placeholder="https://hooks.example.com/crm" /></label>
      <p class="note">${th("urlHint")}</p>
      <label>${th("fieldSecretEnv")}<input type="text" name="secretEnv" maxlength="64" dir="ltr" autocomplete="off" spellcheck="false" placeholder="CRM_WEBHOOK_SECRET" /></label>
      <p class="note">${th("secretEnvHint")}</p>
      <label>${th("fieldMinSeverity")}<select name="minSeverity">${severities}</select></label>
      <label>${th("fieldKinds")}<input type="text" name="kinds" dir="ltr" autocomplete="off" spellcheck="false" placeholder="erp_write_failed, disposal_obligation_overdue" /></label>
      <p class="note">${th("kindsHint")}</p>
      <label>${th("fieldDescription")}<input type="text" name="description" maxlength="500" /></label>
      <label class="check"><input type="checkbox" name="enabled" checked /> ${th("fieldEnabled")}</label>
      <label>${th("yourReason")}<input type="text" name="reason" maxlength="1000" placeholder="${escapeHtml(t("createReasonPlaceholder"))}" /></label>
      <div class="actions">${button({ label: th("create"), type: "submit", disabled: !state.online })}</div>
    </form>`,
  });
}

/** The body `POST /v1/admin/notification-endpoints` takes, or the sentence saying what is missing. */
export function newEndpointBody(values: Record<string, string>): { ok: true; body: Record<string, unknown> } | { ok: false; message: string } {
  if ((values["url"] ?? "") === "") return { ok: false, message: t("fillUrl") };
  if ((values["secretEnv"] ?? "") === "") return { ok: false, message: t("fillSecret") };
  if (!isReason(values["reason"])) return { ok: false, message: t("sayWhy") };
  const description = values["description"] ?? "";
  return {
    ok: true,
    body: {
      channel: values["channel"] ?? "webhook",
      url: values["url"],
      secretEnv: values["secretEnv"],
      minSeverity: values["minSeverity"] ?? "warning",
      kinds: parseKinds(values["kinds"]),
      ...(description !== "" ? { description } : {}),
      enabled: values["enabled"] === "1",
      reason: values["reason"],
    },
  };
}

async function createEndpoint(values: Record<string, string>): Promise<void> {
  const built = newEndpointBody(values);
  if (!built.ok) {
    say("error", built.message);
    render();
    return;
  }
  const outcome = await send("POST", "/v1/admin/notification-endpoints", built.body);
  if (outcome.kind !== "ok") {
    failure(outcome);
    render();
    return;
  }
  clearFormDraft();
  say("good", t("created"));
  const created = z.object({ id: z.string() }).safeParse(outcome.body);
  await loadEndpoints();
  if (created.success) navigate("/admin/notifications/endpoints/:id", { id: created.data.id });
  else navigate("/admin/notifications");
}

// ---- one destination -------------------------------------------------------------

function verdictLabel(verdict: string | null): string {
  switch (verdict) {
    case "delivered":
      return t("verdict_delivered");
    case "reachable":
      return t("verdict_reachable");
    case "refused":
      return t("verdict_refused");
    case "unknown":
      return t("verdict_unknown");
    default:
      return verdict ?? "—";
  }
}

function probeStateLabel(value: string): string {
  return value === "requested" ? t("probeState_requested") : value === "in_flight" ? t("probeState_in_flight") : value === "complete" ? t("probeState_complete") : value;
}

function probeRow(p: Probe): string {
  const tone = p.verdict === "delivered" || p.verdict === "reachable" ? "good" : p.verdict === "refused" ? "error" : "";
  const status = p.status !== null ? ` · ${th("testStatus", { status: p.status })}` : "";
  return listItem({
    name: `<span class="chip ${tone}">${escapeHtml(p.verdict === null ? probeStateLabel(p.state) : verdictLabel(p.verdict))}</span>${th("testWhen", {
      when: formatDateTime(p.requested_at),
    })}`,
    // The state is in the chip until there is a verdict; after that it is the meta line's first word.
    meta: [
      ...(p.verdict !== null || status !== "" ? [`${p.verdict !== null ? escapeHtml(probeStateLabel(p.state)) : ""}${status}`.replace(/^ · /, "")] : []),
      ...(p.detail !== null && p.detail !== "" ? [escapeHtml(p.detail)] : []),
    ],
  });
}

function kindsText(kinds: readonly string[] | null): string {
  return kinds === null || kinds.length === 0 ? t("kindsAll") : kinds.join(", ");
}

function changeRow(c: EndpointChange): string {
  const moved: string[] = [];
  if (c.min_severity_from !== c.min_severity_to) {
    moved.push(th("changeSeverity", { from: severityLabel(c.min_severity_from), to: severityLabel(c.min_severity_to) }));
  }
  if (kindsText(c.kinds_from) !== kindsText(c.kinds_to)) moved.push(th("changeKinds", { from: kindsText(c.kinds_from), to: kindsText(c.kinds_to) }));
  if (c.enabled_from !== c.enabled_to) {
    moved.push(th("changeEnabled", { from: c.enabled_from ? t("on") : t("off"), to: c.enabled_to ? t("on") : t("off") }));
  }
  if ((c.description_from ?? "") !== (c.description_to ?? "")) moved.push(th("changeDescription"));
  return listItem({
    name: moved.length === 0 ? "—" : moved.join(" · "),
    meta: th("historyBy", { name: c.changed_by_name, when: formatDateTime(c.changed_at), reason: c.reason }),
  });
}

export function endpointById(id: string): Endpoint | undefined {
  return valueOf(notifyAdmin.endpoints)?.data.find((e) => e.id === id);
}

export function renderEndpointPage(id: string): string {
  const list_ = notifyAdmin.endpoints;
  if (list_.status === "failed" && valueOf(list_) === null) return renderRemote(list_, words(), () => "");
  const endpoint = endpointById(id);
  if (endpoint === undefined) {
    return list_.status === "ok" ? section({ body: notice("note", th("endpointMissing")) }) : renderRemote(list_, words(), () => "");
  }
  const created =
    endpoint.created_by_name !== null && endpoint.created_by_name !== undefined
      ? th("createdBy", { name: endpoint.created_by_name, date: formatDate(endpoint.created_at), reason: endpoint.created_reason ?? "" })
      : th("createdUnknown", { date: formatDate(endpoint.created_at) });
  const facts = `<dl class="facts">
    <dt>${th("factState")}</dt><dd>${onOff(endpoint.enabled)}</dd>
    <dt>${th("factChannel")}</dt><dd>${escapeHtml(channelLabel(endpoint.channel))}</dd>
    <dt>${th("factUrl")}</dt><dd><bdi dir="ltr">${escapeHtml(endpoint.url)}</bdi></dd>
    <dt>${th("factSecret")}</dt><dd><code>${escapeHtml(endpoint.secret_env)}</code></dd>
    <dt>${th("factSeverity")}</dt><dd>${th("fromSeverity", { severity: severityLabel(endpoint.min_severity) })}</dd>
    <dt>${th("factKinds")}</dt><dd>${escapeHtml(kindsText(endpoint.kinds))}</dd>
    ${endpoint.description !== null && endpoint.description !== "" ? `<dt>${th("factDescription")}</dt><dd>${escapeHtml(endpoint.description)}</dd>` : ""}
    <dt>${th("factCreated")}</dt><dd>${created}</dd>
  </dl>`;

  const latest = notifyAdmin.latestTest.get(id);
  const latestLine =
    latest === undefined || latest.status === "idle" || (latest.status === "loading" && latest.previous === null)
      ? ""
      : latest.status === "failed" && latest.failure === "missing"
        ? notice("note", th("testNever"))
        : renderRemote(latest, words(), (p) =>
            notice(
              p.verdict === "refused" ? "warn" : "note",
              `${th("testLatest", { verdict: p.verdict === null ? probeStateLabel(p.state) : verdictLabel(p.verdict) })}${
                p.detail !== null && p.detail !== "" ? ` — ${escapeHtml(p.detail)}` : ""
              }`,
            ),
          );
  const tests = notifyAdmin.tests.get(id);
  const testList =
    tests === undefined
      ? ""
      : renderRemote(tests, words(), (d) =>
          d.data.length === 0
            ? ""
            : `<h3 class="meta">${th("testHistoryHeading", { count: d.data.length })}</h3>${list(d.data.map(probeRow))}`,
        );

  const severities = SEVERITIES.map(
    (s) => `<option value="${s}"${s === endpoint.min_severity ? " selected" : ""}>${escapeHtml(severityLabel(s))}</option>`,
  ).join("");
  const edit = `<form id="endpoint-edit-form">
      <label>${th("fieldMinSeverity")}<select name="minSeverity">${severities}</select></label>
      <label>${th("fieldKinds")}<input type="text" name="kinds" dir="ltr" autocomplete="off" spellcheck="false" value="${escapeHtml(
        (endpoint.kinds ?? []).join(", "),
      )}" /></label>
      <p class="note">${th("kindsHint")}</p>
      <label>${th("fieldDescription")}<input type="text" name="description" maxlength="500" value="${escapeHtml(endpoint.description ?? "")}" /></label>
      <label>${th("yourReason")}<input type="text" name="reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" /></label>
      <div class="actions">${button({ label: th("save"), type: "submit", disabled: !state.online })}</div>
    </form>`;
  const toggle = `<form id="endpoint-switch-form">
      <p class="note">${th("switchNote")}</p>
      <label>${th("yourReason")}<input type="text" name="reason" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" /></label>
      <div class="actions">${button({
        label: endpoint.enabled ? th("switchOff") : th("switchOn"),
        type: "submit",
        variant: endpoint.enabled ? "secondary" : "primary",
        disabled: !state.online,
      })}</div>
    </form>`;
  const history = notifyAdmin.history.get(id);
  const historyBody =
    history === undefined
      ? ""
      : renderRemote(history, words(), (d) => (d.data.length === 0 ? emptyState(th("historyNone")) : list(d.data.map(changeRow))));

  return `${section({ body: facts })}${section({
    heading: th("testHeading"),
    body: `${latestLine}<div class="actions">${button({ label: th("testNow"), id: "endpoint-test", disabled: !state.online || !endpoint.enabled })}${button({
      label: th("refresh"),
      id: "endpoint-refresh",
      variant: "secondary",
      disabled: !state.online,
    })}</div>${testList}`,
  })}${section({ heading: th("editHeading"), body: edit })}${section({ heading: th("switchHeading"), body: toggle })}${section({
    heading: th("historyHeading", { count: valueOf(history ?? { status: "idle" })?.data.length ?? 0 }),
    body: historyBody,
  })}`;
}

/** What `PATCH` takes from the edit form, or null when nothing moved. Exported for the test. */
export function patchFromEdit(endpoint: Endpoint, values: Record<string, string>): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  const severity = values["minSeverity"];
  if (severity !== undefined && severity !== endpoint.min_severity) patch["minSeverity"] = severity;
  const kinds = parseKinds(values["kinds"]);
  if (kindsText(kinds) !== kindsText(endpoint.kinds)) patch["kinds"] = kinds;
  const description = values["description"] ?? "";
  if (description !== (endpoint.description ?? "")) patch["description"] = description === "" ? null : description;
  return Object.keys(patch).length === 0 ? null : patch;
}

async function amend(id: string, patch: Record<string, unknown>, done: string): Promise<void> {
  const outcome = await send("PATCH", `/v1/admin/notification-endpoints/${encodeURIComponent(id)}`, patch);
  if (outcome.kind !== "ok") {
    failure(outcome);
    render();
    return;
  }
  clearFormDraft();
  say("good", done);
  await loadEndpointDetail(id);
}

async function requestTest(id: string): Promise<void> {
  const outcome = await send("POST", `/v1/admin/notification-endpoints/${encodeURIComponent(id)}/test`, {});
  if (outcome.kind !== "ok") {
    failure(outcome);
    render();
    return;
  }
  say("good", t("testQueued"));
  await loadEndpointDetail(id);
}

export function wireEndpoints(root: HTMLElement, id: string | null): void {
  root.querySelector<HTMLButtonElement>("#endpoints-refresh")?.addEventListener("click", () => void loadEndpoints());
  onSubmit(root, "endpoint-new-form", (form) => void createEndpoint(formValues(form)));
  if (id === null) return;
  root.querySelector<HTMLButtonElement>("#endpoint-refresh")?.addEventListener("click", () => void loadEndpointDetail(id));
  root.querySelector<HTMLButtonElement>("#endpoint-test")?.addEventListener("click", () => void requestTest(id));
  onSubmit(root, "endpoint-edit-form", (form) => {
    const endpoint = endpointById(id);
    if (endpoint === undefined) return;
    const values = formValues(form);
    const patch = patchFromEdit(endpoint, values);
    if (patch === null) {
      say("error", t("nothingToChange"));
      render();
      return;
    }
    if (!isReason(values["reason"])) {
      say("error", t("sayWhy"));
      render();
      return;
    }
    void amend(id, { ...patch, reason: values["reason"] }, t("saved"));
  });
  onSubmit(root, "endpoint-switch-form", (form) => {
    const endpoint = endpointById(id);
    if (endpoint === undefined) return;
    const values = formValues(form);
    if (!isReason(values["reason"])) {
      say("error", t("sayWhy"));
      render();
      return;
    }
    void amend(id, { enabled: !endpoint.enabled, reason: values["reason"] }, endpoint.enabled ? t("switchedOff") : t("switchedOn"));
  });
}
