-- 0300_approvals_follow_ups.sql
--
-- The follow-ups ADR-0028 and ADR-0029 left open (docs/ADR-0030).
--
-- 1. THE AWAY FLOOR IS REFUSED BY THE ROW. Since 0280 a supervisor who is away while somebody
--    else can decide a submitted expense claim was refused by the route only; the row checked a
--    delegate's decision and nothing else. The decision now asks the same question the route
--    asks, in the same transaction (`crm.expense_claimant_deciders`): an away supervisor who is
--    not among the deciders is refused, and a delegate must say whom they decide for. Who may
--    decide at all (supervision) stays the route's rule, as it always was.
--
-- 2. THE DECIDERS ARE A QUESTION ABOUT A CLAIMANT. `crm.expense_claim_deciders(claim)` reads the
--    claim only to find its claimant; everything else it answers depends on the claimant and the
--    moment. `crm.expense_claimant_deciders(claimant, at)` is that answer, and the claim function
--    now wraps it. The decision queue asks it once per claimant rather than once per claim, and
--    the row trigger asks it without reading the row it is guarding.
--
-- 3. A PERSON'S TIME ZONE HAS A HISTORY. `crm.rep_calendar_change` keeps every change of a
--    person's own zone: who made it, when, the zone before and the zone after. It is written by
--    the database, so no writer can change a zone without leaving a record. To make "back to the
--    company's" a change with an author, clearing a zone is now an UPDATE that sets it to NULL
--    (with `set_by`), not a DELETE that could name nobody.
--
-- 4. "ALREADY TOLD IT IS LATE" IS KEPT. The disclosure reminder (0290) decided whether a person
--    had already been told a year was late from the notices they hold, and the notification prune
--    removes old read notices, so a pruned notice meant being told again. `crm.tov_late_told`
--    keeps, per person and year, the countries they were told were late and whether unplaced
--    transfers were among it. It is filled from the notices already held, below.

-- ---------------------------------------------------------------------------------------------
-- 1–2. The deciders of a claimant, and the row asks them.
-- ---------------------------------------------------------------------------------------------
/**
 * Who may decide a submitted claim of `p_claimant` at `p_at`, with absence (0280, restated here
 * against the claimant rather than a claim; 0300). Every active supervisor of the claimant on the
 * day, never the claimant; those away do not decide while somebody else can; their expense
 * delegate decides in their place, as `delegate`; and when everybody is away with nobody to take
 * over, they all stay deciders, marked `away`.
 */
CREATE OR REPLACE FUNCTION crm.expense_claimant_deciders(p_claimant uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (rep_profile_id uuid, standing text, on_behalf_of uuid, away boolean)
LANGUAGE sql STABLE AS $$
  WITH base AS (
    SELECT s.rep_profile_id AS who
      FROM crm.supervisors_of(p_claimant, p_at::date) s
      JOIN crm.rep_profile rp ON rp.id = s.rep_profile_id AND rp.status = 'active'
     WHERE s.rep_profile_id <> p_claimant
  ),
  b AS (
    SELECT base.who, crm.rep_absent_at(base.who, p_at) AS absent,
           crm.absence_delegate(base.who, p_at, 'expense') AS delegate
      FROM base
  ),
  present AS (
    SELECT b.who, 'supervisor'::text AS standing, NULL::uuid AS on_behalf_of, false AS away FROM b WHERE NOT b.absent
  ),
  deleg AS (
    SELECT DISTINCT ON (b.delegate) b.delegate AS who, 'delegate'::text AS standing, b.who AS on_behalf_of, false AS away
      FROM b
      JOIN crm.rep_profile dp ON dp.id = b.delegate AND dp.status = 'active'
     WHERE b.absent AND b.delegate IS NOT NULL
       AND b.delegate <> p_claimant
       AND NOT crm.rep_absent_at(b.delegate, p_at)
       AND b.delegate NOT IN (SELECT present.who FROM present)
     ORDER BY b.delegate, b.who
  ),
  floor AS (
    SELECT b.who, 'supervisor'::text, NULL::uuid, true
      FROM b
     WHERE b.absent AND NOT EXISTS (SELECT 1 FROM present) AND NOT EXISTS (SELECT 1 FROM deleg)
  )
  SELECT * FROM present
  UNION ALL SELECT * FROM deleg
  UNION ALL SELECT * FROM floor
  ORDER BY 4, 2, 1;
$$;

/** 0280's function, unchanged in what it answers: the deciders of a claim that is still submitted. */
CREATE OR REPLACE FUNCTION crm.expense_claim_deciders(p_claim_id uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (rep_profile_id uuid, standing text, on_behalf_of uuid, away boolean)
LANGUAGE sql STABLE AS $$
  SELECT d.*
    FROM crm.expense_claim e
    CROSS JOIN LATERAL crm.expense_claimant_deciders(e.rep_profile_id, p_at) d
   WHERE e.id = p_claim_id AND e.state = 'submitted';
$$;

/**
 * The away floor, held by the row (0300). A supervisor of the claimant who is away does not decide
 * a submitted claim while somebody else can: a present supervisor, or the delegate an away one
 * named. Asked of the claimant and the moment — `crm.expense_claimant_deciders(claimant, now())`,
 * the function the route and the queue ask — never of the row being written, so the answer does
 * not depend on the statement's own changes.
 *
 *   * `expense-claim-away`: the decider is an active supervisor of the claimant, is away now, and
 *     is not among the deciders, so somebody else can decide. The sentence names when they are
 *     back, in the zone their absence was recorded in.
 *   * `expense-claim-delegate-unnamed`: the decider stands in for an absent supervisor and the row
 *     does not say for whom. 0280's guard checks the person a delegate names; this refuses a
 *     delegate who names nobody.
 *
 * What it deliberately does not refuse: a decision by somebody who is neither a supervisor nor a
 * delegate. That has always been the route's refusal (a 404, byte-identical to "no such claim"),
 * and the database has never held the supervision rule for expense claims; adding it here would be
 * a different rule from the one this file closes. The claimant deciding their own claim is the
 * four-eyes CHECKs', which name it.
 */
CREATE OR REPLACE FUNCTION crm.expense_claim_decider_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  decider  uuid;
  for_whom uuid;
  verb     text;
  mine     record;
BEGIN
  IF OLD.state <> 'submitted' OR NEW.state NOT IN ('approved', 'rejected') THEN
    RETURN NEW;
  END IF;
  IF NEW.state = 'approved' THEN
    decider := NEW.approved_by; for_whom := NEW.approved_for; verb := 'approve';
  ELSE
    decider := NEW.rejected_by; for_whom := NEW.rejected_for; verb := 'reject';
  END IF;
  -- No actor, or the claimant: the field and four-eyes CHECKs refuse these with their own names.
  IF decider IS NULL OR decider = OLD.rep_profile_id THEN
    RETURN NEW;
  END IF;
  SELECT d.standing, d.on_behalf_of, d.away INTO mine
    FROM crm.expense_claimant_deciders(OLD.rep_profile_id, now()) d
   WHERE d.rep_profile_id = decider
   LIMIT 1;
  IF FOUND THEN
    IF mine.standing = 'delegate' AND for_whom IS NULL THEN
      RAISE EXCEPTION 'expense-claim-delegate-unnamed: % decides expense claim % in place of an absent supervisor and must say for whom',
        decider, OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF crm.rep_absent_at(decider, now()) AND crm.expense_claim_standing(OLD.rep_profile_id, decider, now()) THEN
    RAISE EXCEPTION 'expense-claim-away: % is recorded as away until %, and someone else can % expense claim % now',
      decider, COALESCE(crm.absence_until(decider, now()), 'later'), verb, OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- Named to fire after `expense_claim_decided_for_guard` (triggers of one event fire in name order),
-- so a decision in somebody's name is refused for that first, with 0280's sentence.
CREATE TRIGGER expense_claim_decider_guard
  BEFORE UPDATE ON crm.expense_claim
  FOR EACH ROW EXECUTE FUNCTION crm.expense_claim_decider_guard();

-- ---------------------------------------------------------------------------------------------
-- 3. A person's time zone, and its history.
-- ---------------------------------------------------------------------------------------------
-- NULL means "the company's again": clearing is an attributed UPDATE, not an anonymous DELETE.
ALTER TABLE crm.rep_calendar ALTER COLUMN time_zone DROP NOT NULL;

COMMENT ON TABLE crm.rep_calendar IS
  'A person''s own time zone, in which a part-day absence of theirs is read (0280, docs/ADR-0028). No row, or a NULL zone, means the company''s (0300, docs/ADR-0030).';

/** 0280's guard, with a NULL zone accepted: it means the person's absences are read in the company's zone again. */
CREATE OR REPLACE FUNCTION crm.rep_calendar_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.time_zone IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.time_zone) THEN
    RAISE EXCEPTION 'rep-calendar-zone: % is not a time zone this server knows; use an IANA name such as Asia/Riyadh', NEW.time_zone
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.tenant_id, NEW.rep_profile_id) IS DISTINCT FROM (OLD.tenant_id, OLD.rep_profile_id) THEN
    RAISE EXCEPTION 'rep-calendar-not-allowed: a person''s time zone belongs to that person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT crm.may_record_absence_for(NEW.set_by, NEW.rep_profile_id) THEN
    RAISE EXCEPTION 'rep-calendar-not-allowed: only the person, a manager over them or an administrator sets their time zone'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

/** The person's own zone, else their company's, else UTC. A NULL zone is the company's (0300). */
CREATE OR REPLACE FUNCTION crm.rep_time_zone(p_rep_profile_id uuid)
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT c.time_zone FROM crm.rep_calendar c WHERE c.rep_profile_id = p_rep_profile_id),
    crm.company_time_zone((SELECT rp.tenant_id FROM crm.rep_profile rp WHERE rp.id = p_rep_profile_id)));
$$;

CREATE TABLE crm.rep_calendar_change (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  rep_profile_id      uuid NOT NULL,
  -- The zone before and after. NULL is the company's.
  previous_time_zone  text CHECK (previous_time_zone IS NULL OR length(previous_time_zone) BETWEEN 1 AND 64),
  new_time_zone       text CHECK (new_time_zone IS NULL OR length(new_time_zone) BETWEEN 1 AND 64),
  -- False only for the rows this migration wrote for zones set before the history existed: what
  -- the zone was before them was never recorded, so `previous_time_zone` is unknown, not the company's.
  previous_known      boolean NOT NULL DEFAULT true,
  changed_by          uuid NOT NULL,
  changed_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rep_calendar_change_is_a_change
    CHECK (NOT previous_known OR previous_time_zone IS DISTINCT FROM new_time_zone),
  CONSTRAINT rep_calendar_change_unknown_previous_is_null
    CHECK (previous_known OR previous_time_zone IS NULL),
  CONSTRAINT rep_calendar_change_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT rep_calendar_change_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rep_calendar_change_changed_by_fkey
    FOREIGN KEY (tenant_id, changed_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX ix_rep_calendar_change_rep ON crm.rep_calendar_change (tenant_id, rep_profile_id, changed_at DESC, id DESC);

SELECT crm.apply_tenant_isolation('crm.rep_calendar_change');

COMMENT ON TABLE crm.rep_calendar_change IS
  'Every change of a person''s own time zone: who, when, the zone before and after; NULL is the company''s (0300, docs/ADR-0030). Written by the database from crm.rep_calendar, never by a client.';

/** A change of a person's zone is recorded, by whoever the row says set it. */
CREATE OR REPLACE FUNCTION crm.rep_calendar_record_change()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  before_zone text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.time_zone END;
BEGIN
  IF before_zone IS DISTINCT FROM NEW.time_zone THEN
    INSERT INTO crm.rep_calendar_change (tenant_id, rep_profile_id, previous_time_zone, new_time_zone, changed_by, changed_at)
    VALUES (NEW.tenant_id, NEW.rep_profile_id, before_zone, NEW.time_zone, NEW.set_by, NEW.updated_at);
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER rep_calendar_record_change
  AFTER INSERT OR UPDATE ON crm.rep_calendar
  FOR EACH ROW EXECUTE FUNCTION crm.rep_calendar_record_change();

/** The history is a record: written by the trigger above, never edited. Erasure still deletes it. */
CREATE OR REPLACE FUNCTION crm.rep_calendar_change_frozen()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rep-calendar-change-frozen: a time zone change is a record and is not edited (id %)', OLD.id
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER rep_calendar_change_frozen
  BEFORE UPDATE ON crm.rep_calendar_change
  FOR EACH ROW EXECUTE FUNCTION crm.rep_calendar_change_frozen();

-- ---------------------------------------------------------------------------------------------
-- 4. Who has been told a disclosure year is late.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.tov_late_told (
  tenant_id        uuid NOT NULL,
  reporting_year   integer NOT NULL CHECK (reporting_year BETWEEN 2015 AND 2100),
  rep_profile_id   uuid NOT NULL,
  -- Every country this person has been told was late for this year, sorted and distinct.
  countries        text[] NOT NULL DEFAULT '{}',
  -- Whether unplaced transfers were among what they were told was late.
  unplaced         boolean NOT NULL DEFAULT false,
  first_told_at    timestamptz NOT NULL DEFAULT now(),
  last_told_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reporting_year, rep_profile_id),
  CONSTRAINT tov_late_told_countries_shape
    CHECK (array_position(countries, NULL) IS NULL AND cardinality(countries) <= 300),
  CONSTRAINT tov_late_told_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT tov_late_told_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.tov_late_told');

COMMENT ON TABLE crm.tov_late_told IS
  'Who has been told that a disclosure reporting year is past its deadline, for which countries and whether unplaced transfers were among it (0300, docs/ADR-0030). Kept apart from the notices, which the prune removes.';

-- ---------------------------------------------------------------------------------------------
-- What is already known, one tenant at a time: every table here forces row security, and a
-- migration is no exception (0290's loop).
--
--   * Each zone set before the history existed gets one row, with the zone before it unknown.
--   * Each person already told a year was late, by a notice they still hold, is recorded as told
--     the countries those notices named, read as the application read them in 0290: the
--     outstanding countries, and unplaced when a notice counted any.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT tenant_id FROM crm.tenant LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);

    INSERT INTO crm.rep_calendar_change
      (tenant_id, rep_profile_id, previous_time_zone, new_time_zone, previous_known, changed_by, changed_at)
    SELECT c.tenant_id, c.rep_profile_id, NULL, c.time_zone, false, c.set_by, c.updated_at
      FROM crm.rep_calendar c
     WHERE c.time_zone IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM crm.rep_calendar_change x WHERE x.rep_profile_id = c.rep_profile_id);

    INSERT INTO crm.tov_late_told (tenant_id, reporting_year, rep_profile_id, countries, unplaced, first_told_at, last_told_at)
    SELECT told.tenant_id, told.reporting_year, told.rep_profile_id,
           COALESCE(ARRAY(SELECT DISTINCT e #>> '{}'
                            FROM crm.notification m
                            CROSS JOIN LATERAL jsonb_array_elements(
                              CASE WHEN jsonb_typeof(m.payload->'outstanding') = 'array'
                                   THEN m.payload->'outstanding' ELSE '[]'::jsonb END) e
                           WHERE m.kind = 'disclosure_deadline_passed'
                             AND jsonb_typeof(e) = 'string'
                             AND m.recipient_rep_profile_id = told.rep_profile_id
                             AND m.payload->>'year' = told.reporting_year::text
                           ORDER BY 1), '{}'),
           told.unplaced, told.first_told_at, told.last_told_at
      FROM (SELECT n.tenant_id, (n.payload->>'year')::integer AS reporting_year,
                   n.recipient_rep_profile_id AS rep_profile_id,
                   bool_or(CASE WHEN jsonb_typeof(n.payload->'unplaced') = 'number' THEN (n.payload->>'unplaced')::numeric > 0 ELSE false END) AS unplaced,
                   min(n.created_at) AS first_told_at, max(n.created_at) AS last_told_at
              FROM crm.notification n
             WHERE n.kind = 'disclosure_deadline_passed'
               AND n.payload->>'year' ~ '^(201[5-9]|20[2-9][0-9]|2100)$'
             GROUP BY 1, 2, 3) told
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 5. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('rep_calendar_change', 'erase', NULL, NULL, NULL, NULL, 'crm:0300', now()),
       ('tov_late_told', 'erase', NULL, NULL, NULL, NULL, 'crm:0300', now())
ON CONFLICT (table_name) DO NOTHING;
