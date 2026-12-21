-- 0131_the_tree_remembers_its_shape.sql
--
-- A territory moves under another parent ON A DATE, and the tree remembers what it looked like
-- before (docs/ADR-0012).
--
-- WHAT WAS WRONG. 0010 made every ASSIGNMENT effective-dated — "who owned this account in Q2?"
-- decides incentive payments, so the assignment tables keep their history — and left the tree
-- itself undated: `crm.territory.parent_id` is one column, overwritten in place. Moving a
-- district from the North region to the South region therefore rewrote the past. The day after,
-- `crm.managed_rep_ids(north_manager, '2026-03-01')` answered as if the district had always
-- been South's, so the North manager's March adherence review lost a district's reps and the
-- South manager's gained them for a month nobody managed them in. 0019's own header promises
-- the opposite: "A manager who took over a district in October supervises whoever held its
-- territories on the date being asked about".
--
-- THE MOVE IS A RECORD, `crm.territory_move`: (territory, from, to, effective_from). The parent
-- of a territory on a date is the `to` of its latest move on or before that date; before its
-- first move, the `from` of that first move; and a territory that has never moved keeps the
-- `parent_id` it was created with. That last clause is what lets every existing fixture, script
-- and test that sets `parent_id` directly keep working unchanged: a tree nobody ever moved is
-- answered exactly as before.
--
-- `parent_id` STAYS, AS TODAY'S PROJECTION. A move dated today or earlier updates it in the same
-- transaction; a move dated in the future leaves it alone until `crm.sync_territory_parents()`
-- catches it up (the organisation routes call it before every read and write). Nothing in the
-- schema's own answers reads `parent_id` any more — the three hierarchy walks are rewritten below
-- to read the dated tree — so a stale projection misleads only a human at a psql prompt, and the
-- column comment says so. Writing `parent_id` directly on a territory that HAS moved is refused:
-- two sources of truth for one fact must not be able to disagree by a typo.
--
-- MOVES ARE RECORDED IN DATE ORDER. A move dated on or before a territory's latest recorded move
-- is refused. The alternative — inserting a move into the middle of a history — would leave the
-- later move's `from` naming a parent the territory no longer had at that point, and every
-- reader would have to reconcile two stories. A move dated in the past is allowed (a
-- reorganisation recorded late is a fact somebody has to be able to write down), and so is one in
-- the future (a reorganisation announced for the start of the next cycle).
--
-- A CYCLE IS CHECKED ON EVERY DAY IT COULD EXIST. 0010's trigger walked today's `parent_id`;
-- with a dated tree a move can be acyclic today and cyclic next month, when another territory's
-- scheduled move lands. The tree only changes on a move's date, so checking the move's own date
-- and every later move date in the tenant is checking every day.
--
-- A TERRITORY IS CLOSED ON A DATE, `closed_on`, and only once nothing is left in it: no rep or
-- manager, no account, no child on or after that date. Refused otherwise, by name; 0133's
-- function moves them first when asked to. Nothing can be assigned to a closed territory or
-- moved under it afterwards. A closed territory is not deleted: it is the territory last
-- quarter's visits were credited to.

ALTER TABLE crm.territory ADD COLUMN closed_on date;
ALTER TABLE crm.territory ADD CONSTRAINT territory_closed_is_inactive
  CHECK (closed_on IS NULL OR status = 'inactive');

COMMENT ON COLUMN crm.territory.parent_id IS
  'The parent TODAY, as a projection of crm.territory_move (0131). The dated answer is crm.territory_parent_of(id, date); a territory that has moved cannot have this written directly.';
COMMENT ON COLUMN crm.territory.closed_on IS
  'The first day the territory no longer exists (0131). Nothing may be assigned to it, moved under it or remain in it from that day.';

-- ---------------------------------------------------------------------------
-- 1. The move.
-- ---------------------------------------------------------------------------
CREATE TABLE crm.territory_move (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  territory_id    uuid NOT NULL,
  -- Stamped by the trigger below from the dated tree, never supplied: a move's `from` is a fact
  -- about the tree on that date, and a caller who could write it could make the history lie.
  from_parent_id  uuid,
  to_parent_id    uuid,
  effective_from  date NOT NULL,
  -- `clock_timestamp()` for 0059's reason: two moves written in one import must not tie.
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),

  CONSTRAINT territory_move_not_to_self CHECK (to_parent_id IS DISTINCT FROM territory_id),
  CONSTRAINT territory_move_once_a_day UNIQUE (tenant_id, territory_id, effective_from),

  -- Composite like every reference inside `crm` since 0035. RESTRICT: a territory a move names
  -- is never deleted while its history needs it, and territories are closed, not deleted.
  CONSTRAINT territory_move_territory_fkey
    FOREIGN KEY (tenant_id, territory_id) REFERENCES crm.territory (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT territory_move_from_parent_fkey
    FOREIGN KEY (tenant_id, from_parent_id) REFERENCES crm.territory (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT territory_move_to_parent_fkey
    FOREIGN KEY (tenant_id, to_parent_id) REFERENCES crm.territory (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT territory_move_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_territory_move_to ON crm.territory_move (tenant_id, to_parent_id, effective_from);
CREATE INDEX idx_territory_move_date ON crm.territory_move (tenant_id, effective_from);

SELECT crm.apply_tenant_isolation('crm.territory_move');

COMMENT ON TABLE crm.territory_move IS
  'A territory moving under another parent on a date (0131, docs/ADR-0012). The tree on any date is derived from these; recorded in date order per territory; never edited.';

-- ---------------------------------------------------------------------------
-- 2. The tree on a date.
-- ---------------------------------------------------------------------------
/**
 * The parent of every territory (in the caller's tenant, by row security) on `p_on_date`.
 *
 * The latest move on or before the date wins; before a territory's first move, that move's
 * `from`; a territory that never moved keeps `parent_id`. STABLE, SECURITY INVOKER, like every
 * other scoping function since 0011: the caller's row security applies underneath it.
 */
CREATE OR REPLACE FUNCTION crm.territory_parent_on(p_on_date date DEFAULT CURRENT_DATE)
RETURNS TABLE (territory_id uuid, parent_id uuid)
LANGUAGE sql STABLE AS $$
  SELECT t.id,
         CASE WHEN past.found THEN past.to_parent_id
              WHEN fut.found  THEN fut.from_parent_id
              ELSE t.parent_id END
    FROM crm.territory t
    LEFT JOIN LATERAL (
      SELECT true AS found, m.to_parent_id
        FROM crm.territory_move m
       WHERE m.tenant_id = t.tenant_id AND m.territory_id = t.id AND m.effective_from <= p_on_date
       ORDER BY m.effective_from DESC LIMIT 1
    ) past ON true
    LEFT JOIN LATERAL (
      SELECT true AS found, m.from_parent_id
        FROM crm.territory_move m
       WHERE m.tenant_id = t.tenant_id AND m.territory_id = t.id AND m.effective_from > p_on_date
       ORDER BY m.effective_from ASC LIMIT 1
    ) fut ON true;
$$;

/** The single-territory form, for a walk that follows one chain. */
CREATE OR REPLACE FUNCTION crm.territory_parent_of(p_territory_id uuid, p_on_date date DEFAULT CURRENT_DATE)
RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN past.found THEN past.to_parent_id
              WHEN fut.found  THEN fut.from_parent_id
              ELSE t.parent_id END
    FROM crm.territory t
    LEFT JOIN LATERAL (
      SELECT true AS found, m.to_parent_id
        FROM crm.territory_move m
       WHERE m.tenant_id = t.tenant_id AND m.territory_id = t.id AND m.effective_from <= p_on_date
       ORDER BY m.effective_from DESC LIMIT 1
    ) past ON true
    LEFT JOIN LATERAL (
      SELECT true AS found, m.from_parent_id
        FROM crm.territory_move m
       WHERE m.tenant_id = t.tenant_id AND m.territory_id = t.id AND m.effective_from > p_on_date
       ORDER BY m.effective_from ASC LIMIT 1
    ) fut ON true
   WHERE t.id = p_territory_id;
$$;

/** A territory and everything beneath it on a date. */
CREATE OR REPLACE FUNCTION crm.territory_subtree_ids(p_root_id uuid, p_on_date date DEFAULT CURRENT_DATE)
RETURNS TABLE (territory_id uuid)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE tree AS MATERIALIZED (
    SELECT p.territory_id, p.parent_id FROM crm.territory_parent_on(p_on_date) p
  ),
  sub AS (
    SELECT p_root_id AS territory_id
    UNION
    SELECT t.territory_id FROM tree t JOIN sub s ON t.parent_id = s.territory_id
  )
  SELECT territory_id FROM sub;
$$;

-- ---------------------------------------------------------------------------
-- 3. The three walks, now over the dated tree. Same signatures, same semantics otherwise.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.visible_territory_ids(
  p_rep_profile_id uuid,
  p_on_date        date DEFAULT CURRENT_DATE
)
RETURNS TABLE (territory_id uuid)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE tree AS MATERIALIZED (
    SELECT p.territory_id AS id, p.parent_id FROM crm.territory_parent_on(p_on_date) p
  ),
  assigned AS (
    SELECT ta.territory_id, ta.role
      FROM crm.territory_assignment ta
     WHERE ta.rep_profile_id = p_rep_profile_id
       AND ta.valid_from <= p_on_date
       AND (ta.valid_to IS NULL OR ta.valid_to > p_on_date)
  ),
  covered AS (
    SELECT a.territory_id, a.role FROM assigned a
    UNION
    SELECT t.id, c.role
      FROM tree t
      JOIN covered c ON t.parent_id = c.territory_id
     WHERE c.role = 'manager'
  )
  SELECT DISTINCT c.territory_id FROM covered c;
$$;

CREATE OR REPLACE FUNCTION crm.managed_territory_ids(
  p_rep_profile_id uuid,
  p_on_date        date DEFAULT CURRENT_DATE
)
RETURNS TABLE (territory_id uuid)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE tree AS MATERIALIZED (
    SELECT p.territory_id AS id, p.parent_id FROM crm.territory_parent_on(p_on_date) p
  ),
  managed AS (
    SELECT ta.territory_id
      FROM crm.territory_assignment ta
     WHERE ta.rep_profile_id = p_rep_profile_id
       AND ta.role = 'manager'
       AND ta.valid_from <= p_on_date
       AND (ta.valid_to IS NULL OR ta.valid_to > p_on_date)
    UNION
    SELECT t.id
      FROM tree t
      JOIN managed m ON t.parent_id = m.territory_id
  )
  SELECT DISTINCT m.territory_id FROM managed m;
$$;

CREATE OR REPLACE FUNCTION crm.supervisors_of(
  p_rep_profile_id uuid,
  p_on_date        date DEFAULT CURRENT_DATE
)
RETURNS TABLE (rep_profile_id uuid)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE tree AS MATERIALIZED (
    SELECT p.territory_id AS id, p.parent_id FROM crm.territory_parent_on(p_on_date) p
  ),
  mine AS (
    SELECT ta.territory_id
      FROM crm.territory_assignment ta
     WHERE ta.rep_profile_id = p_rep_profile_id
       AND ta.valid_from <= p_on_date
       AND (ta.valid_to IS NULL OR ta.valid_to > p_on_date)
  ),
  chain AS (
    SELECT territory_id FROM mine
    UNION
    SELECT t.parent_id
      FROM tree t
      JOIN chain c ON c.territory_id = t.id
     WHERE t.parent_id IS NOT NULL
  )
  SELECT DISTINCT ta.rep_profile_id
    FROM crm.territory_assignment ta
    JOIN chain c ON c.territory_id = ta.territory_id
   WHERE ta.role = 'manager'
     AND ta.valid_from <= p_on_date
     AND (ta.valid_to IS NULL OR ta.valid_to > p_on_date)
     AND ta.rep_profile_id <> p_rep_profile_id;
$$;

-- ---------------------------------------------------------------------------
-- 4. Recording a move.
-- ---------------------------------------------------------------------------
/**
 * Validates a move and stamps where it moves FROM.
 *
 * Every refusal is a sentence with a stable prefix the API translates: `territory-move-…`,
 * `territory-closed`, and 0010's own `territory hierarchy cycle` so the existing
 * `TerritoryCycleError` keeps covering both ways a cycle can be attempted.
 */
CREATE OR REPLACE FUNCTION crm.territory_move_validate()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  latest  date;
  node    record;
  dest    record;
  d       date;
  cur     uuid;
  hops    int;
BEGIN
  SELECT max(effective_from) INTO latest
    FROM crm.territory_move
   WHERE tenant_id = NEW.tenant_id AND territory_id = NEW.territory_id;
  IF latest IS NOT NULL AND NEW.effective_from <= latest THEN
    RAISE EXCEPTION
      'territory-move-out-of-order: territory % already has a move dated %, so a move dated % would rewrite its later history. Record moves in date order.',
      NEW.territory_id, latest, NEW.effective_from
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT id, closed_on INTO node FROM crm.territory WHERE tenant_id = NEW.tenant_id AND id = NEW.territory_id;
  IF FOUND AND node.closed_on IS NOT NULL THEN
    RAISE EXCEPTION 'territory-closed: territory % was closed on % and cannot be moved', NEW.territory_id, node.closed_on
      USING ERRCODE = 'check_violation';
  END IF;

  NEW.from_parent_id := crm.territory_parent_of(NEW.territory_id, NEW.effective_from);
  IF NEW.from_parent_id IS NOT DISTINCT FROM NEW.to_parent_id THEN
    RAISE EXCEPTION 'territory-move-no-change: territory % is already under that parent on %', NEW.territory_id, NEW.effective_from
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.to_parent_id IS NOT NULL THEN
    SELECT id, closed_on INTO dest FROM crm.territory WHERE tenant_id = NEW.tenant_id AND id = NEW.to_parent_id;
    IF FOUND AND dest.closed_on IS NOT NULL THEN
      RAISE EXCEPTION 'territory-closed: territory % was closed on % and nothing can be moved under it', NEW.to_parent_id, dest.closed_on
        USING ERRCODE = 'check_violation';
    END IF;

    -- Every day the tree could take a new shape on or after this move: its own date, and every
    -- later move date in the tenant.
    FOR d IN
      SELECT NEW.effective_from
       UNION
      SELECT DISTINCT m.effective_from FROM crm.territory_move m
       WHERE m.tenant_id = NEW.tenant_id AND m.effective_from > NEW.effective_from
    LOOP
      cur := NEW.to_parent_id;
      hops := 0;
      WHILE cur IS NOT NULL LOOP
        IF cur = NEW.territory_id THEN
          RAISE EXCEPTION 'territory hierarchy cycle: % cannot be a descendant of itself (on %)', NEW.territory_id, d
            USING ERRCODE = 'check_violation';
        END IF;
        hops := hops + 1;
        IF hops > 64 THEN
          RAISE EXCEPTION 'territory hierarchy deeper than 64 levels, or already cyclic (on %)', d
            USING ERRCODE = 'check_violation';
        END IF;
        cur := crm.territory_parent_of(cur, d);
      END LOOP;
    END LOOP;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER territory_move_validate
  BEFORE INSERT ON crm.territory_move
  FOR EACH ROW EXECUTE FUNCTION crm.territory_move_validate();

/**
 * A move is a record: never edited. DELETE stays possible for `executeTenantErasure`, which
 * removes a tenant's rows with plain statements (0059's reason, and 0062's for the proposal).
 */
CREATE OR REPLACE FUNCTION crm.territory_move_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'territory-move-immutable: a recorded move (%) is history; record another move to change the tree again', OLD.id
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER territory_move_immutable
  BEFORE UPDATE ON crm.territory_move
  FOR EACH ROW EXECUTE FUNCTION crm.territory_move_immutable();

/**
 * Keeps `crm.territory.parent_id` equal to today's parent, for one territory or for the tenant.
 *
 * The transaction-local `app.territory_parent_sync` marks the write as a projection rather than a
 * decision, so the direct-write guard and 0133's recorder let it through: the decision was the
 * move, and it is already a row.
 */
CREATE OR REPLACE FUNCTION crm.sync_territory_parents(p_territory_id uuid DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n integer;
BEGIN
  PERFORM set_config('app.territory_parent_sync', 'on', true);
  UPDATE crm.territory t
     SET parent_id = p.parent_id, updated_at = now()
    FROM crm.territory_parent_on(CURRENT_DATE) p
   WHERE p.territory_id = t.id
     AND (p_territory_id IS NULL OR t.id = p_territory_id)
     AND t.parent_id IS DISTINCT FROM p.parent_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('app.territory_parent_sync', '', true);
  RETURN n;
END
$$;

CREATE OR REPLACE FUNCTION crm.territory_move_project()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.effective_from <= CURRENT_DATE THEN
    PERFORM crm.sync_territory_parents(NEW.territory_id);
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER territory_move_project
  AFTER INSERT ON crm.territory_move
  FOR EACH ROW EXECUTE FUNCTION crm.territory_move_project();

-- ---------------------------------------------------------------------------
-- 5. Guards on the territory row itself.
-- ---------------------------------------------------------------------------
/**
 * 0010's cycle guard, now standing aside for the projection: the dated check on the move has
 * already answered for every day, and this walk reads other territories' `parent_id`, which a
 * future move may have left a day behind.
 */
CREATE OR REPLACE FUNCTION crm.territory_reject_cycle()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cursor_id uuid := NEW.parent_id;
  hops int := 0;
BEGIN
  IF current_setting('app.territory_parent_sync', true) = 'on' THEN
    RETURN NEW;
  END IF;
  WHILE cursor_id IS NOT NULL LOOP
    IF cursor_id = NEW.id THEN
      RAISE EXCEPTION 'territory hierarchy cycle: % cannot be a descendant of itself', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    hops := hops + 1;
    IF hops > 64 THEN
      RAISE EXCEPTION 'territory hierarchy deeper than 64 levels, or already cyclic'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT parent_id INTO cursor_id FROM crm.territory WHERE id = cursor_id;
  END LOOP;
  RETURN NEW;
END
$$;

/**
 * The direct-write rules for `crm.territory`.
 *
 *   * a territory that has moved has its parent written only by the projection;
 *   * nothing is created under a closed territory;
 *   * a closure is final, dated, and allowed only once the territory is empty from that day on.
 */
CREATE OR REPLACE FUNCTION crm.territory_shape_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_closed date;
  n_reps     integer;
  n_accounts integer;
  n_children integer;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.parent_id IS DISTINCT FROM OLD.parent_id
     AND current_setting('app.territory_parent_sync', true) IS DISTINCT FROM 'on'
     AND EXISTS (SELECT 1 FROM crm.territory_move m WHERE m.tenant_id = NEW.tenant_id AND m.territory_id = NEW.id) THEN
    RAISE EXCEPTION
      'territory-parent-moved: territory % has a recorded move history, so its parent changes only by recording a dated move',
      NEW.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.parent_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.parent_id IS DISTINCT FROM OLD.parent_id)
     AND current_setting('app.territory_parent_sync', true) IS DISTINCT FROM 'on' THEN
    SELECT closed_on INTO parent_closed FROM crm.territory WHERE tenant_id = NEW.tenant_id AND id = NEW.parent_id;
    IF parent_closed IS NOT NULL THEN
      RAISE EXCEPTION 'territory-closed: territory % was closed on % and nothing can be placed under it', NEW.parent_id, parent_closed
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.closed_on IS DISTINCT FROM OLD.closed_on THEN
    IF OLD.closed_on IS NOT NULL THEN
      RAISE EXCEPTION 'territory-closed: territory % was closed on %, and a closure is final', NEW.id, OLD.closed_on
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*) INTO n_reps FROM crm.territory_assignment ta
     WHERE ta.tenant_id = NEW.tenant_id AND ta.territory_id = NEW.id
       AND (ta.valid_to IS NULL OR ta.valid_to > NEW.closed_on);
    SELECT count(*) INTO n_accounts FROM crm.account_assignment aa
     WHERE aa.tenant_id = NEW.tenant_id AND aa.territory_id = NEW.id
       AND (aa.valid_to IS NULL OR aa.valid_to > NEW.closed_on);
    SELECT count(*) INTO n_children FROM (
      SELECT p.territory_id FROM crm.territory_parent_on(NEW.closed_on) p WHERE p.parent_id = NEW.id
      UNION
      SELECT m.territory_id FROM crm.territory_move m
       WHERE m.tenant_id = NEW.tenant_id AND m.to_parent_id = NEW.id AND m.effective_from >= NEW.closed_on
    ) c;
    IF n_reps + n_accounts + n_children > 0 THEN
      RAISE EXCEPTION
        'territory-close-occupied: territory % still has % rep or manager assignment(s), % account(s) and % child territory(ies) on or after %. Move them first.',
        NEW.id, n_reps, n_accounts, n_children, NEW.closed_on
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.status := 'inactive';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER territory_shape_guard
  BEFORE INSERT OR UPDATE ON crm.territory
  FOR EACH ROW EXECUTE FUNCTION crm.territory_shape_guard();

/**
 * Nothing is assigned to a closed territory on or after the day it closed.
 *
 * A row that ENDS before the closure is fine, which is what lets the closure itself end the
 * assignments it moves: it sets their `valid_to` to the closing date, and that update must not
 * be refused by the rule it is satisfying.
 */
CREATE OR REPLACE FUNCTION crm.assignment_territory_open()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  closed date;
BEGIN
  SELECT closed_on INTO closed FROM crm.territory WHERE tenant_id = NEW.tenant_id AND id = NEW.territory_id;
  IF closed IS NOT NULL AND (NEW.valid_to IS NULL OR NEW.valid_to > closed) THEN
    RAISE EXCEPTION 'territory-closed: territory % was closed on % and nothing can be assigned to it from that day', NEW.territory_id, closed
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER territory_assignment_territory_open
  BEFORE INSERT OR UPDATE ON crm.territory_assignment
  FOR EACH ROW EXECUTE FUNCTION crm.assignment_territory_open();
CREATE TRIGGER account_assignment_territory_open
  BEFORE INSERT OR UPDATE ON crm.account_assignment
  FOR EACH ROW EXECUTE FUNCTION crm.assignment_territory_open();

-- The move is the tenant's own structure, erased with it.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('territory_move', 'erase', NULL, NULL, NULL, NULL, 'crm:0131', now())
ON CONFLICT (table_name) DO NOTHING;
