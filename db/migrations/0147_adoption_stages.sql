-- 0147_adoption_stages.sql
--
-- Where a doctor stands with a product, as the rep who calls on them says (docs/ADR-0015).
--
-- THE OWNER'S DECISION. "Converted" means the stage the rep records, not a sales figure. The CRM
-- has no prescription data and the ERP's sales are to pharmacies and distributors, not to the
-- doctor who wrote the prescription, so a sales-based definition would be a join the data cannot
-- support. The rep's judgement is what the company has; the report says that is what it counts.
--
-- THE DEFAULT LADDER, per doctor and product:
--
--     not_aware -> aware -> trial -> occasional -> regular (converted)        plus  lost
--
-- A tenant may replace it with its own (`crm.adoption_stage`), as long as exactly one active stage
-- is the converted one. With no rows of its own, a tenant uses the default — `crm.adoption_stages()`
-- answers either, so no reader has to know which.
--
-- HISTORY, NOT A CURRENT VALUE. `crm.hcp_adoption_event` is append-only: every stage a rep records
-- is a row with the date it took effect and a reason, and the current stage is the latest one. A
-- conversion is therefore a fact with a date — "moved into the converted stage on 2026-11-04" —
-- which is what a conversion rate and a time to conversion are computed from. An editable current
-- stage would let the report's numbers change under it with no record of why.
--
-- THE CONVERTED FLAG IS STAMPED ON THE EVENT. Whether a stage counts as converted is copied from
-- the tenant's stage list onto each event when it is recorded, so a later edit to the list (calling
-- `occasional` converted after all) does not rewrite which doctors were converted last quarter.

CREATE TABLE crm.adoption_stage (
  tenant_id   uuid NOT NULL,
  code        text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{1,31}$'),
  sort_order  integer NOT NULL CHECK (sort_order BETWEEN 1 AND 50),
  name_en     text NOT NULL CHECK (length(trim(name_en)) BETWEEN 1 AND 80),
  name_ar     text NOT NULL CHECK (length(trim(name_ar)) BETWEEN 1 AND 80),
  converted   boolean NOT NULL,
  lost        boolean NOT NULL,
  -- No default, so that 0061 records who put a stage on the list (an insert at defaults is exempt).
  active      boolean NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, code),
  CONSTRAINT adoption_stage_converted_is_not_lost CHECK (NOT (converted AND lost)),
  CONSTRAINT adoption_stage_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.adoption_stage');
SELECT crm.require_config_attribution('crm.adoption_stage');

/**
 * Exactly one active converted stage, once a tenant has a list of its own.
 *
 * A CONSTRAINT trigger, deferred to commit, because replacing the list moves the converted flag
 * from one row to another in two statements and the moment between them is not a state anybody
 * will ever read. Not a partial unique index: that would say "at most one", and the report needs
 * "exactly one" — zero converted stages is a conversion rate nobody can compute.
 */
CREATE OR REPLACE FUNCTION crm.adoption_stage_one_converted()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  converted_count integer;
  active_count integer;
BEGIN
  SELECT count(*) FILTER (WHERE converted AND active), count(*) FILTER (WHERE active)
    INTO converted_count, active_count
    FROM crm.adoption_stage WHERE tenant_id = NEW.tenant_id;
  IF converted_count <> 1 THEN
    RAISE EXCEPTION 'adoption-stage-converted: a tenant''s stage list needs exactly one active converted stage, and has %', converted_count
      USING ERRCODE = 'check_violation';
  END IF;
  IF active_count < 2 THEN
    RAISE EXCEPTION 'adoption-stage-too-few: a stage list of one stage measures nothing'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER adoption_stage_one_converted
  AFTER INSERT OR UPDATE ON crm.adoption_stage
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION crm.adoption_stage_one_converted();

/** The ladder a tenant with no list of its own uses. Codes are stable; the names are display. */
CREATE OR REPLACE FUNCTION crm.default_adoption_stages()
RETURNS TABLE (code text, sort_order integer, name_en text, name_ar text, converted boolean, lost boolean)
LANGUAGE sql IMMUTABLE AS $$
  VALUES ('not_aware',  1, 'Not aware',             'غير مطّلع',    false, false),
         ('aware',      2, 'Aware',                 'مطّلع',        false, false),
         ('trial',      3, 'Trial',                 'تجربة',        false, false),
         ('occasional', 4, 'Occasional prescriber', 'يصف أحيانًا',  false, false),
         ('regular',    5, 'Regular prescriber',    'يصف بانتظام',  true,  false),
         ('lost',       6, 'Lost',                  'مفقود',        false, true);
$$;

/**
 * The tenant's active stage list: its own when it has one, the default otherwise.
 *
 * Under the caller's tenant context. "Has one" is any row at all, active or not, so a tenant that
 * retired every default code and wrote its own is not quietly given the defaults back.
 */
CREATE OR REPLACE FUNCTION crm.adoption_stages()
RETURNS TABLE (code text, sort_order integer, name_en text, name_ar text, converted boolean, lost boolean, custom boolean)
LANGUAGE sql STABLE AS $$
  SELECT s.code, s.sort_order, s.name_en, s.name_ar, s.converted, s.lost, true
    FROM crm.adoption_stage s
   WHERE s.active
  UNION ALL
  SELECT d.code, d.sort_order, d.name_en, d.name_ar, d.converted, d.lost, false
    FROM crm.default_adoption_stages() d
   WHERE NOT EXISTS (SELECT 1 FROM crm.adoption_stage)
  ORDER BY 2, 1;
$$;

-- ---------------------------------------------------------------------------------------------
-- The history.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.hcp_adoption_event (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  -- The doctor, as 0079 names one.
  erp_account_id  crm.erp_record_id NOT NULL,
  erp_contact_id  crm.erp_record_id NOT NULL,
  hcp_name        text NOT NULL CHECK (length(hcp_name) BETWEEN 1 AND 200 AND hcp_name = btrim(hcp_name)),
  erp_item_id     crm.erp_record_id NOT NULL,
  stage_code      text NOT NULL,
  -- Stamped from the stage list at insert (see the header). Not supplied by the writer.
  converted       boolean NOT NULL DEFAULT false,
  lost            boolean NOT NULL DEFAULT false,
  effective_on    date NOT NULL,
  reason          text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 1000),
  set_by          uuid NOT NULL,
  -- `clock_timestamp()`, not `now()`, for 0059's reason: two stages written in one transaction
  -- would tie on the transaction clock, and "the latest" would pick between them arbitrarily.
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT hcp_adoption_event_set_by_fkey
    FOREIGN KEY (tenant_id, set_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT hcp_adoption_event_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_hcp_adoption_event_hcp  ON crm.hcp_adoption_event (tenant_id, erp_contact_id, erp_item_id, effective_on, recorded_at);
CREATE INDEX idx_hcp_adoption_event_item ON crm.hcp_adoption_event (tenant_id, erp_item_id, effective_on);
CREATE INDEX idx_hcp_adoption_event_by   ON crm.hcp_adoption_event (tenant_id, set_by, recorded_at DESC);

SELECT crm.apply_tenant_isolation('crm.hcp_adoption_event');

/**
 * A stage is recorded by a rep who covered the doctor's account on the day it took effect, names a
 * stage on the tenant's active list, and is not in the future.
 *
 * 0013's rule for a visit and 0079's for a claim: judged on the day the fact is about.
 */
CREATE OR REPLACE FUNCTION crm.hcp_adoption_event_vet()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  stage record;
BEGIN
  IF NEW.effective_on > CURRENT_DATE THEN
    RAISE EXCEPTION 'adoption-stage-future: a stage is recorded once it has happened, not for % ahead', NEW.effective_on
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.effective_on < CURRENT_DATE - 400 THEN
    RAISE EXCEPTION 'adoption-stage-too-old: % is more than 400 days ago', NEW.effective_on
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT s.converted, s.lost INTO stage FROM crm.adoption_stages() s WHERE s.code = NEW.stage_code;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'adoption-stage-unknown: % is not a stage on this company''s active list', NEW.stage_code
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.converted := stage.converted;
  NEW.lost := stage.lost;
  IF NOT crm.rep_can_see_account(NEW.set_by, NEW.erp_account_id::text, NEW.effective_on) THEN
    RAISE EXCEPTION 'adoption-stage-account: rep % did not cover account % on %', NEW.set_by, NEW.erp_account_id, NEW.effective_on
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER hcp_adoption_event_vet
  BEFORE INSERT ON crm.hcp_adoption_event
  FOR EACH ROW EXECUTE FUNCTION crm.hcp_adoption_event_vet();

-- Append-only. The one DELETE allowed is the erasure of a tenant the ERP has deleted (0051/0052):
-- the history is personal data about doctors, and 0148 says it goes with the tenant.
CREATE OR REPLACE FUNCTION crm.hcp_adoption_event_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND EXISTS (
    SELECT 1 FROM crm.tenant t WHERE t.tenant_id = OLD.tenant_id AND t.status = 'erp_deleted'
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'crm.hcp_adoption_event is append-only: record a new stage instead (id %)', OLD.id
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER hcp_adoption_event_append_only
  BEFORE UPDATE OR DELETE ON crm.hcp_adoption_event
  FOR EACH ROW EXECUTE FUNCTION crm.hcp_adoption_event_append_only();

COMMENT ON TABLE crm.adoption_stage IS
  'A tenant''s own adoption ladder (0147, ADR-0015). Empty = the default ladder; exactly one active stage is the converted one. Retired, never deleted.';
COMMENT ON TABLE crm.hcp_adoption_event IS
  'Append-only history of a doctor''s adoption stage per product, as recorded by a rep covering them (0147). The current stage is the latest row by effective_on, recorded_at.';
