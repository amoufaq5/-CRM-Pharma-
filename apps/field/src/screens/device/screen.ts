import { z } from "zod";

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain, refreshReference } from "../../app/sync.js";
import { ago, formatDate, formatDateTime } from "../../i18n/format.js";
import { isNative } from "../../native/bridge.js";
import { nativeCameraBytes, takePhoto, webCameraBytes } from "../../native/camera.js";
import { registrationPath, type PushStatus } from "../../native/push.js";
import { render } from "../../shell/render.js";
import { actions, button, field, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { hoursText } from "./freshness.js";
import { t, th } from "./i18n.js";
import { ensurePush, resetPush, signOut } from "./native-shell.js";
import { currentPolicy, loadPolicy } from "./policy-sync.js";
import { device, type DeviceRow } from "./state.js";

const DeviceList = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      installationId: z.string(),
      platform: z.enum(["android", "ios"]),
      locale: z.enum(["en", "ar"]),
      appVersion: z.string().nullable(),
      tokenSuffix: z.string(),
      registeredAt: z.string(),
      lastSeenAt: z.string(),
      lastPushAt: z.string().nullable(),
    }),
  ),
});

// ---- render -------------------------------------------------------------------------------

function renderSync(now: number): string {
  const policy = currentPolicy();
  const cachedAt = state.cachedAt;
  const last = cachedAt === null ? th("never") : th("syncAgo", { when: formatDateTime(cachedAt), ago: ago(cachedAt, now) });
  const provenance =
    policy.configured && policy.updatedAt !== null ? th("policySetAt", { date: formatDate(policy.updatedAt) }) : th("policyDefault");
  return section({
    heading: th("syncHeading"),
    body: `${list([listItem({ name: th("lastSynced"), meta: last })])}
      ${notice("note", `${th("policyRule", { warn: hoursText(policy.referenceWarnHours), block: hoursText(policy.referenceBlockHours) })} ${provenance}`)}
      ${state.online ? "" : notice("warn", th("syncOffline"))}
      ${actions(button({ id: "device-sync", label: device.refreshing ? th("syncing") : th("syncNow"), disabled: device.refreshing || !state.online }))}`,
  });
}

export function pushSentence(status: PushStatus): { tone: "note" | "warn" | "good" | "error"; html: string } {
  switch (status.kind) {
    case "web":
      return { tone: "note", html: th("pushWeb") };
    case "registered":
      return { tone: "good", html: th("pushRegistered") };
    case "registering":
      return { tone: "note", html: th("pushRegistering") };
    case "denied":
      return { tone: "warn", html: th("pushDenied") };
    case "offline":
      return { tone: "note", html: th("pushOffline") };
    case "unavailable":
      return { tone: "warn", html: th("pushUnavailable", { detail: status.detail }) };
    case "failed":
      return { tone: "error", html: th("pushFailed", { detail: status.detail }) };
  }
}

function renderPush(): string {
  const s = pushSentence(device.push);
  const retry =
    device.push.kind === "failed" || device.push.kind === "unavailable"
      ? actions(button({ id: "device-push-retry", label: th("pushRetry"), variant: "secondary" }))
      : "";
  return section({ heading: th("pushHeading"), body: `${notice(s.tone, s.html)}${retry}` });
}

function deviceItem(d: DeviceRow): string {
  const mine = d.installationId === device.installation;
  return listItem({
    name: `${th("deviceRow", { platform: d.platform === "ios" ? t("platformIos") : t("platformAndroid"), suffix: d.tokenSuffix })}${
      mine ? ` <span class="pill">${th("thisDevice")}</span>` : ""
    }`,
    meta: th("deviceMeta", { registered: formatDate(d.registeredAt), seen: formatDateTime(d.lastSeenAt) }),
    actions: button({ label: th("removeDevice"), variant: "secondary", data: { removeDevice: d.installationId }, disabled: !state.online }),
  });
}

function renderDevices(): string {
  const body =
    device.devicesOffline
      ? notice("note", th("devicesOffline"))
      : device.devicesError !== null
        ? notice("error", th("devicesError", { detail: device.devicesError }))
        : device.devices === null
          ? `<p class="booting" role="status">…</p>`
          : device.devices.length === 0
            ? notice("note", th("devicesNone"))
            : list(device.devices.map(deviceItem));
  return section({ heading: th("devicesHeading"), body });
}

function renderCamera(): string {
  return section({
    heading: th("cameraHeading"),
    body: `${notice("note", th("cameraNote"))}${actions(button({ id: "device-camera", label: th("cameraCheck"), variant: "secondary" }))}`,
  });
}

function renderSignOut(): string {
  const pending = state.outbox.filter((e) => e.state !== "rejected").length;
  return section({
    heading: th("signOutHeading"),
    body: `${notice("note", th("signOutNote"))}${pending > 0 ? notice("warn", th("signOutPending", { count: pending })) : ""}${actions(
      button({ id: "device-sign-out", label: th("signOut"), variant: "secondary" }),
    )}`,
  });
}

function renderPolicyForm(): string {
  if (!state.roles.includes("compliance")) return "";
  const policy = currentPolicy();
  return section({
    heading: th("policyHeading"),
    body: `${notice("note", th("policyFormNote"))}
      <form id="offline-policy-form">
        ${field(th("warnHours"), `<input name="referenceWarnHours" type="number" inputmode="numeric" min="1" max="720" step="1" value="${policy.referenceWarnHours}" dir="ltr" required />`)}
        ${field(th("blockHours"), `<input name="referenceBlockHours" type="number" inputmode="numeric" min="1" max="720" step="1" value="${policy.referenceBlockHours}" dir="ltr" required />`)}
        ${field(th("reason"), `<input name="reason" type="text" autocomplete="off" placeholder="${escapeHtml(t("reasonPlaceholder"))}" required />`)}
        ${actions(button({ type: "submit", label: th("savePolicy"), disabled: device.savingPolicy || !state.online }))}
      </form>`,
  });
}

export function renderDeviceScreen(now: number): string {
  return `${renderSync(now)}${renderPush()}${renderDevices()}${renderCamera()}${renderPolicyForm()}${renderSignOut()}`;
}

// ---- load and actions ---------------------------------------------------------------------

export async function loadDevices(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  if (!state.online) {
    device.devicesOffline = true;
    render();
    return;
  }
  device.devicesOffline = false;
  const result = await transport.get("/v1/me/devices");
  if (result.kind === "ok") {
    const parsed = DeviceList.safeParse(result.body);
    device.devices = parsed.success ? parsed.data.data : [];
    device.devicesError = parsed.success ? null : "unexpected response";
  } else if (result.kind === "network") {
    device.devicesOffline = true;
  } else {
    device.devicesError = result.detail ?? `HTTP ${result.status}`;
  }
  render();
}

async function syncNow(): Promise<void> {
  device.refreshing = true;
  render();
  const before = state.cachedAt;
  try {
    await refreshReference();
    await loadPolicy();
    await drain({ manual: true, revive: true });
  } finally {
    device.refreshing = false;
  }
  if (state.cachedAt !== null && state.cachedAt !== before) say("good", t("syncDone"));
  else say("warn", t("syncFailed"));
  render();
}

async function removeDevice(installation: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const result = await transport.request("DELETE", registrationPath(installation));
  if (result.kind === "ok") {
    say("good", t("removed"));
    if (installation === device.installation) device.push = { kind: "failed", detail: t("removed") };
  } else {
    say("error", t("removeFailed", { detail: result.detail ?? (result.kind === "status" ? `HTTP ${result.status}` : "network") }));
  }
  await loadDevices();
}

async function checkCamera(): Promise<void> {
  try {
    const photo = await takePhoto({ native: isNative(), nativeCapture: nativeCameraBytes, webCapture: () => webCameraBytes() });
    if (photo === null) say("warn", t("cameraCancelled"));
    else say("good", t("cameraOk", { size: Math.max(1, Math.round(photo.bytes.length / 1024)) }));
  } catch (err) {
    say("error", t("cameraFailed", { detail: (err as Error).message }));
  }
  render();
}

export const PolicyForm = z.object({
  referenceWarnHours: z.coerce.number().int().min(1).max(720),
  referenceBlockHours: z.coerce.number().int().min(1).max(720),
  reason: z.string().trim().min(10).max(1000),
});

async function savePolicy(form: HTMLFormElement): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const data = new FormData(form);
  const raw = {
    referenceWarnHours: String(data.get("referenceWarnHours") ?? ""),
    referenceBlockHours: String(data.get("referenceBlockHours") ?? ""),
    reason: String(data.get("reason") ?? ""),
  };
  const parsed = PolicyForm.safeParse(raw);
  if (!parsed.success) {
    say("error", parsed.error.issues.some((i) => i.path[0] === "reason") ? t("policyNeedsReason") : t("policyInvalid"));
    render();
    return;
  }
  if (parsed.data.referenceWarnHours >= parsed.data.referenceBlockHours) {
    say("error", t("policyInvalid"));
    render();
    return;
  }
  if (!state.online) {
    say("error", t("policyNoNetwork"));
    render();
    return;
  }
  device.savingPolicy = true;
  render();
  const current = currentPolicy();
  const body: Record<string, unknown> = { reason: parsed.data.reason };
  if (parsed.data.referenceWarnHours !== current.referenceWarnHours) body["referenceWarnHours"] = parsed.data.referenceWarnHours;
  if (parsed.data.referenceBlockHours !== current.referenceBlockHours) body["referenceBlockHours"] = parsed.data.referenceBlockHours;
  try {
    if (body["referenceWarnHours"] === undefined && body["referenceBlockHours"] === undefined) {
      say("warn", t("policyNoChange"));
      return;
    }
    const result = await transport.request("PUT", "/v1/admin/offline-policy", body);
    if (result.kind === "ok" && result.status === 202) {
      say("good", t("policyProposed"));
      form.reset();
    } else if (result.kind === "ok") {
      say("good", t("policySaved"));
      form.reset();
      await loadPolicy();
    } else if (result.kind === "network") {
      say("error", t("policyNoNetwork"));
    } else if (result.status === 409) {
      say("warn", t("policyNoChange"));
    } else {
      say("error", t("policyRefused", { detail: result.detail ?? `HTTP ${result.status}` }));
    }
  } finally {
    device.savingPolicy = false;
    render();
  }
}

export function wireDeviceScreen(root: HTMLElement): void {
  root.querySelector("#device-sync")?.addEventListener("click", () => void syncNow());
  root.querySelector("#device-push-retry")?.addEventListener("click", () => {
    resetPush();
    void ensurePush().then(() => render());
  });
  root.querySelector("#device-camera")?.addEventListener("click", () => void checkCamera());
  root.querySelector("#device-sign-out")?.addEventListener("click", () => void signOut());
  for (const el of root.querySelectorAll<HTMLButtonElement>("[data-remove-device]")) {
    el.addEventListener("click", () => void removeDevice(el.dataset["removeDevice"] ?? ""));
  }
  root.querySelector<HTMLFormElement>("#offline-policy-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void savePolicy(event.target as HTMLFormElement);
  });
}
