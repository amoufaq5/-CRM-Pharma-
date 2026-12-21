-- 0136_a_check_in_is_measured.sql
--
-- A visit's check-in, measured against the place it was supposed to be at (docs/ADR-0013).
--
-- 0012 stored the point and its accuracy and said why the accuracy mattered: "a compliance review
-- that cannot tell those apart will reach the wrong conclusion about a rep". Nothing compared the
-- point with anything, because nothing knew where the doctor was. 0135 knows, so each visit that
-- took place gets a VERDICT:
--
--   near             within the tenant's threshold, on a fix good enough to say so
--   far_from_place   further than the threshold even after allowing for the fix's own error
--   low_accuracy     the fix's error radius is wider than the tenant accepts, so it proves nothing
--   no_checkin       the visit was recorded without a position
--   no_place         nobody has pinned the place yet
--
-- A FLAG, NEVER A REFUSAL. A rep whose phone had no fix in a basement clinic still made the
-- visit, and a visit refused for its coordinates is a visit that goes unrecorded. The verdict is
-- for a manager to read beside the visit, and nothing gates on it.
--
-- ALONGSIDE THE VISIT, NOT IN IT. 0013 freezes a finished visit's substance, and a verdict is not
-- substance: it is a measurement against a pin that may not exist yet when the visit is made. So
-- it is its own row, keyed by the visit, recomputed while it can still change and FROZEN once it
-- was measured against a real pin for a finished visit — an approved move of that pin months later
-- must not rewrite what a review already read. A visit checked as `no_place` is measured again the
-- moment its place is first pinned, which is the case a new doctor always starts in.
--
-- WHAT IT HOLDS OF THE REP. The distance and the fix's accuracy, not the rep's coordinates — those
-- stay on the visit (0012), so the rep's position exists in one place with one retention decision.
-- The place's coordinates ARE copied, because the pin can move and the verdict must name what it
-- was measured against.

CREATE TABLE crm.visit_place_check (
  tenant_id          uuid NOT NULL,
  visit_id           uuid NOT NULL,
  -- Copied from the visit for the team and per-rep reads, which would otherwise join every visit
  -- to answer "how many of this rep's visits were far".
  rep_profile_id     uuid NOT NULL,
  occurred_at        timestamptz,
  place_location_id  uuid,
  place_latitude     numeric(9,6),
  place_longitude    numeric(9,6),
  distance_m         numeric(10,1),
  checkin_accuracy_m numeric(8,2),
  -- The policy in force when measured, so a verdict says which rule it was judged by.
  far_threshold_m    integer NOT NULL,
  max_accuracy_m     integer NOT NULL,
  verdict            text NOT NULL
                       CHECK (verdict IN ('near', 'far_from_place', 'low_accuracy', 'no_checkin', 'no_place')),
  frozen             boolean NOT NULL DEFAULT false,
  checked_at         timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (tenant_id, visit_id),
  CONSTRAINT visit_place_check_measured
    CHECK ((verdict IN ('no_checkin', 'no_place')) = (distance_m IS NULL)),
  -- `no_place` names no pin; a measured verdict names the pin it was measured against; a
  -- `no_checkin` names the pin when there is one, since the place is known and only the position
  -- is missing.
  CONSTRAINT visit_place_check_place
    CHECK (verdict <> 'no_place' OR place_location_id IS NULL),
  CONSTRAINT visit_place_check_pinned
    CHECK (verdict NOT IN ('near', 'far_from_place', 'low_accuracy') OR place_location_id IS NOT NULL),
  -- A missing pin is never frozen: it is the case that must be re-measured when the pin arrives.
  CONSTRAINT visit_place_check_frozen_has_place CHECK (NOT frozen OR verdict <> 'no_place'),
  CONSTRAINT visit_place_check_visit_id_fkey
    FOREIGN KEY (tenant_id, visit_id) REFERENCES crm.visit (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT visit_place_check_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT visit_place_check_place_location_id_fkey
    FOREIGN KEY (tenant_id, place_location_id) REFERENCES crm.place_location (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT visit_place_check_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_visit_place_check_rep ON crm.visit_place_check (tenant_id, rep_profile_id, occurred_at DESC);
CREATE INDEX idx_visit_place_check_place ON crm.visit_place_check (tenant_id, place_location_id);

SELECT crm.apply_tenant_isolation('crm.visit_place_check');

/**
 * A frozen verdict is a record a review read; it is not re-measured, edited or removed.
 *
 * It FOLLOWS ITS VISIT, though: when the visit row itself is gone, the check goes with it. That is
 * the `ON DELETE CASCADE` above, which runs after the visit's delete, so the visit is already
 * invisible here. A finished visit cannot be deleted in the ordinary way (0013), so the cascade is
 * reached only by a deliberate removal of the visit — a tenant's erasure — and refusing it would
 * make a verdict outlive the visit it is a verdict on. A DELETE aimed at the check while its visit
 * stands is a direct statement against the record, and is refused.
 */
CREATE OR REPLACE FUNCTION crm.visit_place_check_frozen()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (
       SELECT 1 FROM crm.visit v WHERE v.tenant_id = OLD.tenant_id AND v.id = OLD.visit_id) THEN
    RETURN OLD;
  END IF;
  IF OLD.frozen THEN
    RAISE EXCEPTION 'visit-place-check-frozen: the check of visit % was measured against a pin for a finished visit and is a record now', OLD.visit_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;

CREATE TRIGGER visit_place_check_frozen
  BEFORE UPDATE OR DELETE ON crm.visit_place_check
  FOR EACH ROW EXECUTE FUNCTION crm.visit_place_check_frozen();

/**
 * Measures one visit. The pin is the contact's own when the doctor has one, else the account's;
 * the policy is the one in force now. Does nothing to a frozen check, removes the check of a visit
 * that did not take place (planned, cancelled, missed), and is the ONE implementation both
 * triggers below and any repair call share — so the API, a bulk sync and a psql prompt cannot
 * measure the same visit two ways.
 */
CREATE OR REPLACE FUNCTION crm.measure_visit_place(p_visit_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v        crm.visit%ROWTYPE;
  existing crm.visit_place_check%ROWTYPE;
  pl       crm.place_location%ROWTYPE;
  pol      record;
  dist     numeric;
  acc      numeric;
  verdict  text;
BEGIN
  SELECT * INTO v FROM crm.visit WHERE id = p_visit_id;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO existing FROM crm.visit_place_check WHERE tenant_id = v.tenant_id AND visit_id = v.id;
  IF FOUND AND existing.frozen THEN RETURN; END IF;

  IF v.status NOT IN ('in_progress', 'completed') THEN
    DELETE FROM crm.visit_place_check WHERE tenant_id = v.tenant_id AND visit_id = v.id;
    RETURN;
  END IF;

  SELECT * INTO pl FROM crm.place_location p
   WHERE p.tenant_id = v.tenant_id AND p.place_kind = 'account' AND p.erp_account_id = v.erp_account_id
     AND (p.erp_contact_id IS NULL OR p.erp_contact_id = v.erp_contact_id)
   ORDER BY (p.erp_contact_id IS NULL)   -- the contact's own pin first
   LIMIT 1;

  SELECT * INTO pol FROM crm.place_policy_in_force();
  acc := v.checkin_accuracy_m;

  IF v.checkin_latitude IS NULL THEN
    verdict := 'no_checkin';
  ELSIF pl.id IS NULL THEN
    verdict := 'no_place';
  ELSE
    dist := crm.distance_m(v.checkin_latitude, v.checkin_longitude, pl.latitude, pl.longitude);
    -- Far even at the nearest point the fix allows: the error radius cannot explain it away.
    IF dist - COALESCE(acc, 0) > pol.far_threshold_m THEN
      verdict := 'far_from_place';
    ELSIF acc IS NOT NULL AND acc > pol.max_accuracy_m THEN
      verdict := 'low_accuracy';
    ELSIF dist > pol.far_threshold_m THEN
      -- Within the threshold only because of the error radius, which a fix with no accuracy at
      -- all cannot claim: report it as what it is.
      verdict := 'low_accuracy';
    ELSE
      verdict := 'near';
    END IF;
  END IF;

  INSERT INTO crm.visit_place_check
    (tenant_id, visit_id, rep_profile_id, occurred_at, place_location_id, place_latitude, place_longitude,
     distance_m, checkin_accuracy_m, far_threshold_m, max_accuracy_m, verdict, frozen, checked_at)
  VALUES
    (v.tenant_id, v.id, v.rep_profile_id, v.occurred_at,
     pl.id, pl.latitude, pl.longitude,
     CASE WHEN verdict IN ('no_place', 'no_checkin') THEN NULL ELSE dist END,
     acc, pol.far_threshold_m, pol.max_accuracy_m, verdict,
     v.status = 'completed' AND verdict <> 'no_place', now())
  ON CONFLICT (tenant_id, visit_id) DO UPDATE SET
     rep_profile_id     = EXCLUDED.rep_profile_id,
     occurred_at        = EXCLUDED.occurred_at,
     place_location_id  = EXCLUDED.place_location_id,
     place_latitude     = EXCLUDED.place_latitude,
     place_longitude    = EXCLUDED.place_longitude,
     distance_m         = EXCLUDED.distance_m,
     checkin_accuracy_m = EXCLUDED.checkin_accuracy_m,
     far_threshold_m    = EXCLUDED.far_threshold_m,
     max_accuracy_m     = EXCLUDED.max_accuracy_m,
     verdict            = EXCLUDED.verdict,
     frozen             = EXCLUDED.frozen,
     checked_at         = EXCLUDED.checked_at;
END
$$;

CREATE OR REPLACE FUNCTION crm.visit_measure_place()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM crm.measure_visit_place(NEW.id);
  RETURN NULL;
END
$$;

CREATE TRIGGER visit_measure_place
  AFTER INSERT OR UPDATE OF status, erp_account_id, erp_contact_id, occurred_at,
                           checkin_latitude, checkin_longitude, checkin_accuracy_m
  ON crm.visit
  FOR EACH ROW EXECUTE FUNCTION crm.visit_measure_place();

/**
 * When a practice is first pinned, or its pin moves, re-measure the visits at it that are not yet
 * a record: every `no_place` check (finished or not), and every unfrozen one.
 */
CREATE OR REPLACE FUNCTION crm.place_location_remeasure()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  vid uuid;
BEGIN
  IF NEW.place_kind <> 'account' THEN RETURN NULL; END IF;
  FOR vid IN
    SELECT c.visit_id FROM crm.visit_place_check c
      JOIN crm.visit v ON v.tenant_id = c.tenant_id AND v.id = c.visit_id
     WHERE c.tenant_id = NEW.tenant_id AND NOT c.frozen AND v.erp_account_id = NEW.erp_account_id
  LOOP
    PERFORM crm.measure_visit_place(vid);
  END LOOP;
  RETURN NULL;
END
$$;

CREATE TRIGGER place_location_remeasure
  AFTER INSERT OR UPDATE OF latitude, longitude ON crm.place_location
  FOR EACH ROW EXECUTE FUNCTION crm.place_location_remeasure();

-- Visits recorded before this migration: measured once now, so a manager's first look at the team
-- screen is not empty. Under each tenant's own policy, which is the default for everybody today.
DO $$
DECLARE
  t uuid;
  vid uuid;
BEGIN
  FOR t IN SELECT DISTINCT tenant_id FROM crm.visit WHERE status IN ('in_progress', 'completed') LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    FOR vid IN SELECT id FROM crm.visit WHERE tenant_id = t AND status IN ('in_progress', 'completed') LOOP
      PERFORM crm.measure_visit_place(vid);
    END LOOP;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;

COMMENT ON TABLE crm.visit_place_check IS
  'How far a visit''s check-in was from its place, and the verdict (0136). A flag for a manager, never a refusal; frozen once measured against a pin for a finished visit.';

-- UNDECIDED, WITH THE VISIT. The distance from a check-in to a doctor's practice is derived from
-- the rep's position, and the rep's position is the visit's (0012). It must go when the visit
-- goes and stay while the visit stays, so it takes the visit's own state and the visit's question:
-- a decision about `visit` decides this too.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('visit_place_check', 'undecided', NULL, NULL, NULL,
        'Derived from the rep''s check-in on a visit, so it follows whatever is decided for crm.visit: erased with it, kept with it, anonymised with it. Is there any reason to keep a check-in verdict longer than the visit it measures?',
        NULL, NULL)
ON CONFLICT (table_name) DO NOTHING;
