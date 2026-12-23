-- 0181_a_prescriber_licence_register.sql
--
-- A register of the licences healthcare professionals hold, and a check at the hand-over
-- (docs/ADR-0018).
--
-- WHY THE CRM KEEPS IT. Whether a sample may be handed to a prescriber depends on a licence to
-- practise, and the ERP's `Contact` carries none (ADR-0016 §11). National registers exist per
-- country (the DHA, DOH and MOHAP in the Emirates, the SCFHS in Saudi Arabia, the medical
-- syndicate in Egypt) and none offers the CRM an interface it can rely on, so the source is the
-- company: its compliance officers or administrators record a licence by hand or import a file
-- taken from the regulator's own lookup, with a stated reason. The register says who recorded each
-- licence, from which file, and every change.
--
-- WHAT IS RECORDED. One row per licence, keyed by its issuing authority and number: the
-- prescriber (the ERP Contact id and their name in words, as an expense claim names one, 0079),
-- the authority, the country and optionally the emirate or region, the specialty, the period it is
-- valid for and a reference to the document it was read from (a register URL, a scan's file name).
-- A renewal is an amendment of the same licence (a new `valid_to`); a licence withdrawn by the
-- regulator, or recorded by mistake, is revoked with a reason, never deleted.
--
-- THE CHECK. `crm.hcp_licence_policy.required_for` says which hand-overs need a licence:
--   none          (the default) nothing is checked — a company that keeps no register is not refused;
--   controlled    a lot flagged controlled (0083);
--   drug_samples  every drug sample (promotional material never needs one).
-- A disbursement that needs one is refused, by name, when the prescriber is unnamed, has no
-- licence on the register, or holds only one that is expired, not yet valid or revoked on the day
-- of the hand-over (`occurred_at`, so a hand-over recorded offline is judged on the day it
-- happened). The refusal starts with `hcp-licence-<reason>:` so the API and the field app can say
-- which.
--
-- THE WARNING. `crm.hcp_licences_expiring` lists licences that run out within the company's
-- `warn_days` and have no later licence for the same prescriber taking over; the daily sweep tells
-- the compliance officers and the reps who cover the prescriber's institution once per licence and
-- end date.

-- ---------------------------------------------------------------------------------------------
-- 1. The policy.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.hcp_licence_policy (
  tenant_id     uuid PRIMARY KEY,
  required_for  text NOT NULL DEFAULT 'none' CHECK (required_for IN ('none', 'controlled', 'drug_samples')),
  warn_days     integer NOT NULL DEFAULT 30 CHECK (warn_days BETWEEN 1 AND 365),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hcp_licence_policy_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.hcp_licence_policy');
SELECT crm.require_config_attribution('crm.hcp_licence_policy');

-- ---------------------------------------------------------------------------------------------
-- 2. Imports.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.hcp_licence_import (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  imported_by  uuid NOT NULL,
  imported_at  timestamptz NOT NULL DEFAULT now(),
  reason       text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 1000),
  -- The file, by its digest: re-importing the same bytes is recognisable.
  sha256       text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  row_count    integer NOT NULL CHECK (row_count >= 0),
  created      integer NOT NULL CHECK (created >= 0),
  updated      integer NOT NULL CHECK (updated >= 0),
  unchanged    integer NOT NULL CHECK (unchanged >= 0),
  CONSTRAINT hcp_licence_import_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT hcp_licence_import_imported_by_fkey
    FOREIGN KEY (tenant_id, imported_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT hcp_licence_import_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_hcp_licence_import_at ON crm.hcp_licence_import (tenant_id, imported_at DESC);
SELECT crm.apply_tenant_isolation('crm.hcp_licence_import');

-- ---------------------------------------------------------------------------------------------
-- 3. The register.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.hcp_licence (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  erp_contact_id      crm.erp_record_id NOT NULL,
  hcp_name            text NOT NULL CHECK (length(hcp_name) BETWEEN 1 AND 200 AND hcp_name = btrim(hcp_name)),
  licence_number      text NOT NULL CHECK (length(licence_number) BETWEEN 1 AND 64 AND licence_number = btrim(licence_number)),
  issuing_authority   text NOT NULL CHECK (length(issuing_authority) BETWEEN 1 AND 120 AND issuing_authority = btrim(issuing_authority)),
  -- ISO 3166-1 alpha-2, and the emirate, province or state within it when the authority is local
  -- (DHA is Dubai's, DOH Abu Dhabi's): free text, because no code list covers every authority.
  country             char(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  region              text CHECK (region IS NULL OR (length(region) BETWEEN 1 AND 60 AND region = btrim(region))),
  specialty           text CHECK (specialty IS NULL OR (length(specialty) BETWEEN 1 AND 120 AND specialty = btrim(specialty))),
  valid_from          date NOT NULL,
  -- NULL: no end date on the licence. Rare, and stated rather than assumed.
  valid_to            date,
  document_reference  text CHECK (document_reference IS NULL OR length(btrim(document_reference)) BETWEEN 1 AND 300),
  source              text NOT NULL CHECK (source IN ('manual', 'import')),
  import_id           uuid,
  recorded_by         uuid NOT NULL,
  recorded_at         timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  revoked_by          uuid,
  revoked_at          timestamptz,
  revocation_reason   text CHECK (revocation_reason IS NULL OR length(btrim(revocation_reason)) BETWEEN 10 AND 1000),

  CONSTRAINT hcp_licence_period CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CONSTRAINT hcp_licence_import_source CHECK ((source = 'import') = (import_id IS NOT NULL)),
  CONSTRAINT hcp_licence_revoked_triple
    CHECK ((revoked_at IS NULL) = (revoked_by IS NULL) AND (revoked_at IS NULL) = (revocation_reason IS NULL)),
  CONSTRAINT hcp_licence_number_key UNIQUE (tenant_id, issuing_authority, licence_number),

  CONSTRAINT hcp_licence_import_id_fkey
    FOREIGN KEY (tenant_id, import_id) REFERENCES crm.hcp_licence_import (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT hcp_licence_recorded_by_fkey
    FOREIGN KEY (tenant_id, recorded_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT hcp_licence_revoked_by_fkey
    FOREIGN KEY (tenant_id, revoked_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT hcp_licence_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

-- The composite key the event table references.
ALTER TABLE crm.hcp_licence ADD CONSTRAINT hcp_licence_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE INDEX idx_hcp_licence_contact ON crm.hcp_licence (tenant_id, erp_contact_id, valid_to);
CREATE INDEX idx_hcp_licence_expiry  ON crm.hcp_licence (tenant_id, valid_to) WHERE revoked_at IS NULL;
SELECT crm.apply_tenant_isolation('crm.hcp_licence');

COMMENT ON TABLE crm.hcp_licence IS
  'Licences to practise held by healthcare professionals, as the company recorded or imported them (0181, docs/ADR-0018). Checked at a sample hand-over when the company requires it. Revoked, never deleted.';

-- ---------------------------------------------------------------------------------------------
-- 4. Every change, with who and why.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.hcp_licence_event (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  licence_id  uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('recorded', 'amended', 'revoked')),
  actor       uuid NOT NULL,
  reason      text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 1000),
  import_id   uuid,
  before      jsonb,
  after       jsonb NOT NULL,
  -- clock_timestamp, not now(): an import writes many events in one transaction, and
  -- their order is the order they happened in.
  at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT hcp_licence_event_licence_id_fkey
    FOREIGN KEY (tenant_id, licence_id) REFERENCES crm.hcp_licence (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT hcp_licence_event_actor_fkey
    FOREIGN KEY (tenant_id, actor) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT hcp_licence_event_import_id_fkey
    FOREIGN KEY (tenant_id, import_id) REFERENCES crm.hcp_licence_import (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT hcp_licence_event_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_hcp_licence_event_licence ON crm.hcp_licence_event (tenant_id, licence_id, at);
SELECT crm.apply_tenant_isolation('crm.hcp_licence_event');

/** The history is append-only; only the erasure of a tenant the ERP deleted removes it. */
CREATE OR REPLACE FUNCTION crm.hcp_licence_history_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND EXISTS (SELECT 1 FROM crm.tenant t WHERE t.tenant_id = OLD.tenant_id AND t.status = 'erp_deleted') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'hcp-licence-history: % is append-only; a licence is amended or revoked, never edited or deleted', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER hcp_licence_event_immutable
  BEFORE UPDATE OR DELETE ON crm.hcp_licence_event
  FOR EACH ROW EXECUTE FUNCTION crm.hcp_licence_history_immutable();
CREATE TRIGGER hcp_licence_import_immutable
  BEFORE UPDATE OR DELETE ON crm.hcp_licence_import
  FOR EACH ROW EXECUTE FUNCTION crm.hcp_licence_history_immutable();

/** A licence row is never deleted, and a revoked one does not come back. */
CREATE OR REPLACE FUNCTION crm.hcp_licence_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM crm.tenant t WHERE t.tenant_id = OLD.tenant_id AND t.status = 'erp_deleted') THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'hcp-licence-revoke-instead: a licence is revoked with a reason, never deleted (id %)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'hcp-licence-revoked: licence % was revoked on % and does not change; record the new one', OLD.id, OLD.revoked_at::date
      USING ERRCODE = 'check_violation';
  END IF;
  IF ROW(NEW.tenant_id, NEW.issuing_authority, NEW.licence_number, NEW.recorded_by, NEW.recorded_at)
     IS DISTINCT FROM ROW(OLD.tenant_id, OLD.issuing_authority, OLD.licence_number, OLD.recorded_by, OLD.recorded_at) THEN
    RAISE EXCEPTION 'hcp-licence-identity: a licence''s authority and number are its identity; record a different licence instead'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER hcp_licence_guard
  BEFORE UPDATE OR DELETE ON crm.hcp_licence
  FOR EACH ROW EXECUTE FUNCTION crm.hcp_licence_guard();

/**
 * A licence names a prescriber the ERP has published, once the contact mirror (0151) has synced
 * for this tenant; before that it cannot tell a typo from a contact it has not read yet.
 */
CREATE OR REPLACE FUNCTION crm.hcp_licence_vet_contact()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.erp_contact_id IS NOT DISTINCT FROM OLD.erp_contact_id THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM crm.snapshot_freshness f
              WHERE f.tenant_id = NEW.tenant_id AND f.snapshot = 'contact' AND f.last_success_at IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM crm.contact_snapshot c
                      WHERE c.tenant_id = NEW.tenant_id AND c.erp_contact_id = NEW.erp_contact_id) THEN
    RAISE EXCEPTION 'hcp-licence-contact: % is not a contact the ERP has published to the CRM — check the id, or wait for the next contact refresh',
      NEW.erp_contact_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER hcp_licence_vet_contact
  BEFORE INSERT OR UPDATE OF erp_contact_id ON crm.hcp_licence
  FOR EACH ROW EXECUTE FUNCTION crm.hcp_licence_vet_contact();

-- ---------------------------------------------------------------------------------------------
-- 5. Is a prescriber licensed on a day?
-- ---------------------------------------------------------------------------------------------
/**
 * The prescriber's standing on `p_on`: `valid`, and otherwise the best reason they are not —
 * `revoked` only when every licence they hold was revoked, `not_yet_valid` when one starts later,
 * `expired` when the latest has ended, `absent` when the register holds none.
 */
CREATE OR REPLACE FUNCTION crm.hcp_licence_standing(p_erp_contact_id text, p_on date)
RETURNS TABLE (standing text, licence_id uuid, licence_number text, issuing_authority text, valid_from date, valid_to date)
LANGUAGE sql STABLE AS $$
  WITH l AS (
    SELECT h.*,
           CASE
             WHEN h.revoked_at IS NOT NULL AND h.revoked_at::date <= p_on THEN 'revoked'
             WHEN h.valid_from > p_on THEN 'not_yet_valid'
             WHEN h.valid_to IS NOT NULL AND h.valid_to < p_on THEN 'expired'
             ELSE 'valid'
           END AS st
      FROM crm.hcp_licence h
     WHERE h.erp_contact_id = p_erp_contact_id
  )
  SELECT * FROM (
    SELECT l.st, l.id, l.licence_number, l.issuing_authority, l.valid_from, l.valid_to
      FROM l
     ORDER BY CASE l.st WHEN 'valid' THEN 0 WHEN 'not_yet_valid' THEN 1 WHEN 'expired' THEN 2 ELSE 3 END,
              l.valid_to DESC NULLS FIRST, l.valid_from DESC
     LIMIT 1
  ) best
  UNION ALL
  SELECT 'absent', NULL, NULL, NULL, NULL, NULL
   WHERE NOT EXISTS (SELECT 1 FROM l);
$$;

/** Refuses a hand-over the company says needs a licence the prescriber does not hold that day. */
CREATE OR REPLACE FUNCTION crm.sample_transaction_licence_check()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  required text;
  lot      record;
  st       record;
  on_day   date;
BEGIN
  SELECT p.required_for INTO required FROM crm.hcp_licence_policy p WHERE p.tenant_id = NEW.tenant_id;
  IF required IS NULL OR required = 'none' THEN
    RETURN NEW;
  END IF;
  SELECT l.material_kind, l.controlled, l.lot_number INTO lot FROM crm.sample_lot l WHERE l.id = NEW.lot_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF NOT ((required = 'controlled' AND lot.controlled)
          OR (required = 'drug_samples' AND lot.material_kind = 'drug_sample')) THEN
    RETURN NEW;
  END IF;

  IF NEW.erp_contact_id IS NULL THEN
    RAISE EXCEPTION 'hcp-licence-prescriber-unnamed: lot % may be handed only to a licensed prescriber, and this hand-over names none — choose the doctor who received it',
      lot.lot_number
      USING ERRCODE = 'check_violation';
  END IF;

  on_day := NEW.occurred_at::date;
  SELECT * INTO st FROM crm.hcp_licence_standing(NEW.erp_contact_id::text, on_day);
  CASE st.standing
    WHEN 'valid' THEN
      RETURN NEW;
    WHEN 'absent' THEN
      RAISE EXCEPTION 'hcp-licence-absent: prescriber % has no licence on the company''s register, and lot % may be handed only to a licensed prescriber — ask compliance to record it',
        NEW.erp_contact_id, lot.lot_number
        USING ERRCODE = 'check_violation';
    WHEN 'expired' THEN
      RAISE EXCEPTION 'hcp-licence-expired: prescriber %''s licence % (%) ran out on %, before this hand-over on % — ask compliance to record the renewal',
        NEW.erp_contact_id, st.licence_number, st.issuing_authority, st.valid_to, on_day
        USING ERRCODE = 'check_violation';
    WHEN 'not_yet_valid' THEN
      RAISE EXCEPTION 'hcp-licence-not-yet-valid: prescriber %''s licence % (%) is valid from %, after this hand-over on %',
        NEW.erp_contact_id, st.licence_number, st.issuing_authority, st.valid_from, on_day
        USING ERRCODE = 'check_violation';
    ELSE
      RAISE EXCEPTION 'hcp-licence-revoked: prescriber %''s licence % (%) was revoked; they hold no valid licence for this hand-over on %',
        NEW.erp_contact_id, st.licence_number, st.issuing_authority, on_day
        USING ERRCODE = 'check_violation';
  END CASE;
END
$$;

-- `zz` so it fires after the custody rules (stock, expiry, territory): a hand-over that is wrong
-- for those reasons is refused for them first.
CREATE TRIGGER sample_transaction_zz_licence_check
  BEFORE INSERT ON crm.sample_transaction
  FOR EACH ROW WHEN (NEW.kind = 'disbursement')
  EXECUTE FUNCTION crm.sample_transaction_licence_check();

/**
 * Licences that run out within `p_within_days` of `p_on`, with no later licence of the same
 * prescriber taking over from them. The sweep warns once per licence and end date.
 */
CREATE OR REPLACE FUNCTION crm.hcp_licences_expiring(p_on date, p_within_days integer)
RETURNS TABLE (licence_id uuid, erp_contact_id text, hcp_name text, licence_number text,
               issuing_authority text, valid_to date, days_left integer)
LANGUAGE sql STABLE AS $$
  SELECT h.id, h.erp_contact_id::text, h.hcp_name, h.licence_number, h.issuing_authority, h.valid_to,
         (h.valid_to - p_on)::integer
    FROM crm.hcp_licence h
   WHERE h.revoked_at IS NULL
     AND h.valid_to IS NOT NULL
     AND h.valid_to >= p_on
     AND h.valid_to <= p_on + p_within_days
     AND NOT EXISTS (
       SELECT 1 FROM crm.hcp_licence n
        WHERE n.erp_contact_id = h.erp_contact_id AND n.id <> h.id AND n.revoked_at IS NULL
          AND n.valid_from <= h.valid_to + 1
          AND (n.valid_to IS NULL OR n.valid_to > h.valid_to))
   ORDER BY h.valid_to, h.hcp_name;
$$;

-- ---------------------------------------------------------------------------------------------
-- 6. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('hcp_licence_policy', 'erase', NULL, NULL, NULL, NULL, 'crm:0181', now()),
       ('hcp_licence_import', 'erase', NULL, NULL, NULL, NULL, 'crm:0181', now()),
       ('hcp_licence',        'erase', NULL, NULL, NULL, NULL, 'crm:0181', now()),
       ('hcp_licence_event',  'erase', NULL, NULL, NULL, NULL, 'crm:0181', now())
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('hcp_licence', 'erp_contact_id', 'reference', 'Contact', 'contact_snapshot', 'erp_contact_id', NULL,
   'The healthcare professional a licence belongs to (0181), checked against the contact mirror once it has synced. An orphan is a licence for a contact the ERP stopped publishing; it stays so the register''s history reads.', 'crm:0181')
ON CONFLICT (source_table, source_column) DO NOTHING;

DO $$
DECLARE
  added text[] := ARRAY['hcp_licence_expiring'];
  merged text[];
  missing text[];
BEGIN
  SELECT array_agg(k ORDER BY ord) INTO merged
    FROM (SELECT k, min(ord) AS ord
            FROM unnest(crm.notification_kinds() || added) WITH ORDINALITY AS u(k, ord)
           GROUP BY k) d;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION crm.notification_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT %L::text[] $f$',
    merged);
  SELECT array_agg(k) INTO missing FROM unnest(added) k WHERE k <> ALL (crm.notification_kinds());
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'crm.notification_kinds() lost %', missing;
  END IF;
END
$$;
