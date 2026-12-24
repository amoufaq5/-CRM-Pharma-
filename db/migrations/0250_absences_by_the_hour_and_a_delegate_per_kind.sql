-- 0250_absences_by_the_hour_and_a_delegate_per_kind.sql
--
-- ADR-0023's open items about absences and approvals (docs/ADR-0025).
--
-- 1. AN ABSENCE CAN BE PART OF A DAY. 0230 recorded a date range, so a manager away for an
--    afternoon either held every request all day or was recorded away for the whole of it.
--    `crm.rep_absence` now carries the instants it covers, `starts_at` (inclusive) to `ends_at`
--    (exclusive). A whole-day absence is still recorded with dates and is turned into the company's
--    midnight-to-midnight; a part-day one is recorded with times read in the company's time zone
--    (`crm.company_calendar`, new, one row per company, absent meaning UTC). The zone the times were
--    read in is stamped on the row, so changing the company's zone later does not move an absence
--    somebody already recorded. `starts_on` / `ends_on` stay, derived, as the local days it touches.
--    Every reader asks "is this person away AT this instant", so an approver away from 13:00 to
--    18:00 is passed over from 13:00 to 18:00 and given the request back at 18:00.
--
-- 2. A DELEGATE PER KIND OF APPROVAL. 0230's one delegate stays as the default, and three optional
--    columns name somebody else for one kind: stock counts, marketing requests, four-eyes proposals.
--    `crm.absence_delegate(rep, at, kind)` is the one answer: the kind's delegate, else the default.
--
-- 3. MARKETING REQUESTS AND FOUR-EYES PROPOSALS READ THE CALENDAR. A marketing request's pending
--    step and a configuration proposal used to wait for whoever was named, away or not.
--    `crm.marketing_request_deciders` and `crm.config_proposal_deciders` answer who may decide now,
--    with absence, by the same rule 0230 gave a stock count: an absent person does not decide while
--    somebody else can; their delegate for that kind does, in their place; and when everybody who
--    could decide is away with nobody to take over, they all stay deciders rather than leave a
--    request nobody may decide.
--
--    A DELEGATE NEVER CARRIES A GRANT. A four-eyes proposal answers to a grant an administrator
--    gave (0023), and an absence is recorded by the person or their manager — so letting an
--    absence hand that grant to whoever it names would let a manager make anyone a compliance
--    approver by recording a compliance officer away. A four-eyes delegate is honoured only when
--    they hold the proposal's grant themself — and then they could decide anyway, so naming them
--    points the proposal at them (the notice says so) rather than widening who may decide. A
--    marketing request's steps are decided by a supervisor and by somebody on the company's marketing approver list,
--    which are standings rather than grants; there a delegate decides in the absent person's place,
--    as a stock-count delegate does, and the request records on whose behalf.
--
-- 4. A PROPOSAL APPROVED AFTER THE POLICY MOVED IS RE-CONFIRMED. A proposal carries the whole row
--    as asked (0230's count-approval policy carries all three figures), so approving it writes
--    back any figure somebody changed meanwhile. The row as it stood is now stamped on the proposal
--    (`row_at_proposal`), `crm.config_proposal_drift` names every figure that has moved since and
--    would be overwritten, and an approval of such a proposal must say the values in force it was
--    shown (`p_confirm_drift`); otherwise it is refused with `four-eyes-changed-since-proposed`.
--    What the approver confirmed is kept on the proposal (`confirmed_drift`).

-- ---------------------------------------------------------------------------------------------
-- 1. The company's time zone.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.company_calendar (
  tenant_id   uuid PRIMARY KEY,
  -- An IANA zone name ('Asia/Riyadh', 'Africa/Cairo'). Checked against the server's zone list by
  -- the trigger below, because a CHECK cannot read a catalog view.
  time_zone   text NOT NULL DEFAULT 'UTC' CHECK (length(time_zone) BETWEEN 1 AND 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_calendar_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.company_calendar');
SELECT crm.require_config_attribution('crm.company_calendar');

COMMENT ON TABLE crm.company_calendar IS
  'The company''s time zone, in which a part-day absence''s times are read (0250, docs/ADR-0025). Absent means UTC.';

CREATE OR REPLACE FUNCTION crm.company_calendar_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.time_zone) THEN
    RAISE EXCEPTION 'company-calendar-zone: % is not a time zone this server knows; use an IANA name such as Asia/Riyadh', NEW.time_zone
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER company_calendar_guard
  BEFORE INSERT OR UPDATE ON crm.company_calendar
  FOR EACH ROW EXECUTE FUNCTION crm.company_calendar_guard();

/** The company's zone, or UTC when it has never set one. */
CREATE OR REPLACE FUNCTION crm.company_time_zone(p_tenant_id uuid)
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT c.time_zone FROM crm.company_calendar c WHERE c.tenant_id = p_tenant_id), 'UTC');
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. An absence covers instants, and names a delegate per kind.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.rep_absence
  ADD COLUMN starts_at timestamptz,
  ADD COLUMN ends_at   timestamptz,
  -- True when recorded as whole days; false when recorded with times.
  ADD COLUMN all_day   boolean NOT NULL DEFAULT true,
  -- The zone the dates or times were read in, so a later change of the company's zone does not
  -- move this absence.
  ADD COLUMN time_zone text NOT NULL DEFAULT 'UTC',
  ADD COLUMN delegate_stock_count_rep_profile_id uuid,
  ADD COLUMN delegate_marketing_rep_profile_id   uuid,
  ADD COLUMN delegate_four_eyes_rep_profile_id   uuid;

-- Every absence recorded before this migration was read in UTC: 0230 compared `p_at::date` with the
-- database's date, and no company had a zone.
ALTER TABLE crm.rep_absence DISABLE TRIGGER rep_absence_guard;
UPDATE crm.rep_absence
   SET starts_at = starts_on::timestamp AT TIME ZONE 'UTC',
       ends_at   = (ends_on + 1)::timestamp AT TIME ZONE 'UTC';
ALTER TABLE crm.rep_absence ENABLE TRIGGER rep_absence_guard;

ALTER TABLE crm.rep_absence
  ALTER COLUMN starts_at SET NOT NULL,
  ALTER COLUMN ends_at SET NOT NULL,
  ADD CONSTRAINT rep_absence_instants CHECK (ends_at > starts_at),
  ADD CONSTRAINT rep_absence_instants_at_most_a_year CHECK (ends_at - starts_at <= interval '367 days'),
  ADD CONSTRAINT rep_absence_not_own_stock_count_delegate
    CHECK (delegate_stock_count_rep_profile_id IS DISTINCT FROM rep_profile_id),
  ADD CONSTRAINT rep_absence_not_own_marketing_delegate
    CHECK (delegate_marketing_rep_profile_id IS DISTINCT FROM rep_profile_id),
  ADD CONSTRAINT rep_absence_not_own_four_eyes_delegate
    CHECK (delegate_four_eyes_rep_profile_id IS DISTINCT FROM rep_profile_id),
  ADD CONSTRAINT rep_absence_delegate_stock_count_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, delegate_stock_count_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT rep_absence_delegate_marketing_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, delegate_marketing_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT rep_absence_delegate_four_eyes_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, delegate_four_eyes_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT;

DROP INDEX crm.idx_rep_absence_current;
CREATE INDEX idx_rep_absence_current
  ON crm.rep_absence (tenant_id, rep_profile_id, starts_at, ends_at) WHERE cancelled_at IS NULL;

/** The kinds of approval an absence can name a delegate for. */
CREATE OR REPLACE FUNCTION crm.approval_kinds()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['stock_count', 'marketing', 'four_eyes'];
$$;

/**
 * 0230's guard, with instants and per-kind delegates. Changed in four places:
 *
 *   * The instants are worked out here. An absence given dates (and no times) covers the company's
 *     midnight on `starts_on` to its midnight after `ends_on`; one given times covers exactly those,
 *     and its `starts_on` / `ends_on` are the local days it touches. The zone is the company's, and
 *     is stamped on the row.
 *   * Overlap is about instants: a morning and an afternoon off on one day are two absences.
 *   * Every named delegate, of any kind, must be active.
 *   * The new columns join the frozen tuple.
 */
CREATE OR REPLACE FUNCTION crm.rep_absence_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  zone   text;
  named  uuid;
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

    zone := crm.company_time_zone(NEW.tenant_id);
    NEW.time_zone := zone;
    IF NEW.starts_at IS NULL AND NEW.ends_at IS NULL THEN
      IF NEW.starts_on IS NULL OR NEW.ends_on IS NULL THEN
        RAISE EXCEPTION 'rep-absence-times: an absence gives either its first and last day, or the moment it starts and the moment it ends'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.ends_on < NEW.starts_on THEN
        RAISE EXCEPTION 'rep-absence-times: an absence ends on or after the day it starts'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.all_day   := true;
      NEW.starts_at := NEW.starts_on::timestamp AT TIME ZONE zone;
      NEW.ends_at   := (NEW.ends_on + 1)::timestamp AT TIME ZONE zone;
    ELSIF NEW.starts_at IS NOT NULL AND NEW.ends_at IS NOT NULL THEN
      IF NEW.ends_at <= NEW.starts_at THEN
        RAISE EXCEPTION 'rep-absence-times: an absence ends after it starts'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.all_day   := false;
      NEW.starts_on := (NEW.starts_at AT TIME ZONE zone)::date;
      NEW.ends_on   := ((NEW.ends_at - interval '1 microsecond') AT TIME ZONE zone)::date;
    ELSE
      RAISE EXCEPTION 'rep-absence-times: an absence with times gives both the moment it starts and the moment it ends'
        USING ERRCODE = 'check_violation';
    END IF;

    FOREACH named IN ARRAY ARRAY[NEW.delegate_rep_profile_id, NEW.delegate_stock_count_rep_profile_id,
                                 NEW.delegate_marketing_rep_profile_id, NEW.delegate_four_eyes_rep_profile_id] LOOP
      IF named IS NOT NULL
         AND (SELECT status FROM crm.rep_profile WHERE id = named) IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'rep-absence-delegate-inactive: the person named to take over is not active'
          USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;

    -- Two absences recorded at once for one person would each miss the other: serialise them.
    PERFORM pg_advisory_xact_lock(hashtextextended('crm.rep_absence:' || NEW.rep_profile_id::text, 0));
    IF EXISTS (SELECT 1 FROM crm.rep_absence a
                WHERE a.tenant_id = NEW.tenant_id AND a.rep_profile_id = NEW.rep_profile_id
                  AND a.cancelled_at IS NULL AND a.id <> NEW.id
                  AND a.starts_at < NEW.ends_at AND a.ends_at > NEW.starts_at) THEN
      RAISE EXCEPTION 'rep-absence-overlap: this person already has an absence recorded for some of that time; cancel it first'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only the cancellation, once, by somebody entitled to.
  IF ROW(NEW.tenant_id, NEW.rep_profile_id, NEW.starts_on, NEW.ends_on, NEW.starts_at, NEW.ends_at,
         NEW.all_day, NEW.time_zone, NEW.delegate_rep_profile_id, NEW.delegate_stock_count_rep_profile_id,
         NEW.delegate_marketing_rep_profile_id, NEW.delegate_four_eyes_rep_profile_id,
         NEW.reason, NEW.recorded_by, NEW.recorded_at)
     IS DISTINCT FROM
     ROW(OLD.tenant_id, OLD.rep_profile_id, OLD.starts_on, OLD.ends_on, OLD.starts_at, OLD.ends_at,
         OLD.all_day, OLD.time_zone, OLD.delegate_rep_profile_id, OLD.delegate_stock_count_rep_profile_id,
         OLD.delegate_marketing_rep_profile_id, OLD.delegate_four_eyes_rep_profile_id,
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

/** Is this person away at this instant? The one answer every approval reads. */
CREATE OR REPLACE FUNCTION crm.rep_absent_at(p_rep_profile_id uuid, p_at timestamptz)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM crm.rep_absence a
     WHERE a.rep_profile_id = p_rep_profile_id AND a.cancelled_at IS NULL
       AND a.starts_at <= p_at AND a.ends_at > p_at);
$$;

/**
 * 0230's question, kept for any reader that asks by day: is this person away at any moment of that
 * day in the company's zone. No approval asks it any more; they ask `crm.rep_absent_at`.
 */
CREATE OR REPLACE FUNCTION crm.rep_absent_on(p_rep_profile_id uuid, p_on date)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM crm.rep_absence a
     WHERE a.rep_profile_id = p_rep_profile_id AND a.cancelled_at IS NULL
       AND a.starts_on <= p_on AND a.ends_on >= p_on);
$$;

/**
 * Who takes `p_rep`'s approvals of `p_kind` at `p_at`: the delegate named for that kind, else the
 * default delegate. NULL when they are not away or named nobody. At most one current absence covers
 * an instant (the guard refuses an overlap), so the newest-first order never chooses between two.
 */
CREATE OR REPLACE FUNCTION crm.absence_delegate(p_rep_profile_id uuid, p_at timestamptz, p_kind text)
RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
DECLARE
  a crm.rep_absence;
BEGIN
  IF NOT (p_kind = ANY (crm.approval_kinds())) THEN
    RAISE EXCEPTION 'unknown approval kind %; one of %', p_kind, crm.approval_kinds()
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO a FROM crm.rep_absence x
   WHERE x.rep_profile_id = p_rep_profile_id AND x.cancelled_at IS NULL
     AND x.starts_at <= p_at AND x.ends_at > p_at
   ORDER BY x.recorded_at DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN CASE p_kind
    WHEN 'stock_count' THEN COALESCE(a.delegate_stock_count_rep_profile_id, a.delegate_rep_profile_id)
    WHEN 'marketing'   THEN COALESCE(a.delegate_marketing_rep_profile_id, a.delegate_rep_profile_id)
    WHEN 'four_eyes'   THEN COALESCE(a.delegate_four_eyes_rep_profile_id, a.delegate_rep_profile_id)
  END;
END
$$;

/** When the absence covering `p_at` ends, for the sentence a refused approver reads. */
CREATE OR REPLACE FUNCTION crm.absence_ends_at(p_rep_profile_id uuid, p_at timestamptz)
RETURNS timestamptz
LANGUAGE sql STABLE AS $$
  SELECT a.ends_at FROM crm.rep_absence a
   WHERE a.rep_profile_id = p_rep_profile_id AND a.cancelled_at IS NULL
     AND a.starts_at <= p_at AND a.ends_at > p_at
   ORDER BY a.recorded_at DESC LIMIT 1;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Stock counts: 0230's rule, at an instant, with the stock-count delegate.
-- ---------------------------------------------------------------------------------------------
/**
 * 0230's rule, unchanged except that absence is read at the instant `p_at` (not its date) and the
 * delegate is the absent person's stock-count delegate, else their default one. Territory and the
 * escalation clock are as 0230 has them.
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
  mgr_abs AS (
    SELECT m.rep_profile_id, m.level, m.available,
           crm.rep_absent_at(m.rep_profile_id, p_at) AS absent,
           crm.absence_delegate(m.rep_profile_id, p_at, 'stock_count') AS delegate
      FROM mgr m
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
       AND NOT crm.rep_absent_at(m.delegate, p_at)
  ),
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
    SELECT h.rep_profile_id, crm.rep_absent_at(h.rep_profile_id, p_at) AS absent,
           crm.absence_delegate(h.rep_profile_id, p_at, 'stock_count') AS delegate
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
       AND NOT crm.rep_absent_at(p.delegate, p_at)
  ),
  admins AS (
    SELECT DISTINCT ON (x.who) x.who, x.standing
      FROM (SELECT * FROM admin_cand
            UNION ALL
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
-- 4. Marketing requests read the calendar.
-- ---------------------------------------------------------------------------------------------
-- On whose behalf a delegate decided a step, or refused the request. NULL when the decider acted
-- in their own right.
ALTER TABLE crm.marketing_request
  ADD COLUMN manager_decided_for   uuid,
  ADD COLUMN marketing_decided_for uuid,
  ADD COLUMN refused_for           uuid,
  ADD CONSTRAINT marketing_request_manager_for_paired
    CHECK (manager_decided_for IS NULL OR (manager_decided_by IS NOT NULL AND manager_decided_for <> manager_decided_by
                                           AND manager_decided_for <> rep_profile_id)),
  ADD CONSTRAINT marketing_request_marketing_for_paired
    CHECK (marketing_decided_for IS NULL OR (marketing_decided_by IS NOT NULL AND marketing_decided_for <> marketing_decided_by
                                             AND marketing_decided_for <> rep_profile_id)),
  ADD CONSTRAINT marketing_request_refused_for_paired
    CHECK (refused_for IS NULL OR (refused_by IS NOT NULL AND refused_for <> refused_by AND refused_for <> rep_profile_id)),
  -- FOUR EYES THROUGH A DELEGATE. One person's authority does not sign both steps, whether they
  -- sign in person or somebody signs for them.
  ADD CONSTRAINT marketing_request_four_eyes_by_delegation
    CHECK (marketing_decided_at IS NULL OR (
             marketing_decided_by IS DISTINCT FROM manager_decided_for
         AND (marketing_decided_for IS NULL OR (marketing_decided_for IS DISTINCT FROM manager_decided_by
                                                AND marketing_decided_for IS DISTINCT FROM manager_decided_for)))),
  ADD CONSTRAINT marketing_request_manager_decided_for_fkey
    FOREIGN KEY (tenant_id, manager_decided_for) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT marketing_request_marketing_decided_for_fkey
    FOREIGN KEY (tenant_id, marketing_decided_for) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT marketing_request_refused_for_fkey
    FOREIGN KEY (tenant_id, refused_for) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT;

/**
 * Who may decide a marketing request's pending step now, with absence (0250).
 *
 *   * The manager step: everybody who supervises the requester on the day (any level up, as 0146
 *     has always allowed), active, never the requester.
 *   * The marketing step: every active marketing approver, never the requester and never whoever
 *     signed the manager step or on whose behalf it was signed.
 *
 * Of those, the ones away at `p_at` do not decide; their marketing delegate (else their default
 * one) does in their place, as `delegate`, when the delegate is active, not away and not somebody
 * the step excludes. When nobody present can decide and nobody can take over, the absent ones stay
 * deciders, marked `away`: a request nobody may decide is worse than one decided by somebody on
 * leave who chose to look.
 */
CREATE OR REPLACE FUNCTION crm.marketing_request_deciders(p_request_id uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (rep_profile_id uuid, standing text, on_behalf_of uuid, away boolean)
LANGUAGE sql STABLE AS $$
  WITH r AS (
    SELECT m.rep_profile_id AS requester, m.pending_step AS step, m.manager_decided_by, m.manager_decided_for
      FROM crm.marketing_request m
     WHERE m.id = p_request_id AND m.pending_step IS NOT NULL
  ),
  base AS (
    SELECT s.rep_profile_id AS who, 'supervisor'::text AS standing
      FROM r CROSS JOIN LATERAL crm.supervisors_of(r.requester, p_at::date) s
      JOIN crm.rep_profile rp ON rp.id = s.rep_profile_id AND rp.status = 'active'
     WHERE r.step = 'manager' AND s.rep_profile_id <> r.requester
    UNION
    SELECT a.rep_profile_id, 'marketing_approver'
      FROM r, crm.marketing_approver a
      JOIN crm.rep_profile rp ON rp.tenant_id = a.tenant_id AND rp.id = a.rep_profile_id AND rp.status = 'active'
     WHERE r.step = 'marketing' AND a.active
       AND a.rep_profile_id <> r.requester
       AND a.rep_profile_id IS DISTINCT FROM r.manager_decided_by
       AND a.rep_profile_id IS DISTINCT FROM r.manager_decided_for
  ),
  b AS (
    SELECT base.who, base.standing, crm.rep_absent_at(base.who, p_at) AS absent,
           crm.absence_delegate(base.who, p_at, 'marketing') AS delegate
      FROM base
  ),
  present AS (
    SELECT b.who, b.standing, NULL::uuid AS on_behalf_of, false AS away FROM b WHERE NOT b.absent
  ),
  deleg AS (
    SELECT DISTINCT ON (b.delegate) b.delegate AS who, 'delegate'::text AS standing, b.who AS on_behalf_of, false AS away
      FROM b
      CROSS JOIN r
      JOIN crm.rep_profile dp ON dp.id = b.delegate AND dp.status = 'active'
     WHERE b.absent AND b.delegate IS NOT NULL
       AND b.delegate <> r.requester
       AND b.delegate IS DISTINCT FROM r.manager_decided_by
       AND b.delegate IS DISTINCT FROM r.manager_decided_for
       AND NOT crm.rep_absent_at(b.delegate, p_at)
       AND b.delegate NOT IN (SELECT present.who FROM present)
     ORDER BY b.delegate, b.who
  ),
  floor AS (
    SELECT b.who, b.standing, NULL::uuid AS on_behalf_of, true AS away
      FROM b
     WHERE b.absent AND NOT EXISTS (SELECT 1 FROM present) AND NOT EXISTS (SELECT 1 FROM deleg)
  )
  SELECT * FROM present
  UNION ALL SELECT * FROM deleg
  UNION ALL SELECT * FROM floor
  ORDER BY 4, 2, 1;
$$;

/**
 * A delegate's decision names whom it was for, and it really was for them: at the moment it is
 * written, that person is away and names the decider as their marketing delegate. Frozen with the
 * decision once written. The route decides who may decide (`crm.marketing_request_deciders`); this
 * is the part a row has to be true of whatever writes it.
 */
CREATE OR REPLACE FUNCTION crm.marketing_request_decided_for_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.manager_decided_for IS NOT NULL OR NEW.marketing_decided_for IS NOT NULL OR NEW.refused_for IS NOT NULL THEN
      RAISE EXCEPTION 'marketing-request-born-decided: a marketing request is filed with no decision, on anybody''s behalf'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (OLD.manager_decided_at IS NOT NULL AND NEW.manager_decided_for IS DISTINCT FROM OLD.manager_decided_for)
     OR (OLD.marketing_decided_at IS NOT NULL AND NEW.marketing_decided_for IS DISTINCT FROM OLD.marketing_decided_for)
     OR (OLD.refused_at IS NOT NULL AND NEW.refused_for IS DISTINCT FROM OLD.refused_for) THEN
    RAISE EXCEPTION 'marketing-request-decided: a step of request % has already been decided', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.manager_decided_for IS NOT NULL AND OLD.manager_decided_at IS NULL
     AND crm.absence_delegate(NEW.manager_decided_for, now(), 'marketing') IS DISTINCT FROM NEW.manager_decided_by THEN
    RAISE EXCEPTION 'marketing-request-delegate: % is not away with % named to decide their marketing approvals', NEW.manager_decided_for, NEW.manager_decided_by
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.marketing_decided_for IS NOT NULL AND OLD.marketing_decided_at IS NULL
     AND crm.absence_delegate(NEW.marketing_decided_for, now(), 'marketing') IS DISTINCT FROM NEW.marketing_decided_by THEN
    RAISE EXCEPTION 'marketing-request-delegate: % is not away with % named to decide their marketing approvals', NEW.marketing_decided_for, NEW.marketing_decided_by
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.refused_for IS NOT NULL AND OLD.refused_at IS NULL
     AND crm.absence_delegate(NEW.refused_for, now(), 'marketing') IS DISTINCT FROM NEW.refused_by THEN
    RAISE EXCEPTION 'marketing-request-delegate: % is not away with % named to decide their marketing approvals', NEW.refused_for, NEW.refused_by
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER marketing_request_decided_for_guard
  BEFORE INSERT OR UPDATE ON crm.marketing_request
  FOR EACH ROW EXECUTE FUNCTION crm.marketing_request_decided_for_guard();

-- ---------------------------------------------------------------------------------------------
-- 5. Four-eyes proposals read the calendar.
-- ---------------------------------------------------------------------------------------------
/**
 * Who may decide a pending proposal now, with absence (0250).
 *
 * Every holder of the proposal's grant but its proposer, as 0062 has it. Those away at `p_at` do
 * not decide while somebody else can. When every holder is away, they all stay deciders, marked
 * `away`, rather than leave a proposal nobody may decide.
 *
 * A DELEGATE NEVER CARRIES A GRANT, so an absent holder's four-eyes delegate (else their default
 * one) widens nothing: somebody named who does not hold the grant is passed over, and somebody
 * named who does was a decider already. What the naming does is point the proposal at them — such
 * a holder answers as `delegate`, on behalf of the absent holder, so the notice tells them they
 * were named rather than that they are one of several who could.
 */
CREATE OR REPLACE FUNCTION crm.config_proposal_deciders(p_proposal_id uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (rep_profile_id uuid, standing text, on_behalf_of uuid, away boolean)
LANGUAGE sql STABLE AS $$
  WITH p AS (
    SELECT c.role, c.proposed_by FROM crm.config_proposal c WHERE c.id = p_proposal_id AND c.decision IS NULL
  ),
  h AS (
    SELECT x.rep_profile_id AS who, crm.rep_absent_at(x.rep_profile_id, p_at) AS absent,
           crm.absence_delegate(x.rep_profile_id, p_at, 'four_eyes') AS delegate
      FROM p CROSS JOIN LATERAL crm.role_holders(p.role, p_at::date) x
     WHERE x.rep_profile_id <> p.proposed_by
  ),
  present AS (
    SELECT h.who,
           CASE WHEN named.absent_holder IS NULL THEN 'holder' ELSE 'delegate' END AS standing,
           named.absent_holder AS on_behalf_of,
           false AS away
      FROM h
      LEFT JOIN LATERAL (
        SELECT h2.who AS absent_holder FROM h h2 WHERE h2.absent AND h2.delegate = h.who ORDER BY h2.who LIMIT 1
      ) named ON true
     WHERE NOT h.absent
  ),
  floor AS (
    SELECT h.who, 'holder'::text, NULL::uuid, true FROM h
     WHERE h.absent AND NOT EXISTS (SELECT 1 FROM present)
  )
  SELECT * FROM present
  UNION ALL SELECT * FROM floor
  ORDER BY 4, 2, 1;
$$;

-- ---------------------------------------------------------------------------------------------
-- 6. A proposal remembers the row it was made against.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.config_proposal
  -- The row as it stood when the proposal was made (or its declared defaults, when it did not
  -- exist). NULL for a proposal made before 0250, or about something that is not a row of a table.
  ADD COLUMN row_at_proposal jsonb,
  -- What moved after the proposal was made and was overwritten by approving it, as the approver
  -- confirmed it: column -> {atProposal, now, proposed}. NULL when nothing had moved.
  ADD COLUMN confirmed_drift jsonb,
  ADD CONSTRAINT config_proposal_confirmed_drift_approved
    CHECK (confirmed_drift IS NULL OR decision = 'approved');

/**
 * A configuration row as it stands, keyed the way `crm.config_change.row_key` is: the row as jsonb,
 * its declared defaults when it does not exist, NULL when the name is not a table this can read
 * by that key. Never raises: it is asked while a proposal is being made, and a proposal about a
 * projected change (0133's organisation moves) names no table at all.
 */
CREATE OR REPLACE FUNCTION crm.config_row_now(p_table text, p_row_key jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  rel     regclass;
  cond    text;
  current jsonb;
BEGIN
  rel := to_regclass('crm.' || quote_ident(p_table));
  IF rel IS NULL OR p_row_key IS NULL OR jsonb_typeof(p_row_key) <> 'object' THEN
    RETURN NULL;
  END IF;
  SELECT string_agg(format('t.%I::text = %L', k, p_row_key ->> k), ' AND ') INTO cond
    FROM jsonb_object_keys(p_row_key) AS k;
  IF cond IS NULL THEN
    RETURN NULL;
  END IF;
  BEGIN
    EXECUTE format('SELECT to_jsonb(t) FROM %s t WHERE %s', rel, cond) INTO current;
    RETURN COALESCE(current, crm.config_change_declared_defaults(rel));
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
END
$$;

CREATE OR REPLACE FUNCTION crm.config_proposal_stamp_row()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.row_at_proposal := crm.config_row_now(NEW.table_name, NEW.row_key);
  NEW.confirmed_drift := NULL;
  RETURN NEW;
END
$$;

CREATE TRIGGER config_proposal_stamp_row
  BEFORE INSERT ON crm.config_proposal
  FOR EACH ROW EXECUTE FUNCTION crm.config_proposal_stamp_row();

/** 0064's freeze, with the row the proposal was made against and what its approver confirmed. */
CREATE OR REPLACE FUNCTION crm.config_proposal_decided_once()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.tenant_id, OLD.table_name, OLD.row_key, OLD.changes, OLD.four_eyes_columns,
      OLD.role, OLD.proposed_by, OLD.proposed_at, OLD.proposed_reason, OLD.decide_by, OLD.row_at_proposal)
     IS DISTINCT FROM
     (NEW.tenant_id, NEW.table_name, NEW.row_key, NEW.changes, NEW.four_eyes_columns,
      NEW.role, NEW.proposed_by, NEW.proposed_at, NEW.proposed_reason, NEW.decide_by, NEW.row_at_proposal) THEN
    RAISE EXCEPTION
      'config-proposal-frozen: what proposal % asked for, and when it is due, cannot be changed after it was made. Withdraw it and propose the new change.',
      OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.decision IS NOT NULL
     AND (OLD.decision, OLD.decided_by, OLD.decided_at, OLD.decided_reason, OLD.confirmed_drift)
         IS DISTINCT FROM (NEW.decision, NEW.decided_by, NEW.decided_at, NEW.decided_reason, NEW.confirmed_drift) THEN
    RAISE EXCEPTION
      'config-proposal-decided: proposal % was already % by somebody; a decision cannot be retaken.',
      OLD.id, OLD.decision
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.applied_at IS NOT NULL AND NEW.applied_at IS DISTINCT FROM OLD.applied_at THEN
    RAISE EXCEPTION
      'config-proposal-spent: proposal % has already been applied, and an approval is good for one change.',
      OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

/**
 * What approving a pending proposal would overwrite that has moved since it was made: column ->
 * {atProposal, now, proposed}. A column counts when its value now differs both from what the
 * proposal carries (approving would change it) and from what it was when the proposal was made
 * (somebody changed it meanwhile). For a proposal made before 0250, which has no `row_at_proposal`,
 * every column the proposal carries but is not the reason it needs two people counts when approving
 * would change it — nothing can say whether that was asked for or moved since, so the approver is
 * asked. Empty when nothing moved, or when there is no row to compare (a projected change).
 */
CREATE OR REPLACE FUNCTION crm.config_proposal_drift(p_proposal_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  prop  crm.config_proposal;
  cur   jsonb;
  drift jsonb := '{}'::jsonb;
  col   text;
BEGIN
  SELECT * INTO prop FROM crm.config_proposal WHERE id = p_proposal_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  cur := crm.config_row_now(prop.table_name, prop.row_key);
  IF cur IS NULL THEN
    RETURN drift;
  END IF;
  FOR col IN SELECT jsonb_object_keys(prop.changes) LOOP
    IF (cur -> col) IS NOT DISTINCT FROM (prop.changes -> col) THEN
      CONTINUE;
    END IF;
    IF prop.row_at_proposal IS NOT NULL THEN
      IF (cur -> col) IS DISTINCT FROM (prop.row_at_proposal -> col) THEN
        drift := drift || jsonb_build_object(col, jsonb_build_object(
          'atProposal', prop.row_at_proposal -> col, 'now', cur -> col, 'proposed', prop.changes -> col));
      END IF;
    ELSIF NOT (col = ANY (prop.four_eyes_columns)) THEN
      drift := drift || jsonb_build_object(col, jsonb_build_object(
        'atProposal', NULL, 'now', cur -> col, 'proposed', prop.changes -> col));
    END IF;
  END LOOP;
  RETURN drift;
END
$$;

DROP FUNCTION IF EXISTS crm.decide_config_proposal(uuid, text, uuid, text);

/**
 * 0062's decision, with two more refusals (0250):
 *
 *   * `four-eyes-approver-away`: a holder away at this moment does not approve or reject while
 *     somebody else may (`crm.config_proposal_deciders`). A delegate who holds the grant may.
 *   * `four-eyes-changed-since-proposed`: approving a proposal that would overwrite a figure moved
 *     since it was made needs `p_confirm_drift` to name, for every such column, the value in force
 *     the approver was shown. A confirmation of a value that has moved again is refused too, so a
 *     screen read an hour ago cannot confirm what it never showed. What was confirmed is kept.
 */
CREATE OR REPLACE FUNCTION crm.decide_config_proposal(
  p_proposal_id   uuid,
  p_decision      text,
  p_decided_by    uuid,
  p_reason        text,
  p_confirm_drift jsonb DEFAULT NULL
)
RETURNS crm.config_proposal
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  prop    crm.config_proposal;
  drift   jsonb;
  missing text;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected', 'withdrawn') THEN
    RAISE EXCEPTION 'unknown proposal decision %', p_decision USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO prop FROM crm.config_proposal WHERE id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'four-eyes-unknown-proposal: no proposal % in this tenant', p_proposal_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF prop.decision IS NOT NULL THEN
    RAISE EXCEPTION 'four-eyes-decided: proposal % was already % ', prop.id, prop.decision
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_decision = 'withdrawn' THEN
    IF p_decided_by <> prop.proposed_by THEN
      RAISE EXCEPTION
        'four-eyes-not-yours: only the rep who proposed % may withdraw it; somebody else rejects it instead',
        prop.id
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF p_decided_by = prop.proposed_by THEN
      RAISE EXCEPTION
        'four-eyes-same-person: proposal % was made by this rep, so they cannot % it. That is what two people means.',
        prop.id, p_decision
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT crm.rep_has_role(p_decided_by, prop.role) THEN
      RAISE EXCEPTION
        'four-eyes-unqualified: deciding proposal % needs the % grant',
        prop.id, prop.role
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_decision = 'approved' AND NOT crm.rep_has_role(prop.proposed_by, prop.role) THEN
      RAISE EXCEPTION
        'four-eyes-proposer-unqualified: the rep who proposed % no longer holds the % grant, so approving it would be agreeing with nobody. Reject it, and propose the change again if it is still wanted.',
        prop.id, prop.role
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM crm.config_proposal_deciders(prop.id, now()) d WHERE d.rep_profile_id = p_decided_by) THEN
      RAISE EXCEPTION
        'four-eyes-approver-away: this rep is recorded as away until % (%), and another holder of the % grant can decide proposal % meanwhile',
        to_char(crm.absence_ends_at(p_decided_by, now()) AT TIME ZONE crm.company_time_zone(prop.tenant_id), 'YYYY-MM-DD HH24:MI'),
        crm.company_time_zone(prop.tenant_id), prop.role, prop.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_decision = 'approved' THEN
      drift := crm.config_proposal_drift(prop.id);
      IF drift IS NOT NULL AND drift <> '{}'::jsonb THEN
        SELECT string_agg(format('%s (%s when proposed, %s now, %s proposed)', d.key,
                                 COALESCE((d.value -> 'atProposal')::text, 'unknown'),
                                 COALESCE((d.value -> 'now')::text, 'null'),
                                 COALESCE((d.value -> 'proposed')::text, 'null')), '; ' ORDER BY d.key)
          INTO missing
          FROM jsonb_each(drift) d
         WHERE p_confirm_drift IS NULL OR jsonb_typeof(p_confirm_drift) <> 'object'
            OR NOT (p_confirm_drift ? d.key)
            OR (p_confirm_drift -> d.key) IS DISTINCT FROM (d.value -> 'now');
        IF missing IS NOT NULL THEN
          RAISE EXCEPTION
            'four-eyes-changed-since-proposed: proposal % would overwrite what has changed since it was made: %. Approving writes the proposed values; confirm the values in force now to approve it anyway, or reject it and ask for a new proposal.',
            prop.id, missing
            USING ERRCODE = 'check_violation';
        END IF;
      ELSE
        drift := NULL;
      END IF;
    END IF;
  END IF;

  UPDATE crm.config_proposal
     SET decision = p_decision, decided_by = p_decided_by,
         decided_at = clock_timestamp(), decided_reason = p_reason,
         confirmed_drift = CASE WHEN p_decision = 'approved' THEN drift END
   WHERE id = prop.id
   RETURNING * INTO prop;
  RETURN prop;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 7. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('company_calendar', 'erase', NULL, NULL, NULL, NULL, 'crm:0250', now())
ON CONFLICT (table_name) DO NOTHING;
