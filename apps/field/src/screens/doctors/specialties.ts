import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { Specialty, SpecialtyList } from "./model.js";

/**
 * The company's list of doctor specialties (0226, docs/ADR-0022), under More.
 *
 * Everybody reads it — it is what the doctor list filters by. An administrator adds an entry in
 * English and Arabic, retires one or brings it back, or loads the standard list in one step; every
 * change states why, and the server records it with who made it (0061). An entry is retired, never
 * deleted, so a doctor filed under it keeps reading.
 */

const view: { loaded: boolean; failure: string | null; data: readonly Specialty[]; busy: boolean } = {
  loaded: false,
  failure: null,
  data: [],
  busy: false,
};

const isAdministrator = (): boolean => state.roles.includes("administrator");

/** For tests: forget the screen. */
export function resetSpecialtiesForTest(): void {
  view.loaded = false;
  view.failure = null;
  view.data = [];
  view.busy = false;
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
  if (!admin) return listing;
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
  return `${section({ body: `${notice("note", th("specialtyAdminReasonNote"))}${reason}` })}${add}${listing}`;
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
