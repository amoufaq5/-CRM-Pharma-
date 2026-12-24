import { runtime } from "../../app/runtime.js";
import { ago } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { escapeHtml } from "../../ui/html.js";
import { t, th } from "./i18n.js";
import { doctorName, DoctorLookup, DoctorPage, doctorsPath, lookupChunks, type Doctor, type Freshness } from "./model.js";

/**
 * Names for the ERP contact ids other screens hold (docs/ADR-0017): a visit's doctor, a plan's
 * targets, a marketing request's doctor, a practice pin's doctor.
 *
 * One cache for the session, filled by `GET /v1/doctors?ids=` in batches and by every list or
 * detail the doctors area reads, so naming the same doctor on five screens is one request. It is
 * held in memory only, never in the device's storage: a doctor's name is personal data the device
 * has no need to keep, and a screen that cannot name a doctor offline shows the id it always
 * showed.
 *
 * `missing` remembers the ids the server answered "not among the doctors you can see" for, so a
 * screen can say so — with the mirror's age — rather than show a bare id as if nothing were known.
 */

const cache = new Map<string, Doctor>();
const missing = new Set<string>();
const inFlight = new Set<string>();
let freshness: Freshness | null = null;

/** Keeps what a list or a detail returned, so other screens can name those doctors too. */
export function rememberDoctors(doctors: readonly Doctor[], f?: Freshness): void {
  for (const d of doctors) {
    cache.set(d.contactId, d);
    missing.delete(d.contactId);
  }
  if (f !== undefined) freshness = f;
}

export function knownDoctor(contactId: string | null | undefined): Doctor | null {
  if (contactId === null || contactId === undefined) return null;
  return cache.get(contactId) ?? null;
}

/** True when the server answered that this id is not among the doctors the caller can see. */
export function doctorMissing(contactId: string): boolean {
  return missing.has(contactId);
}

export function contactFreshness(): Freshness | null {
  return freshness;
}

/**
 * Fetches the names of the ids not already known, then renders once if anything arrived.
 *
 * Fails quietly by design: a screen asking for names is showing something else, and a failed
 * lookup leaves it showing the ids, which is what it showed before this cache existed.
 */
export async function ensureDoctorNames(ids: Iterable<string | null | undefined>): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const wanted = [...new Set([...ids].filter((id): id is string => typeof id === "string" && id !== ""))].filter(
    (id) => !cache.has(id) && !missing.has(id) && !inFlight.has(id),
  );
  let changed = false;
  for (const chunk of lookupChunks(wanted)) {
    for (const id of chunk) inFlight.add(id);
    try {
      const result = await transport.request("GET", `/v1/doctors?ids=${chunk.map(encodeURIComponent).join(",")}`);
      if (result.kind !== "ok") continue;
      const parsed = DoctorLookup.safeParse(result.body);
      if (!parsed.success) continue;
      rememberDoctors(parsed.data.data, parsed.data.freshness);
      for (const id of parsed.data.missing) missing.add(id);
      changed = true;
    } finally {
      for (const id of chunk) inFlight.delete(id);
    }
  }
  if (changed) render();
}

/**
 * A doctor's label for a screen, as trusted HTML.
 *
 * The name when the mirror holds it; "name withheld" beside the id when the ERP withheld it; the
 * name the rep typed (`typed`) when the mirror does not answer; and the id otherwise — with a
 * "not among the ERP's contacts" note when the server said so and the mirror has synced, because
 * then it is a fact about the id and not about the network.
 */
export function doctorLabelHtml(contactId: string | null | undefined, typed?: string | null, now: number = Date.now()): string {
  if (contactId === null || contactId === undefined || contactId === "") return typed !== null && typed !== undefined ? `<bdi>${escapeHtml(typed)}</bdi>` : "";
  const d = cache.get(contactId);
  if (d !== undefined) {
    const name = doctorName(d);
    return name !== null
      ? `<bdi>${escapeHtml(name)}</bdi>`
      : `${th("nameWithheld")} · <bdi dir="ltr">${escapeHtml(contactId)}</bdi>`;
  }
  const shown = typed !== null && typed !== undefined && typed.trim() !== "" ? `<bdi>${escapeHtml(typed)}</bdi>` : `<bdi dir="ltr">${escapeHtml(contactId)}</bdi>`;
  if (missing.has(contactId) && freshness !== null && freshness.level !== "never_synced") {
    const at = freshness.lastSuccessAt === null ? null : Date.parse(freshness.lastSuccessAt);
    return `${shown} · <span class="meta">${th("unknownDoctor")}</span><span class="visually-hidden"> ${escapeHtml(
      t("unknownDoctorHelp", { id: contactId, when: ago(at !== null && Number.isFinite(at) ? at : null, now) }),
    )}</span>`;
  }
  return shown;
}

/** The plain-text label, for an attribute or a toast. */
export function doctorLabel(contactId: string | null | undefined, typed?: string | null): string {
  if (contactId === null || contactId === undefined || contactId === "") return typed ?? "";
  const d = cache.get(contactId);
  if (d !== undefined) return doctorName(d) ?? `${t("nameWithheld")} (${contactId})`;
  return typed !== null && typed !== undefined && typed.trim() !== "" ? typed : contactId;
}

/** Doctors already known at one account, by name — what a form's picker offers. */
export function knownDoctorsAt(accountId: string): readonly Doctor[] {
  return [...cache.values()]
    .filter((d) => d.accountId === accountId)
    .sort((a, b) => (doctorName(a) ?? a.contactId).localeCompare(doctorName(b) ?? b.contactId));
}

const accountsLoaded = new Set<string>();

/**
 * Loads the doctors at one account (first page of `GET /v1/doctors?account=`), once per session,
 * so a form can offer them. Fails quietly for the reason `ensureDoctorNames` does.
 */
export async function ensureDoctorsAt(accountId: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || accountId === "" || accountsLoaded.has(accountId)) return;
  accountsLoaded.add(accountId);
  const result = await transport.request("GET", doctorsPath({ q: "", territory: "", account: accountId }, 0, 200));
  if (result.kind !== "ok") {
    accountsLoaded.delete(accountId);
    return;
  }
  const parsed = DoctorPage.safeParse(result.body);
  if (!parsed.success) return;
  rememberDoctors(parsed.data.data, parsed.data.freshness);
  render();
}

/** What a name search answered: the doctors found, or why there are none to show. */
export type DoctorSearch =
  | { readonly kind: "found"; readonly doctors: readonly Doctor[]; readonly more: boolean }
  | { readonly kind: "offline" }
  | { readonly kind: "failed"; readonly detail: string };

/**
 * The doctor list's own search (`GET /v1/doctors?q=`), for a form that needs one doctor
 * (docs/ADR-0022). What it finds joins the session's names, so the form can label the choice
 * after a re-render. Nothing is written to the device.
 */
export async function searchDoctors(q: string, limit = 25): Promise<DoctorSearch> {
  const transport = runtime.transport;
  if (transport === null) return { kind: "offline" };
  const result = await transport.request("GET", doctorsPath({ q: q.trim(), territory: "", account: "" }, 0, limit));
  if (result.kind === "network") return { kind: "offline" };
  if (result.kind !== "ok") return { kind: "failed", detail: result.detail ?? String(result.status) };
  const parsed = DoctorPage.safeParse(result.body);
  if (!parsed.success) return { kind: "failed", detail: "unreadable answer" };
  rememberDoctors(parsed.data.data, parsed.data.freshness);
  return { kind: "found", doctors: parsed.data.data, more: parsed.data.nextOffset !== null };
}

/** For tests: forget everything. */
export function resetDoctorDirectoryForTest(): void {
  cache.clear();
  missing.clear();
  inFlight.clear();
  accountsLoaded.clear();
  freshness = null;
}
