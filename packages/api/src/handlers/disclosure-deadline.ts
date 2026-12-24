import { raiseNotification } from "@crm/notify";
import type { PoolClient } from "pg";

import { disclosureCountries } from "./disclosure.js";
import { loadDisclosureInput } from "./disclosure-store.js";
import { getPolicy } from "./marketing.js";

/**
 * The disclosure deadline reminder (docs/ADR-0024).
 *
 * THE DEADLINE. The EFPIA HCP/HCO Disclosure Code, Section 2.02: disclosure is made within six
 * months after the end of the reporting period, which is the calendar year (Section 2.01). So the
 * disclosure of the transfers made in year Y is due by 30 June of year Y + 1. National codes that
 * transpose it can be stricter; the CRM states the code's date and nothing it has not read.
 *
 * WHAT IT DOES, nightly in the scheduler's `expiry_sweep` pass (the other dates this product
 * watches), for the year whose deadline falls in the current calendar year:
 *
 *   * more than `DISCLOSURE_WARNING_DAYS` before the deadline: nothing, and no query;
 *   * from then until the deadline: if the year is not finished, a WARNING to every compliance
 *     officer and administrator (`disclosure_deadline_approaching`);
 *   * after the deadline: if the year is still not finished, an URGENT notice to the same people
 *     (`disclosure_deadline_passed`).
 *
 * Each is raised ONCE per person per year (the dedup key is the year and the stage, never a date),
 * so the nightly pass may run as often as it likes. That follows `config_change_approval_overdue`:
 * escalation is a change of state, not a cadence, because a notice that arrives every night is one a
 * reader learns to ignore. Someone appointed to compliance later is told on the next pass.
 *
 * "FINISHED" is measured, not asked: every country the year's disclosable transfers belong to — by
 * the disclosure's own classification and placement (`disclosureCountries`) — has a CURRENT final
 * export (final, and superseded by no later final one), and no transfer is left that cannot yet be
 * placed in a country or a category. A year with no disclosable transfers at all raises nothing: a
 * company with nothing to disclose, or one that does not use the disclosure, is not nagged.
 */

/** How long before the deadline the first reminder goes out. Sixty days is two months to prepare, approve and publish. */
export const DISCLOSURE_WARNING_DAYS = 60;

/** The deadline for the disclosure of year `year`: 30 June of the next year (Section 2.02). */
export function disclosureDeadline(year: number): string {
  return `${String(year + 1)}-06-30`;
}

export type DisclosureDeadlineStage =
  /** More than the warning window before the deadline; nothing was read. */
  | "not_yet"
  /** No disclosable transfer in the year: nothing to remind about. */
  | "nothing_to_disclose"
  /** Every country has a current final export and nothing is unplaced. */
  | "finished"
  /** Within the window and not finished: the warning was raised (to whoever had not had it). */
  | "approaching"
  /** Past the deadline and not finished: the urgent notice was raised (likewise). */
  | "passed";

export interface DisclosureDeadlineResult {
  readonly year: number;
  readonly deadline: string;
  readonly daysLeft: number;
  readonly stage: DisclosureDeadlineStage;
  readonly countries: readonly string[];
  readonly finalCountries: readonly string[];
  readonly outstanding: readonly string[];
  readonly unplaced: number;
  /** Notices created on this pass; zero on every pass after the first for the same stage. */
  readonly notified: number;
}

const DAY_MS = 86_400_000;

/** Whole days from `on` to `deadline`, both `YYYY-MM-DD`; negative once the deadline has passed. */
export function daysUntil(on: string, deadline: string): number {
  return Math.round((Date.parse(`${deadline}T00:00:00Z`) - Date.parse(`${on}T00:00:00Z`)) / DAY_MS);
}

export async function remindDisclosureDeadline(tx: PoolClient, tenantId: string, on: string): Promise<DisclosureDeadlineResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) throw new Error(`not a date: ${JSON.stringify(on)}`);
  const year = Number(on.slice(0, 4)) - 1;
  const deadline = disclosureDeadline(year);
  const daysLeft = daysUntil(on, deadline);
  const base = { year, deadline, daysLeft, countries: [], finalCountries: [], outstanding: [], unplaced: 0, notified: 0 };
  if (daysLeft > DISCLOSURE_WARNING_DAYS) return { ...base, stage: "not_yet" };

  // The currency only feeds conversions, which placement does not need; the reporting currency is
  // used when there is one so the read is the one the disclosure screens make.
  const currency = (await getPolicy(tx)).reportingCurrency ?? "XXX";
  const input = await loadDisclosureInput(tx, { year, country: null, currency, rd: null });
  const { countries, unplaced } = disclosureCountries(input);
  if (countries.length === 0 && unplaced === 0) return { ...base, stage: "nothing_to_disclose" };

  const { rows: finals } = await tx.query<{ country: string }>(
    `SELECT DISTINCT d.country::text AS country
       FROM crm.tov_disclosure d
      WHERE d.reporting_year = $1 AND d.status = 'final'
        AND NOT EXISTS (SELECT 1 FROM crm.tov_disclosure s
                         WHERE s.tenant_id = d.tenant_id AND s.supersedes_id = d.id AND s.status = 'final')
      ORDER BY 1`,
    [year],
  );
  const finalCountries = finals.map((r) => r.country);
  const outstanding = countries.filter((c) => !finalCountries.includes(c));
  const facts = { ...base, countries, finalCountries, outstanding, unplaced };
  if (outstanding.length === 0 && unplaced === 0) return { ...facts, stage: "finished" };

  const stage: "approaching" | "passed" = daysLeft >= 0 ? "approaching" : "passed";
  const { rows: people } = await tx.query<{ rep_profile_id: string }>(
    `SELECT rep_profile_id FROM crm.role_holders('compliance', $1::date)
     UNION
     SELECT rep_profile_id FROM crm.role_holders('administrator', $1::date)`,
    [on],
  );
  const missing: string[] = [];
  if (outstanding.length > 0) missing.push(`no final export yet for ${outstanding.join(", ")}`);
  if (unplaced > 0) missing.push(`${String(unplaced)} transfer(s) cannot yet be placed in a country or a disclosure category`);
  const when =
    stage === "approaching"
      ? `is due by ${deadline}, in ${String(daysLeft)} day(s)`
      : `was due by ${deadline} and is ${String(-daysLeft)} day(s) late`;
  const subject =
    stage === "approaching"
      ? `The ${String(year)} transfers-of-value disclosure is due by ${deadline}`
      : `The ${String(year)} transfers-of-value disclosure is past its deadline`;
  const body =
    `The disclosure of ${String(year)}'s transfers of value to healthcare professionals and organisations ${when} ` +
    `(EFPIA Disclosure Code, Section 2.02: within six months of the year's end). Still to do: ${missing.join("; ")}. ` +
    (finalCountries.length > 0 ? `Final exports exist for ${finalCountries.join(", ")}. ` : "") +
    "Prepare and approve them under Disclosure.";

  let notified = 0;
  for (const p of people) {
    const r = await raiseNotification(tx, tenantId, {
      recipientRepProfileId: p.rep_profile_id,
      kind: stage === "approaching" ? "disclosure_deadline_approaching" : "disclosure_deadline_passed",
      severity: stage === "approaching" ? "warning" : "urgent",
      subject,
      body,
      dedupKey: `disclosure_deadline:${String(year)}:${stage}`,
      payload: { year, deadline, outstanding, finalCountries, unplaced },
    });
    if (r.created) notified += 1;
  }
  return { ...facts, stage, notified };
}

/** The scheduler's log fragment for one pass. */
export function summariseDisclosureDeadline(r: DisclosureDeadlineResult): string {
  return (
    `disclosure${String(r.year)}=${r.stage} due=${r.deadline}` +
    (r.stage === "not_yet" ? "" : ` outstanding=${r.outstanding.join("+") || "none"} unplaced=${String(r.unplaced)} disclosureNotices=${String(r.notified)}`)
  );
}
