-- 0310_approvals_follow_ups_marketing.sql
--
-- The marketing follow-ups ADR-0028 and ADR-0030 left open (docs/ADR-0031).
--
-- 1. THE DECIDERS ARE A QUESTION ABOUT A STEP, NOT A REQUEST. `crm.marketing_request_deciders`
--    reads the request only for four facts: who filed it, which step waits, and who signed the
--    manager step (or for whom it was signed). Everything else depends on those and the moment.
--    `crm.marketing_step_deciders(requester, step, manager_by, manager_for, at)` is that answer,
--    and the request function now wraps it. The approval queue and the sweep ask it laterally on
--    those four columns, so a queue of thousands of requests from fifty people asks it once per
--    distinct question instead of once per request (ADR-0030 did the same for expense claims).
--    The marketing approvers it reads are now confined to the requester's tenant by the query
--    itself, not only by row security.
--
-- 2. AN ALL-AWAY EPISODE ENDS WHEN SOMEBODY CAN DECIDE AGAIN. 0280 ended an episode when a sweep
--    found somebody present, so it ended at the sweep, not at the return, and a decider who came
--    back and left again between two sweeps never ended it (the administrators were not told
--    about the second spell). Now:
--
--    * `crm.marketing_step_away_until(...)` answers, from the absence calendar as recorded, the
--      first moment the step stops being all-away: walking from one absence end to the next
--      among the away deciders and their marketing delegates, and asking the deciders again at
--      each, so an absence followed at once by another one is one spell, and a next absence that
--      names a present delegate ends it. NULL when the step is not all-away now; 'infinity' when
--      no end is found within 64 steps.
--    * An episode's `ended_at` is written when it opens, as that moment. It is the end of the
--      spell as the calendar says it will be, so the row is right at every instant without
--      anybody looking: past `ended_at`, the episode is over, at the moment the decider came back.
--      NULL only when no end is known.
--    * `crm.settle_marketing_all_away_episodes(tenant, request, at)` brings every episode that
--      covers `at` up to date with the calendar: ended now when somebody can decide (a cancelled
--      absence, a new approver, the step decided), or re-planned when the calendar moved the
--      return (an absence added right after the current one). Triggers call it on every write to
--      `crm.rep_absence`, `crm.marketing_approver` and `crm.marketing_request`, so a recorded
--      return ends the episode in the transaction that records it, whatever writes it. The
--      scheduler's sweep and the routes still call it first, as the backstop.
--    * `crm.open_marketing_all_away_episode(tenant, request, step, at)` returns the episode
--      covering `at`, opening one when the step is all-away and none does. An exclusion
--      constraint keeps two episodes of one request and step from overlapping.

-- ---------------------------------------------------------------------------------------------
-- 1. The deciders of a step.
-- ---------------------------------------------------------------------------------------------
/**
 * Who may decide a marketing step of `p_requester`'s request at `p_at` (0250, restated against
 * the step's facts rather than a request; 0310).
 *
 *   * The manager step: everybody who supervises the requester on the day, active, never the
 *     requester.
 *   * The marketing step: every active marketing approver of the requester's tenant, never the
 *     requester and never whoever signed the manager step or on whose behalf it was signed.
 *
 * Of those, the ones away at `p_at` do not decide; their marketing delegate (else their default
 * one) does in their place, as `delegate`, when the delegate is active, not away and not somebody
 * the step excludes. When nobody present can decide and nobody can take over, the absent ones stay
 * deciders, marked `away`.
 */
CREATE OR REPLACE FUNCTION crm.marketing_step_deciders(
  p_requester   uuid,
  p_step        text,
  p_manager_by  uuid,
  p_manager_for uuid,
  p_at          timestamptz DEFAULT now()
)
RETURNS TABLE (rep_profile_id uuid, standing text, on_behalf_of uuid, away boolean)
LANGUAGE sql STABLE AS $$
  WITH req AS (
    SELECT q.tenant_id FROM crm.rep_profile q WHERE q.id = p_requester
  ),
  base AS (
    SELECT s.rep_profile_id AS who, 'supervisor'::text AS standing
      FROM crm.supervisors_of(p_requester, p_at::date) s
      JOIN crm.rep_profile rp ON rp.id = s.rep_profile_id AND rp.status = 'active'
     WHERE p_step = 'manager' AND s.rep_profile_id <> p_requester
    UNION
    SELECT a.rep_profile_id, 'marketing_approver'
      FROM req
      JOIN crm.marketing_approver a ON a.tenant_id = req.tenant_id
      JOIN crm.rep_profile rp ON rp.tenant_id = a.tenant_id AND rp.id = a.rep_profile_id AND rp.status = 'active'
     WHERE p_step = 'marketing' AND a.active
       AND a.rep_profile_id <> p_requester
       AND a.rep_profile_id IS DISTINCT FROM p_manager_by
       AND a.rep_profile_id IS DISTINCT FROM p_manager_for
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
      JOIN crm.rep_profile dp ON dp.id = b.delegate AND dp.status = 'active'
     WHERE b.absent AND b.delegate IS NOT NULL
       AND b.delegate <> p_requester
       AND b.delegate IS DISTINCT FROM p_manager_by
       AND b.delegate IS DISTINCT FROM p_manager_for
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

/** 0250's function, unchanged in what it answers: the deciders of a request's pending step. */
CREATE OR REPLACE FUNCTION crm.marketing_request_deciders(p_request_id uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (rep_profile_id uuid, standing text, on_behalf_of uuid, away boolean)
LANGUAGE sql STABLE AS $$
  SELECT d.*
    FROM crm.marketing_request m
    CROSS JOIN LATERAL crm.marketing_step_deciders(m.rep_profile_id, m.pending_step, m.manager_decided_by,
                                                   m.manager_decided_for, p_at) d
   WHERE m.id = p_request_id AND m.pending_step IS NOT NULL;
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. When a step stops being all-away.
-- ---------------------------------------------------------------------------------------------
/**
 * The first moment at or after `p_at` at which the step is no longer all-away, by the absence
 * calendar as it is recorded now (0310). NULL when it is not all-away at `p_at` (somebody present
 * can decide, a delegate can, or nobody can at all). 'infinity' when no end is found within 64
 * steps.
 *
 * It walks the calendar: at each moment, if every decider is away, the next moment anything can
 * change is the earliest end of a current absence of one of those deciders or of the marketing
 * delegate one of them names. The deciders are asked again there, so an absence followed at once
 * by another is one spell, and an absence followed by one naming a present delegate is not.
 * Supervision that changes on a later date is not a step of the walk: the deciders are asked on
 * each step's date, and an episode it ends between steps is ended by the next sweep.
 */
CREATE OR REPLACE FUNCTION crm.marketing_step_away_until(
  p_requester   uuid,
  p_step        text,
  p_manager_by  uuid,
  p_manager_for uuid,
  p_at          timestamptz
)
RETURNS timestamptz
LANGUAGE plpgsql STABLE AS $$
DECLARE
  t        timestamptz := p_at;
  people   uuid[];
  anyone   boolean;
  nxt      timestamptz;
BEGIN
  FOR i IN 1..64 LOOP
    SELECT array_agg(d.rep_profile_id), bool_or(NOT d.away)
      INTO people, anyone
      FROM crm.marketing_step_deciders(p_requester, p_step, p_manager_by, p_manager_for, t) d;
    IF people IS NULL OR anyone THEN
      RETURN CASE WHEN i = 1 THEN NULL ELSE t END;
    END IF;
    SELECT min(a.ends_at) INTO nxt
      FROM crm.rep_absence a
     WHERE a.cancelled_at IS NULL AND a.starts_at <= t AND a.ends_at > t
       AND a.rep_profile_id IN (SELECT unnest(people)
                                UNION
                                SELECT crm.absence_delegate(w, t, 'marketing') FROM unnest(people) w);
    IF nxt IS NULL THEN
      -- Everybody is away and no absence covers them: cannot happen while the absences are the
      -- only reason a decider is away, and said rather than looped on.
      RETURN 'infinity';
    END IF;
    t := nxt;
  END LOOP;
  RETURN 'infinity';
END
$$;

/** The same, for a request's step: NULL when the request no longer waits on that step. */
CREATE OR REPLACE FUNCTION crm.marketing_request_away_until(p_request_id uuid, p_step text, p_at timestamptz)
RETURNS timestamptz
LANGUAGE sql STABLE AS $$
  SELECT crm.marketing_step_away_until(m.rep_profile_id, m.pending_step, m.manager_decided_by, m.manager_decided_for, p_at)
    FROM crm.marketing_request m
   WHERE m.id = p_request_id AND m.pending_step IS NOT DISTINCT FROM p_step AND m.pending_step IS NOT NULL;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Episodes that end at the return.
-- ---------------------------------------------------------------------------------------------
COMMENT ON COLUMN crm.marketing_all_away_episode.ended_at IS
  'When the spell ends: written when the episode opens as the moment the calendar says somebody can decide again, moved when the calendar moves, and set to the moment of the write that lets somebody decide (0310, docs/ADR-0031). NULL only when no end is known.';

COMMENT ON TABLE crm.marketing_all_away_episode IS
  'A spell during which every decider of a marketing request''s pending step was away (0280, docs/ADR-0028). The administrators are told once per episode. The episode covers [started_at, ended_at) (0310, docs/ADR-0031).';

-- Two episodes of one request and step never overlap. `[)` so an episode may start the moment the
-- previous one ended.
ALTER TABLE crm.marketing_all_away_episode
  ADD CONSTRAINT marketing_all_away_episode_no_overlap
  EXCLUDE USING gist (
    tenant_id WITH =,
    marketing_request_id WITH =,
    step WITH =,
    tstzrange(started_at, ended_at, '[)') WITH &&
  );

/**
 * Brings every episode covering `p_at` up to date with the calendar (0310). For each:
 *
 *   * the step is no longer all-away at `p_at` (somebody came back, an approver was added, the step
 *     was decided, refused or cancelled): it ends at `p_at`, the moment of the write that changed it;
 *   * it still is: its end is the moment the calendar now says somebody can decide again, never
 *     past the start of a later episode of the same step.
 *
 * An episode whose end has passed is not touched: it ended then. Returns how many it ended.
 */
CREATE OR REPLACE FUNCTION crm.settle_marketing_all_away_episodes(p_tenant uuid, p_request uuid, p_at timestamptz)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  e      record;
  u      timestamptz;
  later  timestamptz;
  ended  integer := 0;
BEGIN
  FOR e IN
    SELECT x.id, x.marketing_request_id, x.step, x.started_at, x.ended_at
      FROM crm.marketing_all_away_episode x
     WHERE x.tenant_id = p_tenant
       AND (p_request IS NULL OR x.marketing_request_id = p_request)
       AND x.started_at <= p_at AND (x.ended_at IS NULL OR x.ended_at > p_at)
     ORDER BY x.id
       FOR UPDATE
  LOOP
    u := crm.marketing_request_away_until(e.marketing_request_id, e.step, p_at);
    IF u IS NULL THEN
      UPDATE crm.marketing_all_away_episode SET ended_at = GREATEST(p_at, e.started_at) WHERE id = e.id;
      ended := ended + 1;
    ELSE
      SELECT min(n.started_at) INTO later
        FROM crm.marketing_all_away_episode n
       WHERE n.tenant_id = p_tenant AND n.marketing_request_id = e.marketing_request_id
         AND n.step = e.step AND n.started_at > e.started_at;
      -- LEAST ignores NULLs: an unknown end ('infinity') stays open unless a later episode bounds it.
      u := LEAST(NULLIF(u, 'infinity'::timestamptz), later);
      IF u IS DISTINCT FROM e.ended_at THEN
        UPDATE crm.marketing_all_away_episode SET ended_at = u WHERE id = e.id;
      END IF;
    END IF;
  END LOOP;
  RETURN ended;
END
$$;

/**
 * The episode covering `p_at` for a request's step, opening one when the step is all-away at `p_at`
 * and none does (0310). NULL when the step is not all-away. The sweep calls it after settling, and
 * names the episode in the administrators' notice, so a spell is told once and a later one again.
 */
CREATE OR REPLACE FUNCTION crm.open_marketing_all_away_episode(p_tenant uuid, p_request uuid, p_step text, p_at timestamptz)
RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  found_id uuid;
  u        timestamptz;
  later    timestamptz;
BEGIN
  SELECT x.id INTO found_id
    FROM crm.marketing_all_away_episode x
   WHERE x.tenant_id = p_tenant AND x.marketing_request_id = p_request AND x.step = p_step
     AND x.started_at <= p_at AND (x.ended_at IS NULL OR x.ended_at > p_at)
   ORDER BY x.started_at DESC
   LIMIT 1;
  IF FOUND THEN
    RETURN found_id;
  END IF;
  u := crm.marketing_request_away_until(p_request, p_step, p_at);
  IF u IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT min(n.started_at) INTO later
    FROM crm.marketing_all_away_episode n
   WHERE n.tenant_id = p_tenant AND n.marketing_request_id = p_request AND n.step = p_step AND n.started_at > p_at;
  INSERT INTO crm.marketing_all_away_episode (tenant_id, marketing_request_id, step, started_at, ended_at)
  VALUES (p_tenant, p_request, p_step, p_at, LEAST(NULLIF(u, 'infinity'::timestamptz), later))
  ON CONFLICT DO NOTHING
  RETURNING id INTO found_id;
  IF found_id IS NULL THEN
    -- A concurrent sweep opened it first.
    SELECT x.id INTO found_id
      FROM crm.marketing_all_away_episode x
     WHERE x.tenant_id = p_tenant AND x.marketing_request_id = p_request AND x.step = p_step
       AND x.started_at <= p_at AND (x.ended_at IS NULL OR x.ended_at > p_at)
     ORDER BY x.started_at DESC
     LIMIT 1;
  END IF;
  RETURN found_id;
END
$$;

/**
 * A write that can change who may decide a marketing step settles that tenant's episodes at once,
 * at the moment of the write (0310): a recorded return ends the spell in the transaction that
 * records it, whoever writes it, not at the next sweep.
 */
CREATE OR REPLACE FUNCTION crm.marketing_all_away_settle_on_write()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  IF TG_TABLE_NAME = 'marketing_request' THEN
    PERFORM crm.settle_marketing_all_away_episodes(r.tenant_id, r.id, clock_timestamp());
  ELSE
    PERFORM crm.settle_marketing_all_away_episodes(r.tenant_id, NULL, clock_timestamp());
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER rep_absence_settles_marketing_episodes
  AFTER INSERT OR UPDATE ON crm.rep_absence
  FOR EACH ROW EXECUTE FUNCTION crm.marketing_all_away_settle_on_write();

CREATE TRIGGER marketing_approver_settles_marketing_episodes
  AFTER INSERT OR UPDATE OR DELETE ON crm.marketing_approver
  FOR EACH ROW EXECUTE FUNCTION crm.marketing_all_away_settle_on_write();

CREATE TRIGGER marketing_request_settles_marketing_episodes
  AFTER UPDATE ON crm.marketing_request
  FOR EACH ROW
  WHEN (OLD.pending_step IS DISTINCT FROM NEW.pending_step
        OR OLD.manager_decided_by IS DISTINCT FROM NEW.manager_decided_by
        OR OLD.manager_decided_for IS DISTINCT FROM NEW.manager_decided_for)
  EXECUTE FUNCTION crm.marketing_all_away_settle_on_write();

-- Episodes open at the upgrade (`ended_at` NULL, 0280's meaning: "until a sweep finds somebody")
-- get their planned end from the next sweep, which settles before it reads. Nothing here can, as a
-- migration has no tenant and every episode is behind row security.
