-- 0137_a_doctor_dispenses_through_a_pharmacy.sql
--
-- "This doctor's prescriptions are dispensed through these pharmacies" (docs/ADR-0013).
--
-- What a rep learns standing in a practice and nowhere else: the patients of this cardiologist
-- fill their scripts at the two pharmacies across the road, and the third one in the mall is where
-- stock runs out. It is a CRM fact — the ERP has no prescription data and should not — and it is
-- DATED, like every coverage fact in this schema since 0010: a link that ends is closed with a
-- date, never deleted, so a report on last quarter reads last quarter's links.
--
-- WHO MAY WRITE ONE. A rep who covers the doctor's account on the day the link starts, which for a
-- manager includes the team's accounts through the hierarchy (0011). Checked in the database for
-- 0013's reason: the API is one writer and the psql prompt is another.
--
-- THE SHARE IS AN ESTIMATE. `share_pct` is what the rep believes, written down so a manager can
-- read it; nothing sums it, and links for one doctor need not add to 100.

CREATE TABLE crm.prescriber_pharmacy_link (
  -- Minted on the device, so a link a rep records twice on a flaky connection is one link.
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  erp_account_id  crm.erp_record_id NOT NULL,
  erp_contact_id  crm.erp_record_id,
  -- One text key for "this doctor", so the overlap rule below is a plain exclusion.
  prescriber_key  text GENERATED ALWAYS AS (erp_account_id::text || ':' || COALESCE(erp_contact_id::text, '')) STORED,
  pharmacy_id     uuid NOT NULL,
  share_pct       numeric(5,2) CHECK (share_pct IS NULL OR share_pct BETWEEN 0 AND 100),
  note            text CHECK (note IS NULL OR length(trim(note)) BETWEEN 1 AND 1000),
  valid_from      date NOT NULL,
  valid_to        date,
  created_by      uuid NOT NULL,
  ended_by        uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prescriber_pharmacy_link_dates CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT prescriber_pharmacy_link_ended CHECK ((valid_to IS NULL) = (ended_by IS NULL)),
  CONSTRAINT prescriber_pharmacy_link_pharmacy_id_fkey
    FOREIGN KEY (tenant_id, pharmacy_id) REFERENCES crm.pharmacy (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT prescriber_pharmacy_link_created_by_fkey
    FOREIGN KEY (tenant_id, created_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT prescriber_pharmacy_link_ended_by_fkey
    FOREIGN KEY (tenant_id, ended_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT prescriber_pharmacy_link_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

-- One open period per doctor and pharmacy: two overlapping links would count the pair twice.
ALTER TABLE crm.prescriber_pharmacy_link ADD CONSTRAINT prescriber_pharmacy_link_no_overlap
  EXCLUDE USING gist (
    tenant_id WITH =,
    prescriber_key WITH =,
    pharmacy_id WITH =,
    daterange(valid_from, valid_to, '[)') WITH &&
  );

CREATE INDEX idx_prescriber_pharmacy_link_account ON crm.prescriber_pharmacy_link (tenant_id, erp_account_id, valid_from);
CREATE INDEX idx_prescriber_pharmacy_link_pharmacy ON crm.prescriber_pharmacy_link (tenant_id, pharmacy_id, valid_from);

SELECT crm.apply_tenant_isolation('crm.prescriber_pharmacy_link');

/**
 * A link is written by somebody who covers the doctor, to a pharmacy in use, and afterwards only
 * ENDED: the end date is set once, by somebody who covers the doctor then, and nothing else moves.
 * A changed estimate is an ended link and a new one, so a report on any date reads what was
 * believed on that date.
 */
CREATE OR REPLACE FUNCTION crm.prescriber_pharmacy_link_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ph_status text;
  ph_creator uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'pharmacy-link-not-deletable: a link is ended with a date, never deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT crm.rep_can_see_account(NEW.created_by, NEW.erp_account_id::text, NEW.valid_from) THEN
      RAISE EXCEPTION 'pharmacy-link-outside-territory: % did not cover account % on %',
        NEW.created_by, NEW.erp_account_id, NEW.valid_from
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT status, created_by INTO ph_status, ph_creator FROM crm.pharmacy
     WHERE tenant_id = NEW.tenant_id AND id = NEW.pharmacy_id;
    -- A pending pharmacy is linkable by the rep who found it, so the link is not lost while a
    -- manager confirms the pharmacy; by nobody else, who would be linking to an unconfirmed row.
    IF ph_status IS NULL OR NOT (ph_status = 'active' OR (ph_status = 'pending' AND ph_creator = NEW.created_by)) THEN
      RAISE EXCEPTION 'pharmacy-link-pharmacy: a doctor is linked to a pharmacy in use (this one is %)', COALESCE(ph_status, 'unknown')
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.valid_to IS NOT NULL THEN
      RAISE EXCEPTION 'pharmacy-link-born-open: a link starts open and is ended afterwards' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.erp_account_id, NEW.erp_contact_id, NEW.pharmacy_id, NEW.share_pct, NEW.note,
      NEW.valid_from, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.erp_account_id, OLD.erp_contact_id, OLD.pharmacy_id, OLD.share_pct, OLD.note,
      OLD.valid_from, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'pharmacy-link-fixed: a link is ended and recorded again, not edited'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.valid_to IS NOT NULL THEN
    RAISE EXCEPTION 'pharmacy-link-ended: this link ended on % already', OLD.valid_to
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.valid_to IS NOT NULL AND NOT crm.rep_can_see_account(NEW.ended_by, NEW.erp_account_id::text, CURRENT_DATE) THEN
    RAISE EXCEPTION 'pharmacy-link-outside-territory: % does not cover account % today', NEW.ended_by, NEW.erp_account_id
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER prescriber_pharmacy_link_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.prescriber_pharmacy_link
  FOR EACH ROW EXECUTE FUNCTION crm.prescriber_pharmacy_link_guard();

COMMENT ON TABLE crm.prescriber_pharmacy_link IS
  'Which pharmacies dispense a doctor''s prescriptions, dated (0137). Written by a rep covering the doctor; ended, never edited or deleted.';

-- ERASE with the tenant: a statement about where a practice''s patients fill prescriptions, made by
-- the company's own reps, naming no patient.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('prescriber_pharmacy_link', 'erase', NULL, NULL, NULL, NULL, 'crm:0137', now())
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('prescriber_pharmacy_link', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'The account of the doctor whose prescriptions a pharmacy dispenses (0137). An orphan is an account the ERP stopped publishing; the link history stays.', 'crm:0137'),
  ('prescriber_pharmacy_link', 'erp_contact_id', 'reference', 'Contact', NULL, NULL,
   'Contacts are not mirrored, so the doctor named within an account cannot be checked against a snapshot.',
   'The doctor at the account, when the link is about one doctor rather than the practice (0137).', 'crm:0137')
ON CONFLICT (source_table, source_column) DO NOTHING;
