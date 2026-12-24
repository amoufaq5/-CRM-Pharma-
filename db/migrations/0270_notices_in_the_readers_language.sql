-- 0270_notices_in_the_readers_language.sql
--
-- NOTICES IN THE READER'S LANGUAGE, AND A DISCLOSURE DEADLINE PER COUNTRY (docs/ADR-0027).
--
-- 1. WHICH LANGUAGE A PERSON READS. The app has been in English and Arabic since ADR-0006, but the
--    server never knew which one a person reads: only a phone's push registration carried a
--    locale, for the push title. So every notification body the server wrote was English.
--
--      * `crm.rep_language` — the language a person chose, stored when they switch it in the app
--        (`PUT /v1/me/language`). One row per person; none until they choose.
--      * `crm.company_language` — the company's default, for people who never chose. An
--        administrator's setting, attributed like the other company settings (0061).
--      * `crm.notice_locale(tenant, rep)` — the one answer: the person's own, else the company's,
--        else English. `raiseNotification` asks it once per recipient and writes the notice in
--        that language.
--      * `crm.notification.locale` — the language the stored subject and body are written in, so
--        a reader (the app, an email, an auditor) can tell, and the app can mark the text with
--        the right `lang` and direction. Existing rows were written in English, which is the
--        default the column is added with.
--
-- 2. A DISCLOSURE DEADLINE PER COUNTRY. The EFPIA Disclosure Code puts the deadline at 30 June of
--    the year after the reporting year (Section 2.02), and several national codes that transpose
--    it set their own date. `crm.tov_country_deadline` holds a company's date for a country, as a
--    month and a day of the year after the reporting year, with the template the country's
--    disclosure is published in. A country with no row uses the code's date and the code's
--    template. The reminder (packages/api/src/handlers/disclosure-deadline.ts) reads both.
--
--    Day and month are checked against the shortest year: 29 February is refused, because a
--    deadline that does not exist in three years out of four is not a deadline.

-- ---------------------------------------------------------------------------------------------
-- 1. The person's language.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.rep_language (
  tenant_id       uuid NOT NULL,
  rep_profile_id  uuid NOT NULL,
  locale          text NOT NULL CHECK (locale IN ('en', 'ar')),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rep_profile_id),
  -- CASCADE, like `crm.push_device` (0090): a current fact about a person, not a record.
  CONSTRAINT rep_language_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT rep_language_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.rep_language');

COMMENT ON TABLE crm.rep_language IS
  'The language a person reads, chosen by them in the app (docs/ADR-0027). Notices the server raises for them are written in it.';

-- ---------------------------------------------------------------------------------------------
-- 2. The company's default.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.company_language (
  tenant_id       uuid PRIMARY KEY,
  default_locale  text NOT NULL DEFAULT 'en' CHECK (default_locale IN ('en', 'ar')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_language_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.company_language');
SELECT crm.require_config_attribution('crm.company_language');

COMMENT ON TABLE crm.company_language IS
  'The language notices are written in for a person who has not chosen one (docs/ADR-0027). English when the company has never set it.';

-- ---------------------------------------------------------------------------------------------
-- 3. The one answer.
-- ---------------------------------------------------------------------------------------------
-- Tenant passed explicitly and matched in every branch, beside the row security that confines it
-- anyway: the function is called from inside other tenants' scheduler passes, and a missing
-- predicate here would be a cross-tenant read the moment somebody calls it without a context.
CREATE OR REPLACE FUNCTION crm.notice_locale(p_tenant_id uuid, p_rep_profile_id uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT l.locale FROM crm.rep_language l
      WHERE l.tenant_id = p_tenant_id AND l.rep_profile_id = p_rep_profile_id),
    (SELECT c.default_locale FROM crm.company_language c WHERE c.tenant_id = p_tenant_id),
    'en');
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. The language a notice is written in.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.notification
  ADD COLUMN locale text NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ar'));

COMMENT ON COLUMN crm.notification.locale IS
  'The language subject and body are written in: the recipient''s at the time it was raised (crm.notice_locale). Rows before 0270 are English.';

-- The inbox carries it, so the app can mark the text with its language and direction. A changed
-- result type needs the function dropped first; nothing in the database depends on it.
DROP FUNCTION crm.notification_inbox(uuid, boolean, integer);

/**
 * A rep's inbox, newest first, with the unread ones identifiable — 0021's, with the language each
 * notice is written in.
 */
CREATE FUNCTION crm.notification_inbox(
  p_rep_profile_id uuid,
  p_unread_only    boolean DEFAULT false,
  p_limit          integer DEFAULT 50
)
RETURNS TABLE (
  id             uuid,
  kind           text,
  severity       text,
  subject        text,
  body           text,
  subject_table  text,
  subject_id     uuid,
  payload        jsonb,
  created_at     timestamptz,
  read_at        timestamptz,
  locale         text
)
LANGUAGE sql STABLE AS $$
  SELECT n.id, n.kind, n.severity, n.subject, n.body, n.subject_table, n.subject_id,
         n.payload, n.created_at, n.read_at, n.locale
    FROM crm.notification n
   WHERE n.recipient_rep_profile_id = p_rep_profile_id
     AND (NOT p_unread_only OR n.read_at IS NULL)
   ORDER BY n.created_at DESC, n.id
   LIMIT greatest(1, least(p_limit, 200));
$$;

-- ---------------------------------------------------------------------------------------------
-- 5. A disclosure deadline per country.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.tov_country_deadline (
  tenant_id       uuid NOT NULL,
  country         char(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  -- The deadline for reporting year Y is this month and day of year Y + 1.
  deadline_month  smallint NOT NULL CHECK (deadline_month BETWEEN 1 AND 12),
  deadline_day    smallint NOT NULL,
  -- The template the country's disclosure is published in; "finished" asks for a current final
  -- export in it. The same vocabulary as `crm.tov_disclosure.template`.
  template        text NOT NULL DEFAULT 'efpia' CHECK (template IN ('efpia')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, country),
  CONSTRAINT tov_country_deadline_real_day CHECK (
    deadline_day BETWEEN 1 AND CASE
      WHEN deadline_month = 2 THEN 28
      WHEN deadline_month IN (4, 6, 9, 11) THEN 30
      ELSE 31 END),
  CONSTRAINT tov_country_deadline_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.tov_country_deadline');
SELECT crm.require_config_attribution('crm.tov_country_deadline');

COMMENT ON TABLE crm.tov_country_deadline IS
  'A company''s disclosure deadline for a country, as a month and day of the year after the reporting year, and the template the country publishes in (docs/ADR-0027). A country with no row uses the EFPIA code''s 30 June and its template.';

-- ---------------------------------------------------------------------------------------------
-- 6. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('rep_language',         'erase', NULL, NULL, NULL, NULL, 'crm:0270', now()),
       ('company_language',     'erase', NULL, NULL, NULL, NULL, 'crm:0270', now()),
       ('tov_country_deadline', 'erase', NULL, NULL, NULL, NULL, 'crm:0270', now())
ON CONFLICT (table_name) DO NOTHING;
