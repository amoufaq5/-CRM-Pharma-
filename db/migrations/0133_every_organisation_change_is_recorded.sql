-- 0133_every_organisation_change_is_recorded.sql
--
-- Every change to the sales organisation names who made it and why, and the three that change
-- who answers to whom take two people (docs/ADR-0012).
--
-- RECORDED BY OBSERVATION, IN 0061's LOG. The organisation tables — the tree, its moves, the rep
-- and account assignments, the sales lines and their products — are written by the routes this
-- work adds, each inside `withAttribution`, and an AFTER trigger here writes one
-- `crm.config_change` row per changed row, with the author, the reason and both images. The same
-- log an administrator already reads at `GET /v1/admin/config-changes`, so "who moved the
-- Northern district" is answered where "who re-pointed the ledger account" is.
--
-- WHY NOT 0061's REFUSAL OUTRIGHT. 0061 refuses any write that does not name its author. These
-- tables are different from the ones it governs in one respect that decides it: they have been
-- written WITHOUT attribution for the whole life of the schema — by every contract suite's
-- fixtures (forty-odd files insert territories and assignments directly), by the live-ERP and
-- billing scripts, and by every operator who built a tenant's tree at a psql prompt because there
-- was no other way. Refusing those overnight would break every fixture and every existing
-- deployment's provisioning script in one migration, for tables nobody had a route to write.
--
-- So the refusal arrives with the first recorded change. A tenant whose organisation has never
-- been changed from the app is UNMANAGED, and an unattributed write there is the pre-app world
-- continuing as it was. Once one attributed change to its organisation is on record — the moment
-- somebody starts running the structure from the screen — the tenant is MANAGED, and from then
-- on the database refuses an unattributed write to any of these tables, exactly as 0061 does for
-- its own: `organisation-unattributed`. A latch rather than a setting, because a setting is a
-- switch somebody can turn off, and this is a fact about the tenant's history that the log
-- already holds. DELETE is not covered, for 0061's reason: `executeTenantErasure` removes a
-- tenant's rows with plain statements and nothing else deletes from these tables.
--
-- FOUR EYES, THROUGH 0062's MACHINERY UNCHANGED. Three acts change a reporting line, and a
-- reporting line decides who approves whose call plan, expense claim and sample discrepancy
-- (0016, 0044, 0084):
--
--   * granting a MANAGER assignment;
--   * MOVING a territory that has a rep or a manager anywhere in it (its subtree, on the day);
--   * CLOSING a territory that has one, which can only be done by moving them somewhere else.
--
-- Each is a proposal in `crm.config_proposal` under a rule in `crm.four_eyes_rule`, approved by a
-- second holder of `sales_operations` through the existing approval route, which performs the
-- change in the same transaction. The rule rows name pseudo-tables (`organisation_move`,
-- `organisation_closure`, `organisation_manager`, `organisation_import`) because the
-- four-eyed fact is a DECISION about the tree rather than one column of one row: a closure moves
-- reps, accounts and child territories in one act, and the proposal pins the act (the date and
-- the destination), not each of the rows it will write. `crm.require_four_eyes` is called once
-- per act, and the act's own writes are then authorised by that spent proposal
-- (`crm.organisation_authorised()` checks it was applied in THIS transaction, so a remembered id
-- authorises nothing tomorrow).
--
-- Moving or closing an EMPTY territory, and every other change — creating, renaming, assigning
-- or ending a rep, assigning accounts — takes one signature. 0059's argument is the reason: a
-- tenant with one sales-operations analyst must be able to run its territories, and only the acts
-- that move people's reporting lines are dangerous enough to wait for a colleague.
--
-- THE FIRST STRUCTURE IS NOT A CHANGE. A tenant with no rep assigned to anything before the
-- current transaction began has no reporting line to move, so building it — the initial import,
-- or the first managers granted by hand — takes one signature. 0062 drew the same line for an
-- expense category's first mapping ("a creation changes nothing"), and it is checked by the
-- database, from `created_at`, not claimed by the caller.

-- ---------------------------------------------------------------------------
-- 1. The rules.
-- ---------------------------------------------------------------------------
INSERT INTO crm.four_eyes_rule (table_name, column_name, direction, role, note) VALUES
  ('organisation_manager', 'valid_from', 'any_change', 'sales_operations',
   'Granting a manager assignment (or widening one). A manager approves their territories'' call plans, expenses and sample disputes, so appointing one changes who answers to whom. Not required while the tenant has no rep assigned to anything yet.'),
  ('organisation_manager', 'valid_to', 'any_change', 'sales_operations',
   'The end of the manager assignment being granted, pinned with its start so an approval for a three-month cover cannot be spent on an open-ended appointment.'),
  ('organisation_move', 'to_parent_id', 'any_change', 'sales_operations',
   'Moving a territory that has a rep or manager anywhere beneath it on the day. Every rep in it gets a different line of supervision from that date. Moving an empty territory takes one signature.'),
  ('organisation_move', 'effective_from', 'any_change', 'sales_operations',
   'The date a staffed territory moves, pinned with the destination so an approval for next quarter cannot be spent backdating the move into this one.'),
  ('organisation_closure', 'closed_on', 'any_change', 'sales_operations',
   'Closing a territory that has a rep or manager in it, which moves them, its accounts and its child territories to another territory on that date. Closing an empty territory takes one signature.'),
  ('organisation_closure', 'move_to', 'any_change', 'sales_operations',
   'Where a closing territory''s reps, accounts and children go, pinned with the date.'),
  ('organisation_import', 'sha256', 'any_change', 'sales_operations',
   'An organisation import that grants a manager. The second person approves the FILE, by its digest, and the approval re-runs exactly that file. An import into a tenant with no assignments yet, or one granting no manager, takes one signature.');

-- ---------------------------------------------------------------------------
-- 2. The questions the guard asks.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.organisation_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['territory', 'territory_move', 'territory_assignment', 'account_assignment',
               'sales_line', 'sales_line_product'];
$$;

/** Has this tenant's organisation ever been changed from the app (any attributed change on record)? */
CREATE OR REPLACE FUNCTION crm.organisation_managed(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM crm.config_change c
     WHERE c.tenant_id = p_tenant_id AND c.table_name = ANY (crm.organisation_tables())
  );
$$;

/**
 * Is the tenant still building its first structure?
 *
 * True when no rep assignment existed before this transaction began: `created_at` defaults to
 * `now()`, the transaction clock, so rows written earlier in the same transaction (an import
 * building the whole tree) do not end the bootstrap halfway through it.
 */
CREATE OR REPLACE FUNCTION crm.organisation_bootstrapping(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM crm.territory_assignment ta
     WHERE ta.tenant_id = p_tenant_id AND ta.created_at < now()
  );
$$;

/** Does a territory, or anything beneath it on the day, have a rep or manager from that day on? */
CREATE OR REPLACE FUNCTION crm.organisation_node_staffed(p_territory_id uuid, p_from date)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1
      FROM crm.territory_assignment ta
      JOIN crm.territory_subtree_ids(p_territory_id, p_from) s ON s.territory_id = ta.territory_id
     WHERE ta.valid_to IS NULL OR ta.valid_to > p_from
  );
$$;

/**
 * The approved proposal this transaction is acting under, if one was spent IN this transaction.
 *
 * `app.organisation_authorised` is set by the function that called `crm.require_four_eyes` for an
 * act; the act's own writes then pass. Checked against the proposal row rather than trusted: it
 * must be approved and applied at or after this transaction's start, so an id copied from
 * yesterday's approval authorises nothing.
 */
CREATE OR REPLACE FUNCTION crm.organisation_authorised()
RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
DECLARE
  named text := NULLIF(current_setting('app.organisation_authorised', true), '');
  found uuid;
BEGIN
  IF named IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT p.id INTO found FROM crm.config_proposal p
   WHERE p.id = named::uuid AND p.decision = 'approved' AND p.applied_at >= now()
     AND p.table_name LIKE 'organisation\_%';
  RETURN found;
END
$$;

-- ---------------------------------------------------------------------------
-- 3. The guard and the recorder.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.organisation_write_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor text := NULLIF(current_setting('app.change_actor', true), '');
BEGIN
  -- Projections, not decisions: the move or the line already recorded the decision.
  IF current_setting('app.territory_parent_sync', true) = 'on'
     OR current_setting('app.sales_line_restamp', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF actor IS NULL THEN
    IF crm.organisation_managed(NEW.tenant_id) THEN
      RAISE EXCEPTION
        'organisation-unattributed: this tenant''s sales organisation is managed from the app, so a change to crm.% must name who is making it and why — open an attribution block (withAttribution)',
        TG_TABLE_NAME
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF crm.organisation_authorised() IS NOT NULL OR crm.organisation_bootstrapping(NEW.tenant_id) THEN
    RETURN NEW;
  END IF;

  -- Nested rather than one condition with AND: plpgsql resolves NEW.role on every table the
  -- trigger fires on, and only one of them has the column.
  IF TG_TABLE_NAME = 'territory_assignment' THEN
    IF NEW.role = 'manager'
       AND (TG_OP = 'INSERT'
            OR OLD.role <> 'manager'
            OR NEW.territory_id <> OLD.territory_id
            OR NEW.rep_profile_id <> OLD.rep_profile_id
            OR NEW.valid_from < OLD.valid_from
            OR (OLD.valid_to IS NOT NULL AND (NEW.valid_to IS NULL OR NEW.valid_to > OLD.valid_to))) THEN
      PERFORM crm.require_four_eyes(
        'organisation_manager',
        jsonb_build_object('territory_id', NEW.territory_id, 'rep_profile_id', NEW.rep_profile_id),
        jsonb_build_object('valid_from', NEW.valid_from, 'valid_to', NEW.valid_to));
    END IF;
  ELSIF TG_TABLE_NAME = 'territory_move' THEN
    IF crm.organisation_node_staffed(NEW.territory_id, NEW.effective_from) THEN
      PERFORM crm.require_four_eyes(
        'organisation_move',
        jsonb_build_object('territory_id', NEW.territory_id),
        jsonb_build_object('to_parent_id', NEW.to_parent_id, 'effective_from', NEW.effective_from));
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION crm.record_organisation_change()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor_text  text := NULLIF(current_setting('app.change_actor', true), '');
  reason_text text := NULLIF(current_setting('app.change_reason', true), '');
  after_row   jsonb := to_jsonb(NEW);
  prior_row   jsonb;
  moved       text[];
BEGIN
  IF current_setting('app.territory_parent_sync', true) = 'on'
     OR current_setting('app.sales_line_restamp', true) = 'on'
     OR actor_text IS NULL OR reason_text IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(k ORDER BY k) INTO moved
      FROM jsonb_object_keys(after_row) AS k
     WHERE k NOT IN ('id', 'tenant_id') AND k <> ALL (crm.config_change_ignored_columns())
       AND after_row -> k <> 'null'::jsonb;
  ELSE
    prior_row := to_jsonb(OLD);
    SELECT array_agg(k ORDER BY k) INTO moved
      FROM jsonb_object_keys(after_row) AS k
     WHERE (after_row -> k) IS DISTINCT FROM (prior_row -> k)
       AND k NOT IN ('id', 'tenant_id') AND k <> ALL (crm.config_change_ignored_columns());
  END IF;
  IF moved IS NULL OR cardinality(moved) = 0 THEN
    RETURN NULL;
  END IF;
  INSERT INTO crm.config_change
    (tenant_id, table_name, row_key, action, changed_by, reason, changed_columns, before, after, proposal_id)
  VALUES
    (NEW.tenant_id, TG_TABLE_NAME, jsonb_build_object('id', NEW.id),
     CASE TG_OP WHEN 'INSERT' THEN 'created' ELSE 'amended' END,
     actor_text::uuid, reason_text, moved, prior_row, after_row,
     NULLIF(current_setting('app.change_proposal', true), '')::uuid);
  RETURN NULL;
END
$$;

DO $$
DECLARE
  tbl text;
BEGIN
  -- The guard is named `zz_` so it fires LAST among each table's BEFORE triggers (Postgres fires
  -- them in name order): a move that would make a cycle, or a write to a closed territory, is
  -- refused on its merits before anybody is asked for a second signature it could never use.
  FOREACH tbl IN ARRAY crm.organisation_tables() LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON crm.%I FOR EACH ROW EXECUTE FUNCTION crm.organisation_write_guard()',
      tbl || '_zz_organisation_guard', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE ON crm.%I FOR EACH ROW EXECUTE FUNCTION crm.record_organisation_change()',
      tbl || '_organisation_record', tbl);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- 4. Closing a territory, moving what is in it.
-- ---------------------------------------------------------------------------
/**
 * Closes a territory on a date, first moving its reps, managers, accounts and child territories
 * to `p_move_to` when one is given.
 *
 * One act, so one proposal when it is four-eyed (the territory or anything beneath it is staffed):
 * the proposal pins the date and the destination, and every write below runs under it. Without a
 * destination a territory that still holds anything is refused by name — 0131's own guard on the
 * row would refuse it too, and this says the same with the remedy.
 *
 * An assignment running across the closing date is ENDED on it and a copy opened at the
 * destination from it, so the history keeps both halves; one starting on or after the date never
 * belonged to the closing territory in practice and is simply re-pointed.
 */
CREATE OR REPLACE FUNCTION crm.organisation_close_node(
  p_territory_id uuid,
  p_closed_on    date,
  p_move_to      uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  node       record;
  dest       record;
  a          record;
  child      uuid;
  prop       uuid;
  n_reps     integer := 0;
  n_accounts integer := 0;
  n_children integer := 0;
  occupied   boolean;
BEGIN
  SELECT id, tenant_id, closed_on, sales_line_id INTO node FROM crm.territory WHERE id = p_territory_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'territory-unknown: no territory % in this tenant', p_territory_id USING ERRCODE = 'check_violation';
  END IF;
  IF node.closed_on IS NOT NULL THEN
    RAISE EXCEPTION 'territory-closed: territory % was closed on %, and a closure is final', p_territory_id, node.closed_on
      USING ERRCODE = 'check_violation';
  END IF;

  occupied := EXISTS (SELECT 1 FROM crm.territory_assignment ta WHERE ta.territory_id = p_territory_id
                       AND (ta.valid_to IS NULL OR ta.valid_to > p_closed_on))
           OR EXISTS (SELECT 1 FROM crm.account_assignment aa WHERE aa.territory_id = p_territory_id
                       AND (aa.valid_to IS NULL OR aa.valid_to > p_closed_on))
           OR EXISTS (SELECT 1 FROM crm.territory_parent_on(p_closed_on) p WHERE p.parent_id = p_territory_id)
           OR EXISTS (SELECT 1 FROM crm.territory_move m WHERE m.to_parent_id = p_territory_id AND m.effective_from >= p_closed_on);

  IF occupied AND p_move_to IS NULL THEN
    RAISE EXCEPTION
      'territory-close-occupied: territory % still has reps, accounts or child territories on or after %. Name a territory to move them to, or move them first.',
      p_territory_id, p_closed_on
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_move_to IS NOT NULL THEN
    SELECT id, closed_on, sales_line_id INTO dest FROM crm.territory WHERE id = p_move_to;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'territory-unknown: no territory % in this tenant', p_move_to USING ERRCODE = 'check_violation';
    END IF;
    IF dest.closed_on IS NOT NULL THEN
      RAISE EXCEPTION 'territory-closed: territory % was closed on % and nothing can be moved to it', p_move_to, dest.closed_on
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM crm.territory_subtree_ids(p_territory_id, p_closed_on) s WHERE s.territory_id = p_move_to) THEN
      RAISE EXCEPTION 'territory-close-into-itself: % is % or beneath it, so it closes with it', p_move_to, p_territory_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF dest.sales_line_id IS DISTINCT FROM node.sales_line_id THEN
      RAISE EXCEPTION 'territory-move-across-lines: % is in a different sales line from %', p_move_to, p_territory_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF crm.organisation_node_staffed(p_territory_id, p_closed_on)
     AND NULLIF(current_setting('app.change_actor', true), '') IS NOT NULL
     AND crm.organisation_authorised() IS NULL
     AND NOT crm.organisation_bootstrapping(node.tenant_id) THEN
    prop := crm.require_four_eyes(
      'organisation_closure',
      jsonb_build_object('territory_id', p_territory_id),
      jsonb_build_object('closed_on', p_closed_on, 'move_to', p_move_to));
    PERFORM set_config('app.organisation_authorised', prop::text, true);
  END IF;

  IF p_move_to IS NOT NULL THEN
    FOR a IN SELECT * FROM crm.territory_assignment ta
              WHERE ta.territory_id = p_territory_id AND (ta.valid_to IS NULL OR ta.valid_to > p_closed_on)
              ORDER BY ta.valid_from, ta.id LOOP
      IF a.valid_from >= p_closed_on THEN
        UPDATE crm.territory_assignment SET territory_id = p_move_to WHERE id = a.id;
      ELSE
        UPDATE crm.territory_assignment SET valid_to = p_closed_on WHERE id = a.id;
        INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from, valid_to)
        VALUES (a.tenant_id, p_move_to, a.rep_profile_id, a.role, p_closed_on, a.valid_to);
      END IF;
      n_reps := n_reps + 1;
    END LOOP;

    FOR a IN SELECT * FROM crm.account_assignment aa
              WHERE aa.territory_id = p_territory_id AND (aa.valid_to IS NULL OR aa.valid_to > p_closed_on)
              ORDER BY aa.valid_from, aa.id LOOP
      IF a.valid_from >= p_closed_on THEN
        UPDATE crm.account_assignment SET territory_id = p_move_to WHERE id = a.id;
      ELSE
        UPDATE crm.account_assignment SET valid_to = p_closed_on WHERE id = a.id;
        INSERT INTO crm.account_assignment (tenant_id, territory_id, erp_account_id, valid_from, valid_to)
        VALUES (a.tenant_id, p_move_to, a.erp_account_id, p_closed_on, a.valid_to);
      END IF;
      n_accounts := n_accounts + 1;
    END LOOP;

    FOR child IN SELECT p.territory_id FROM crm.territory_parent_on(p_closed_on) p
                  WHERE p.parent_id = p_territory_id ORDER BY p.territory_id LOOP
      INSERT INTO crm.territory_move (tenant_id, territory_id, to_parent_id, effective_from)
      VALUES (node.tenant_id, child, p_move_to, p_closed_on);
      n_children := n_children + 1;
    END LOOP;
  END IF;

  UPDATE crm.territory SET closed_on = p_closed_on, updated_at = now() WHERE id = p_territory_id;
  PERFORM set_config('app.organisation_authorised', '', true);

  RETURN jsonb_build_object(
    'territoryId', p_territory_id, 'closedOn', p_closed_on, 'movedTo', p_move_to,
    'assignmentsMoved', n_reps, 'accountsMoved', n_accounts, 'childrenMoved', n_children,
    'proposalId', prop);
END
$$;

COMMENT ON FUNCTION crm.organisation_close_node(uuid, date, uuid) IS
  'Closes a territory on a date, moving its assignments, accounts and children to another territory first; four-eyed when it is staffed (0133, docs/ADR-0012).';
