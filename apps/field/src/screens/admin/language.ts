import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { LOCALES } from "../../i18n/index.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * Administration → Notice language (0270, docs/ADR-0027): the language the server writes its
 * notices in for everyone in the company who has not chosen their own on the More screen.
 *
 * It changes notices raised from now on; a notice already in an inbox keeps the language it was
 * written in. A person's own choice always wins, which is why the screen says so beside the
 * setting rather than leaving an administrator to wonder why someone still reads English.
 */
export type NoticeLocale = "en" | "ar";
export interface CompanyLanguage {
  readonly defaultLocale: NoticeLocale;
  readonly configured: boolean;
}

export const languageView: { loaded: boolean; failed: string | null; value: CompanyLanguage | null } = { loaded: false, failed: null, value: null };

export function resetLanguageViewForTest(): void {
  languageView.loaded = false;
  languageView.failed = null;
  languageView.value = null;
}

async function call(method: string, path: string, body?: unknown): Promise<{ ok: true; body: unknown } | { ok: false; message: string }> {
  const transport = runtime.transport;
  if (transport === null) return { ok: false, message: t("languageNoNetwork") };
  const result = body === undefined ? await transport.request(method, path) : await transport.request(method, path, body);
  if (result.kind === "ok") return { ok: true, body: result.body };
  if (result.kind === "network") return { ok: false, message: t("languageNoNetwork") };
  return { ok: false, message: t("languageServerSaid", { detail: result.detail ?? String(result.status) }) };
}

function parse(body: unknown): CompanyLanguage | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as { defaultLocale?: unknown; configured?: unknown };
  if ((b.defaultLocale !== "en" && b.defaultLocale !== "ar") || typeof b.configured !== "boolean") return null;
  return { defaultLocale: b.defaultLocale, configured: b.configured };
}

export async function loadCompanyLanguage(): Promise<void> {
  const r = await call("GET", "/v1/admin/company-language");
  const value = r.ok ? parse(r.body) : null;
  languageView.value = value;
  languageView.failed = r.ok ? (value === null ? t("languageMismatch") : null) : r.message;
  languageView.loaded = true;
  render();
}

export function renderLanguagePage(): string {
  if (languageView.failed !== null) return state.online ? errorState(escapeHtml(languageView.failed)) : offlineState();
  const v = languageView.value;
  if (!languageView.loaded || v === null) return loadingState();
  // Each language is named in itself, as on the More screen, so a reader of either finds theirs.
  const options = (["en", "ar"] as const)
    .map((code) => `<option value="${code}" lang="${code}"${v.defaultLocale === code ? " selected" : ""}>${escapeHtml(LOCALES[code].label)}</option>`)
    .join("");
  return section({
    heading: th("languageHeading"),
    body: `${notice("note", th("languageIntro"))}
      <p>${th(v.configured ? "languageCurrent" : "languageCurrentUnset", { language: LOCALES[v.defaultLocale].label })}</p>
      <form id="company-language-form">
        ${field(th("languageDefault"), `<select name="company-language">${options}</select>`)}
        ${field(th("languageReason"), `<input type="text" name="company-language-reason" maxlength="1000" />`)}
        ${actions(button({ label: th("languageSave"), id: "company-language-save", disabled: !state.online }))}
      </form>`,
  });
}

export function wireLanguagePage(root: HTMLElement): void {
  root.querySelector<HTMLButtonElement>("#company-language-save")?.addEventListener("click", () => {
    const select = root.querySelector<HTMLSelectElement>('[name="company-language"]');
    const reasonEl = root.querySelector<HTMLInputElement>('[name="company-language-reason"]');
    const defaultLocale = select?.value;
    const reason = reasonEl?.value.trim() ?? "";
    if (defaultLocale !== "en" && defaultLocale !== "ar") return;
    if (reason.length < 10) {
      say("error", t("languageSayWhy"));
      render();
      return;
    }
    void (async () => {
      const r = await call("PUT", "/v1/admin/company-language", { defaultLocale, reason });
      if (!r.ok) {
        say("error", r.message);
        render();
        return;
      }
      say("good", t("languageSaved"));
      await loadCompanyLanguage();
    })();
  });
}
