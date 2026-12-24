-- 0226_doctors_and_places_follow_ups.sql
--
-- Doctors and places: the follow-ups ADR-0017 and ADR-0020 left open (docs/ADR-0022).
--
-- 1. A DOCTOR'S SPECIALTY, OWNED BY THE CRM. The ERP's `Contact` has no specialty field, so the
--    doctor list has shown `title`. The CRM now keeps one, the way it keeps the therapeutic
--    taxonomy (0094): a company-wide controlled list in English and Arabic
--    (`crm.doctor_specialty`), and which entry each doctor is filed under
--    (`crm.contact_specialty`). Both are attributed through 0061 — every write names who made it
--    and why, and lands in `crm.config_change` — and entries are retired rather than deleted (no
--    route deletes one, and the reference refuses deleting one a doctor is filed under), so a
--    doctor filed under an entry that was later retired still reads.
--
-- 2. A PROPOSED MOVE KEEPS ITS CAPTURE TIME. 0200 gave a pin captured offline the device's
--    capture time; a proposal to MOVE a pin, queued the same way, was still dated when it
--    arrived. `crm.place_location_change.captured_at` is that time, under 0200's two rules: the
--    API clamps a fast device clock to the server's now, and this guard refuses a direct write
--    more than five minutes ahead. `proposed_at` keeps saying when the server received it.
--
-- 3. A PHARMACY'S FACTS ARE CORRECTED WITH A REASON. `PATCH /v1/admin/pharmacies/:id` changed a
--    pharmacy's name, phone or ERP customer and recorded only `updated_at`. A correction now goes
--    through 0061's recorder: a trigger fires when a fact moves (or the pharmacy is closed), and
--    refuses the write unless an attribution block names who and why. A rep adding a pharmacy and
--    a manager deciding one do not fire it — those are already records with their own author
--    (`created_by`, `decided_by` and `decision_reason`).

-- ---------------------------------------------------------------------------------------------
-- 1. Specialties.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.doctor_specialty (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  -- A short code an export can carry (`CARDIO`), unique per tenant; the taxonomy's shape (0094).
  code        text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
  -- Both languages the field app ships in, required, for 0094's reason: an Arabic screen must not
  -- meet an English specialty, and a missing translation is refused here, not found on a device.
  name_en     text NOT NULL CHECK (length(trim(name_en)) BETWEEN 1 AND 120),
  name_ar     text NOT NULL CHECK (length(trim(name_ar)) BETWEEN 1 AND 120),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT doctor_specialty_tenant_key UNIQUE (tenant_id, id),
  CONSTRAINT doctor_specialty_code_key UNIQUE (tenant_id, code),
  CONSTRAINT doctor_specialty_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.doctor_specialty');
SELECT crm.require_config_attribution('crm.doctor_specialty');

CREATE TABLE crm.contact_specialty (
  tenant_id       uuid NOT NULL,
  -- No FK, as everywhere an ERP record is named (ADR-0001 item 3); registered below, and asked
  -- against the contact mirror by the guard once the mirror has synced (0170's rule).
  erp_contact_id  crm.erp_record_id NOT NULL,
  -- NULL is "no specialty, on purpose": the row is the record that somebody cleared it.
  specialty_id    uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, erp_contact_id),
  CONSTRAINT contact_specialty_specialty_id_fkey
    FOREIGN KEY (tenant_id, specialty_id) REFERENCES crm.doctor_specialty (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT contact_specialty_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_contact_specialty_specialty ON crm.contact_specialty (tenant_id, specialty_id);

SELECT crm.apply_tenant_isolation('crm.contact_specialty');
SELECT crm.require_config_attribution('crm.contact_specialty');

/**
 * A doctor is filed under an entry in use, and is a doctor the CRM has read.
 *
 * The entry: asked only when the filing changes, so a doctor filed under an entry retired later
 * keeps reading (0094's `taxonomy_parent_active`). The doctor: `crm.contact_verdict` (0170), which
 * refuses nothing before the mirror's first sync — a typo and a doctor not read yet cannot be told
 * apart then — and refuses an id the synced mirror does not hold.
 */
CREATE OR REPLACE FUNCTION crm.contact_specialty_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  synced_at  timestamptz;
  active_now boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.erp_contact_id IS DISTINCT FROM OLD.erp_contact_id THEN
    RAISE EXCEPTION 'contact-specialty-contact-fixed: which doctor a filing is for is fixed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.specialty_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.specialty_id IS DISTINCT FROM OLD.specialty_id) THEN
    SELECT s.active INTO active_now
      FROM crm.doctor_specialty s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.specialty_id;
    IF active_now IS NULL THEN
      RAISE EXCEPTION 'contact-specialty-unknown: % is not on this company''s specialty list', NEW.specialty_id
        USING ERRCODE = 'foreign_key_violation';
    ELSIF NOT active_now THEN
      RAISE EXCEPTION 'contact-specialty-retired: a doctor cannot be filed under a retired specialty'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' AND crm.contact_verdict(NEW.tenant_id, NEW.erp_contact_id::text, NULL) = 'not_in_mirror' THEN
    SELECT f.last_success_at INTO synced_at
      FROM crm.snapshot_freshness f WHERE f.tenant_id = NEW.tenant_id AND f.snapshot = 'contact';
    RAISE EXCEPTION
      'named-contact: % is not a contact the ERP has published to the CRM (contacts last synced %) — pick the doctor from the list, or wait for the next contact refresh',
      NEW.erp_contact_id, to_char(synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"')
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER contact_specialty_guard
  BEFORE INSERT OR UPDATE ON crm.contact_specialty
  FOR EACH ROW EXECUTE FUNCTION crm.contact_specialty_guard();

CREATE OR REPLACE FUNCTION crm.doctor_specialty_touch()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.code IS DISTINCT FROM OLD.code THEN
    RAISE EXCEPTION 'doctor-specialty-code-fixed: a specialty''s code is what an export carries; add a new one instead'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- DELETE is not guarded, for 0061's reason: a tenant erasure removes these rows with a plain
-- statement (`crm.data_disposition` says `erase`). Nothing else deletes one; the API retires.
CREATE TRIGGER doctor_specialty_touch
  BEFORE INSERT OR UPDATE ON crm.doctor_specialty
  FOR EACH ROW EXECUTE FUNCTION crm.doctor_specialty_touch();

COMMENT ON TABLE crm.doctor_specialty IS
  'The company''s list of doctor specialties, in English and Arabic (0226, docs/ADR-0022). Retired with active = false, never deleted; every write attributed (0061).';
COMMENT ON TABLE crm.contact_specialty IS
  'Which specialty each ERP contact is filed under (0226). specialty_id NULL is a deliberate clearing; every write attributed (0061).';

-- ---------------------------------------------------------------------------------------------
-- 2. A proposed move keeps its capture time.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.place_location_change ADD COLUMN captured_at timestamptz;

-- A proposal written before this migration was captured when it arrived, as far as anything
-- recorded says: the API had no capture time to keep. One tenant at a time, because the table
-- forces row security and a migration is no exception.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT tenant_id FROM crm.tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    UPDATE crm.place_location_change SET captured_at = proposed_at WHERE captured_at IS NULL;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;

ALTER TABLE crm.place_location_change ALTER COLUMN captured_at SET DEFAULT now();
ALTER TABLE crm.place_location_change ALTER COLUMN captured_at SET NOT NULL;

COMMENT ON COLUMN crm.place_location_change.captured_at IS
  'When the proposer captured the new point, by the device''s clock clamped to the server''s (0226). Later than proposed_at never; earlier for a move proposed offline. Proposals before 0226 carry proposed_at.';

/**
 * 0135's guard, with 0226's rule: the capture time is part of what a proposal IS, and a proposal
 * cannot have been captured after it reached the server (0200's five-minute fence on a pin).
 */
CREATE OR REPLACE FUNCTION crm.place_location_change_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'place-change-not-deletable: a proposal is withdrawn or rejected, never deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'place-change-born-pending: a proposal starts pending' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.captured_at > now() + interval '5 minutes' THEN
      RAISE EXCEPTION 'place-change-captured-future: a proposed move cannot have been captured after it reached the server (check the device''s clock)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM crm.place_location_change c
                WHERE c.tenant_id = NEW.tenant_id AND c.place_location_id = NEW.place_location_id
                  AND c.status = 'pending') THEN
      RAISE EXCEPTION 'place-change-pending: this place already has a proposed change waiting for a decision'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.place_location_id, NEW.latitude, NEW.longitude, NEW.accuracy_m, NEW.address,
      NEW.distance_moved_m, NEW.reason, NEW.proposed_by, NEW.proposed_at, NEW.captured_at)
     IS DISTINCT FROM
     (OLD.id, OLD.place_location_id, OLD.latitude, OLD.longitude, OLD.accuracy_m, OLD.address,
      OLD.distance_moved_m, OLD.reason, OLD.proposed_by, OLD.proposed_at, OLD.captured_at) THEN
    RAISE EXCEPTION 'place-change-fixed: a proposal is not edited; withdraw it and propose again'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'pending' THEN
    IF (NEW.status, NEW.decided_by, NEW.decided_at, NEW.decision_reason)
       IS DISTINCT FROM (OLD.status, OLD.decided_by, OLD.decided_at, OLD.decision_reason)
       OR (OLD.applied_at IS NOT NULL AND NEW.applied_at IS DISTINCT FROM OLD.applied_at) THEN
      RAISE EXCEPTION 'place-change-decided: this proposal was % already', OLD.status
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'withdrawn' THEN
    IF NEW.decided_by IS NOT NULL THEN
      RAISE EXCEPTION 'place-change-withdraw: only the proposer withdraws, and a withdrawal names no decider'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status IN ('approved', 'rejected') THEN
    IF NEW.decided_by = NEW.proposed_by
       OR NOT (crm.rep_can_supervise(NEW.decided_by, NEW.proposed_by, CURRENT_DATE)
               OR crm.rep_has_role(NEW.decided_by, 'administrator', CURRENT_DATE)) THEN
      RAISE EXCEPTION 'place-change-decider: a moved pin is decided by somebody who supervises the proposer, or an administrator — never by the proposer'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. A pharmacy's facts are corrected with a reason.
-- ---------------------------------------------------------------------------------------------
-- 0061's own recorder, attached with a WHEN clause rather than through
-- `crm.require_config_attribution`, because that helper attaches to every INSERT and UPDATE and
-- this table has two writers that are already records with an author: a rep adding a pharmacy
-- (`created_by`) and a manager deciding one (`decided_by`, `decision_reason`). Only a correction
-- of what the register says about the pharmacy, or its closure, is a configuration change.
CREATE TRIGGER pharmacy_fact_attribution
  AFTER UPDATE ON crm.pharmacy
  FOR EACH ROW
  WHEN ((OLD.name, OLD.licence_number, OLD.chain, OLD.phone, OLD.address, OLD.city, OLD.erp_account_id)
          IS DISTINCT FROM
        (NEW.name, NEW.licence_number, NEW.chain, NEW.phone, NEW.address, NEW.city, NEW.erp_account_id)
        OR (NEW.status = 'closed' AND OLD.status <> 'closed'))
  EXECUTE FUNCTION crm.record_config_change();

-- ---------------------------------------------------------------------------------------------
-- 4. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('doctor_specialty', 'erase', NULL, NULL, NULL, NULL, 'crm:0226', now()),
       ('contact_specialty', 'erase', NULL, NULL, NULL, NULL, 'crm:0226', now())
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('contact_specialty', 'erp_contact_id', 'reference', 'Contact', 'contact_snapshot', 'erp_contact_id', NULL,
   'The doctor a specialty filing is for (0226), checked against the contact mirror once it has synced. An orphan is a filing for a contact the ERP stopped publishing; it stays so the history reads.', 'crm:0226')
ON CONFLICT (source_table, source_column) DO NOTHING;
