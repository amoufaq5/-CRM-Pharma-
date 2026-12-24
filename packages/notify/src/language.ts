import type { PoolClient } from "pg";

import { isNoticeLocale, type NoticeLocale } from "./notice-text.js";

/**
 * Which language a person reads, and the company's default (0270, docs/ADR-0027).
 *
 * The app sends the person's choice when they switch language; `raiseNotification` reads the one
 * answer through `crm.notice_locale`: their own choice, else the company's default, else English.
 * Every function runs in the caller's tenant context, and names the tenant besides, so a read can
 * never answer for another tenant's person even when called without a context.
 */

export interface LanguageStanding {
  /** What the person chose; null until they choose. */
  readonly chosen: NoticeLocale | null;
  /** The company's default; null when the company has never set one. */
  readonly companyDefault: NoticeLocale | null;
  /** What notices are written in for them today. */
  readonly effective: NoticeLocale;
}

export async function languageStanding(tx: PoolClient, tenantId: string, repProfileId: string): Promise<LanguageStanding> {
  const { rows } = await tx.query<{ chosen: string | null; company_default: string | null; effective: string }>(
    `SELECT (SELECT locale FROM crm.rep_language WHERE tenant_id = $1 AND rep_profile_id = $2) AS chosen,
            (SELECT default_locale FROM crm.company_language WHERE tenant_id = $1) AS company_default,
            crm.notice_locale($1, $2) AS effective`,
    [tenantId, repProfileId],
  );
  const r = rows[0]!;
  return {
    chosen: isNoticeLocale(r.chosen) ? r.chosen : null,
    companyDefault: isNoticeLocale(r.company_default) ? r.company_default : null,
    effective: isNoticeLocale(r.effective) ? r.effective : "en",
  };
}

/**
 * Records the person's choice, or forgets it (null) so the company's default applies again. A
 * person's own preference, not a company setting, so it carries no attribution: nobody else's work
 * changes because somebody reads Arabic. Notices already raised keep the language they were written in.
 */
export async function setRepLanguage(
  tx: PoolClient,
  tenantId: string,
  repProfileId: string,
  locale: NoticeLocale | null,
): Promise<LanguageStanding> {
  if (locale === null) {
    await tx.query("DELETE FROM crm.rep_language WHERE tenant_id = $1 AND rep_profile_id = $2", [tenantId, repProfileId]);
  } else {
    await tx.query(
      `INSERT INTO crm.rep_language (tenant_id, rep_profile_id, locale) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, rep_profile_id) DO UPDATE SET locale = EXCLUDED.locale, updated_at = now()`,
      [tenantId, repProfileId, locale],
    );
  }
  return languageStanding(tx, tenantId, repProfileId);
}

export interface CompanyLanguage {
  readonly defaultLocale: NoticeLocale;
  /** False when the company has never set one, and English applies. */
  readonly configured: boolean;
}

export async function companyLanguage(tx: PoolClient, tenantId: string): Promise<CompanyLanguage> {
  const { rows } = await tx.query<{ default_locale: string }>(
    "SELECT default_locale FROM crm.company_language WHERE tenant_id = $1",
    [tenantId],
  );
  const v = rows[0]?.default_locale;
  return v === undefined ? { defaultLocale: "en", configured: false } : { defaultLocale: isNoticeLocale(v) ? v : "en", configured: true };
}

/**
 * Sets the company's default. Must run inside an attributed change (`withAttribution`): the table
 * carries 0061's trigger, like the other company settings. Moves no notice already raised.
 */
export async function setCompanyLanguage(tx: PoolClient, tenantId: string, locale: NoticeLocale): Promise<CompanyLanguage> {
  await tx.query(
    `INSERT INTO crm.company_language (tenant_id, default_locale) VALUES ($1, $2)
     ON CONFLICT (tenant_id) DO UPDATE SET default_locale = EXCLUDED.default_locale, updated_at = now()`,
    [tenantId, locale],
  );
  return companyLanguage(tx, tenantId);
}
