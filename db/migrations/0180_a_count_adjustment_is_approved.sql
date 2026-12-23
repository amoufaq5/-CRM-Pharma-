-- 0180_a_count_adjustment_is_approved.sql
--
-- A count that finds a difference waits for a manager before it moves stock (docs/ADR-0018).
--
-- WHAT CHANGES. Until now `crm.commit_sample_count` wrote a non-controlled lot's difference as an
-- adjustment the moment the rep committed the count (ADR-0005 kept it on purpose; ADR-0016 §9 left
-- the change open as a product decision). The decision is now taken: a rep adjusting their own
-- custody is a rep creating or destroying stock, which ADR-0005 forbids everywhere else, so a
-- count whose difference is larger than the company allows becomes a REQUEST that somebody else
-- approves. Only then is the adjustment written to the ledger and mirrored to the ERP.
--
-- THE SHAPE.
--
--   crm.count_approval_policy     one row per company, absent meaning every default: how big a
--                                 difference may be applied without approval (0 by default, so any
--                                 difference waits), whether a controlled lot always waits (yes by
--                                 default), and after how many hours an undecided request also
--                                 reaches the next level up (48).
--   crm.sample_count              gains `awaiting_approval`. A count in it is frozen (no lines,
--                                 no units) and still blocks a second count for the same rep —
--                                 a second count's expected figures would not include the pending
--                                 difference, so the two would count it twice.
--   crm.sample_count_adjustment   the request: who counted whose bag, the lines as the approver
--                                 sees them, why approval is needed, and the decision.
--
-- WHO APPROVES — THE RULE, stated once here and in the ADR, and computed by
-- `crm.count_adjustment_approvers`:
--
--   1. Walk up the counted rep's chain in the sales organisation (0131's dated tree), level by
--      level, starting with the territories the rep is assigned to. The managers assigned at a
--      level on the day are that level's people.
--   2. A manager is AVAILABLE when their profile is active and they are neither the rep whose bag
--      was counted nor the person who committed the count. Four eyes: never the rep themself.
--   3. The first level with any manager at all is the rep's SUPERVISOR level. The approvers are
--      the available managers at the nearest level that has any — the supervisor level when one
--      of its managers is available, otherwise the next level up (`escalated`). A level with no
--      manager (missing) or only unavailable ones (suspended, departed, or the requester) is
--      skipped.
--   4. Each full `escalate_after_hours` period a request waits undecided adds the next available
--      level as well (`escalated`). This is how an ABSENT supervisor is passed: the CRM has no
--      absence calendar, so absence is read from the clock.
--   5. When no level has an available manager, or the waiting has passed every level, the
--      company's administrators approve (`administrator`) — still never the rep or the requester.
--
-- A REJECTION SENDS THE COUNT BACK. The request closes `rejected` with a reason and the count
-- returns to `open`, so the rep can correct a line and commit again (a new request) or cancel it.
-- Cancelling a count that is waiting withdraws its request.
--
-- WHAT IS APPLIED ON APPROVAL. Exactly the difference the approver saw: counted minus the balance
-- snapshotted when the line arrived (`expected_quantity`), for a non-controlled lot. Applying
-- "counted minus the balance now" would absorb every hand-over made while the request waited and
-- adjust the bag by a figure nobody approved. A controlled lot writes off the units still held and
-- not seen, as before. An adjustment that would drive a balance negative is refused by the ledger
-- and the approval with it — the approver then rejects, and the rep recounts.

-- ---------------------------------------------------------------------------------------------
-- 1. The policy.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.count_approval_policy (
  tenant_id                    uuid PRIMARY KEY,
  -- A difference of at most this many units (either way) on a non-controlled lot is applied
  -- without approval. 0: only a count that agrees commits by itself.
  auto_approve_units           numeric(16,3) NOT NULL DEFAULT 0 CHECK (auto_approve_units >= 0),
  -- A controlled lot with any unit not found waits for approval whatever the threshold says.
  controlled_always            boolean NOT NULL DEFAULT true,
  escalate_after_hours         integer NOT NULL DEFAULT 48 CHECK (escalate_after_hours BETWEEN 1 AND 720),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT count_approval_policy_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.count_approval_policy');
SELECT crm.require_config_attribution('crm.count_approval_policy');

COMMENT ON TABLE crm.count_approval_policy IS
  'When a stock count''s difference needs a manager''s approval before it adjusts custody (0180, docs/ADR-0018). Absent means every default.';

-- ---------------------------------------------------------------------------------------------
-- 2. The count gains a state.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.sample_count DROP CONSTRAINT IF EXISTS sample_count_status_check;
ALTER TABLE crm.sample_count ADD CONSTRAINT sample_count_status_check
  CHECK (status IN ('open', 'awaiting_approval', 'committed', 'cancelled'));

DROP INDEX crm.uq_sample_count_one_open;
CREATE UNIQUE INDEX uq_sample_count_one_open
  ON crm.sample_count (tenant_id, rep_profile_id) WHERE status IN ('open', 'awaiting_approval');

/** A count's findings change only while it is open: what a manager approves is frozen. */
CREATE OR REPLACE FUNCTION crm.sample_count_findings_open()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM crm.sample_count WHERE id = NEW.count_id;
  IF st IS NOT NULL AND st <> 'open' THEN
    RAISE EXCEPTION 'sample count % is %, not open: its lines are frozen', NEW.count_id, st
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER sample_count_line_findings_open
  BEFORE INSERT OR UPDATE ON crm.sample_count_line
  FOR EACH ROW EXECUTE FUNCTION crm.sample_count_findings_open();
CREATE TRIGGER sample_count_unit_findings_open
  BEFORE INSERT OR UPDATE ON crm.sample_count_unit
  FOR EACH ROW EXECUTE FUNCTION crm.sample_count_findings_open();

-- ---------------------------------------------------------------------------------------------
-- 3. The request.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.sample_count_adjustment (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL,
  count_id              uuid NOT NULL,
  -- Whose bag was counted. The four-eyes rule is judged against this person and the requester.
  rep_profile_id        uuid NOT NULL,
  -- Who committed the count: the rep for a self-count, a manager for a supervised one.
  requested_by          uuid NOT NULL,
  requested_at          timestamptz NOT NULL DEFAULT now(),
  -- Why it waits: `over_threshold` (a non-controlled difference larger than the policy allows,
  -- or controlled units missing when controlled lots are not always held) and `controlled_lot`.
  reasons               text[] NOT NULL,
  -- The lines as the approver sees them, frozen at the request:
  -- [{lotId, lotNumber, controlled, counted, expected, variance, missingSerials}].
  lines                 jsonb NOT NULL,
  -- The policy as it stood at the request, so changing it never moves a request already waiting.
  auto_approve_units    numeric(16,3) NOT NULL,
  escalate_after_hours  integer NOT NULL,

  status                text NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  decided_by            uuid,
  decided_at            timestamptz,
  -- In which standing the decider decided: the rep's supervisor, a manager the request escalated
  -- to, or an administrator when no manager could.
  decided_as            text CHECK (decided_as IS NULL OR decided_as IN ('supervisor', 'escalated', 'administrator')),
  decision_note         text CHECK (decision_note IS NULL OR length(btrim(decision_note)) BETWEEN 1 AND 1000),
  rejection_reason      text CHECK (rejection_reason IS NULL OR length(btrim(rejection_reason)) BETWEEN 10 AND 1000),
  adjustments_written   integer CHECK (adjustments_written IS NULL OR adjustments_written >= 0),
  withdrawn_at          timestamptz,

  CONSTRAINT sample_count_adjustment_reasons_known
    CHECK (cardinality(reasons) >= 1 AND reasons <@ ARRAY['over_threshold', 'controlled_lot']::text[]),
  CONSTRAINT sample_count_adjustment_lines_array CHECK (jsonb_typeof(lines) = 'array'),
  CONSTRAINT sample_count_adjustment_decided_pair
    CHECK ((status IN ('approved', 'rejected')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_as IS NOT NULL)),
  -- FOUR EYES, in the schema: neither the rep whose bag it is nor the person who counted it.
  CONSTRAINT sample_count_adjustment_four_eyes
    CHECK (decided_by IS NULL OR (decided_by <> rep_profile_id AND decided_by <> requested_by)),
  CONSTRAINT sample_count_adjustment_rejected_reason
    CHECK ((status = 'rejected') = (rejection_reason IS NOT NULL)),
  CONSTRAINT sample_count_adjustment_approved_written
    CHECK ((status = 'approved') = (adjustments_written IS NOT NULL)),
  CONSTRAINT sample_count_adjustment_withdrawn_pair
    CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL)),

  CONSTRAINT sample_count_adjustment_count_id_fkey
    FOREIGN KEY (tenant_id, count_id) REFERENCES crm.sample_count (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_count_adjustment_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_count_adjustment_requested_by_fkey
    FOREIGN KEY (tenant_id, requested_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_count_adjustment_decided_by_fkey
    FOREIGN KEY (tenant_id, decided_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_count_adjustment_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

-- One waiting request per count.
CREATE UNIQUE INDEX uq_sample_count_adjustment_pending
  ON crm.sample_count_adjustment (tenant_id, count_id) WHERE status = 'pending';
CREATE INDEX idx_sample_count_adjustment_rep
  ON crm.sample_count_adjustment (tenant_id, rep_profile_id, requested_at DESC);
CREATE INDEX idx_sample_count_adjustment_pending
  ON crm.sample_count_adjustment (tenant_id, requested_at) WHERE status = 'pending';

SELECT crm.apply_tenant_isolation('crm.sample_count_adjustment');

COMMENT ON TABLE crm.sample_count_adjustment IS
  'A stock count''s difference waiting for, or decided by, a manager other than the rep and the counter (0180, docs/ADR-0018). Frozen once filed; never deleted.';

-- ---------------------------------------------------------------------------------------------
-- 4. Who may decide one.
-- ---------------------------------------------------------------------------------------------
/**
 * The people who may decide a request at `p_at`, with the level they sit at and their standing.
 * The rule is in the file header. Level 0 is the rep's own territory; administrators carry no
 * level (NULL).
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
  -- Every manager in the chain, at the nearest level they sit at. A manager of the rep's own
  -- territory who IS the rep is not counted at all: nobody is their own supervisor.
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
  first_any AS (SELECT min(m.level) AS l FROM mgr m),
  avail_levels AS (
    SELECT x.level, row_number() OVER (ORDER BY x.level) AS rk
      FROM (SELECT DISTINCT m.level FROM mgr m WHERE m.available) x
  ),
  n_levels AS (SELECT count(*)::integer AS n FROM avail_levels),
  chosen AS (
    SELECT m.rep_profile_id, m.level,
           CASE WHEN m.level = (SELECT l FROM first_any) THEN 'supervisor' ELSE 'escalated' END AS standing
      FROM mgr m
      JOIN avail_levels al ON al.level = m.level
     WHERE m.available AND al.rk <= (SELECT periods FROM adj) + 1
  )
  SELECT c.rep_profile_id, c.level, c.standing FROM chosen c
  UNION ALL
  -- Nobody in the chain can decide, or the waiting has passed every level that could.
  SELECT h.rep_profile_id, NULL::integer, 'administrator'::text
    FROM adj, crm.role_holders('administrator', adj.on_date) h
   WHERE adj.periods + 1 > (SELECT n FROM n_levels)
     AND h.rep_profile_id <> adj.rep
     AND h.rep_profile_id <> adj.requested_by
     AND h.rep_profile_id NOT IN (SELECT c.rep_profile_id FROM chosen c)
  ORDER BY 2 NULLS LAST, 1;
$$;

-- ---------------------------------------------------------------------------------------------
-- 5. Does a count need approval?
-- ---------------------------------------------------------------------------------------------
/**
 * The lines of an open count as an approver would see them, and why it must wait. Empty `reasons`
 * means the count may commit by itself.
 */
CREATE OR REPLACE FUNCTION crm.count_approval_review(p_count_id uuid)
RETURNS TABLE (reasons text[], lines jsonb, auto_approve_units numeric, escalate_after_hours integer)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  cnt     record;
  pol     record;
  line    record;
  missing text[];
  why     text[] := ARRAY[]::text[];
  found_lines jsonb := '[]'::jsonb;
  auto_units  numeric(16,3) := 0;
  ctl_always  boolean := true;
  esc_hours   integer := 48;
  var     numeric(16,3);
BEGIN
  SELECT * INTO cnt FROM crm.sample_count c WHERE c.id = p_count_id;
  SELECT p.auto_approve_units, p.controlled_always, p.escalate_after_hours INTO pol
    FROM crm.count_approval_policy p WHERE p.tenant_id = cnt.tenant_id;
  IF FOUND THEN
    auto_units := pol.auto_approve_units;
    ctl_always := pol.controlled_always;
    esc_hours := pol.escalate_after_hours;
  END IF;

  FOR line IN
    SELECT cl.lot_id, l.lot_number, l.controlled, cl.counted_quantity, cl.expected_quantity
      FROM crm.sample_count_line cl JOIN crm.sample_lot l ON l.id = cl.lot_id
     WHERE cl.count_id = p_count_id
     ORDER BY l.lot_number
  LOOP
    missing := NULL;
    IF line.controlled THEN
      SELECT array_agg(u.serial ORDER BY u.serial) INTO missing
        FROM crm.sample_unit u
       WHERE u.tenant_id = cnt.tenant_id AND u.lot_id = line.lot_id
         AND u.holder_rep_profile_id = cnt.rep_profile_id AND u.status = 'held'
         AND NOT EXISTS (SELECT 1 FROM crm.sample_count_unit cu WHERE cu.count_id = p_count_id AND cu.unit_id = u.id);
      var := -COALESCE(cardinality(missing), 0);
      IF var <> 0 THEN
        IF ctl_always THEN
          IF NOT ('controlled_lot' = ANY (why)) THEN why := why || 'controlled_lot'::text; END IF;
        ELSIF abs(var) > auto_units AND NOT ('over_threshold' = ANY (why)) THEN
          why := why || 'over_threshold'::text;
        END IF;
      END IF;
    ELSE
      var := line.counted_quantity - line.expected_quantity;
      IF abs(var) > auto_units AND NOT ('over_threshold' = ANY (why)) THEN
        why := why || 'over_threshold'::text;
      END IF;
    END IF;
    found_lines := found_lines || jsonb_build_array(jsonb_build_object(
      'lotId', line.lot_id,
      'lotNumber', line.lot_number,
      'controlled', line.controlled,
      'counted', line.counted_quantity::text,
      'expected', line.expected_quantity::text,
      'variance', var::text,
      'missingSerials', COALESCE(to_jsonb(missing), '[]'::jsonb)));
  END LOOP;

  RETURN QUERY SELECT why, found_lines, auto_units::numeric, esc_hours;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 6. Applying a count.
-- ---------------------------------------------------------------------------------------------
/**
 * Writes a count's adjustments and commits it. `p_adjustment_id` NULL: a count that needed no
 * approval, applied against the balance now (0083's behaviour). Otherwise the approved request,
 * applied as the difference the approver saw (the line's snapshot).
 */
CREATE OR REPLACE FUNCTION crm.apply_sample_count(p_count_id uuid, p_adjustment_id uuid)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  cnt         record;
  line        record;
  current_qty numeric(16,3);
  delta       numeric(16,3);
  written     integer := 0;
  is_ctl      boolean;
  missing     uuid[];
  tx_id       uuid;
BEGIN
  SELECT * INTO cnt FROM crm.sample_count WHERE id = p_count_id FOR UPDATE;

  FOR line IN SELECT * FROM crm.sample_count_line WHERE count_id = p_count_id ORDER BY lot_id LOOP
    SELECT controlled INTO is_ctl FROM crm.sample_lot WHERE id = line.lot_id;

    IF is_ctl THEN
      SELECT array_agg(u.id ORDER BY u.serial) INTO missing
        FROM crm.sample_unit u
       WHERE u.tenant_id = cnt.tenant_id AND u.lot_id = line.lot_id
         AND u.holder_rep_profile_id = cnt.rep_profile_id AND u.status = 'held'
         AND NOT EXISTS (SELECT 1 FROM crm.sample_count_unit cu
                          WHERE cu.count_id = p_count_id AND cu.unit_id = u.id);
      IF missing IS NOT NULL AND array_length(missing, 1) > 0 THEN
        tx_id := gen_random_uuid();
        INSERT INTO crm.sample_transaction (
          id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at, count_id
        ) VALUES (
          tx_id, cnt.tenant_id, line.lot_id, cnt.rep_profile_id, 'adjustment_out',
          array_length(missing, 1),
          format('cycle count %s: %s controlled unit(s) not found', p_count_id, array_length(missing, 1)),
          cnt.counted_at, p_count_id
        );
        INSERT INTO crm.sample_unit_movement (tenant_id, transaction_id, unit_id, from_status, to_status,
                                              accountable_rep_profile_id)
        SELECT cnt.tenant_id, tx_id, m, '', '', cnt.rep_profile_id FROM unnest(missing) AS m;
        written := written + 1;
      END IF;
    ELSE
      IF p_adjustment_id IS NULL THEN
        SELECT COALESCE(quantity_on_hand, 0) INTO current_qty
          FROM crm.sample_holding
         WHERE rep_profile_id = cnt.rep_profile_id AND lot_id = line.lot_id;
        current_qty := COALESCE(current_qty, 0);
        delta := line.counted_quantity - current_qty;
      ELSE
        current_qty := line.expected_quantity;
        delta := line.counted_quantity - line.expected_quantity;
      END IF;
      IF delta <> 0 THEN
        INSERT INTO crm.sample_transaction (
          id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at, count_id
        ) VALUES (
          gen_random_uuid(), cnt.tenant_id, line.lot_id, cnt.rep_profile_id,
          CASE WHEN delta > 0 THEN 'adjustment_in' ELSE 'adjustment_out' END,
          abs(delta),
          CASE WHEN p_adjustment_id IS NULL
               THEN format('cycle count %s: counted %s, held %s', p_count_id, line.counted_quantity, current_qty)
               ELSE format('cycle count %s: counted %s, held %s, approved (request %s)',
                           p_count_id, line.counted_quantity, current_qty, p_adjustment_id)
          END,
          cnt.counted_at,
          p_count_id
        );
        written := written + 1;
      END IF;
    END IF;

    UPDATE crm.sample_holding SET last_counted_at = cnt.counted_at
     WHERE rep_profile_id = cnt.rep_profile_id AND lot_id = line.lot_id;
  END LOOP;

  UPDATE crm.sample_count SET status = 'committed', committed_at = now() WHERE id = p_count_id;
  RETURN written;
END
$$;

/**
 * The direct commit (0083's entry point), kept for every caller that commits a count needing no
 * approval. A count that needs one is refused here by name; `crm.submit_sample_count` is the route
 * that files the request instead.
 */
CREATE OR REPLACE FUNCTION crm.commit_sample_count(p_count_id uuid)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  cnt     record;
  review  record;
  written integer;
BEGIN
  SELECT * INTO cnt FROM crm.sample_count WHERE id = p_count_id FOR UPDATE;
  IF cnt IS NULL THEN
    RAISE EXCEPTION 'no sample count %', p_count_id USING ERRCODE = 'no_data_found';
  END IF;
  IF cnt.status = 'committed' THEN
    SELECT count(*) INTO written FROM crm.sample_transaction WHERE count_id = p_count_id;
    RETURN written;
  END IF;
  IF cnt.status = 'awaiting_approval' THEN
    RAISE EXCEPTION 'sample count % is waiting for a manager to approve its difference; it commits when they do', p_count_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF cnt.status <> 'open' THEN
    RAISE EXCEPTION 'sample count % is %, not open', p_count_id, cnt.status USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO review FROM crm.count_approval_review(p_count_id);
  IF cardinality(review.reasons) > 0 THEN
    RAISE EXCEPTION 'sample count % needs a manager''s approval (%): submit it for approval instead of committing it', p_count_id,
      array_to_string(review.reasons, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN crm.apply_sample_count(p_count_id, NULL);
END
$$;

/**
 * What the commit route calls: commit a count that needs no approval, or file the request for one
 * that does. Safe to repeat (0056): a committed count answers with what it wrote, a waiting one
 * with its request.
 */
CREATE OR REPLACE FUNCTION crm.submit_sample_count(p_count_id uuid, p_requested_by uuid)
RETURNS TABLE (outcome text, adjustments integer, adjustment_id uuid)
LANGUAGE plpgsql AS $$
DECLARE
  cnt     record;
  review  record;
  req_id  uuid;
BEGIN
  SELECT * INTO cnt FROM crm.sample_count c WHERE c.id = p_count_id FOR UPDATE;
  IF cnt IS NULL THEN
    RAISE EXCEPTION 'no sample count %', p_count_id USING ERRCODE = 'no_data_found';
  END IF;
  IF cnt.status = 'committed' THEN
    RETURN QUERY SELECT 'committed'::text,
      (SELECT count(*)::integer FROM crm.sample_transaction t WHERE t.count_id = p_count_id),
      (SELECT a.id FROM crm.sample_count_adjustment a WHERE a.count_id = p_count_id AND a.status = 'approved' LIMIT 1);
    RETURN;
  END IF;
  IF cnt.status = 'awaiting_approval' THEN
    RETURN QUERY SELECT 'awaiting_approval'::text, 0,
      (SELECT a.id FROM crm.sample_count_adjustment a WHERE a.count_id = p_count_id AND a.status = 'pending');
    RETURN;
  END IF;
  IF cnt.status <> 'open' THEN
    RAISE EXCEPTION 'sample count % is %, not open', p_count_id, cnt.status USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO review FROM crm.count_approval_review(p_count_id);
  IF cardinality(review.reasons) = 0 THEN
    RETURN QUERY SELECT 'committed'::text, crm.apply_sample_count(p_count_id, NULL), NULL::uuid;
    RETURN;
  END IF;

  INSERT INTO crm.sample_count_adjustment
    (tenant_id, count_id, rep_profile_id, requested_by, reasons, lines, auto_approve_units, escalate_after_hours)
  VALUES (cnt.tenant_id, p_count_id, cnt.rep_profile_id, p_requested_by, review.reasons, review.lines,
          review.auto_approve_units, review.escalate_after_hours)
  RETURNING id INTO req_id;
  UPDATE crm.sample_count SET status = 'awaiting_approval' WHERE id = p_count_id;
  RETURN QUERY SELECT 'awaiting_approval'::text, 0, req_id;
END
$$;

/**
 * A manager decides a request. Approval applies the count; rejection sends it back open.
 * Refuses anybody `crm.count_adjustment_approvers` does not name at this moment.
 */
CREATE OR REPLACE FUNCTION crm.decide_count_adjustment(
  p_adjustment_id uuid,
  p_actor         uuid,
  p_decision      text,
  p_note          text
)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  adj      record;
  who      record;
  written  integer;
BEGIN
  SELECT * INTO adj FROM crm.sample_count_adjustment WHERE id = p_adjustment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'count-adjustment-not-found: no count adjustment request %', p_adjustment_id
      USING ERRCODE = 'no_data_found';
  END IF;
  IF adj.status <> 'pending' THEN
    RAISE EXCEPTION 'count-adjustment-decided: request % is already %', p_adjustment_id, adj.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_actor = adj.rep_profile_id THEN
    RAISE EXCEPTION 'count-adjustment-four-eyes: the rep whose stock was counted cannot approve or reject its difference'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_actor = adj.requested_by THEN
    RAISE EXCEPTION 'count-adjustment-four-eyes: the person who took the count cannot approve or reject its difference'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO who FROM crm.count_adjustment_approvers(p_adjustment_id, now()) a WHERE a.rep_profile_id = p_actor LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'count-adjustment-not-approver: you are not the rep''s supervisor for this request, and it has not escalated to you'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_decision = 'approve' THEN
    UPDATE crm.sample_count_adjustment
       SET status = 'approved', decided_by = p_actor, decided_at = now(), decided_as = who.standing,
           decision_note = NULLIF(btrim(COALESCE(p_note, '')), ''), adjustments_written = 0
     WHERE id = p_adjustment_id;
    written := crm.apply_sample_count(adj.count_id, p_adjustment_id);
    UPDATE crm.sample_count_adjustment SET adjustments_written = written WHERE id = p_adjustment_id;
    RETURN written;
  ELSIF p_decision = 'reject' THEN
    IF p_note IS NULL OR length(btrim(p_note)) < 10 THEN
      RAISE EXCEPTION 'count-adjustment-reason: a rejection says why in at least ten characters, so the rep knows what to recount'
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE crm.sample_count_adjustment
       SET status = 'rejected', decided_by = p_actor, decided_at = now(), decided_as = who.standing,
           rejection_reason = btrim(p_note)
     WHERE id = p_adjustment_id;
    UPDATE crm.sample_count SET status = 'open' WHERE id = adj.count_id;
    RETURN 0;
  END IF;
  RAISE EXCEPTION 'count-adjustment-decision: % is not approve or reject', p_decision USING ERRCODE = 'check_violation';
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 7. Guards.
-- ---------------------------------------------------------------------------------------------
/** A request is frozen once filed; it moves only from pending, and only to a closed state. */
CREATE OR REPLACE FUNCTION crm.sample_count_adjustment_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.tenant_id, NEW.count_id, NEW.rep_profile_id, NEW.requested_by, NEW.requested_at, NEW.reasons,
         NEW.lines, NEW.auto_approve_units, NEW.escalate_after_hours)
     IS DISTINCT FROM
     ROW(OLD.tenant_id, OLD.count_id, OLD.rep_profile_id, OLD.requested_by, OLD.requested_at, OLD.reasons,
         OLD.lines, OLD.auto_approve_units, OLD.escalate_after_hours) THEN
    RAISE EXCEPTION 'count-adjustment-frozen: request % is decided as it was filed', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'pending' AND NOT (OLD.status = 'approved' AND NEW.status = 'approved'
                                      AND ROW(NEW.decided_by, NEW.decided_at, NEW.decided_as, NEW.decision_note)
                                          IS NOT DISTINCT FROM ROW(OLD.decided_by, OLD.decided_at, OLD.decided_as, OLD.decision_note)) THEN
    RAISE EXCEPTION 'count-adjustment-decided: request % is already %', OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER sample_count_adjustment_guard
  BEFORE UPDATE ON crm.sample_count_adjustment
  FOR EACH ROW EXECUTE FUNCTION crm.sample_count_adjustment_guard();

CREATE OR REPLACE FUNCTION crm.sample_count_adjustment_no_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM crm.tenant t WHERE t.tenant_id = OLD.tenant_id AND t.status = 'erp_deleted') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'crm.sample_count_adjustment is not deleted: it is the record of who approved a stock difference (id %)', OLD.id
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER sample_count_adjustment_no_delete
  BEFORE DELETE ON crm.sample_count_adjustment
  FOR EACH ROW EXECUTE FUNCTION crm.sample_count_adjustment_no_delete();

/**
 * The count's own transitions. A waiting count commits only behind an approved request and goes
 * back to open only behind a rejected one; cancelling a waiting count withdraws its request.
 */
CREATE OR REPLACE FUNCTION crm.sample_count_status_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'awaiting_approval' AND NEW.status = 'committed' AND NOT EXISTS (
       SELECT 1 FROM crm.sample_count_adjustment a WHERE a.count_id = NEW.id AND a.status = 'approved') THEN
    RAISE EXCEPTION 'sample count % commits only once a manager approves its difference', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'awaiting_approval' AND NEW.status = 'open' AND EXISTS (
       SELECT 1 FROM crm.sample_count_adjustment a WHERE a.count_id = NEW.id AND a.status = 'pending') THEN
    RAISE EXCEPTION 'sample count % returns to open only when its request is rejected', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'open' AND NEW.status = 'committed'
     AND cardinality((SELECT r.reasons FROM crm.count_approval_review(NEW.id) r)) > 0
     AND NOT EXISTS (SELECT 1 FROM crm.sample_count_adjustment a WHERE a.count_id = NEW.id AND a.status = 'approved') THEN
    -- apply_sample_count writes the adjustments before it flips the status, so by now a non-
    -- controlled line's snapshot still shows its difference: refuse only when nobody approved.
    RAISE EXCEPTION 'sample count % needs a manager''s approval before it commits', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('committed', 'cancelled') THEN
    RAISE EXCEPTION 'sample count % is %, not open', NEW.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'cancelled' THEN
    UPDATE crm.sample_count_adjustment SET status = 'withdrawn', withdrawn_at = now()
     WHERE count_id = NEW.id AND status = 'pending';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER sample_count_status_guard
  BEFORE UPDATE OF status ON crm.sample_count
  FOR EACH ROW EXECUTE FUNCTION crm.sample_count_status_guard();

-- ---------------------------------------------------------------------------------------------
-- 8. Registers.
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('count_approval_policy',   'erase', NULL, NULL, NULL, NULL, 'crm:0180', now()),
       ('sample_count_adjustment', 'undecided', NULL, NULL, NULL,
        'Who approved or rejected each stock count difference, and why. Evidence of sample accountability; follows sample_count''s retention.',
        NULL, NULL)
ON CONFLICT (table_name) DO NOTHING;

DO $$
DECLARE
  added text[] := ARRAY['sample_count_awaiting_approval', 'sample_count_adjustment_decided'];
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
