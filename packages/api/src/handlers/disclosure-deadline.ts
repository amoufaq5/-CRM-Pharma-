import { noticeText, raiseNotification } from "@crm/notify";
import type { PoolClient } from "pg";

import { disclosureCountries } from "./disclosure.js";
import { loadDisclosureInput } from "./disclosure-store.js";
import { getPolicy, REPORTABLE_CLAIM_STATES } from "./marketing.js";

/**
 * The disclosure deadline reminder (docs/ADR-0024, widened by docs/ADR-0027).
 *
 * THE DEADLINE. The EFPIA HCP/HCO Disclosure Code, Section 2.02: disclosure is made within six
 * months after the end of the reporting period, which is the calendar year (Section 2.01). So the
 * disclosure of the transfers made in year Y is due by 30 June of year Y + 1. National codes that
 * transpose it can set their own date, so a company may set one per country
 * (`crm.tov_country_deadline`, a month and day of year Y + 1). A country with no setting is due on
 * the code's date. Transfers that cannot yet be placed in a country are due on the earliest date any
 * of the year's countries is due, or the code's date if that is earlier: they could belong to any of
 * them.
 *
 * WHICH YEARS. Every year the company has transfers in that is not finished, however old — a year
 * still unfinished more than a year after its deadline is still late — plus the previous and the
 * current year, so the log line always says where the year at hand stands. A year whose every
 * possible deadline is more than `DISCLOSURE_WARNING_DAYS` away is not read at all.
 *
 * WHAT IT DOES, nightly in the scheduler's `expiry_sweep` pass, per year and per deadline the
 * year's unfinished countries fall on:
 *
 *   * more than `DISCLOSURE_WARNING_DAYS` before the deadline: nothing;
 *   * from then until the deadline: a WARNING to every compliance officer and administrator
 *     (`disclosure_deadline_approaching`), naming the countries due then;
 *   * after the deadline: an URGENT notice to the same people (`disclosure_deadline_passed`).
 *
 * Each is raised ONCE per person, year, deadline and stage (the dedup key, never the date the pass
 * ran on), so the nightly pass may run as often as it likes. For the code's own 30 June the key is
 * `disclosure_deadline:<year>:<stage>`, the one ADR-0024 used, so a deployment upgraded mid-year is
 * not told again what it was already told; a national date adds itself to the key.
 *
 * "FINISHED" is measured, not asked: every country the year's disclosable transfers belong to — by
 * the disclosure's own classification and placement (`disclosureCountries`) — has a CURRENT final
 * export (final, and superseded by no later final one) IN THE TEMPLATE THAT COUNTRY PUBLISHES IN
 * (its setting, or the code's), and no transfer is left that cannot yet be placed. A year with no
 * disclosable transfers raises nothing.
 */

/**
 * The rules a settled-year marker was taken under (`crm.tov_year_settled.rules_version`,
 * docs/ADR-0029). Raise it whenever `disclosureCountries`, `classify`, `placeRecipient` or what the
 * fingerprint covers change: every marker taken under an older number is read again.
 */
export const DISCLOSURE_PLACEMENT_RULES_VERSION = 1;

/**
 * How long a settled-year marker stands before the year is read in full again, whatever its
 * fingerprint says: a week bounds how long a change nothing in the fingerprint foresaw can go
 * unnoticed.
 */
export const SETTLED_RECHECK_DAYS = 7;

/** How long before a deadline the first reminder goes out. Sixty days is two months to prepare, approve and publish. */
export const DISCLOSURE_WARNING_DAYS = 60;

/** The EFPIA code's deadline: 30 June of the year after the reporting year (Section 2.02). */
export const CODE_DEADLINE = { month: 6, day: 30 } as const;

/** The template a country publishes in when the company has not said: the one the CRM writes. */
export const CODE_TEMPLATE: DisclosureTemplate = "efpia";

/** The templates an export may be prepared in; the same vocabulary as `crm.tov_disclosure.template`. */
export const DISCLOSURE_TEMPLATES = ["efpia"] as const;
export type DisclosureTemplate = (typeof DISCLOSURE_TEMPLATES)[number];

/** A company's own deadline for a country (`crm.tov_country_deadline`). */
export interface CountryDeadline {
  readonly country: string;
  readonly month: number;
  readonly day: number;
  readonly template: DisclosureTemplate;
  readonly updatedAt: string;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * The deadline for the disclosure of year `year`: the given month and day of the next year, or the
 * code's 30 June when none is given.
 */
export function disclosureDeadline(year: number, at: { readonly month: number; readonly day: number } = CODE_DEADLINE): string {
  return `${String(year + 1)}-${pad(at.month)}-${pad(at.day)}`;
}

/** Whether a month and day name a deadline that exists in every year (29 February does not). */
export function isRealDeadline(month: number, day: number): boolean {
  if (!Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12 || day < 1) return false;
  const last = month === 2 ? 28 : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= last;
}

/** The deadline of one country's disclosure of `year`: its company setting, else the code's. */
export function countryDeadlineFor(year: number, country: string, settings: readonly CountryDeadline[]): string {
  const s = settings.find((x) => x.country === country);
  return s === undefined ? disclosureDeadline(year) : disclosureDeadline(year, s);
}

/** The template one country publishes in: its company setting, else the code's. */
export function countryTemplateFor(country: string, settings: readonly CountryDeadline[]): DisclosureTemplate {
  return settings.find((x) => x.country === country)?.template ?? CODE_TEMPLATE;
}

export async function listCountryDeadlines(tx: PoolClient): Promise<readonly CountryDeadline[]> {
  const { rows } = await tx.query<{ country: string; deadline_month: number; deadline_day: number; template: DisclosureTemplate; updated_at: Date }>(
    `SELECT country::text AS country, deadline_month, deadline_day, template, updated_at
       FROM crm.tov_country_deadline ORDER BY country`,
  );
  return rows.map((r) => ({
    country: r.country,
    month: r.deadline_month,
    day: r.deadline_day,
    template: r.template,
    updatedAt: r.updated_at.toISOString(),
  }));
}

/** Sets a country's deadline. Must run inside an attributed change (`asChange`): the table carries 0061's trigger. */
export async function setCountryDeadline(
  tx: PoolClient,
  tenantId: string,
  input: { readonly country: string; readonly month: number; readonly day: number; readonly template: DisclosureTemplate },
): Promise<void> {
  await tx.query(
    `INSERT INTO crm.tov_country_deadline (tenant_id, country, deadline_month, deadline_day, template)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, country) DO UPDATE
        SET deadline_month = EXCLUDED.deadline_month, deadline_day = EXCLUDED.deadline_day,
            template = EXCLUDED.template, updated_at = now()`,
    [tenantId, input.country, input.month, input.day, input.template],
  );
}

/** Returns a country to the code's date. False when it had no setting. Attributed, as above. */
export async function clearCountryDeadline(tx: PoolClient, country: string): Promise<boolean> {
  const { rowCount } = await tx.query("DELETE FROM crm.tov_country_deadline WHERE country = $1", [country]);
  return (rowCount ?? 0) > 0;
}

export type DisclosureDeadlineStage =
  /** More than the warning window before every deadline the year could have; nothing was read. */
  | "not_yet"
  /** No disclosable transfer in the year: nothing to remind about. */
  | "nothing_to_disclose"
  /** Every country has a current final export in its template and nothing is unplaced. */
  | "finished"
  /** Within the window of some deadline and not finished; the warning was raised for it. */
  | "approaching"
  /** Past some deadline and not finished; the urgent notice was raised for it. */
  | "passed";

/** The countries of a year that fall due on one date. */
export interface DisclosureDeadlineGroup {
  readonly deadline: string;
  readonly daysLeft: number;
  readonly stage: "not_yet" | "approaching" | "passed";
  /** Countries due on this date with no current final export yet. */
  readonly outstanding: readonly string[];
  /** Transfers not yet placed, counted on the group whose date they are due on. */
  readonly unplaced: number;
  /** The countries whose company-set date this is; empty for the code's 30 June. */
  readonly nationalFor: readonly string[];
  /** Notices created for this group on this pass. */
  readonly notified: number;
  /**
   * People not told on this pass because they were already told these countries were late for
   * this year, under another date (docs/ADR-0029). Only a passed group can have any.
   */
  readonly alreadyToldLate?: number;
}

export interface DisclosureYearResult {
  readonly year: number;
  /** The earliest deadline with work outstanding; the code's date when there is none. */
  readonly deadline: string;
  readonly daysLeft: number;
  readonly stage: DisclosureDeadlineStage;
  readonly countries: readonly string[];
  readonly finalCountries: readonly string[];
  readonly outstanding: readonly string[];
  readonly unplaced: number;
  readonly groups: readonly DisclosureDeadlineGroup[];
  /** Notices created on this pass for the year; zero on every pass after the first for the same stage. */
  readonly notified: number;
  /**
   * True when the year was answered from its settled marker (`crm.tov_year_settled`) rather than
   * read, because nothing it reads had changed since it was last read and found settled.
   */
  readonly remembered?: boolean;
}

export interface DisclosureDeadlineResult {
  readonly on: string;
  readonly years: readonly DisclosureYearResult[];
  readonly notified: number;
  /** Years answered from their settled marker on this pass, without reading their transfers. */
  readonly remembered: number;
}

const DAY_MS = 86_400_000;

/** Whole days from `on` to `deadline`, both `YYYY-MM-DD`; negative once the deadline has passed. */
export function daysUntil(on: string, deadline: string): number {
  return Math.round((Date.parse(`${deadline}T00:00:00Z`) - Date.parse(`${on}T00:00:00Z`)) / DAY_MS);
}

function stageOf(daysLeft: number): "not_yet" | "approaching" | "passed" {
  return daysLeft > DISCLOSURE_WARNING_DAYS ? "not_yet" : daysLeft >= 0 ? "approaching" : "passed";
}

const STAGE_RANK: Readonly<Record<DisclosureDeadlineStage, number>> = {
  nothing_to_disclose: 0,
  finished: 0,
  not_yet: 1,
  approaching: 2,
  passed: 3,
};

/**
 * The years with disclosable records, read cheaply: an over-approximation (each year's records are
 * then classified properly), never an under-one — the same sources and filters `loadDisclosureInput`
 * reads.
 */
async function yearsWithTransfers(tx: PoolClient, upTo: number): Promise<readonly number[]> {
  const { rows } = await tx.query<{ y: number }>(
    `SELECT DISTINCT y::int AS y FROM (
       SELECT extract(year FROM r.actual_on) AS y FROM crm.marketing_request r
        WHERE r.state = 'completed' AND r.actual_on IS NOT NULL
       UNION
       SELECT extract(year FROM c.incurred_on) FROM crm.expense_claim c
        WHERE c.erp_contact_id IS NOT NULL AND c.state = ANY ($1::text[])
     ) t
     WHERE y BETWEEN 2015 AND $2
     ORDER BY 1`,
    [REPORTABLE_CLAIM_STATES, upTo],
  );
  return rows.map((r) => r.y);
}

/** Whether every deadline year `year` could have is more than the warning window away, so nothing need be read. */
function outsideWindow(year: number, on: string, settings: readonly CountryDeadline[]): boolean {
  // The earliest any country of this year could be due: the code's date or any company setting.
  const earliestPossible = [disclosureDeadline(year), ...settings.map((s) => disclosureDeadline(year, s))].sort()[0]!;
  return daysUntil(on, earliestPossible) > DISCLOSURE_WARNING_DAYS;
}

/**
 * Where one year stands, for the nightly reminder: from its settled marker when nothing it reads
 * has changed since it was last read and found settled, otherwise read in full (docs/ADR-0029).
 *
 * THE MARKER. A year read and found `finished` or `nothing_to_disclose` is remembered in
 * `crm.tov_year_settled` with `crm.tov_year_fingerprint` — a digest, computed in the database
 * without asking a rate or shipping a row, of every transfer of the year and what places it, its
 * recipients' and accounts' countries, the year's current final exports and each country's
 * template. The year is read again when the digest differs, when the placement rules have changed
 * (`DISCLOSURE_PLACEMENT_RULES_VERSION`), or when the marker is older than `SETTLED_RECHECK_DAYS`.
 * A year read and found unsettled loses its marker.
 *
 * The digest is taken BEFORE the read, so a change landing during the read leaves a marker whose
 * digest is older than the data, which the next pass sees as a difference: the safe direction.
 */
export async function rememberedYearStatus(
  tx: PoolClient,
  tenantId: string,
  year: number,
  on: string,
  settings: readonly CountryDeadline[],
  hasTransfers: boolean,
): Promise<DisclosureYearResult> {
  if (!hasTransfers || outsideWindow(year, on, settings)) {
    return disclosureYearStatus(tx, year, on, settings, { hasTransfers });
  }
  const { rows: fp } = await tx.query<{ fingerprint: string }>(
    "SELECT crm.tov_year_fingerprint($1, $2::text[]) AS fingerprint",
    [year, REPORTABLE_CLAIM_STATES],
  );
  const fingerprint = fp[0]!.fingerprint;
  const { rows: marks } = await tx.query<{
    outcome: "finished" | "nothing_to_disclose";
    countries: string[];
    final_countries: string[];
  }>(
    `SELECT outcome, countries, final_countries FROM crm.tov_year_settled
      WHERE tenant_id = $1 AND reporting_year = $2 AND fingerprint = $3 AND rules_version = $4
        AND checked_at > now() - make_interval(days => $5)`,
    [tenantId, year, fingerprint, DISCLOSURE_PLACEMENT_RULES_VERSION, SETTLED_RECHECK_DAYS],
  );
  const mark = marks[0];
  if (mark !== undefined) {
    const codeDeadline = disclosureDeadline(year);
    return {
      year,
      deadline: codeDeadline,
      daysLeft: daysUntil(on, codeDeadline),
      stage: mark.outcome,
      countries: mark.countries,
      finalCountries: mark.final_countries,
      outstanding: [],
      unplaced: 0,
      groups: [],
      notified: 0,
      remembered: true,
    };
  }
  const status = await disclosureYearStatus(tx, year, on, settings, { hasTransfers });
  if (status.stage === "finished" || status.stage === "nothing_to_disclose") {
    await tx.query(
      `INSERT INTO crm.tov_year_settled (tenant_id, reporting_year, outcome, fingerprint, rules_version, countries, final_countries)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, reporting_year) DO UPDATE
          SET outcome = EXCLUDED.outcome, fingerprint = EXCLUDED.fingerprint, rules_version = EXCLUDED.rules_version,
              countries = EXCLUDED.countries, final_countries = EXCLUDED.final_countries, checked_at = now()`,
      [tenantId, year, status.stage, fingerprint, DISCLOSURE_PLACEMENT_RULES_VERSION, status.countries, status.finalCountries],
    );
  } else {
    await tx.query("DELETE FROM crm.tov_year_settled WHERE tenant_id = $1 AND reporting_year = $2", [tenantId, year]);
  }
  return status;
}

/**
 * The countries each person has already been told were late for a year, with whether unplaced
 * transfers were among what was late: from `crm.tov_late_told` (0300, docs/ADR-0030), which is
 * written beside each late notice and is not pruned with the notices.
 */
async function toldLate(
  tx: PoolClient,
  tenantId: string,
  year: number,
): Promise<ReadonlyMap<string, { readonly countries: ReadonlySet<string>; readonly unplaced: boolean }>> {
  const { rows } = await tx.query<{ rep_profile_id: string; countries: string[]; unplaced: boolean }>(
    `SELECT rep_profile_id, countries, unplaced FROM crm.tov_late_told WHERE tenant_id = $1 AND reporting_year = $2`,
    [tenantId, year],
  );
  return new Map(rows.map((r) => [r.rep_profile_id, { countries: new Set(r.countries), unplaced: r.unplaced }]));
}

/**
 * Records that `person` has been told these countries were late for `year` (and the unplaced
 * transfers, when there were any), merging with what they were told before. Written in the
 * notice's transaction, whether the notice was new or already held, so the record and the notice
 * agree; and kept when the notice is pruned, so a pruned notice is not a reason to tell again.
 */
async function recordToldLate(
  tx: PoolClient,
  tenantId: string,
  year: number,
  person: string,
  countries: readonly string[],
  unplaced: boolean,
): Promise<void> {
  await tx.query(
    `INSERT INTO crm.tov_late_told (tenant_id, reporting_year, rep_profile_id, countries, unplaced)
     VALUES ($1, $2, $3, ARRAY(SELECT DISTINCT c FROM unnest($4::text[]) c ORDER BY c), $5)
     ON CONFLICT (tenant_id, reporting_year, rep_profile_id) DO UPDATE
       SET countries = ARRAY(SELECT DISTINCT c FROM unnest(crm.tov_late_told.countries || EXCLUDED.countries) c ORDER BY c),
           unplaced = crm.tov_late_told.unplaced OR EXCLUDED.unplaced,
           last_told_at = now()`,
    [tenantId, year, person, countries, unplaced],
  );
}

/**
 * Where one year stands: its countries, which are final in their template, and the deadlines the
 * rest fall due on. Reads nothing when every possible deadline is outside the window, and no
 * transfers when the year has none.
 */
export async function disclosureYearStatus(
  tx: PoolClient,
  year: number,
  on: string,
  settings: readonly CountryDeadline[],
  opts: {
    /** False when the year is known to hold no transfer, so nothing needs reading. */
    readonly hasTransfers?: boolean;
    /** Read the year even when every deadline is outside the window: the screen asks this. */
    readonly whateverTheWindow?: boolean;
  } = {},
): Promise<DisclosureYearResult> {
  const codeDeadline = disclosureDeadline(year);
  const deadlineOf = (country: string): string => countryDeadlineFor(year, country, settings);
  const templateOf = (country: string): string => countryTemplateFor(country, settings);
  const quiet = (stage: DisclosureDeadlineStage): DisclosureYearResult => ({
    year,
    deadline: codeDeadline,
    daysLeft: daysUntil(on, codeDeadline),
    stage,
    countries: [],
    finalCountries: [],
    outstanding: [],
    unplaced: 0,
    groups: [],
    notified: 0,
  });

  if (opts.whateverTheWindow !== true && outsideWindow(year, on, settings)) return quiet("not_yet");
  if (opts.hasTransfers === false) return quiet("nothing_to_disclose");

  // The currency only feeds conversions, which placement does not need; the reporting currency is
  // used when there is one so the read is the one the disclosure screens make.
  const currency = (await getPolicy(tx)).reportingCurrency ?? "XXX";
  const input = await loadDisclosureInput(tx, { year, country: null, currency, rd: null });
  const { countries, unplaced } = disclosureCountries(input);
  if (countries.length === 0 && unplaced === 0) return quiet("nothing_to_disclose");

  // Current finals per country AND template: a final export in another template does not finish a
  // country whose disclosure is published in this one.
  const { rows: finals } = await tx.query<{ country: string; template: string }>(
    `SELECT DISTINCT d.country::text AS country, d.template
       FROM crm.tov_disclosure d
      WHERE d.reporting_year = $1 AND d.status = 'final'
        AND NOT EXISTS (SELECT 1 FROM crm.tov_disclosure s
                         WHERE s.tenant_id = d.tenant_id AND s.supersedes_id = d.id
                           AND s.template = d.template AND s.status = 'final')
      ORDER BY 1, 2`,
    [year],
  );
  const finalCountries = [...new Set(finals.filter((f) => f.template === templateOf(f.country)).map((f) => f.country))];
  const outstanding = countries.filter((c) => !finalCountries.includes(c));
  if (outstanding.length === 0 && unplaced === 0) {
    return { ...quiet("finished"), countries, finalCountries };
  }

  // Unplaced transfers could belong to any country: due on the earliest of the year's dates.
  const unplacedDeadline = [codeDeadline, ...countries.map(deadlineOf)].sort()[0]!;
  const byDeadline = new Map<string, { outstanding: string[]; unplaced: number }>();
  for (const c of outstanding) {
    const d = deadlineOf(c);
    const g = byDeadline.get(d) ?? { outstanding: [], unplaced: 0 };
    g.outstanding.push(c);
    byDeadline.set(d, g);
  }
  if (unplaced > 0) {
    const g = byDeadline.get(unplacedDeadline) ?? { outstanding: [], unplaced: 0 };
    g.unplaced = unplaced;
    byDeadline.set(unplacedDeadline, g);
  }
  const groups: DisclosureDeadlineGroup[] = [...byDeadline.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([deadline, g]) => {
      const daysLeft = daysUntil(on, deadline);
      return {
        deadline,
        daysLeft,
        stage: stageOf(daysLeft),
        outstanding: g.outstanding,
        unplaced: g.unplaced,
        nationalFor: deadline === codeDeadline ? [] : countries.filter((c) => deadlineOf(c) === deadline),
        notified: 0,
      };
    });
  const worst = groups.reduce<DisclosureDeadlineStage>((acc, g) => (STAGE_RANK[g.stage] > STAGE_RANK[acc] ? g.stage : acc), "not_yet");
  const first = groups[0]!;
  return { year, deadline: first.deadline, daysLeft: first.daysLeft, stage: worst, countries, finalCountries, outstanding, unplaced, groups, notified: 0 };
}

/** The dedup key of one group's notice: ADR-0024's for the code's date, the date added for a national one. */
export function disclosureDedupKey(
  year: number,
  group: Pick<DisclosureDeadlineGroup, "deadline" | "nationalFor">,
  stage: "approaching" | "passed",
): string {
  return group.nationalFor.length === 0
    ? `disclosure_deadline:${String(year)}:${stage}`
    : `disclosure_deadline:${String(year)}:${group.deadline}:${stage}`;
}

export async function remindDisclosureDeadline(tx: PoolClient, tenantId: string, on: string): Promise<DisclosureDeadlineResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || Number.isNaN(Date.parse(`${on}T00:00:00Z`))) throw new Error(`not a date: ${JSON.stringify(on)}`);
  const current = Number(on.slice(0, 4));
  const settings = await listCountryDeadlines(tx);
  const withTransfers = await yearsWithTransfers(tx, current);
  const years = [...new Set([...withTransfers, current - 1, current])].sort((a, b) => a - b);

  // Who is told, read once and only when somebody is to be told.
  let people: readonly string[] | null = null;
  const recipients = async (): Promise<readonly string[]> => {
    if (people !== null) return people;
    const { rows } = await tx.query<{ rep_profile_id: string }>(
      `SELECT rep_profile_id FROM crm.role_holders('compliance', $1::date)
       UNION
       SELECT rep_profile_id FROM crm.role_holders('administrator', $1::date)`,
      [on],
    );
    people = rows.map((r) => r.rep_profile_id);
    return people;
  };

  const out: DisclosureYearResult[] = [];
  let total = 0;
  let remembered = 0;
  for (const year of years) {
    const status = await rememberedYearStatus(tx, tenantId, year, on, settings, withTransfers.includes(year));
    if (status.remembered === true) remembered += 1;
    const groups: DisclosureDeadlineGroup[] = [];
    let yearNotified = 0;
    // Read once per year, and only when some group of it is late.
    let late: Awaited<ReturnType<typeof toldLate>> | null = null;
    for (const g of status.groups) {
      if (g.stage === "not_yet") {
        groups.push(g);
        continue;
      }
      const stage = g.stage;
      const text = noticeText(stage === "approaching" ? "disclosure_deadline_approaching" : "disclosure_deadline_passed", {
        year,
        deadline: g.deadline,
        daysLeft: g.daysLeft,
        outstanding: g.outstanding,
        unplaced: g.unplaced,
        finalCountries: status.finalCountries,
        nationalFor: g.nationalFor,
      });
      let notified = 0;
      let alreadyToldLate = 0;
      for (const person of await recipients()) {
        // A LATE year is told once, whatever date it is late against (docs/ADR-0029). Its key
        // carries a national date, so moving that date would otherwise tell everybody again that
        // an already-late year is late; a person already told every one of these countries was
        // late for this year (and the unplaced transfers, if any) is not told again. An
        // APPROACHING notice is still told again for a moved date: the new date is the one people
        // now work to.
        if (stage === "passed") {
          late ??= await toldLate(tx, tenantId, year);
          const told = late.get(person);
          if (told !== undefined && g.outstanding.every((c) => told.countries.has(c)) && (g.unplaced === 0 || told.unplaced)) {
            alreadyToldLate += 1;
            continue;
          }
        }
        const r = await raiseNotification(tx, tenantId, {
          recipientRepProfileId: person,
          kind: text.kind,
          severity: stage === "approaching" ? "warning" : "urgent",
          text,
          dedupKey: disclosureDedupKey(year, g, stage),
          payload: {
            year,
            deadline: g.deadline,
            outstanding: g.outstanding,
            finalCountries: status.finalCountries,
            unplaced: g.unplaced,
            nationalFor: g.nationalFor,
          },
        });
        if (r.created) notified += 1;
        if (stage === "passed") await recordToldLate(tx, tenantId, year, person, g.outstanding, g.unplaced > 0);
      }
      groups.push({ ...g, notified, ...(alreadyToldLate > 0 ? { alreadyToldLate } : {}) });
      yearNotified += notified;
    }
    out.push({ ...status, groups, notified: yearNotified });
    total += yearNotified;
  }
  return { on, years: out, notified: total, remembered };
}

/**
 * The scheduler's log fragment for one pass: the previous year always, and any other year that is
 * approaching or past a deadline. A finished old year is not news every night.
 */
export function summariseDisclosureDeadline(r: DisclosureDeadlineResult): string {
  const previous = Number(r.on.slice(0, 4)) - 1;
  return r.years
    .filter((y) => y.year === previous || y.stage === "approaching" || y.stage === "passed")
    .map(
      (y) =>
        `disclosure${String(y.year)}=${y.stage} due=${y.deadline}` +
        (y.stage === "not_yet"
          ? ""
          : ` outstanding=${y.outstanding.join("+") || "none"} unplaced=${String(y.unplaced)} disclosureNotices=${String(y.notified)}`),
    )
    .concat(r.remembered > 0 ? [`disclosureRemembered=${String(r.remembered)}`] : [])
    .join(" ");
}
