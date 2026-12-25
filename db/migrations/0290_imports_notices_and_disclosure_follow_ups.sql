-- 0290_imports_notices_and_disclosure_follow_ups.sql
--
-- The follow-ups ADR-0026 and ADR-0027 left open (docs/ADR-0029).
--
-- 1. AN IMPORT THAT CHANGED NOTHING SAYS SO. A specialty import (0260) is recorded whatever it did,
--    so a rerun of the same file was a recorded import that read, in the history, like one that
--    filed doctors. `crm.contact_specialty_import.changed_nothing` is computed from the counts the
--    row already carries, so it cannot disagree with them; the history marks such an import, and
--    can be asked for the imports that changed something only. The import is still recorded:
--    who ran a file, and what it refused, is worth keeping even when nothing was filed.
--
-- 2. A NOTICE KEEPS WHAT IT SAYS, NOT ONLY HOW IT WAS WORDED. Since 0270 a notice is written in
--    its reader's language at the moment it is raised, and stays in that language. It now also
--    keeps the facts it was written from (`crm.notification.text_params`), so the inbox can show
--    it in the language its reader reads TODAY. The stored subject and body stay the record:
--    the inbox renders the facts only when rendering them in the stored language reproduces the
--    stored words exactly, so a notice whose facts do not reproduce it is shown as written.
--
--    Notices raised before this migration carry no facts. For the seven kinds whose stored
--    payload (and, for two, a name the payload points at) holds every fact the text was written
--    from, the facts are recovered below. The same rule then decides: a recovered set that does
--    not reproduce the stored words is never used. The other kinds name things their payload
--    does not keep — a reason typed by a manager, the ERP's refusal text, a list of findings —
--    and stay as they were written.
--
-- 3. A DISCLOSURE YEAR KNOWN TO BE SETTLED IS NOT RE-READ EVERY NIGHT. The deadline reminder
--    (ADR-0027) loaded every year the company has transfers in, with a rate asked per line, to
--    decide whether it was finished. `crm.tov_year_settled` remembers a year found finished (or
--    with nothing to disclose) together with a fingerprint of everything that decision read
--    (`crm.tov_year_fingerprint`). The nightly pass computes the fingerprint — one aggregate in
--    the database, no rates, no rows shipped — and re-reads the year only when it differs, when
--    the placement rules the marker was taken under have changed, or when the marker is more than
--    a week old.
--
-- 4. THE ERP'S PHARMACOVIGILANCE RETENTION CODE. The live gate, run against the ERP, found its
--    retention vocabulary one code ahead of this CRM's; `crm.retention_obligations()` is widened
--    to carry it (at the end of this file).

-- ---------------------------------------------------------------------------------------------
-- 1. An import that changed nothing.
-- ---------------------------------------------------------------------------------------------
-- A stored generated column: adding it rewrites the table without firing the frozen trigger
-- (which is BEFORE UPDATE), and it is derived from the counts, so no row could carry a value that
-- disagrees with them.
ALTER TABLE crm.contact_specialty_import
  ADD COLUMN changed_nothing boolean GENERATED ALWAYS AS (filed + changed = 0) STORED;

COMMENT ON COLUMN crm.contact_specialty_import.changed_nothing IS
  'True when the import filed and changed no doctor: every line was unchanged or refused (0290, docs/ADR-0029). Derived from the counts.';

-- ---------------------------------------------------------------------------------------------
-- 2. The facts a notice was written from.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.notification
  ADD COLUMN text_params jsonb
    CONSTRAINT notification_text_params_object CHECK (text_params IS NULL OR jsonb_typeof(text_params) = 'object');

COMMENT ON COLUMN crm.notification.text_params IS
  'The facts the subject and body were rendered from (packages/notify/src/notice-text.ts), so the inbox can render the notice in its reader''s current language (0290, docs/ADR-0029). NULL for a notice whose facts are not known; such a notice is shown as written.';

-- The inbox carries them. A changed result type needs the function dropped first.
DROP FUNCTION crm.notification_inbox(uuid, boolean, integer);

/** 0270's inbox, with the facts each notice was written from. */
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
  locale         text,
  text_params    jsonb
)
LANGUAGE sql STABLE AS $$
  SELECT n.id, n.kind, n.severity, n.subject, n.body, n.subject_table, n.subject_id,
         n.payload, n.created_at, n.read_at, n.locale, n.text_params
    FROM crm.notification n
   WHERE n.recipient_rep_profile_id = p_rep_profile_id
     AND (NOT p_unread_only OR n.read_at IS NULL)
   ORDER BY n.created_at DESC, n.id
   LIMIT greatest(1, least(p_limit, 200));
$$;

-- Recover the facts of the notices that already exist, where their payload holds them. Every value
-- is taken as text, as the code renders it; the inbox checks the result reproduces the stored words
-- before it ever uses it, so a value that differs (a rep renamed since, a quantity printed another
-- way) costs only the translation of that one notice. A function rather than a block so the rule
-- can be exercised by a test as well as run here; it touches only rows with no facts yet, under the
-- caller's tenant context, and answers how many it filled.
CREATE FUNCTION crm.recover_notice_text_params()
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  filled integer := 0;
  n_rows integer;
BEGIN
  -- A call plan submitted: the rep's name and the cycle are both in the payload.
  UPDATE crm.notification n
     SET text_params = jsonb_build_object('repName', n.payload->>'repDisplayName', 'cycleCode', n.payload->>'cycleCode')
   WHERE n.text_params IS NULL AND n.kind = 'call_plan_submitted'
     AND n.payload ? 'repDisplayName' AND n.payload ? 'cycleCode';
  GET DIAGNOSTICS n_rows = ROW_COUNT; filled := filled + n_rows;

  -- The warehouse issued stock: the lot and the quantity.
  UPDATE crm.notification n
     SET text_params = jsonb_build_object('quantity', n.payload->>'quantity', 'lotNumber', n.payload->>'lotNumber')
   WHERE n.text_params IS NULL AND n.kind = 'sample_issue_awaiting_receipt'
     AND n.payload ? 'quantity' AND n.payload ? 'lotNumber';
  GET DIAGNOSTICS n_rows = ROW_COUNT; filled := filled + n_rows;

  -- A transfer sent, and a transfer taken back: the lot, the quantity and the sending rep's name,
  -- which the payload points at by id.
  UPDATE crm.notification n
     SET text_params = jsonb_build_object('sender', rp.display_name, 'quantity', n.payload->>'quantity',
                                          'lotNumber', n.payload->>'lotNumber')
    FROM crm.rep_profile rp
   WHERE n.text_params IS NULL AND n.kind = 'sample_transfer_awaiting_acceptance'
     AND n.payload ? 'quantity' AND n.payload ? 'lotNumber'
     AND rp.tenant_id = n.tenant_id AND rp.id::text = n.payload->>'fromRepProfileId';
  GET DIAGNOSTICS n_rows = ROW_COUNT; filled := filled + n_rows;
  UPDATE crm.notification n
     SET text_params = jsonb_build_object('sender', rp.display_name, 'quantity', n.payload->>'quantity',
                                          'lotNumber', n.payload->>'lotNumber')
    FROM crm.rep_profile rp
   WHERE n.text_params IS NULL AND n.kind = 'sample_transfer_recalled'
     AND n.payload ? 'quantity' AND n.payload ? 'lotNumber'
     AND rp.tenant_id = n.tenant_id AND rp.id::text = n.payload->>'byRepProfileId';
  GET DIAGNOSTICS n_rows = ROW_COUNT; filled := filled + n_rows;

  -- A licence about to run out: the licence the payload names, and the days left counted from the
  -- day the notice was raised.
  UPDATE crm.notification n
     SET text_params = jsonb_build_object(
           'hcpName', l.hcp_name, 'licenceNumber', l.licence_number, 'issuingAuthority', l.issuing_authority,
           'validTo', n.payload->>'validTo',
           'daysLeft', ((n.payload->>'validTo')::date - (n.created_at AT TIME ZONE 'UTC')::date))
    FROM crm.hcp_licence l
   WHERE n.text_params IS NULL AND n.kind = 'hcp_licence_expiring'
     AND n.payload->>'validTo' ~ '^\d{4}-\d{2}-\d{2}$'
     AND l.tenant_id = n.tenant_id AND l.id::text = n.payload->>'licenceId';
  GET DIAGNOSTICS n_rows = ROW_COUNT; filled := filled + n_rows;

  -- A disclosure deadline: everything but the days left, which is counted from the day it was
  -- raised. A notice from before 0270 carried no `nationalFor`, and was always about the code's
  -- date, so its absence is an empty list.
  UPDATE crm.notification n
     SET text_params = jsonb_build_object(
           'year', (n.payload->>'year')::int,
           'deadline', n.payload->>'deadline',
           'daysLeft', ((n.payload->>'deadline')::date - (n.created_at AT TIME ZONE 'UTC')::date),
           'outstanding', n.payload->'outstanding',
           'unplaced', COALESCE((n.payload->>'unplaced')::int, 0),
           'finalCountries', COALESCE(n.payload->'finalCountries', '[]'::jsonb),
           'nationalFor', COALESCE(n.payload->'nationalFor', '[]'::jsonb))
   WHERE n.text_params IS NULL AND n.kind IN ('disclosure_deadline_approaching', 'disclosure_deadline_passed')
     AND n.payload->>'year' ~ '^\d{4}$' AND n.payload->>'deadline' ~ '^\d{4}-\d{2}-\d{2}$'
     AND jsonb_typeof(n.payload->'outstanding') = 'array'
     AND (n.payload->>'unplaced' IS NULL OR n.payload->>'unplaced' ~ '^\d+$');
  GET DIAGNOSTICS n_rows = ROW_COUNT; filled := filled + n_rows;

  RETURN filled;
END
$$;

COMMENT ON FUNCTION crm.recover_notice_text_params() IS
  'Fills crm.notification.text_params for the seven kinds whose payload holds every fact their text was written from (0290, docs/ADR-0029). Under the caller''s tenant context; touches only rows with no facts.';

-- One tenant at a time, because the table forces row security and a migration is no exception.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT tenant_id FROM crm.tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    PERFORM crm.recover_notice_text_params();
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. A disclosure year known to be settled.
-- ---------------------------------------------------------------------------------------------
/**
 * Everything the reminder's "is this year finished" reads, folded into one digest. Under the
 * caller's tenant context, like every read of these tables.
 *
 *   * every transfer of the year the disclosure reads, with what decides its category, its
 *     recipient and its country: the request's own category, payee and country, a claim's
 *     category treatment, a classification decided for it;
 *   * the country recorded for each recipient those transfers name, and the ERP account's;
 *   * the year's current final exports, by country and template;
 *   * the template each country publishes in.
 *
 * Not the rates, the amounts or the names: none of them decides which countries a year belongs to
 * or whether one is finished. A change to anything listed changes the digest, so a year marked
 * settled is read again the night after.
 */
CREATE FUNCTION crm.tov_year_fingerprint(p_year integer, p_claim_states text[])
RETURNS text LANGUAGE sql STABLE AS $$
  WITH lines AS (
    SELECT 'marketing' AS source, r.id::text AS id, r.erp_contact_id::text AS contact, r.erp_account_id::text AS account,
           concat_ws('|', 'm', r.id, r.erp_contact_id, r.erp_account_id, COALESCE(r.tov_category, '~'),
                     COALESCE(r.paid_to, '~'), COALESCE(r.hcp_country::text, '~'),
                     COALESCE(lc.treatment, '~'), COALESCE(lc.recipient, '~')) AS fact
      FROM crm.marketing_request r
      LEFT JOIN crm.tov_line_classification lc
        ON lc.tenant_id = r.tenant_id AND lc.source = 'marketing' AND lc.source_id = r.id
     WHERE r.state = 'completed' AND r.actual_on BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 12, 31)
    UNION ALL
    SELECT 'expense', c.id::text, c.erp_contact_id::text, c.erp_account_id::text,
           concat_ws('|', 'e', c.id, c.erp_contact_id, c.erp_account_id, COALESCE(t.treatment, '~'),
                     COALESCE(lc.treatment, '~'), COALESCE(lc.recipient, '~'))
      FROM crm.expense_claim c
      LEFT JOIN crm.tov_expense_treatment t ON t.tenant_id = c.tenant_id AND t.crm_category = c.crm_category
      LEFT JOIN crm.tov_line_classification lc
        ON lc.tenant_id = c.tenant_id AND lc.source = 'expense' AND lc.source_id = c.id
     WHERE c.erp_contact_id IS NOT NULL AND c.state = ANY (p_claim_states)
       AND c.incurred_on BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 12, 31)
       AND NOT EXISTS (SELECT 1 FROM crm.marketing_request x WHERE x.tenant_id = c.tenant_id AND x.expense_claim_id = c.id)
  ),
  facts AS (
    SELECT fact FROM lines
    UNION ALL
    SELECT concat_ws('|', 'r', rc.recipient_kind, COALESCE(rc.erp_contact_id::text, rc.erp_account_id::text),
                     COALESCE(rc.country::text, '~'))
      FROM crm.tov_recipient rc
     WHERE (rc.recipient_kind = 'hcp' AND rc.erp_contact_id::text IN (SELECT contact FROM lines))
        OR (rc.recipient_kind = 'hco' AND rc.erp_account_id::text IN (SELECT account FROM lines))
    UNION ALL
    SELECT concat_ws('|', 'a', a.erp_account_id, COALESCE(a.country::text, '~'))
      FROM crm.account_snapshot a
     WHERE a.erp_account_id::text IN (SELECT account FROM lines)
    UNION ALL
    SELECT concat_ws('|', 'f', d.country, d.template, d.id)
      FROM crm.tov_disclosure d
     WHERE d.reporting_year = p_year AND d.status = 'final'
       AND NOT EXISTS (SELECT 1 FROM crm.tov_disclosure s
                        WHERE s.tenant_id = d.tenant_id AND s.supersedes_id = d.id
                          AND s.template = d.template AND s.status = 'final')
    UNION ALL
    SELECT concat_ws('|', 's', s.country, s.template) FROM crm.tov_country_deadline s
  )
  SELECT md5(COALESCE(string_agg(fact, E'\n' ORDER BY fact), ''))
    FROM facts;
$$;

COMMENT ON FUNCTION crm.tov_year_fingerprint(integer, text[]) IS
  'A digest of everything the disclosure deadline reminder reads to decide whether a reporting year is finished (0290, docs/ADR-0029): the year''s transfers and what places them, their recipients'' and accounts'' countries, the current final exports and each country''s template.';

CREATE TABLE crm.tov_year_settled (
  tenant_id        uuid NOT NULL,
  reporting_year   integer NOT NULL CHECK (reporting_year BETWEEN 2015 AND 2100),
  outcome          text NOT NULL CHECK (outcome IN ('finished', 'nothing_to_disclose')),
  -- `crm.tov_year_fingerprint` when the year was last read in full and found settled.
  fingerprint      text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{32}$'),
  -- The placement rules the marker was taken under (packages/api/src/handlers/disclosure-deadline.ts):
  -- a deployment that changes them reads every year again.
  rules_version    integer NOT NULL CHECK (rules_version >= 1),
  countries        text[] NOT NULL DEFAULT '{}',
  final_countries  text[] NOT NULL DEFAULT '{}',
  -- When the year was last read in full.
  checked_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reporting_year),
  CONSTRAINT tov_year_settled_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.tov_year_settled');

COMMENT ON TABLE crm.tov_year_settled IS
  'A disclosure reporting year the deadline reminder last found finished or with nothing to disclose, with a fingerprint of what it read (0290, docs/ADR-0029). A cache: deleting a row costs one full read of that year.';

-- ---------------------------------------------------------------------------------------------
-- 4. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('tov_year_settled', 'erase', NULL, NULL, NULL, NULL, 'crm:0290', now())
ON CONFLICT (table_name) DO NOTHING;

-- ---------------------------------------------------------------------------
-- THE ERP'S PHARMACOVIGILANCE RETENTION CODE (docs/ADR-0029 §6).
--
-- Running the live gate against the ERP found its RETENTION_OBLIGATIONS one code ahead of this
-- CRM's: `pharmacovigilance_records` (the ERP's ADR-0615), for an individual case safety report
-- kept as long as the marketing authorisation lasts and after it, which no fixed number of years
-- states. It is added in the ERP's spelling and order; the function is widened, never narrowed,
-- so every row it already admits it still admits.
CREATE OR REPLACE FUNCTION crm.retention_obligations()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY[
    -- The ERP's, spelled as the ERP spells them.
    'tax_records_7y',
    'medical_records_10y',
    'audit_logs_3y',
    'financial_transactions_7y',
    'anti_money_laundering_5y',
    'ksa_vat_einvoices_6y',
    'uae_tax_records_5y',
    'egy_tax_records_5y',
    'pharmacovigilance_records',
    'none',
    -- This CRM's.
    'drug_sample_custody',
    'deletion_evidence'
  ];
$$;
