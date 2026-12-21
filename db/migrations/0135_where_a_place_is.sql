-- 0135_where_a_place_is.sql
--
-- Where a doctor practises and where a pharmacy stands (docs/ADR-0013).
--
-- A visit has stored the point a rep checked in from since 0012 and nothing has ever compared it
-- with anything: the CRM did not know where a practice was, so "was the rep at the doctor's" had
-- no answer. This migration gives every place one location, the pharmacies their own register,
-- and the pin a rule that keeps it honest. 0136 measures a check-in against the pin; 0137 links a
-- prescriber to the pharmacies that dispense for them.
--
-- WHY THE PIN IS FOUR-EYED AFTER THE FIRST TIME. The first location of a place is captured by
-- whoever stands there first — a rep on site, or an import — because a place with no pin cannot
-- verify anything and asking a manager to approve every new doctor would mean most doctors never
-- get one. MOVING a pin is a different act: a rep whose check-ins read `far_from_place` could make
-- them read `near` by dragging the doctor to wherever they were. So a change is a PROPOSAL, a
-- person who supervises the proposer (or an administrator) decides it, never the proposer, and
-- the row cannot be moved by anything but an approved, unspent proposal for exactly those
-- coordinates — 0062's rule for a configuration change, written into the table so the psql prompt
-- meets it too.
--
-- CHECK-IN VERIFICATION, NOT TRACKING. Nothing here records where a rep is between visits. The
-- only rep position this schema holds is the check-in 0012 already stored, kept for as long as
-- the visit is (see 0136's disposition). A rep's position on the "nearby pharmacies" screen is
-- sent as a query parameter and never written.
--
-- PLAIN NUMERICS AND HAVERSINE, NOT POSTGIS OR earthdistance. `cube` and `earthdistance` ship
-- with Postgres and would do, but every environment this runs in would have to install
-- them as a DBA step (0002), and the distances involved — a pharmacy within a few kilometres of a
-- practice — are answered exactly enough by the great-circle formula over a bounding-box prefilter
-- on an ordinary index. 0012 said geometry arrives "with the migration that first needs it"; this
-- one does not need it.

-- ---------------------------------------------------------------------------
-- Distance.
-- ---------------------------------------------------------------------------

/**
 * Metres between two points on the mean Earth sphere (IUGG radius, 6 371 008.8 m), to 0.1 m.
 *
 * The haversine form rather than the spherical law of cosines, because the latter loses its
 * precision at exactly the distances this schema cares about — tens of metres — to floating-point
 * cancellation. `least(1, …)` because rounding can push the argument of asin a hair over one for
 * antipodal points and asin(1.0000000001) raises rather than answering half the planet.
 */
CREATE OR REPLACE FUNCTION crm.distance_m(lat1 numeric, lon1 numeric, lat2 numeric, lon2 numeric)
RETURNS numeric
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT round((2 * 6371008.8 * asin(least(1, sqrt(
           power(sin(radians((lat2 - lat1)::float8) / 2), 2)
         + cos(radians(lat1::float8)) * cos(radians(lat2::float8))
           * power(sin(radians((lon2 - lon1)::float8) / 2), 2)))))::numeric, 1);
$$;

-- ---------------------------------------------------------------------------
-- The tenant's thresholds.
-- ---------------------------------------------------------------------------

-- One row per tenant, absent until an administrator sets it; `crm.place_policy_in_force()`
-- answers the defaults below for a tenant with no row, so the defaults are stated once, here.
CREATE TABLE crm.place_policy (
  tenant_id        uuid PRIMARY KEY,
  -- How far a check-in may be from the place before the visit is flagged. 300 m covers a
  -- hospital campus and the car park; a rep in the next district is well past it.
  far_threshold_m  integer NOT NULL DEFAULT 300 CHECK (far_threshold_m BETWEEN 25 AND 10000),
  -- A fix whose own error radius is wider than this proves nothing either way, so the visit is
  -- flagged `low_accuracy` rather than `near` — a check-in "within 300 m" with a 2 km radius is
  -- not evidence the rep was there.
  max_accuracy_m   integer NOT NULL DEFAULT 150 CHECK (max_accuracy_m BETWEEN 5 AND 5000),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT place_policy_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.place_policy');
-- An administrator's setting, so it carries an author and a reason (0061). One signature: a
-- threshold changes what a report flags, not what happened.
SELECT crm.require_config_attribution('crm.place_policy');

CREATE OR REPLACE FUNCTION crm.place_policy_in_force()
RETURNS TABLE (far_threshold_m integer, max_accuracy_m integer, is_default boolean)
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(p.far_threshold_m, 300), COALESCE(p.max_accuracy_m, 150), p.tenant_id IS NULL
    FROM (SELECT 1) one
    LEFT JOIN crm.place_policy p
      ON p.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
$$;

-- ---------------------------------------------------------------------------
-- The pharmacy register.
-- ---------------------------------------------------------------------------

-- COMPANY-WIDE CRM RECORDS. A pharmacy is not an ERP record unless the company sells to it, and
-- most pharmacies a field force cares about are where a doctor's patients take a prescription, not
-- customers. So the register is the CRM's own; `erp_account_id` links the minority that ARE
-- customers, and their territory then comes from `crm.account_assignment` like any account.
CREATE TABLE crm.pharmacy (
  -- Minted on the device for a pharmacy a rep adds in the field (0012's reason), by the server
  -- for an import.
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  name            text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  -- The dedupe key an import matches on first, so it is compared case- and punctuation-blind.
  name_key        text GENERATED ALWAYS AS (lower(regexp_replace(name, '[^[:alnum:]]+', '', 'g'))) STORED,
  -- The regulator's licence number. Optional (a pharmacy a rep found is added before anybody
  -- knows it) and unique when present: two rows with one licence are one pharmacy counted twice.
  licence_number  text CHECK (licence_number IS NULL OR licence_number ~ '^[A-Za-z0-9][A-Za-z0-9/._ -]{0,63}$'),
  chain           text CHECK (chain IS NULL OR length(trim(chain)) BETWEEN 1 AND 120),
  phone           text CHECK (phone IS NULL OR phone ~ '^[+0-9][0-9 ()-]{3,31}$'),
  address         text CHECK (address IS NULL OR length(trim(address)) BETWEEN 1 AND 400),
  city            text CHECK (city IS NULL OR length(trim(city)) BETWEEN 1 AND 120),
  -- No FK, as everywhere an ERP record is named (ADR-0001 item 3); registered with 0066 below.
  erp_account_id  crm.erp_record_id,

  -- `pending` is a pharmacy a rep added in the field and nobody has confirmed; it can be linked
  -- by the rep who added it but is not offered to anybody else. `closed` keeps the row, and with
  -- it every link history names.
  status          text NOT NULL CHECK (status IN ('pending', 'active', 'rejected', 'closed')),
  source          text NOT NULL CHECK (source IN ('field', 'import', 'admin')),
  created_by      uuid NOT NULL,
  decided_by      uuid,
  decided_at      timestamptz,
  decision_reason text CHECK (decision_reason IS NULL OR length(trim(decision_reason)) BETWEEN 3 AND 1000),

  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT pharmacy_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT pharmacy_licence_key UNIQUE (tenant_id, licence_number),
  -- One register row per ERP customer, or the customer's links split across two pharmacies.
  CONSTRAINT pharmacy_erp_account_key UNIQUE (tenant_id, erp_account_id),
  CONSTRAINT pharmacy_created_by_fkey
    FOREIGN KEY (tenant_id, created_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT pharmacy_decided_by_fkey
    FOREIGN KEY (tenant_id, decided_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT pharmacy_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  -- A field addition becomes a register entry only by somebody else's decision; the ledger of
  -- four eyes in this schema is written the same way since 0015.
  CONSTRAINT pharmacy_field_four_eyes
    CHECK (source <> 'field' OR status = 'pending' OR (decided_by IS NOT NULL AND decided_by <> created_by)),
  CONSTRAINT pharmacy_pending_undecided
    CHECK (status <> 'pending' OR (decided_by IS NULL AND decided_at IS NULL)),
  CONSTRAINT pharmacy_rejected_decided
    CHECK (status <> 'rejected' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason IS NOT NULL)),
  CONSTRAINT pharmacy_decision_pair CHECK ((decided_by IS NULL) = (decided_at IS NULL))
);

CREATE INDEX idx_pharmacy_name_key ON crm.pharmacy (tenant_id, name_key);
CREATE INDEX idx_pharmacy_status ON crm.pharmacy (tenant_id, status);

SELECT crm.apply_tenant_isolation('crm.pharmacy');

/**
 * Who may decide a pharmacy a rep added in the field: somebody who supervises the rep, or an
 * administrator — never the rep. Checked here so a decision written at the psql prompt meets the
 * same rule as one through the API. A decision, once made, is not re-made: a rejected pharmacy
 * found again is added again, and a closed one stays closed.
 */
CREATE OR REPLACE FUNCTION crm.pharmacy_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'pharmacy-not-deletable: a pharmacy is closed, never deleted; links and visits name it'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.source <> OLD.source OR NEW.created_by <> OLD.created_by THEN
      RAISE EXCEPTION 'pharmacy-identity-fixed: who added a pharmacy, and how, is a record'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status IN ('rejected', 'closed') AND NEW.status <> OLD.status THEN
      RAISE EXCEPTION 'pharmacy-decided: a % pharmacy is not reopened; add it again', OLD.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'pending' AND NEW.status IN ('active', 'rejected') AND OLD.source = 'field' THEN
      IF NEW.decided_by IS NULL OR NEW.decided_by = OLD.created_by
         OR NOT (crm.rep_can_supervise(NEW.decided_by, OLD.created_by, CURRENT_DATE)
                 OR crm.rep_has_role(NEW.decided_by, 'administrator', CURRENT_DATE)) THEN
        RAISE EXCEPTION 'pharmacy-decider: a pharmacy a rep added is decided by somebody who supervises them, or an administrator — never by the rep'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER pharmacy_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.pharmacy
  FOR EACH ROW EXECUTE FUNCTION crm.pharmacy_guard();

-- Territory for a pharmacy that is NOT an ERP account: the same shape and the same overlap rule
-- as `crm.account_assignment` (0010), so a report that asks "whose pharmacies" reads one rule. A
-- pharmacy that IS an ERP account takes its territory from the account's assignment and is
-- refused a row here, so the two can never disagree about the same pharmacy.
CREATE TABLE crm.pharmacy_assignment (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  pharmacy_id   uuid NOT NULL,
  territory_id  uuid NOT NULL,
  valid_from    date NOT NULL,
  valid_to      date,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pharmacy_assignment_dates CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT pharmacy_assignment_pharmacy_id_fkey
    FOREIGN KEY (tenant_id, pharmacy_id) REFERENCES crm.pharmacy (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT pharmacy_assignment_territory_id_fkey
    FOREIGN KEY (tenant_id, territory_id) REFERENCES crm.territory (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT pharmacy_assignment_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

ALTER TABLE crm.pharmacy_assignment ADD CONSTRAINT pharmacy_assignment_no_overlap
  EXCLUDE USING gist (
    tenant_id WITH =,
    pharmacy_id WITH =,
    daterange(valid_from, valid_to, '[)') WITH &&
  );

CREATE INDEX idx_pharmacy_assignment_terr ON crm.pharmacy_assignment (tenant_id, territory_id, valid_from);

SELECT crm.apply_tenant_isolation('crm.pharmacy_assignment');
-- Who moved a pharmacy between territories, and why (0061): the same question a commission run
-- asks of an account.
SELECT crm.require_config_attribution('crm.pharmacy_assignment');

CREATE OR REPLACE FUNCTION crm.pharmacy_assignment_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM crm.pharmacy ph
              WHERE ph.tenant_id = NEW.tenant_id AND ph.id = NEW.pharmacy_id AND ph.erp_account_id IS NOT NULL) THEN
    RAISE EXCEPTION 'pharmacy-is-an-account: this pharmacy is an ERP account, so its territory is the account''s assignment'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER pharmacy_assignment_guard
  BEFORE INSERT OR UPDATE ON crm.pharmacy_assignment
  FOR EACH ROW EXECUTE FUNCTION crm.pharmacy_assignment_guard();

/**
 * The pharmacies a rep covers on a date: assigned to a territory they see, or an ERP account they
 * see. Built on 0011's two functions, so a manager covers their team's pharmacies through the
 * hierarchy exactly as they cover the team's accounts.
 */
CREATE OR REPLACE FUNCTION crm.visible_pharmacy_ids(
  p_rep_profile_id uuid,
  p_on_date        date DEFAULT CURRENT_DATE
)
RETURNS TABLE (pharmacy_id uuid)
LANGUAGE sql STABLE AS $$
  SELECT pa.pharmacy_id
    FROM crm.pharmacy_assignment pa
    JOIN crm.visible_territory_ids(p_rep_profile_id, p_on_date) v ON v.territory_id = pa.territory_id
   WHERE pa.valid_from <= p_on_date AND (pa.valid_to IS NULL OR pa.valid_to > p_on_date)
  UNION
  SELECT ph.id
    FROM crm.pharmacy ph
    JOIN crm.visible_account_ids(p_rep_profile_id, p_on_date) va ON va.erp_account_id = ph.erp_account_id::text;
$$;

-- ---------------------------------------------------------------------------
-- A place's location.
-- ---------------------------------------------------------------------------

-- ONE ROW PER PLACE, keyed by what the place is: a doctor's practice is an ERP account (plus the
-- contact, when one doctor at an account practises somewhere else), a pharmacy is a register row.
-- `place_key` is the one text key both kinds share, so uniqueness is a plain constraint rather
-- than two partial indexes.
CREATE TABLE crm.place_location (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  place_kind       text NOT NULL CHECK (place_kind IN ('account', 'pharmacy')),
  erp_account_id   crm.erp_record_id,
  erp_contact_id   crm.erp_record_id,
  pharmacy_id      uuid,
  place_key        text GENERATED ALWAYS AS (
                     CASE place_kind
                       WHEN 'account' THEN 'account:' || erp_account_id::text || ':' || COALESCE(erp_contact_id::text, '')
                       ELSE 'pharmacy:' || pharmacy_id::text
                     END) STORED,

  latitude         numeric(9,6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude        numeric(9,6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  -- The capturing device's own estimate, NULL from an import. Shown beside the pin so a manager
  -- deciding a change can see that the old one was a 400 m guess.
  accuracy_m       numeric(8,2) CHECK (accuracy_m IS NULL OR accuracy_m >= 0),
  address          text CHECK (address IS NULL OR length(trim(address)) BETWEEN 1 AND 400),
  source           text NOT NULL CHECK (source IN ('field_capture', 'import')),
  captured_by      uuid NOT NULL,
  captured_at      timestamptz NOT NULL DEFAULT now(),
  -- The approved change the current coordinates came from; NULL while they are the first ones.
  last_change_id   uuid,

  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT place_location_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT place_location_place_key UNIQUE (tenant_id, place_key),
  CONSTRAINT place_location_shape CHECK (
    (place_kind = 'account' AND erp_account_id IS NOT NULL AND pharmacy_id IS NULL)
 OR (place_kind = 'pharmacy' AND pharmacy_id IS NOT NULL AND erp_account_id IS NULL AND erp_contact_id IS NULL)),
  CONSTRAINT place_location_pharmacy_id_fkey
    FOREIGN KEY (tenant_id, pharmacy_id) REFERENCES crm.pharmacy (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT place_location_captured_by_fkey
    FOREIGN KEY (tenant_id, captured_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT place_location_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

-- The bounding-box prefilter of the nearby search reads this: latitude narrows to a band, the
-- longitude bound then filters what the band holds.
CREATE INDEX idx_place_location_lat ON crm.place_location (tenant_id, place_kind, latitude, longitude);
CREATE INDEX idx_place_location_account ON crm.place_location (tenant_id, erp_account_id);

SELECT crm.apply_tenant_isolation('crm.place_location');

-- A proposed move of a pin, and its decision.
CREATE TABLE crm.place_location_change (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL,
  place_location_id  uuid NOT NULL,
  latitude           numeric(9,6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude          numeric(9,6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_m         numeric(8,2) CHECK (accuracy_m IS NULL OR accuracy_m >= 0),
  address            text CHECK (address IS NULL OR length(trim(address)) BETWEEN 1 AND 400),
  -- How far the pin would move, computed when proposed against the pin as it was then: the one
  -- figure a manager deciding the change most needs, and one that does not move afterwards.
  distance_moved_m   numeric(10,1) NOT NULL,
  reason             text NOT NULL CHECK (length(trim(reason)) BETWEEN 10 AND 1000),
  proposed_by        uuid NOT NULL,
  proposed_at        timestamptz NOT NULL DEFAULT now(),
  status             text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  decided_by         uuid,
  decided_at         timestamptz,
  decision_reason    text CHECK (decision_reason IS NULL OR length(trim(decision_reason)) BETWEEN 3 AND 1000),
  -- Stamped by the statement that moves the pin, so one approval moves it once (0062's rule).
  applied_at         timestamptz,

  CONSTRAINT place_location_change_four_eyes CHECK (decided_by IS NULL OR decided_by <> proposed_by),
  CONSTRAINT place_location_change_decided
    CHECK ((status = 'pending') = (decided_at IS NULL)
       AND (status IN ('approved', 'rejected')) = (decided_by IS NOT NULL)),
  CONSTRAINT place_location_change_rejection_reason
    CHECK (status <> 'rejected' OR decision_reason IS NOT NULL),
  CONSTRAINT place_location_change_applied_only_approved
    CHECK (applied_at IS NULL OR status = 'approved'),
  CONSTRAINT place_location_change_place_location_id_fkey
    FOREIGN KEY (tenant_id, place_location_id) REFERENCES crm.place_location (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT place_location_change_proposed_by_fkey
    FOREIGN KEY (tenant_id, proposed_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT place_location_change_decided_by_fkey
    FOREIGN KEY (tenant_id, decided_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT place_location_change_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_place_location_change_place ON crm.place_location_change (tenant_id, place_location_id, status);
CREATE INDEX idx_place_location_change_pending ON crm.place_location_change (tenant_id, status, proposed_at);

SELECT crm.apply_tenant_isolation('crm.place_location_change');

/**
 * A change is proposed once per place at a time, decided by somebody who supervises the proposer
 * or an administrator, and never re-decided. `withdrawn` is the proposer's own way out; somebody
 * else REJECTS. Only `applied_at` moves on a decided row, and only once.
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
    IF EXISTS (SELECT 1 FROM crm.place_location_change c
                WHERE c.tenant_id = NEW.tenant_id AND c.place_location_id = NEW.place_location_id
                  AND c.status = 'pending') THEN
      RAISE EXCEPTION 'place-change-pending: this place already has a proposed change waiting for a decision'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.place_location_id, NEW.latitude, NEW.longitude, NEW.accuracy_m, NEW.address,
      NEW.distance_moved_m, NEW.reason, NEW.proposed_by, NEW.proposed_at)
     IS DISTINCT FROM
     (OLD.id, OLD.place_location_id, OLD.latitude, OLD.longitude, OLD.accuracy_m, OLD.address,
      OLD.distance_moved_m, OLD.reason, OLD.proposed_by, OLD.proposed_at) THEN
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

CREATE TRIGGER place_location_change_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.place_location_change
  FOR EACH ROW EXECUTE FUNCTION crm.place_location_change_guard();

/**
 * The pin itself: what a place IS never changes, and where it is changes only by an approved,
 * unspent proposal for exactly the new coordinates — which this statement then spends.
 */
CREATE OR REPLACE FUNCTION crm.place_location_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c crm.place_location_change%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'place-location-not-deletable: a place keeps its pin; move it through a proposal'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.last_change_id IS NOT NULL THEN
      RAISE EXCEPTION 'place-location-first: a first location is captured, not approved' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.place_kind, NEW.erp_account_id, NEW.erp_contact_id, NEW.pharmacy_id, NEW.source,
      NEW.captured_by, NEW.captured_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.place_kind, OLD.erp_account_id, OLD.erp_contact_id, OLD.pharmacy_id, OLD.source,
      OLD.captured_by, OLD.captured_at, OLD.created_at) THEN
    RAISE EXCEPTION 'place-location-identity: which place a pin belongs to, and who first set it, are fixed'
      USING ERRCODE = 'check_violation';
  END IF;

  IF (NEW.latitude, NEW.longitude, NEW.accuracy_m, NEW.address)
     IS NOT DISTINCT FROM (OLD.latitude, OLD.longitude, OLD.accuracy_m, OLD.address)
     AND NEW.last_change_id IS NOT DISTINCT FROM OLD.last_change_id THEN
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF NEW.last_change_id IS NULL OR NEW.last_change_id IS NOT DISTINCT FROM OLD.last_change_id THEN
    RAISE EXCEPTION 'place-location-needs-approval: moving a pin takes an approved proposal'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO c FROM crm.place_location_change
   WHERE tenant_id = NEW.tenant_id AND id = NEW.last_change_id
   FOR UPDATE;
  IF NOT FOUND OR c.place_location_id <> NEW.id OR c.status <> 'approved' OR c.applied_at IS NOT NULL
     OR (c.latitude, c.longitude, c.accuracy_m, c.address) IS DISTINCT FROM
        (NEW.latitude, NEW.longitude, NEW.accuracy_m, NEW.address) THEN
    RAISE EXCEPTION 'place-location-needs-approval: the proposal named is not an approved, unspent change to exactly these coordinates'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE crm.place_location_change SET applied_at = now()
   WHERE tenant_id = NEW.tenant_id AND id = c.id;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER place_location_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.place_location
  FOR EACH ROW EXECUTE FUNCTION crm.place_location_guard();

COMMENT ON TABLE crm.place_location IS
  'Where a place is (0135): a doctor''s practice (ERP account, optionally per contact) or a pharmacy. First capture direct; every later move by an approved crm.place_location_change.';
COMMENT ON TABLE crm.place_location_change IS
  'A proposed move of a place''s pin and its four-eyed decision (0135). applied_at is stamped when the pin moves, once.';
COMMENT ON TABLE crm.pharmacy IS
  'The CRM''s pharmacy register (0135). Company-wide; a field addition is pending until somebody else confirms it.';
COMMENT ON TABLE crm.pharmacy_assignment IS
  'A pharmacy''s territory, effective-dated, for a pharmacy that is not an ERP account (0135).';
COMMENT ON TABLE crm.place_policy IS
  'The tenant''s check-in verification thresholds (0135); absent means the defaults in crm.place_policy_in_force().';

-- ERASE with the tenant, all five. A practice's address and a pharmacy's are business records,
-- not personal data; a place change carries the proposer's id and the coordinates of a PLACE, not
-- of the rep. The visit check (0136) is where a rep's position is measured, and follows the visit.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('place_policy', 'erase', NULL, NULL, NULL, NULL, 'crm:0135', now()),
       ('pharmacy', 'erase', NULL, NULL, NULL, NULL, 'crm:0135', now()),
       ('pharmacy_assignment', 'erase', NULL, NULL, NULL, NULL, 'crm:0135', now()),
       ('place_location', 'erase', NULL, NULL, NULL, NULL, 'crm:0135', now()),
       ('place_location_change', 'erase', NULL, NULL, NULL, NULL, 'crm:0135', now())
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('pharmacy', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'The ERP customer a pharmacy in the register is (0135), when it is one. An orphan is a customer the ERP stopped publishing; the pharmacy stays in the register.', 'crm:0135'),
  ('place_location', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'The ERP account whose practice a pin locates (0135). An orphan is an account the ERP stopped publishing; its pin stays, so a historical visit check keeps its place.', 'crm:0135'),
  ('place_location', 'erp_contact_id', 'reference', 'Contact', NULL, NULL,
   'Contacts are not mirrored, so a contact-specific pin cannot be checked against a snapshot.',
   'The doctor at an account whose practice is somewhere else (0135).', 'crm:0135')
ON CONFLICT (source_table, source_column) DO NOTHING;
