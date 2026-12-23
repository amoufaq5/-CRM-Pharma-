-- 0210_transfers_of_value_disclosure.sql
--
-- The yearly disclosure of transfers of value to healthcare professionals and organisations
-- (docs/ADR-0021), closing ADR-0015's "Disclosure export is not built; the fields it needs are
-- recorded".
--
-- WHAT IS DISCLOSED. The EFPIA Disclosure Code (2014, Sections 1.01–3.05; carried into Article 23
-- and Annex A of the 2019 EFPIA Code) asks a company to publish, once a year and per country of
-- principal practice, what it transferred to each healthcare professional (HCP) and healthcare
-- organisation (HCO): donations and grants (HCOs only), contributions to the costs of events
-- (sponsorship agreements — HCOs only — registration fees, travel and accommodation) and fees for
-- service and consultancy (the fee and its related expenses, as two amounts). An HCP who has not
-- consented to being named is disclosed in an aggregate row instead (Section 3.02). Medical
-- samples, meals and drinks and items of medical utility are outside the obligation (Section 1.02).
-- The CRM already records the transfers: a completed marketing request carries its EFPIA category,
-- whom it was paid to and the doctor's country (0146), and an expense claim names the doctor it was
-- spent on (0079). This migration adds what the CRM did not hold:
--
--   1. CONSENT, per doctor and reporting year — append-only, the latest decision decides, no record
--      means no consent. An HCO is a legal person and is always disclosed by name.
--   2. RECIPIENT DETAILS — the city, address, country and national identifier the template asks for
--      and the ERP's `Contact` and `Account` do not carry (the account mirror holds a country only).
--   3. EXPENSE TREATMENT — which disclosure category, if any, a company's expense category falls in.
--      An expense category is the company's own word (0006), so nothing can map it but the company.
--   4. LINE CLASSIFICATION — compliance's decision about one transfer the record cannot classify on
--      its own: a request filed as `other`, a grant recorded as paid to a doctor, a line that is not
--      a transfer at all. A request is frozen once filed (0146), so its category cannot be edited;
--      the decision is kept beside it, attributed, rather than in it.
--   5. THE EXPORT ITSELF — computed and stored as a draft, approved by a second person, and then
--      immutable. A correction is a new export that names the one it supersedes.

-- ---------------------------------------------------------------------------------------------
-- 1. Consent.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.tov_consent (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  erp_contact_id      crm.erp_record_id NOT NULL,
  hcp_name            text NOT NULL CHECK (length(hcp_name) BETWEEN 1 AND 200 AND hcp_name = btrim(hcp_name)),
  -- The calendar year the decision covers. EFPIA's reporting period is a calendar year (Section
  -- 2.01) and a doctor withdrawing consent moves the whole year into the aggregate (all of a
  -- recipient's transfers in a year are named, or none are).
  reporting_year      integer NOT NULL CHECK (reporting_year BETWEEN 2015 AND 2100),
  decision            text NOT NULL CHECK (decision IN ('granted', 'refused', 'withdrawn')),
  -- Where the signed consent is: a form number, a scan's file name, a contract clause. Required for
  -- a grant — "the doctor agreed" without where is not evidence anybody can produce.
  evidence_reference  text CHECK (evidence_reference IS NULL OR length(btrim(evidence_reference)) BETWEEN 1 AND 300),
  reason              text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 1000),
  recorded_by         uuid NOT NULL,
  recorded_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT tov_consent_grant_has_evidence CHECK (decision <> 'granted' OR evidence_reference IS NOT NULL),
  CONSTRAINT tov_consent_recorded_by_fkey
    FOREIGN KEY (tenant_id, recorded_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT tov_consent_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_tov_consent_contact ON crm.tov_consent (tenant_id, erp_contact_id, reporting_year, recorded_at DESC);
SELECT crm.apply_tenant_isolation('crm.tov_consent');

COMMENT ON TABLE crm.tov_consent IS
  'Consent to individual disclosure of transfers of value, per doctor and calendar year (0210, docs/ADR-0021). Append-only: the latest decision decides; no decision means the doctor is disclosed in the aggregate.';

/** The decision in force for a doctor and a year: `granted`, `refused`, `withdrawn`, or NULL. */
CREATE OR REPLACE FUNCTION crm.tov_consent_decision(p_contact text, p_year integer)
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT c.decision FROM crm.tov_consent c
   WHERE c.erp_contact_id = p_contact AND c.reporting_year = p_year
   ORDER BY c.recorded_at DESC, c.id DESC
   LIMIT 1;
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Recipient details.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.tov_recipient (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  recipient_kind      text NOT NULL CHECK (recipient_kind IN ('hcp', 'hco')),
  -- Exactly one, by kind: a doctor is an ERP Contact, an organisation an ERP Account.
  erp_contact_id      crm.erp_record_id,
  erp_account_id      crm.erp_record_id,
  -- The name to publish, when it should not be the mirror's (a registered legal name, a name the
  -- ERP withholds from the CRM). NULL: the mirror's name, or the name the rep typed.
  full_name           text CHECK (full_name IS NULL OR (length(full_name) BETWEEN 1 AND 200 AND full_name = btrim(full_name))),
  city                text CHECK (city IS NULL OR (length(city) BETWEEN 1 AND 120 AND city = btrim(city))),
  -- ISO 3166-1 alpha-2. Wins over the account mirror's country; a marketing request's own
  -- `hcp_country`, recorded with the transfer, wins over this.
  country             char(2) CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),
  address             text CHECK (address IS NULL OR (length(address) BETWEEN 1 AND 400 AND address = btrim(address))),
  -- "Unique country identifier" in the template: a licence or registration number. Optional there.
  unique_identifier   text CHECK (unique_identifier IS NULL OR (length(unique_identifier) BETWEEN 1 AND 64 AND unique_identifier = btrim(unique_identifier))),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tov_recipient_one_id CHECK (
    (recipient_kind = 'hcp' AND erp_contact_id IS NOT NULL AND erp_account_id IS NULL)
    OR (recipient_kind = 'hco' AND erp_account_id IS NOT NULL AND erp_contact_id IS NULL)),
  CONSTRAINT tov_recipient_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX uq_tov_recipient_hcp ON crm.tov_recipient (tenant_id, erp_contact_id) WHERE recipient_kind = 'hcp';
CREATE UNIQUE INDEX uq_tov_recipient_hco ON crm.tov_recipient (tenant_id, erp_account_id) WHERE recipient_kind = 'hco';
SELECT crm.apply_tenant_isolation('crm.tov_recipient');
SELECT crm.require_config_attribution('crm.tov_recipient');

-- ---------------------------------------------------------------------------------------------
-- 3. Expense treatment.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.tov_expense_treatment (
  tenant_id     uuid NOT NULL,
  crm_category  text NOT NULL CHECK (length(crm_category) BETWEEN 1 AND 100),
  treatment     text NOT NULL CHECK (treatment IN (
                  'event_registration',
                  'event_travel_accommodation',
                  'fee_for_service',
                  'fee_for_service_expenses',
                  -- Outside the obligation (EFPIA Disclosure Code Section 1.02): kept apart so the
                  -- methodological note can say what was left out and why.
                  'excluded_meal',
                  'excluded_other')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, crm_category),
  CONSTRAINT tov_expense_treatment_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.tov_expense_treatment');
SELECT crm.require_config_attribution('crm.tov_expense_treatment');

-- ---------------------------------------------------------------------------------------------
-- 4. Line classification.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.tov_line_classification (
  tenant_id     uuid NOT NULL,
  source        text NOT NULL CHECK (source IN ('marketing', 'expense')),
  -- The marketing request's or the expense claim's id. Shaped rather than referenced: the two
  -- sources are different tables, and a classification of a row that is later erased with its
  -- tenant goes with the tenant.
  source_id     uuid NOT NULL,
  treatment     text NOT NULL CHECK (treatment IN (
                  'record',                -- use what the record says (withdraws an earlier decision)
                  'donation_grant',
                  'event_sponsorship',
                  'event_registration',
                  'event_travel_accommodation',
                  'fee_for_service',
                  'fee_for_service_expenses',
                  'excluded')),
  -- Whom to disclose it against, for a category both may receive. Grants and sponsorship are
  -- always an organisation's; registration and travel always the doctor's (Section 3.03).
  recipient     text CHECK (recipient IS NULL OR recipient IN ('hcp', 'hco')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source, source_id),
  CONSTRAINT tov_line_classification_recipient CHECK (
    (treatment IN ('fee_for_service', 'fee_for_service_expenses')) = (recipient IS NOT NULL)),
  CONSTRAINT tov_line_classification_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.tov_line_classification');
SELECT crm.require_config_attribution('crm.tov_line_classification');

-- ---------------------------------------------------------------------------------------------
-- 5. The export.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.tov_disclosure (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  reporting_year      integer NOT NULL CHECK (reporting_year BETWEEN 2015 AND 2100),
  country             char(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  currency            char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  template            text NOT NULL DEFAULT 'efpia' CHECK (template IN ('efpia')),
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'final', 'discarded')),

  prepared_by         uuid NOT NULL,
  prepared_at         timestamptz NOT NULL DEFAULT clock_timestamp(),

  -- Research and development transfers are disclosed in aggregate (Section 3.04) and the CRM
  -- records none: they come from the company's R&D systems, entered with where they came from.
  -- NULL: not stated, which blocks approval — a blank is not a zero.
  rd_amount           numeric(14,2) CHECK (rd_amount IS NULL OR rd_amount >= 0),
  rd_source           text CHECK (rd_source IS NULL OR length(btrim(rd_source)) BETWEEN 3 AND 300),

  -- WHAT WAS PREPARED, stored rather than recomputed: the approver approves these bytes. The CSV
  -- is the published file; `content` is the same figures for a screen; the digest is of the CSV.
  content             jsonb NOT NULL,
  csv                 text NOT NULL,
  content_sha256      text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  -- Issues that must be resolved before the export may be final (a line with no rate, no
  -- country, no category; a named recipient with no city or address; R&D not stated).
  blocking_issues     integer NOT NULL CHECK (blocking_issues >= 0),

  approved_by         uuid,
  approved_at         timestamptz,
  approval_note       text CHECK (approval_note IS NULL OR length(btrim(approval_note)) BETWEEN 3 AND 1000),

  discarded_by        uuid,
  discarded_at        timestamptz,
  discard_reason      text CHECK (discard_reason IS NULL OR length(btrim(discard_reason)) BETWEEN 10 AND 1000),

  -- A correction of a published disclosure: the final export it replaces, and why.
  supersedes_id       uuid,
  supersede_reason    text CHECK (supersede_reason IS NULL OR length(btrim(supersede_reason)) BETWEEN 10 AND 1000),

  CONSTRAINT tov_disclosure_rd_pair CHECK ((rd_amount IS NULL) = (rd_source IS NULL)),
  CONSTRAINT tov_disclosure_final_fields CHECK (
    (status = 'final') = (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CONSTRAINT tov_disclosure_discarded_fields CHECK (
    (status = 'discarded') = (discarded_by IS NOT NULL AND discarded_at IS NOT NULL AND discard_reason IS NOT NULL)),
  -- Four eyes, in the table: whoever prepared the export does not approve it.
  CONSTRAINT tov_disclosure_four_eyes CHECK (approved_by IS NULL OR approved_by <> prepared_by),
  CONSTRAINT tov_disclosure_final_is_complete CHECK (
    status <> 'final' OR (blocking_issues = 0 AND rd_amount IS NOT NULL)),
  CONSTRAINT tov_disclosure_supersede_pair CHECK ((supersedes_id IS NULL) = (supersede_reason IS NULL)),
  CONSTRAINT tov_disclosure_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT tov_disclosure_supersedes_id_fkey
    FOREIGN KEY (tenant_id, supersedes_id) REFERENCES crm.tov_disclosure (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT tov_disclosure_prepared_by_fkey
    FOREIGN KEY (tenant_id, prepared_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT tov_disclosure_approved_by_fkey
    FOREIGN KEY (tenant_id, approved_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT tov_disclosure_discarded_by_fkey
    FOREIGN KEY (tenant_id, discarded_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT tov_disclosure_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

-- One first publication per year, country and template, and each publication superseded at most
-- once: so the current disclosure is always exactly one row, and two approvals racing cannot both
-- become it.
CREATE UNIQUE INDEX uq_tov_disclosure_first_final
  ON crm.tov_disclosure (tenant_id, reporting_year, country, template)
  WHERE status = 'final' AND supersedes_id IS NULL;
CREATE UNIQUE INDEX uq_tov_disclosure_superseded_once
  ON crm.tov_disclosure (tenant_id, supersedes_id)
  WHERE status = 'final' AND supersedes_id IS NOT NULL;
CREATE INDEX idx_tov_disclosure_year ON crm.tov_disclosure (tenant_id, reporting_year, country, prepared_at DESC);
SELECT crm.apply_tenant_isolation('crm.tov_disclosure');

COMMENT ON TABLE crm.tov_disclosure IS
  'Transfers-of-value disclosure exports, per year, country and template (0210, docs/ADR-0021). A draft is approved by a second person and is then immutable; a correction is a new export superseding it.';

/**
 * What may change, and when.
 *
 * A draft may become final (approved) or discarded, and nothing else about it moves: what was
 * prepared is what is approved. A final or discarded export never changes. Becoming final checks
 * what it supersedes: a year and country that already has a current final export may only gain one
 * that names it, and a first publication names nothing. Deleting is refused, except the erasure of
 * a tenant the ERP deleted.
 */
CREATE OR REPLACE FUNCTION crm.tov_disclosure_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  current_final uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM crm.tenant t WHERE t.tenant_id = OLD.tenant_id AND t.status = 'erp_deleted') THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'tov-disclosure-immutable: a disclosure export is never deleted; discard a draft or supersede a final one'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'tov-disclosure-immutable: export % is % and cannot change; prepare a new export that supersedes it', OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF (NEW.tenant_id, NEW.reporting_year, NEW.country, NEW.currency, NEW.template, NEW.prepared_by, NEW.prepared_at,
      NEW.rd_amount, NEW.rd_source, NEW.content, NEW.csv, NEW.content_sha256, NEW.blocking_issues,
      NEW.supersedes_id, NEW.supersede_reason)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.reporting_year, OLD.country, OLD.currency, OLD.template, OLD.prepared_by, OLD.prepared_at,
      OLD.rd_amount, OLD.rd_source, OLD.content, OLD.csv, OLD.content_sha256, OLD.blocking_issues,
      OLD.supersedes_id, OLD.supersede_reason) THEN
    RAISE EXCEPTION 'tov-disclosure-immutable: what a draft holds is fixed when it is prepared; prepare a new one'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status = 'final' THEN
    -- Serialise approvals of one year and country, so the check below reads a settled answer.
    PERFORM pg_advisory_xact_lock(hashtextextended('tov_disclosure:' || NEW.tenant_id::text || ':' ||
                                                   NEW.reporting_year::text || ':' || NEW.country || ':' || NEW.template, 0));
    SELECT d.id INTO current_final
      FROM crm.tov_disclosure d
     WHERE d.tenant_id = NEW.tenant_id AND d.reporting_year = NEW.reporting_year
       AND d.country = NEW.country AND d.template = NEW.template AND d.status = 'final'
       AND NOT EXISTS (SELECT 1 FROM crm.tov_disclosure s
                        WHERE s.tenant_id = d.tenant_id AND s.supersedes_id = d.id AND s.status = 'final');
    IF current_final IS NULL AND NEW.supersedes_id IS NOT NULL THEN
      RAISE EXCEPTION 'tov-disclosure-supersede: export % names a disclosure to supersede, but % % has no final disclosure', NEW.id, NEW.country, NEW.reporting_year
        USING ERRCODE = 'check_violation';
    END IF;
    IF current_final IS NOT NULL AND NEW.supersedes_id IS DISTINCT FROM current_final THEN
      RAISE EXCEPTION 'tov-disclosure-supersede: % % already has a final disclosure (%); a new one must supersede it', NEW.country, NEW.reporting_year, current_final
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tov_disclosure_guard
  BEFORE UPDATE OR DELETE ON crm.tov_disclosure
  FOR EACH ROW EXECUTE FUNCTION crm.tov_disclosure_guard();

-- ---------------------------------------------------------------------------------------------
-- 6. Every act on an export, with who and when.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.tov_disclosure_event (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  disclosure_id   uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('prepared', 'approved', 'discarded', 'downloaded')),
  actor           uuid NOT NULL,
  -- The format of a download, or the note of an approval or a discard.
  detail          text CHECK (detail IS NULL OR length(detail) BETWEEN 1 AND 1000),
  content_sha256  text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT tov_disclosure_event_disclosure_id_fkey
    FOREIGN KEY (tenant_id, disclosure_id) REFERENCES crm.tov_disclosure (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT tov_disclosure_event_actor_fkey
    FOREIGN KEY (tenant_id, actor) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT tov_disclosure_event_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_tov_disclosure_event ON crm.tov_disclosure_event (tenant_id, disclosure_id, at);
SELECT crm.apply_tenant_isolation('crm.tov_disclosure_event');

/** Consent and the export's history are append-only; only the erasure of a tenant the ERP deleted removes them. */
CREATE OR REPLACE FUNCTION crm.tov_history_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND EXISTS (SELECT 1 FROM crm.tenant t WHERE t.tenant_id = OLD.tenant_id AND t.status = 'erp_deleted') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'tov-history: % is append-only; record a new decision instead', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER tov_consent_immutable
  BEFORE UPDATE OR DELETE ON crm.tov_consent
  FOR EACH ROW EXECUTE FUNCTION crm.tov_history_immutable();
CREATE TRIGGER tov_disclosure_event_immutable
  BEFORE UPDATE OR DELETE ON crm.tov_disclosure_event
  FOR EACH ROW EXECUTE FUNCTION crm.tov_history_immutable();

-- ---------------------------------------------------------------------------------------------
-- 7. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('tov_consent',             'erase', NULL, NULL, NULL, NULL, 'crm:0210', now()),
       ('tov_recipient',           'erase', NULL, NULL, NULL, NULL, 'crm:0210', now()),
       ('tov_expense_treatment',   'erase', NULL, NULL, NULL, NULL, 'crm:0210', now()),
       ('tov_line_classification', 'erase', NULL, NULL, NULL, NULL, 'crm:0210', now()),
       ('tov_disclosure',          'erase', NULL, NULL, NULL, NULL, 'crm:0210', now()),
       ('tov_disclosure_event',    'erase', NULL, NULL, NULL, NULL, 'crm:0210', now())
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('tov_consent', 'erp_contact_id', 'reference', 'Contact', 'contact_snapshot', 'erp_contact_id', NULL,
   'The doctor a disclosure consent decision is about (0210). An orphan is a decision about a contact the ERP stopped publishing; it stays, because the decision is evidence.', 'crm:0210'),
  ('tov_recipient', 'erp_contact_id', 'reference', 'Contact', 'contact_snapshot', 'erp_contact_id', NULL,
   'A doctor''s disclosure details (0210): city, address, country and identifier the ERP does not carry.', 'crm:0210'),
  ('tov_recipient', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'An organisation''s disclosure details (0210).', 'crm:0210')
ON CONFLICT (source_table, source_column) DO NOTHING;
