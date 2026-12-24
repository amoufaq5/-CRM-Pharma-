-- 0230_an_absent_approver_is_passed_at_once.sql
--
-- Two of ADR-0018's open items (docs/ADR-0023 §1–§2).
--
-- 1. AN ABSENCE CALENDAR. 0180 read absence from the clock: a supervisor on leave held a count's
--    request for one whole `escalate_after_hours` period before the next level saw it, because
--    nothing in the CRM said they were away. `crm.rep_absence` says so. While an approver is
--    absent their request goes, AT ONCE, to the delegate they named, or — with no delegate, or one
--    who cannot take it — to the next level up, exactly as 0180 already passes a suspended or
--    departed manager. The rule still never routes a request to the rep whose bag was counted or
--    to the person who counted it, whoever is away and whoever was named.
--
--    Who may record one: the person themself, anybody who supervises them on the day, or an
--    administrator — checked by a trigger, so the route is not the only guard. An absence is never
--    edited and never deleted; it is cancelled, by one of the same people, with a reason. The row
--    is the audit: who recorded it, when, why, and who cancelled it and why.
--
-- 2. A POLICY CHANGE THAT LETS MORE THROUGH TAKES TWO PEOPLE. Raising `auto_approve_units`, or
--    turning `controlled_always` off, lets differences be applied with nobody reviewing them, and
--    one administrator could do it alone. 0062's rule machinery is reused — the same proposal, the
--    same apply-on-approval, the same re-check of both actors' grants — and grows the one thing
--    0091 said it lacked: directions that compare with the value in force (`increase`,
--    `decrease`). Lowering the threshold, turning `controlled_always` back on, and every change to
--    `escalate_after_hours` keep one signature: each makes MORE counts wait or changes only how
--    soon the next level is asked, never whether somebody looks.
--
--    A CREATION IS JUDGED AGAINST THE DEFAULTS, except by an `any_change` rule. 0062 exempts an
--    INSERT because "a creation changes nothing" — true of a value that has no previous one, which
--    is what an expense account mapping is and why `any_change` keeps the exemption. A policy row
--    whose absence MEANS its declared defaults is different: creating it at `auto_approve_units =
--    1000` raises the threshold from the 0 that was in force, and creating it with
--    `controlled_always = false` turns off a check that was on. With the exemption, that INSERT
--    would be the way around the rule on every tenant that had never saved its policy. So a
--    directional rule (`to_true`, `to_false`, `increase`, `decrease`) judges a created row against
--    the declared defaults: the columns the INSERT sets away from their default are the change.
--    No existing directional rule is weakened by this, and none is reached in practice — the one
--    0062 has (`disposal_policy.auto_writeoff_promo`) is on a row the tenant's own trigger creates
--    at its defaults.

-- ---------------------------------------------------------------------------------------------
-- 1. Absences.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.rep_absence (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL,
  rep_profile_id           uuid NOT NULL,
  -- Both inclusive: the person is away from the morning of `starts_on` to the evening of `ends_on`.
  starts_on                date NOT NULL,
  ends_on                  date NOT NULL,
  -- Who takes their approvals while they are away. Optional: with nobody named, the request goes up.
  delegate_rep_profile_id  uuid,
  -- Why, in words a colleague may read. Not a diagnosis: "annual leave", "conference", "sick leave".
  reason                   text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  recorded_by              uuid NOT NULL,
  recorded_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  cancelled_by             uuid,
  cancelled_at             timestamptz,
  cancel_reason            text CHECK (cancel_reason IS NULL OR length(btrim(cancel_reason)) BETWEEN 3 AND 500),

  CONSTRAINT rep_absence_dates CHECK (ends_on >= starts_on),
  -- A year at most: an absence longer than that is a departure, which is the profile's status.
  CONSTRAINT rep_absence_at_most_a_year CHECK (ends_on - starts_on <= 366),
  CONSTRAINT rep_absence_not_own_delegate CHECK (delegate_rep_profile_id IS DISTINCT FROM rep_profile_id),
  CONSTRAINT rep_absence_cancelled_triple
    CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),

  CONSTRAINT rep_absence_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rep_absence_delegate_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, delegate_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rep_absence_recorded_by_fkey
    FOREIGN KEY (tenant_id, recorded_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rep_absence_cancelled_by_fkey
    FOREIGN KEY (tenant_id, cancelled_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rep_absence_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_rep_absence_rep ON crm.rep_absence (tenant_id, rep_profile_id, starts_on DESC);
CREATE INDEX idx_rep_absence_current
  ON crm.rep_absence (tenant_id, rep_profile_id, starts_on, ends_on) WHERE cancelled_at IS NULL;

SELECT crm.apply_tenant_isolation('crm.rep_absence');

COMMENT ON TABLE crm.rep_absence IS
  'When a person is away, and who takes their approvals (0230, docs/ADR-0023). Recorded by the person, their manager or an administrator; never edited or deleted, only cancelled with a reason.';

/** Is this person away on this day? One answer for every reader: the approver rule, the routes, the screens. */
CREATE OR REPLACE FUNCTION crm.rep_absent_on(p_rep_profile_id uuid, p_on date)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM crm.rep_absence a
     WHERE a.rep_profile_id = p_rep_profile_id AND a.cancelled_at IS NULL
       AND a.starts_on <= p_on AND a.ends_on >= p_on);
$$;

/** May `p_actor` record or cancel `p_rep`'s absence today: themself, a manager over them, or an administrator. */
CREATE OR REPLACE FUNCTION crm.may_record_absence_for(p_actor uuid, p_rep uuid)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT crm.rep_can_supervise(p_actor, p_rep, CURRENT_DATE) OR crm.rep_has_role(p_actor, 'administrator');
$$;

/**
 * An absence is recorded by somebody entitled to, does not overlap another current one for the
 * same person (two at once would leave "who takes over" with two answers), and names an active
 * delegate. Never edited except to cancel it once; never deleted except by the erasure of a tenant
 * the ERP deleted.
 */
CREATE OR REPLACE FUNCTION crm.rep_absence_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delegate_status text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'rep-absence-born-cancelled: an absence is recorded open and cancelled afterwards'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT crm.may_record_absence_for(NEW.recorded_by, NEW.rep_profile_id) THEN
      RAISE EXCEPTION 'rep-absence-not-allowed: only the person, a manager over them or an administrator records their absence'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.delegate_rep_profile_id IS NOT NULL THEN
      SELECT status INTO delegate_status FROM crm.rep_profile WHERE id = NEW.delegate_rep_profile_id;
      IF delegate_status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'rep-absence-delegate-inactive: the person named to take over is not active'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    -- Two absences recorded at once for one person would each miss the other: serialise them.
    PERFORM pg_advisory_xact_lock(hashtextextended('crm.rep_absence:' || NEW.rep_profile_id::text, 0));
    IF EXISTS (SELECT 1 FROM crm.rep_absence a
                WHERE a.tenant_id = NEW.tenant_id AND a.rep_profile_id = NEW.rep_profile_id
                  AND a.cancelled_at IS NULL AND a.id <> NEW.id
                  AND a.starts_on <= NEW.ends_on AND a.ends_on >= NEW.starts_on) THEN
      RAISE EXCEPTION 'rep-absence-overlap: this person already has an absence recorded for some of those days; cancel it first'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only the cancellation, once, by somebody entitled to.
  IF ROW(NEW.tenant_id, NEW.rep_profile_id, NEW.starts_on, NEW.ends_on, NEW.delegate_rep_profile_id,
         NEW.reason, NEW.recorded_by, NEW.recorded_at)
     IS DISTINCT FROM
     ROW(OLD.tenant_id, OLD.rep_profile_id, OLD.starts_on, OLD.ends_on, OLD.delegate_rep_profile_id,
         OLD.reason, OLD.recorded_by, OLD.recorded_at) THEN
    RAISE EXCEPTION 'rep-absence-frozen: an absence is not edited; cancel it and record the right one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'rep-absence-cancelled: absence % was already cancelled', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cancelled_at IS NOT NULL
     AND NEW.cancelled_by IS DISTINCT FROM OLD.recorded_by
     AND NOT crm.may_record_absence_for(NEW.cancelled_by, OLD.rep_profile_id) THEN
    RAISE EXCEPTION 'rep-absence-not-allowed: only the person, a manager over them, an administrator or whoever recorded it cancels an absence'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER rep_absence_guard
  BEFORE INSERT OR UPDATE ON crm.rep_absence
  FOR EACH ROW EXECUTE FUNCTION crm.rep_absence_guard();

CREATE OR REPLACE FUNCTION crm.rep_absence_no_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM crm.tenant t WHERE t.tenant_id = OLD.tenant_id AND t.status = 'erp_deleted') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'crm.rep_absence is not deleted: cancel the absence instead, so the record of who was away when stays (id %)', OLD.id
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER rep_absence_no_delete
  BEFORE DELETE ON crm.rep_absence
  FOR EACH ROW EXECUTE FUNCTION crm.rep_absence_no_delete();

-- ---------------------------------------------------------------------------------------------
-- 2. The approver rule, with absence.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.sample_count_adjustment DROP CONSTRAINT IF EXISTS sample_count_adjustment_decided_as_check;
ALTER TABLE crm.sample_count_adjustment ADD CONSTRAINT sample_count_adjustment_decided_as_check
  CHECK (decided_as IS NULL OR decided_as IN ('supervisor', 'escalated', 'administrator', 'delegate'));

/**
 * 0180's rule, with absence on the day `p_at` falls on. Changed in three places and no others:
 *
 *   * An AVAILABLE manager (active, not the rep, not the requester) who is ABSENT does not decide.
 *     Their named delegate does, at the manager's level, as `delegate` — when the delegate is
 *     active, not absent themself, and neither the rep nor the requester. Delegation is one step:
 *     a delegate's own delegate is not followed, so a chain of absences cannot carry a request to
 *     somebody nobody chose for it.
 *   * A level is AVAILABLE when anybody can decide at it, a delegate included. A level whose
 *     managers are all away with nobody (able to be) named is skipped AT ONCE — the request is
 *     with the next level from the moment the absence covers the day, not one period later.
 *   * An ADMINISTRATOR who is away is replaced by their delegate, as a manager is. When every
 *     administrator who could decide is away with nobody to take over, they all stay approvers:
 *     the administrators are the floor, and a request nobody may decide is worse than one decided
 *     by somebody on leave who chose to look.
 *
 * Unchanged: the supervisor level is still the first level with any manager at all, the waiting
 * still adds one available level per `escalate_after_hours`, and the rep and the requester are
 * never approvers in any standing.
 */
CREATE OR REPLACE FUNCTION crm.count_adjustment_approvers(p_adjustment_id uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (rep_profile_id uuid, level integer, standing text)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE adj AS (
    SELECT a.tenant_id, a.rep_profile_id AS rep, a.requested_by, p_at::date AS on_date,
           GREATEST(0, floor(extract(epoch FROM (p_at - a.requested_at)) / 3600.0 / a.escalate_after_hours))::integer AS periods
      FROM crm.sample_count_adjustment a
     WHERE a.id = p_adjustment_id
  ),
  tree AS MATERIALIZED (
    SELECT p.territory_id AS id, p.parent_id FROM crm.territory_parent_on((SELECT on_date FROM adj)) p
  ),
  chain AS (
    SELECT ta.territory_id, 0 AS depth
      FROM crm.territory_assignment ta, adj
     WHERE ta.tenant_id = adj.tenant_id
       AND ta.rep_profile_id = adj.rep
       AND ta.valid_from <= adj.on_date
       AND (ta.valid_to IS NULL OR ta.valid_to > adj.on_date)
    UNION
    SELECT t.parent_id, c.depth + 1
      FROM tree t
      JOIN chain c ON c.territory_id = t.id
     WHERE t.parent_id IS NOT NULL AND c.depth < 32
  ),
  mgr AS (
    SELECT ta.rep_profile_id,
           min(c.depth) AS level,
           bool_and(rp.status = 'active') AND ta.rep_profile_id <> (SELECT requested_by FROM adj) AS available
      FROM chain c
      JOIN crm.territory_assignment ta ON ta.territory_id = c.territory_id
      JOIN crm.rep_profile rp ON rp.id = ta.rep_profile_id
     WHERE ta.role = 'manager'
       AND ta.valid_from <= (SELECT on_date FROM adj)
       AND (ta.valid_to IS NULL OR ta.valid_to > (SELECT on_date FROM adj))
       AND ta.rep_profile_id <> (SELECT rep FROM adj)
     GROUP BY ta.rep_profile_id
  ),
  -- The absence covering the day, if any, and whom it names. At most one current absence per
  -- person covers a day (the guard refuses an overlap), so the lateral never chooses.
  mgr_abs AS (
    SELECT m.rep_profile_id, m.level, m.available, ab.id IS NOT NULL AS absent, ab.delegate_rep_profile_id AS delegate
      FROM mgr m
      LEFT JOIN LATERAL (
        SELECT a.id, a.delegate_rep_profile_id FROM crm.rep_absence a, adj
         WHERE a.tenant_id = adj.tenant_id AND a.rep_profile_id = m.rep_profile_id AND a.cancelled_at IS NULL
           AND a.starts_on <= adj.on_date AND a.ends_on >= adj.on_date
         ORDER BY a.recorded_at DESC LIMIT 1) ab ON true
  ),
  cand AS (
    SELECT m.rep_profile_id AS who, m.level, false AS by_delegation
      FROM mgr_abs m WHERE m.available AND NOT m.absent
    UNION ALL
    SELECT m.delegate, m.level, true
      FROM mgr_abs m
      JOIN crm.rep_profile dp ON dp.id = m.delegate AND dp.status = 'active', adj
     WHERE m.available AND m.absent AND m.delegate IS NOT NULL
       AND m.delegate <> adj.rep AND m.delegate <> adj.requested_by
       AND NOT crm.rep_absent_on(m.delegate, adj.on_date)
  ),
  -- A person reachable twice (a manager at one level and a delegate at another) sits at the
  -- nearest, in their own right before by delegation.
  cand_min AS (
    SELECT DISTINCT ON (c.who) c.who, c.level, c.by_delegation FROM cand c ORDER BY c.who, c.level, c.by_delegation
  ),
  first_any AS (SELECT min(m.level) AS l FROM mgr m),
  avail_levels AS (
    SELECT x.level, row_number() OVER (ORDER BY x.level) AS rk
      FROM (SELECT DISTINCT c.level FROM cand_min c) x
  ),
  n_levels AS (SELECT count(*)::integer AS n FROM avail_levels),
  chosen AS (
    SELECT c.who AS rep_profile_id, c.level,
           CASE WHEN c.by_delegation THEN 'delegate'
                WHEN c.level = (SELECT l FROM first_any) THEN 'supervisor'
                ELSE 'escalated' END AS standing
      FROM cand_min c
      JOIN avail_levels al ON al.level = c.level
     WHERE al.rk <= (SELECT periods FROM adj) + 1
  ),
  admin_pool AS (
    SELECT h.rep_profile_id, crm.rep_absent_on(h.rep_profile_id, adj.on_date) AS absent,
           (SELECT a.delegate_rep_profile_id FROM crm.rep_absence a
             WHERE a.tenant_id = adj.tenant_id AND a.rep_profile_id = h.rep_profile_id AND a.cancelled_at IS NULL
               AND a.starts_on <= adj.on_date AND a.ends_on >= adj.on_date
             ORDER BY a.recorded_at DESC LIMIT 1) AS delegate
      FROM adj, crm.role_holders('administrator', adj.on_date) h
     WHERE adj.periods + 1 > (SELECT n FROM n_levels)
       AND h.rep_profile_id <> adj.rep
       AND h.rep_profile_id <> adj.requested_by
  ),
  admin_cand AS (
    SELECT p.rep_profile_id AS who, 'administrator'::text AS standing FROM admin_pool p WHERE NOT p.absent
    UNION
    SELECT p.delegate, 'delegate'::text
      FROM admin_pool p
      JOIN crm.rep_profile dp ON dp.id = p.delegate AND dp.status = 'active', adj
     WHERE p.absent AND p.delegate IS NOT NULL
       AND p.delegate <> adj.rep AND p.delegate <> adj.requested_by
       AND NOT crm.rep_absent_on(p.delegate, adj.on_date)
  ),
  admins AS (
    SELECT DISTINCT ON (x.who) x.who, x.standing
      FROM (SELECT * FROM admin_cand
            UNION ALL
            -- Everybody who could decide is away and nobody can take over: they stay the floor.
            SELECT p.rep_profile_id, 'administrator' FROM admin_pool p
             WHERE NOT EXISTS (SELECT 1 FROM admin_cand)) x
     WHERE x.who NOT IN (SELECT c.rep_profile_id FROM chosen c)
     ORDER BY x.who, x.standing
  )
  SELECT c.rep_profile_id, c.level, c.standing FROM chosen c
  UNION ALL
  SELECT a.who, NULL::integer, a.standing FROM admins a
  ORDER BY 2 NULLS LAST, 1;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Directions that compare with the value in force.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.four_eyes_directions()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['any_change', 'to_true', 'to_false', 'increase', 'decrease'];
$$;

/**
 * A table's declared defaults, as jsonb keyed by column: what a row that does not exist stands for.
 * The same reading 0061's `crm.config_change_chosen_columns` makes, column by column.
 */
CREATE OR REPLACE FUNCTION crm.config_change_declared_defaults(p_table regclass)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  col           record;
  default_value jsonb;
  defaults      jsonb := '{}'::jsonb;
BEGIN
  FOR col IN
    SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS coltype,
           pg_get_expr(d.adbin, d.adrelid) AS declared_default
      FROM pg_attribute a
      JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = p_table AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname <> ALL (crm.config_change_key_columns(p_table))
       AND a.attname <> ALL (crm.config_change_ignored_columns())
  LOOP
    EXECUTE format('SELECT to_jsonb((%s)::%s)', col.declared_default, col.coltype) INTO default_value;
    defaults := defaults || jsonb_build_object(col.attname, default_value);
  END LOOP;
  RETURN defaults;
END
$$;

/** Did a numeric value move the way a magnitude rule watches? An unknown prior counts as moved. */
CREATE OR REPLACE FUNCTION crm.four_eyes_moved(p_new jsonb, p_prior jsonb, p_up boolean)
RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_new IS NULL OR jsonb_typeof(p_new) <> 'number' THEN true
    WHEN p_prior IS NULL OR jsonb_typeof(p_prior) <> 'number' THEN true
    WHEN p_up THEN (p_new #>> '{}')::numeric > (p_prior #>> '{}')::numeric
    ELSE (p_new #>> '{}')::numeric < (p_prior #>> '{}')::numeric
  END;
$$;

DROP FUNCTION IF EXISTS crm.four_eyes_required(text, jsonb);

/**
 * 0062's question, with the value in force. `p_prior` is the row before the change (or its
 * declared defaults); without it a magnitude rule cannot tell up from down and answers "two
 * people", which is the direction to fail in. `p_creation` drops the `any_change` rules, the
 * only ones a creation is exempt from — see the header.
 */
CREATE OR REPLACE FUNCTION crm.four_eyes_required(
  p_table    text,
  p_changes  jsonb,
  p_prior    jsonb DEFAULT NULL,
  p_creation boolean DEFAULT false
)
RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(array_agg(DISTINCT r.column_name ORDER BY r.column_name), ARRAY[]::text[])
    FROM crm.four_eyes_rule r
   WHERE r.table_name = p_table
     AND p_changes ? r.column_name
     AND (NOT p_creation OR r.direction <> 'any_change')
     AND CASE r.direction
           WHEN 'any_change' THEN true
           WHEN 'to_true'    THEN (p_changes -> r.column_name) = 'true'::jsonb
           WHEN 'to_false'   THEN (p_changes -> r.column_name) = 'false'::jsonb
           WHEN 'increase'   THEN crm.four_eyes_moved(p_changes -> r.column_name, p_prior -> r.column_name, true)
           WHEN 'decrease'   THEN crm.four_eyes_moved(p_changes -> r.column_name, p_prior -> r.column_name, false)
         END;
$$;

/**
 * The same question as a route asks it BEFORE writing: for the row `p_row_key` names, as it stands
 * now, or its declared defaults when it does not exist yet. What `fourEyesRequired` and
 * `proposeConfigChange` call, so the route, the proposal and the trigger read the value in force
 * the same way.
 *
 * A row that does not exist is judged against its defaults but NOT as a creation: every rule,
 * `any_change` included, still applies. The route cannot know whether the store will INSERT the
 * row or seed it at its defaults and UPDATE it (0091's offline policy does the second, precisely so
 * its first write is four-eyed), and of the two possible mistakes "this needs two people" is the
 * one to make. It is also 0062's answer before this function existed.
 */
CREATE OR REPLACE FUNCTION crm.four_eyes_required_for(p_table text, p_row_key jsonb, p_changes jsonb)
RETURNS text[]
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  rel     regclass := to_regclass('crm.' || quote_ident(p_table));
  cond    text;
  current jsonb;
BEGIN
  IF rel IS NULL OR p_row_key IS NULL OR jsonb_typeof(p_row_key) <> 'object' THEN
    RETURN crm.four_eyes_required(p_table, p_changes, NULL, false);
  END IF;
  SELECT string_agg(format('t.%I::text = %L', k, p_row_key ->> k), ' AND ') INTO cond
    FROM jsonb_object_keys(p_row_key) AS k;
  IF cond IS NULL THEN
    RETURN crm.four_eyes_required(p_table, p_changes, NULL, false);
  END IF;
  EXECUTE format('SELECT to_jsonb(t) FROM %s t WHERE %s', rel, cond) INTO current;
  IF current IS NULL THEN
    RETURN crm.four_eyes_required(p_table, p_changes, crm.config_change_declared_defaults(rel), false);
  END IF;
  RETURN crm.four_eyes_required(p_table, p_changes, current, false);
END
$$;

DROP FUNCTION IF EXISTS crm.require_four_eyes(text, jsonb, jsonb, boolean);

/**
 * 0062's enforcement, unchanged except for its first question. A creation used to be exempt
 * outright; now it is exempt only from an `any_change` rule, and a directional rule compares the
 * created row with the defaults it replaces (`p_prior`). Everything after that — the proposal,
 * its approval, single use, the value check and the re-check of both actors' grants — is 0062's.
 */
CREATE OR REPLACE FUNCTION crm.require_four_eyes(
  p_table       text,
  p_row_key     jsonb,
  p_changes     jsonb,
  p_is_creation boolean DEFAULT false,
  p_prior       jsonb DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  needed       text[];
  proposal_txt text   := NULLIF(current_setting('app.change_proposal', true), '');
  prop         record;
  col          text;
BEGIN
  needed := crm.four_eyes_required(p_table, p_changes, p_prior, p_is_creation);
  IF cardinality(needed) = 0 THEN
    RETURN NULL;
  END IF;

  IF proposal_txt IS NULL THEN
    RAISE EXCEPTION
      'four-eyes-required: changing % of crm.% takes two different people. Propose the change, and somebody else with the % grant approves it.',
      array_to_string(needed, ', '), p_table, crm.four_eyes_role(p_table, needed)
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO prop FROM crm.config_proposal
   WHERE id = proposal_txt::uuid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'four-eyes-unknown-proposal: no proposal % in this tenant', proposal_txt
      USING ERRCODE = 'check_violation';
  END IF;

  IF prop.decision IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'four-eyes-not-approved: proposal % is %', prop.id,
      COALESCE(prop.decision, 'still waiting for somebody to approve it')
      USING ERRCODE = 'check_violation';
  END IF;
  IF prop.applied_at IS NOT NULL THEN
    RAISE EXCEPTION
      'four-eyes-spent: proposal % was applied at % — an approval authorises one change.',
      prop.id, prop.applied_at
      USING ERRCODE = 'check_violation';
  END IF;
  IF prop.table_name <> p_table OR prop.row_key <> p_row_key THEN
    RAISE EXCEPTION
      'four-eyes-wrong-row: proposal % is about crm.% %, not crm.% %',
      prop.id, prop.table_name, prop.row_key, p_table, p_row_key
      USING ERRCODE = 'check_violation';
  END IF;

  FOREACH col IN ARRAY needed LOOP
    IF NOT (prop.changes ? col) OR (prop.changes -> col) IS DISTINCT FROM (p_changes -> col) THEN
      RAISE EXCEPTION
        'four-eyes-not-what-was-approved: proposal % approved %=%, and this write sets it to %',
        prop.id, col, COALESCE((prop.changes -> col)::text, 'nothing'), COALESCE((p_changes -> col)::text, 'null')
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;

  IF NOT crm.rep_has_role(prop.proposed_by, prop.role) THEN
    RAISE EXCEPTION
      'four-eyes-proposer-unqualified: the rep who proposed % no longer holds the % grant',
      prop.id, prop.role
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT crm.rep_has_role(prop.decided_by, prop.role) THEN
    RAISE EXCEPTION
      'four-eyes-approver-unqualified: the rep who approved % no longer holds the % grant',
      prop.id, prop.role
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE crm.config_proposal SET applied_at = clock_timestamp() WHERE id = prop.id;
  RETURN prop.id;
END
$$;

COMMENT ON FUNCTION crm.require_four_eyes(text, jsonb, jsonb, boolean, jsonb) IS
  'Refuses a change crm.four_eyes_rule says needs two people unless app.change_proposal names an approved, unapplied proposal for exactly that row and those values, both of whose actors still hold the governing grant. A creation is judged by every rule but an any_change rule, against the declared defaults (0230). Returns the proposal id and marks it applied.';

/**
 * 0062's recorder, passing the value in force to the rule: the row before an UPDATE, the declared
 * defaults for an INSERT. Otherwise exactly 0062's text.
 */
CREATE OR REPLACE FUNCTION crm.record_config_change()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor_text  text := NULLIF(current_setting('app.change_actor', true), '');
  reason_text text := NULLIF(current_setting('app.change_reason', true), '');
  key_cols    text[] := crm.config_change_key_columns(TG_RELID::regclass);
  after_row   jsonb  := to_jsonb(NEW);
  prior_row   jsonb;
  moved       text[];
  row_key     jsonb;
  proposal    uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    moved := crm.config_change_chosen_columns(TG_RELID::regclass, after_row);
    IF cardinality(moved) = 0 THEN
      RETURN NULL;
    END IF;
  ELSE
    prior_row := to_jsonb(OLD);
    SELECT array_agg(k ORDER BY k) INTO moved
      FROM jsonb_object_keys(after_row) AS k
     WHERE (after_row -> k) IS DISTINCT FROM (prior_row -> k)
       AND k <> ALL (key_cols) AND k <> ALL (crm.config_change_ignored_columns());
    IF moved IS NULL OR cardinality(moved) = 0 THEN
      RETURN NULL;
    END IF;
  END IF;

  row_key := (SELECT jsonb_object_agg(k, after_row -> k) FROM unnest(key_cols) AS k);

  proposal := crm.require_four_eyes(
    TG_TABLE_NAME, row_key,
    (SELECT jsonb_object_agg(k, after_row -> k) FROM unnest(moved) AS k),
    TG_OP = 'INSERT',
    CASE WHEN TG_OP = 'INSERT' THEN crm.config_change_declared_defaults(TG_RELID::regclass) ELSE prior_row END);

  IF actor_text IS NULL OR reason_text IS NULL THEN
    RAISE EXCEPTION
      'config-change-unattributed: a change to crm.% must name who is making it and why — open an attribution block (withAttribution) before writing a tenant''s configuration',
      TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO crm.config_change
    (tenant_id, table_name, row_key, action, changed_by, reason, changed_columns, before, after, proposal_id)
  VALUES
    (NEW.tenant_id, TG_TABLE_NAME, row_key,
     CASE TG_OP WHEN 'INSERT' THEN 'created' ELSE 'amended' END,
     actor_text::uuid, reason_text, moved, prior_row, after_row, proposal);

  RETURN NULL;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. The count-approval policy's two loosening changes.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.four_eyes_rule (table_name, column_name, direction, role, note) VALUES
  ('count_approval_policy', 'auto_approve_units', 'increase', 'administrator',
   'Raising the number of units a stock count may differ by and still be applied with nobody approving it. Every difference under the new figure stops reaching a manager, so one administrator should not raise it alone. Lowering it makes more counts wait, which is safe, and takes one signature.'),
  ('count_approval_policy', 'controlled_always', 'to_false', 'administrator',
   'Letting a missing controlled unit through the threshold like any other difference, so a short controlled lot can be written off with no manager looking. Turning it back on takes one signature.');

-- ---------------------------------------------------------------------------------------------
-- 5. Registers.
-- ---------------------------------------------------------------------------------------------
-- `erase`: who was away and who covered is the company's own HR detail, and it governs only the
-- routing of approvals; a decided request keeps its own record of who decided it and as what.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('rep_absence', 'erase', NULL, NULL, NULL, NULL, 'crm:0230', now())
ON CONFLICT (table_name) DO NOTHING;
