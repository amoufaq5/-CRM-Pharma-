-- 0280_absences_follow_ups.sql
--
-- ADR-0025's open items about absences and approvals (docs/ADR-0028).
--
-- 1. "NOBODY FOR THIS KIND" CAN BE SAID. An absence names a default delegate and may name one per
--    kind; until now a kind left empty always took the default. `no_delegate_kinds` lists the kinds
--    the absence deliberately hands to nobody: their requests go to whoever else can decide (up a
--    level for a stock count, another supervisor or marketing approver, another holder), exactly as
--    if the absence named no delegate at all. A kind cannot be both named and left with nobody.
--
-- 2. EXPENSE CLAIMS READ THE CALENDAR. A submitted claim waited for any supervisor of the claimant,
--    away or not, and nobody was told. `crm.expense_claim_deciders` answers who may decide it now by
--    the rule the other kinds use; `expense` is a fourth approval kind with its own delegate column;
--    a delegate's decision records on whose behalf (`approved_for`, `rejected_for`) and a trigger
--    holds that it really was: the person named is away, names the decider as their expense
--    delegate, and could have decided the claim themself.
--
-- 3. ADMINISTRATORS HEAR WHEN EVERY MARKETING DECIDER IS AWAY, ONCE PER EPISODE. An episode starts
--    when a sweep finds a request's pending step with every decider away and ends when a sweep finds
--    somebody present again (or the step is no longer pending). `crm.marketing_all_away_episode`
--    holds them; the notice's dedup key names the episode, so a second spell of everybody-away about
--    the same step is told again, and the same spell is told once.
--
-- 4. THE MARKETING TRIGGER CHECKS THE ABSENT PERSON'S STANDING. 0250's trigger checked that the
--    person named in `*_for` was away and named the decider as their marketing delegate; it did not
--    check that the absent person could have decided that step. `crm.marketing_step_standing` is that
--    question, asked of the row as it stands before the update, and the trigger asks it.
--
-- 5. A PERSON'S OWN TIME ZONE. `crm.rep_calendar` holds one IANA zone per person who keeps one.
--    A part-day absence's times are read in the absent person's zone, else the company's
--    (`crm.rep_time_zone`), and the zone is stamped on the absence as before. Set by the person,
--    a manager over them or an administrator: the absence rule. The sentence an away approver reads
--    names the end of the absence in the zone it was recorded in (`crm.absence_until`).
--
-- 6. A DELEGATE READS WHAT THEY DECIDE. The two attachment read functions answered "may this person
--    read this receipt" with supervision alone, so a delegate asked to decide a claim could not see
--    its evidence. They now also admit, for an expense receipt only, whoever can decide that claim
--    now or decided it (`crm.expense_receipt_decider`).

-- ---------------------------------------------------------------------------------------------
-- 1. A person's own time zone.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.rep_calendar (
  tenant_id       uuid NOT NULL,
  rep_profile_id  uuid NOT NULL,
  -- An IANA zone name, checked against the server's list by the trigger below.
  time_zone       text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  -- Who set it last: the person, a manager over them or an administrator.
  set_by          uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rep_profile_id),
  CONSTRAINT rep_calendar_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT rep_calendar_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rep_calendar_set_by_fkey
    FOREIGN KEY (tenant_id, set_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.rep_calendar');

COMMENT ON TABLE crm.rep_calendar IS
  'A person''s own time zone, in which a part-day absence of theirs is read (0280, docs/ADR-0028). Absent means the company''s.';

CREATE OR REPLACE FUNCTION crm.rep_calendar_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.time_zone) THEN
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

CREATE TRIGGER rep_calendar_guard
  BEFORE INSERT OR UPDATE ON crm.rep_calendar
  FOR EACH ROW EXECUTE FUNCTION crm.rep_calendar_guard();

/** The person's own zone, else their company's, else UTC. */
CREATE OR REPLACE FUNCTION crm.rep_time_zone(p_rep_profile_id uuid)
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT c.time_zone FROM crm.rep_calendar c WHERE c.rep_profile_id = p_rep_profile_id),
    crm.company_time_zone((SELECT rp.tenant_id FROM crm.rep_profile rp WHERE rp.id = p_rep_profile_id)));
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. An absence may leave a kind with nobody, and names an expense delegate.
-- ---------------------------------------------------------------------------------------------
/** The kinds of approval an absence can name a delegate for (0250), with expense claims (0280). */
CREATE OR REPLACE FUNCTION crm.approval_kinds()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['stock_count', 'marketing', 'four_eyes', 'expense'];
$$;

ALTER TABLE crm.rep_absence
  -- The kinds this absence deliberately hands to nobody: no delegate, not even the default one.
  ADD COLUMN no_delegate_kinds text[] NOT NULL DEFAULT '{}',
  ADD COLUMN delegate_expense_rep_profile_id uuid,
  ADD CONSTRAINT rep_absence_no_delegate_kinds_known CHECK (no_delegate_kinds <@ crm.approval_kinds()),
  ADD CONSTRAINT rep_absence_not_own_expense_delegate
    CHECK (delegate_expense_rep_profile_id IS DISTINCT FROM rep_profile_id),
  -- A kind is named or left with nobody, never both.
  ADD CONSTRAINT rep_absence_kind_named_or_nobody CHECK (
        NOT ('stock_count' = ANY (no_delegate_kinds) AND delegate_stock_count_rep_profile_id IS NOT NULL)
    AND NOT ('marketing'   = ANY (no_delegate_kinds) AND delegate_marketing_rep_profile_id IS NOT NULL)
    AND NOT ('four_eyes'   = ANY (no_delegate_kinds) AND delegate_four_eyes_rep_profile_id IS NOT NULL)
    AND NOT ('expense'     = ANY (no_delegate_kinds) AND delegate_expense_rep_profile_id IS NOT NULL)),
  ADD CONSTRAINT rep_absence_delegate_expense_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, delegate_expense_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT;

/**
 * 0250's guard, changed in four places (0280):
 *
 *   * The zone a part-day absence is read in is the absent person's (`crm.rep_time_zone`), else the
 *     company's. Stamped on the row as before.
 *   * `no_delegate_kinds` is kept as a sorted set, and a kind both named and left with nobody is
 *     refused with a sentence rather than the CHECK's name.
 *   * The expense delegate must be active, like the others.
 *   * The new columns join the frozen tuple.
 */
CREATE OR REPLACE FUNCTION crm.rep_absence_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  zone   text;
  named  uuid;
  kind   text;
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

    zone := crm.rep_time_zone(NEW.rep_profile_id);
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

    NEW.no_delegate_kinds := ARRAY(SELECT DISTINCT k FROM unnest(COALESCE(NEW.no_delegate_kinds, '{}'::text[])) k ORDER BY k);
    FOREACH kind IN ARRAY NEW.no_delegate_kinds LOOP
      IF NOT (kind = ANY (crm.approval_kinds())) THEN
        RAISE EXCEPTION 'rep-absence-kind: % is not a kind of approval; one of %', kind, crm.approval_kinds()
          USING ERRCODE = 'check_violation';
      END IF;
      named := CASE kind
                 WHEN 'stock_count' THEN NEW.delegate_stock_count_rep_profile_id
                 WHEN 'marketing'   THEN NEW.delegate_marketing_rep_profile_id
                 WHEN 'four_eyes'   THEN NEW.delegate_four_eyes_rep_profile_id
                 WHEN 'expense'     THEN NEW.delegate_expense_rep_profile_id
               END;
      IF named IS NOT NULL THEN
        RAISE EXCEPTION 'rep-absence-kind-named-and-nobody: % approvals are given to a person and to nobody at once; choose one', kind
          USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;

    FOREACH named IN ARRAY ARRAY[NEW.delegate_rep_profile_id, NEW.delegate_stock_count_rep_profile_id,
                                 NEW.delegate_marketing_rep_profile_id, NEW.delegate_four_eyes_rep_profile_id,
                                 NEW.delegate_expense_rep_profile_id] LOOP
      IF named IS NOT NULL
         AND (SELECT status FROM crm.rep_profile WHERE id = named) IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'rep-absence-delegate-inactive: the person named to take over is not active'
          USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;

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
         NEW.delegate_expense_rep_profile_id, NEW.no_delegate_kinds,
         NEW.reason, NEW.recorded_by, NEW.recorded_at)
     IS DISTINCT FROM
     ROW(OLD.tenant_id, OLD.rep_profile_id, OLD.starts_on, OLD.ends_on, OLD.starts_at, OLD.ends_at,
         OLD.all_day, OLD.time_zone, OLD.delegate_rep_profile_id, OLD.delegate_stock_count_rep_profile_id,
         OLD.delegate_marketing_rep_profile_id, OLD.delegate_four_eyes_rep_profile_id,
         OLD.delegate_expense_rep_profile_id, OLD.no_delegate_kinds,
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

/**
 * Who takes `p_rep`'s approvals of `p_kind` at `p_at` (0250): the delegate named for that kind, else
 * the default delegate — unless the absence leaves that kind with nobody (0280), when the answer is
 * NULL as if it named no delegate at all. NULL too when they are not away.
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
  IF NOT FOUND OR p_kind = ANY (a.no_delegate_kinds) THEN
    RETURN NULL;
  END IF;
  RETURN CASE p_kind
    WHEN 'stock_count' THEN COALESCE(a.delegate_stock_count_rep_profile_id, a.delegate_rep_profile_id)
    WHEN 'marketing'   THEN COALESCE(a.delegate_marketing_rep_profile_id, a.delegate_rep_profile_id)
    WHEN 'four_eyes'   THEN COALESCE(a.delegate_four_eyes_rep_profile_id, a.delegate_rep_profile_id)
    WHEN 'expense'     THEN COALESCE(a.delegate_expense_rep_profile_id, a.delegate_rep_profile_id)
  END;
END
$$;

/**
 * When the absence covering `p_at` ends, as the absent person reads it: `YYYY-MM-DD HH24:MI (Zone)`
 * in the zone the absence was recorded in. NULL when they are not away. The one sentence every
 * refusal of an away approver uses.
 */
CREATE OR REPLACE FUNCTION crm.absence_until(p_rep_profile_id uuid, p_at timestamptz)
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT to_char(a.ends_at AT TIME ZONE a.time_zone, 'YYYY-MM-DD HH24:MI') || ' (' || a.time_zone || ')'
    FROM crm.rep_absence a
   WHERE a.rep_profile_id = p_rep_profile_id AND a.cancelled_at IS NULL
     AND a.starts_at <= p_at AND a.ends_at > p_at
   ORDER BY a.recorded_at DESC LIMIT 1;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. The marketing trigger checks the absent person's standing.
-- ---------------------------------------------------------------------------------------------
/**
 * Could `p_rep` decide this step of this request at `p_at`, absence aside? The base of
 * `crm.marketing_request_deciders`, asked of one person: for the manager step, an active supervisor
 * of the requester on the day; for the marketing step, an active marketing approver who is not the
 * requester and did not sign (or have signed for them) the manager step.
 */
CREATE OR REPLACE FUNCTION crm.marketing_step_standing(
  p_requester   uuid,
  p_step        text,
  p_manager_by  uuid,
  p_manager_for uuid,
  p_rep         uuid,
  p_at          timestamptz
)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p_rep IS NOT NULL AND p_rep <> p_requester
     AND EXISTS (SELECT 1 FROM crm.rep_profile rp WHERE rp.id = p_rep AND rp.status = 'active')
     AND CASE p_step
           WHEN 'manager' THEN EXISTS (SELECT 1 FROM crm.supervisors_of(p_requester, p_at::date) s WHERE s.rep_profile_id = p_rep)
           WHEN 'marketing' THEN p_rep IS DISTINCT FROM p_manager_by AND p_rep IS DISTINCT FROM p_manager_for
                             AND EXISTS (SELECT 1 FROM crm.marketing_approver a WHERE a.rep_profile_id = p_rep AND a.active)
           ELSE false
         END;
$$;

/**
 * 0250's trigger, which now also checks that the person a delegate decided for had the standing to
 * decide that step (0280): a supervisor of the requester for the manager step, a marketing approver
 * for the marketing step. A refusal is decided at whichever step is pending.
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

  IF NEW.manager_decided_for IS NOT NULL AND OLD.manager_decided_at IS NULL THEN
    IF crm.absence_delegate(NEW.manager_decided_for, now(), 'marketing') IS DISTINCT FROM NEW.manager_decided_by THEN
      RAISE EXCEPTION 'marketing-request-delegate: % is not away with % named to decide their marketing approvals', NEW.manager_decided_for, NEW.manager_decided_by
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT crm.marketing_step_standing(OLD.rep_profile_id, 'manager', NULL, NULL, NEW.manager_decided_for, now()) THEN
      RAISE EXCEPTION 'marketing-request-delegate-standing: % could not decide the manager step of request % themself, so nobody decides it in their name', NEW.manager_decided_for, OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.marketing_decided_for IS NOT NULL AND OLD.marketing_decided_at IS NULL THEN
    IF crm.absence_delegate(NEW.marketing_decided_for, now(), 'marketing') IS DISTINCT FROM NEW.marketing_decided_by THEN
      RAISE EXCEPTION 'marketing-request-delegate: % is not away with % named to decide their marketing approvals', NEW.marketing_decided_for, NEW.marketing_decided_by
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT crm.marketing_step_standing(OLD.rep_profile_id, 'marketing', OLD.manager_decided_by, OLD.manager_decided_for,
                                       NEW.marketing_decided_for, now()) THEN
      RAISE EXCEPTION 'marketing-request-delegate-standing: % could not decide the marketing step of request % themself, so nobody decides it in their name', NEW.marketing_decided_for, OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.refused_for IS NOT NULL AND OLD.refused_at IS NULL THEN
    IF crm.absence_delegate(NEW.refused_for, now(), 'marketing') IS DISTINCT FROM NEW.refused_by THEN
      RAISE EXCEPTION 'marketing-request-delegate: % is not away with % named to decide their marketing approvals', NEW.refused_for, NEW.refused_by
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT crm.marketing_step_standing(OLD.rep_profile_id, OLD.pending_step, OLD.manager_decided_by, OLD.manager_decided_for,
                                       NEW.refused_for, now()) THEN
      RAISE EXCEPTION 'marketing-request-delegate-standing: % could not refuse request % at its % step themself, so nobody refuses it in their name', NEW.refused_for, OLD.id, OLD.pending_step
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. Episodes of every marketing decider away.
-- ---------------------------------------------------------------------------------------------
-- The parent key a tenant-scoped reference names (0035's composite-key rule).
ALTER TABLE crm.marketing_request
  ADD CONSTRAINT marketing_request_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE crm.marketing_all_away_episode (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL,
  marketing_request_id  uuid NOT NULL,
  step                  text NOT NULL CHECK (step IN ('manager', 'marketing')),
  started_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Set by the sweep that finds somebody present again, or the step decided.
  ended_at              timestamptz,
  CONSTRAINT marketing_all_away_episode_order CHECK (ended_at IS NULL OR ended_at >= started_at),
  CONSTRAINT marketing_all_away_episode_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT marketing_all_away_episode_marketing_request_id_fkey
    FOREIGN KEY (tenant_id, marketing_request_id) REFERENCES crm.marketing_request (tenant_id, id) ON DELETE RESTRICT
);

-- At most one open episode per request and step.
CREATE UNIQUE INDEX uq_marketing_all_away_episode_open
  ON crm.marketing_all_away_episode (tenant_id, marketing_request_id, step) WHERE ended_at IS NULL;

SELECT crm.apply_tenant_isolation('crm.marketing_all_away_episode');

COMMENT ON TABLE crm.marketing_all_away_episode IS
  'A spell during which every decider of a marketing request''s pending step was away (0280, docs/ADR-0028). The administrators are told once per episode.';

-- ---------------------------------------------------------------------------------------------
-- 5. Expense claims read the calendar.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.expense_claim
  ADD COLUMN approved_for uuid,
  ADD COLUMN rejected_for uuid,
  ADD CONSTRAINT expense_claim_approved_for_paired
    CHECK (approved_for IS NULL OR (approved_by IS NOT NULL AND approved_for <> approved_by AND approved_for <> rep_profile_id)),
  ADD CONSTRAINT expense_claim_rejected_for_paired
    CHECK (rejected_for IS NULL OR (rejected_by IS NOT NULL AND rejected_for <> rejected_by AND rejected_for <> rep_profile_id)),
  ADD CONSTRAINT expense_claim_approved_for_fkey
    FOREIGN KEY (tenant_id, approved_for) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT expense_claim_rejected_for_fkey
    FOREIGN KEY (tenant_id, rejected_for) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT;

-- 0080's sealed list, restated in full: on whose behalf a delegate decided is written once.
CREATE OR REPLACE FUNCTION crm.expense_claim_sealed_columns()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['submitted_at', 'approved_at', 'approved_by', 'rejected_at', 'rejected_by',
               'posted_at', 'erp_expense_id', 'erp_journal_entry_id', 'erp_approved_at',
               'withdrawn_at', 'withdrawn_by', 'withdrawal_reason', 'corrects_claim_id',
               'approved_for', 'rejected_for'];
$$;

/** Could `p_rep` decide this claimant's claim at `p_at`, absence aside: an active supervisor, not the claimant. */
CREATE OR REPLACE FUNCTION crm.expense_claim_standing(p_claimant uuid, p_rep uuid, p_at timestamptz)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p_rep IS NOT NULL AND p_rep <> p_claimant
     AND EXISTS (SELECT 1 FROM crm.rep_profile rp WHERE rp.id = p_rep AND rp.status = 'active')
     AND EXISTS (SELECT 1 FROM crm.supervisors_of(p_claimant, p_at::date) s WHERE s.rep_profile_id = p_rep);
$$;

/**
 * Who may approve or reject a submitted claim now, with absence (0280). Every active supervisor of
 * the claimant on the day, never the claimant; those away do not decide while somebody else can;
 * their expense delegate decides in their place, as `delegate`; and when everybody is away with
 * nobody to take over, they all stay deciders, marked `away`. The rule 0250 gave marketing requests.
 */
CREATE OR REPLACE FUNCTION crm.expense_claim_deciders(p_claim_id uuid, p_at timestamptz DEFAULT now())
RETURNS TABLE (rep_profile_id uuid, standing text, on_behalf_of uuid, away boolean)
LANGUAGE sql STABLE AS $$
  WITH c AS (
    SELECT e.rep_profile_id AS claimant FROM crm.expense_claim e WHERE e.id = p_claim_id AND e.state = 'submitted'
  ),
  base AS (
    SELECT s.rep_profile_id AS who
      FROM c CROSS JOIN LATERAL crm.supervisors_of(c.claimant, p_at::date) s
      JOIN crm.rep_profile rp ON rp.id = s.rep_profile_id AND rp.status = 'active'
     WHERE s.rep_profile_id <> c.claimant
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
      CROSS JOIN c
      JOIN crm.rep_profile dp ON dp.id = b.delegate AND dp.status = 'active'
     WHERE b.absent AND b.delegate IS NOT NULL
       AND b.delegate <> c.claimant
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

/**
 * A delegate's decision on a claim names whom it was for, and it really was for them: at the moment
 * it is written that person is away, names the decider as their expense delegate, and could have
 * decided the claim themself. Born with neither; `approved_for` / `rejected_for` are sealed (above).
 */
CREATE OR REPLACE FUNCTION crm.expense_claim_decided_for_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.approved_for IS NOT NULL OR NEW.rejected_for IS NOT NULL THEN
      RAISE EXCEPTION 'expense-claim-born-decided: a claim is filed with no decision, on anybody''s behalf'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.approved_for IS NOT NULL AND OLD.approved_for IS NULL THEN
    IF crm.absence_delegate(NEW.approved_for, now(), 'expense') IS DISTINCT FROM NEW.approved_by THEN
      RAISE EXCEPTION 'expense-claim-delegate: % is not away with % named to decide their expense claims', NEW.approved_for, NEW.approved_by
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT crm.expense_claim_standing(OLD.rep_profile_id, NEW.approved_for, now()) THEN
      RAISE EXCEPTION 'expense-claim-delegate-standing: % could not approve claim % themself, so nobody approves it in their name', NEW.approved_for, OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.rejected_for IS NOT NULL AND OLD.rejected_for IS NULL THEN
    IF crm.absence_delegate(NEW.rejected_for, now(), 'expense') IS DISTINCT FROM NEW.rejected_by THEN
      RAISE EXCEPTION 'expense-claim-delegate: % is not away with % named to decide their expense claims', NEW.rejected_for, NEW.rejected_by
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT crm.expense_claim_standing(OLD.rep_profile_id, NEW.rejected_for, now()) THEN
      RAISE EXCEPTION 'expense-claim-delegate-standing: % could not reject claim % themself, so nobody rejects it in their name', NEW.rejected_for, OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER expense_claim_decided_for_guard
  BEFORE INSERT OR UPDATE ON crm.expense_claim
  FOR EACH ROW EXECUTE FUNCTION crm.expense_claim_decided_for_guard();

-- ---------------------------------------------------------------------------------------------
-- 6. Two notice kinds: a claim waiting for its decider, and every marketing decider away.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  added text[] := ARRAY['expense_claim_awaiting_decision', 'marketing_deciders_all_away'];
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

-- ---------------------------------------------------------------------------------------------
-- 7. An away four-eyes approver reads when their absence ends in the zone it was recorded in.
-- ---------------------------------------------------------------------------------------------
/** 0250's decision, unchanged except that the away refusal names the end in the absence's own zone. */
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
        'four-eyes-approver-away: this rep is recorded as away until %, and another holder of the % grant can decide proposal % meanwhile',
        COALESCE(crm.absence_until(p_decided_by, now()), 'later'), prop.role, prop.id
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
-- 8. Whoever is asked to decide a claim may read its receipt.
-- ---------------------------------------------------------------------------------------------
/**
 * May `p_reader` read the receipts of expense claim `p_claim_id` although they do not supervise the
 * claimant? Yes while they are one of the people who can decide it now (an away supervisor's
 * delegate), and afterwards when they decided it. Asked only on top of `crm.rep_can_supervise`, so
 * it widens attachment reading by exactly the delegation 0280 introduces and by nothing else.
 */
CREATE OR REPLACE FUNCTION crm.expense_receipt_decider(p_reader uuid, p_claim_id uuid)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM crm.expense_claim e WHERE e.id = p_claim_id AND p_reader IN (e.approved_by, e.rejected_by))
      OR EXISTS (SELECT 1 FROM crm.expense_claim_deciders(p_claim_id, now()) d WHERE d.rep_profile_id = p_reader);
$$;

CREATE OR REPLACE FUNCTION crm.attachment_readable_by(
  p_attachment_id        uuid,
  p_reader_rep_profile_id uuid,
  p_on_date              date DEFAULT CURRENT_DATE
)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1
      FROM crm.attachment a
      CROSS JOIN LATERAL (SELECT crm.attachment_subject_rep(a.subject_table, a.subject_id) AS owner) o
     WHERE a.id = p_attachment_id
       AND o.owner IS NOT NULL
       AND (crm.rep_can_supervise(p_reader_rep_profile_id, o.owner, p_on_date)
            OR (a.subject_table = 'crm.expense_claim' AND crm.expense_receipt_decider(p_reader_rep_profile_id, a.subject_id)))
  );
$$;

CREATE OR REPLACE FUNCTION crm.attachments_for_subject(
  p_reader_rep_profile_id uuid,
  p_subject_table         text,
  p_subject_id            uuid,
  p_on_date               date DEFAULT CURRENT_DATE
)
RETURNS TABLE (
  id                          uuid,
  purpose                     text,
  content_type                text,
  byte_size                   integer,
  content_sha256              char(64),
  storage_backend             text,
  status                      text,
  uploaded_by                 uuid,
  uploaded_at                 timestamptz,
  seq                         bigint,
  supersedes_attachment_id    uuid,
  superseded_by_attachment_id uuid,
  superseded_reason           text,
  owner_rep_profile_id        uuid
)
LANGUAGE sql STABLE AS $$
  SELECT a.id, a.purpose, a.content_type, a.byte_size, a.content_sha256, a.storage_backend,
         a.status, a.uploaded_by, a.uploaded_at, a.seq,
         a.supersedes_attachment_id, a.superseded_by_attachment_id, a.superseded_reason,
         o.owner
    FROM crm.attachment a
    CROSS JOIN LATERAL (SELECT crm.attachment_subject_rep(a.subject_table, a.subject_id) AS owner) o
   WHERE a.subject_table = p_subject_table
     AND a.subject_id = p_subject_id
     AND o.owner IS NOT NULL
     AND (crm.rep_can_supervise(p_reader_rep_profile_id, o.owner, p_on_date)
          OR (a.subject_table = 'crm.expense_claim' AND crm.expense_receipt_decider(p_reader_rep_profile_id, a.subject_id)))
   ORDER BY a.seq DESC;
$$;

-- ---------------------------------------------------------------------------------------------
-- 9. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('rep_calendar', 'erase', NULL, NULL, NULL, NULL, 'crm:0280', now()),
       ('marketing_all_away_episode', 'erase', NULL, NULL, NULL, NULL, 'crm:0280', now())
ON CONFLICT (table_name) DO NOTHING;
