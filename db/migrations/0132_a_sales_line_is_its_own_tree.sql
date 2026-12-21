-- 0132_a_sales_line_is_its_own_tree.sql
--
-- Several sales forces over the same geography, one per product line (docs/ADR-0012).
--
-- WHAT A PHARMA COMPANY ACTUALLY RUNS. A cardiovascular line and a diabetes line call on the
-- same cardiologists in the same cities, each with its own reps, its own district managers and
-- its own products. Two things in the existing model make that inexpressible:
--
--   * 0010's load-bearing constraint, `account_assignment_no_overlap`: "an account belongs to
--     exactly ONE territory on any given day". True of one sales force, and exactly wrong of two:
--     Dr Haddad belongs to the cardio line's Abu Dhabi territory AND to the diabetes line's.
--   * Nothing says which products a rep details, so every rep's catalogue is every product.
--
-- A LINE IS A TREE, not a label on a territory. `crm.sales_line` names the force; a ROOT territory
-- carries the line, and everything beneath it inherits it — so the cardio line is the subtree
-- under its root, with its own regions, districts and territories. A territory's line is
-- therefore stamped on the row (`crm.territory.sales_line_id`) from its parent when it is
-- created, refused if it disagrees, and a move across lines is refused: moving a district from
-- the cardio tree into the diabetes tree would silently change which products every rep in it
-- may detail and which line every account in it is credited to. The way to do that is to build
-- the district in the other tree and move the assignments, which is what the screen offers.
--
-- THE EXCLUSION BECOMES PER LINE, which is the whole of the change to 0010's rule: an account
-- belongs to exactly one territory PER LINE on any day. A tenant with no lines is untouched —
-- every assignment's line is NULL and the constraint compares NULL as one value — so the
-- commission argument 0010 made still holds within each line, which is where commission is paid.
-- The line is copied onto `crm.account_assignment` because an EXCLUDE constraint can only
-- compare columns of its own row; the copy is maintained by trigger from the territory and
-- refused if it is written otherwise.
--
-- PRODUCTS PER LINE are dated like everything else (a product moves to another line at launch),
-- and a rep's visible catalogue follows the lines of the territories they cover on the day. Two
-- deliberate defaults, both recorded in the ADR:
--   * a rep with no territory, or covering a territory in no line, sees every product — an
--     office user and a tenant that has not drawn lines lose nothing;
--   * a line restricts only once it lists at least one product, so creating a line and building
--     its tree does not blank every rep's catalogue before anybody has filled it in.

CREATE TABLE crm.sales_line (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  code        text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
  name_en     text NOT NULL CHECK (length(btrim(name_en)) BETWEEN 1 AND 120),
  name_ar     text NOT NULL CHECK (length(btrim(name_ar)) BETWEEN 1 AND 120),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_line_code_key UNIQUE (tenant_id, code),
  CONSTRAINT sales_line_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT sales_line_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.sales_line');

CREATE TABLE crm.sales_line_product (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  sales_line_id  uuid NOT NULL,
  erp_item_id    crm.erp_record_id NOT NULL,
  valid_from     date NOT NULL,
  valid_to       date,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_line_product_dates CHECK (valid_to IS NULL OR valid_to > valid_from),
  -- One listing of a product in a line on any day. A product MAY be in two lines at once — a
  -- statin detailed by both the cardio and the metabolic force is ordinary.
  CONSTRAINT sales_line_product_no_overlap EXCLUDE USING gist (
    tenant_id WITH =,
    sales_line_id WITH =,
    erp_item_id WITH =,
    daterange(valid_from, valid_to, '[)') WITH &&
  ),
  CONSTRAINT sales_line_product_line_fkey
    FOREIGN KEY (tenant_id, sales_line_id) REFERENCES crm.sales_line (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sales_line_product_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_sales_line_product_item ON crm.sales_line_product (tenant_id, erp_item_id);

SELECT crm.apply_tenant_isolation('crm.sales_line_product');

-- ---------------------------------------------------------------------------
-- The line on the tree.
-- ---------------------------------------------------------------------------
ALTER TABLE crm.territory ADD COLUMN sales_line_id uuid;
ALTER TABLE crm.territory ADD CONSTRAINT territory_sales_line_fkey
  FOREIGN KEY (tenant_id, sales_line_id) REFERENCES crm.sales_line (tenant_id, id) ON DELETE RESTRICT;
CREATE INDEX idx_territory_sales_line ON crm.territory (tenant_id, sales_line_id);

COMMENT ON COLUMN crm.territory.sales_line_id IS
  'The sales line this territory belongs to (0132): chosen on a root, inherited from the parent everywhere else, and the same for a whole tree. NULL for a tenant that draws no lines.';

/**
 * A territory's line is its parent's.
 *
 * On INSERT a child takes its parent's line when none is given, and is refused one that
 * differs. On UPDATE the line moves only through `crm.set_tree_sales_line`, which restamps a
 * whole tree at once (the transaction-local `app.sales_line_restamp` says so); a single row
 * changing line would leave its subtree disagreeing with it.
 */
CREATE OR REPLACE FUNCTION crm.territory_line_inherited()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_line uuid;
BEGIN
  IF current_setting('app.sales_line_restamp', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.sales_line_id IS DISTINCT FROM OLD.sales_line_id THEN
    RAISE EXCEPTION
      'sales-line-per-tree: territory %''s line changes only with its whole tree (crm.set_tree_sales_line on the root)', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.parent_id IS NOT NULL THEN
    SELECT sales_line_id INTO parent_line FROM crm.territory WHERE tenant_id = NEW.tenant_id AND id = NEW.parent_id;
    IF NEW.sales_line_id IS NULL THEN
      NEW.sales_line_id := parent_line;
    ELSIF NEW.sales_line_id IS DISTINCT FROM parent_line THEN
      RAISE EXCEPTION
        'sales-line-per-tree: a territory belongs to its parent''s sales line; build it under a root of the line you want'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER territory_line_inherited
  BEFORE INSERT OR UPDATE OF sales_line_id ON crm.territory
  FOR EACH ROW EXECUTE FUNCTION crm.territory_line_inherited();

/** A move stays inside its line. */
CREATE OR REPLACE FUNCTION crm.territory_move_same_line()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  own_line  uuid;
  dest_line uuid;
BEGIN
  IF NEW.to_parent_id IS NULL THEN
    RETURN NEW;  -- becoming a root keeps the line it has
  END IF;
  SELECT sales_line_id INTO own_line FROM crm.territory WHERE tenant_id = NEW.tenant_id AND id = NEW.territory_id;
  SELECT sales_line_id INTO dest_line FROM crm.territory WHERE tenant_id = NEW.tenant_id AND id = NEW.to_parent_id;
  IF own_line IS DISTINCT FROM dest_line THEN
    RAISE EXCEPTION
      'territory-move-across-lines: territory % is in a different sales line from %; build the territory in that line''s tree and move its assignments',
      NEW.territory_id, NEW.to_parent_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER territory_move_same_line
  BEFORE INSERT ON crm.territory_move
  FOR EACH ROW EXECUTE FUNCTION crm.territory_move_same_line();

/**
 * Puts a whole tree into a line (or out of every line), from its root.
 *
 * Restamps the territories and every account assignment on them in one statement each, so the
 * per-line exclusion below decides whether the result is coherent: an account already covered
 * in the target line by another territory over the same days is refused as an overlap, which is
 * the truth — the two trees would both claim it.
 */
CREATE OR REPLACE FUNCTION crm.set_tree_sales_line(p_root_id uuid, p_sales_line_id uuid)
RETURNS integer
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n integer;
BEGIN
  IF crm.territory_parent_of(p_root_id, CURRENT_DATE) IS NOT NULL
     OR EXISTS (SELECT 1 FROM crm.territory_move m WHERE m.territory_id = p_root_id AND m.to_parent_id IS NOT NULL) THEN
    RAISE EXCEPTION 'sales-line-root-only: a sales line is set on a root territory, and % has been under a parent', p_root_id
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('app.sales_line_restamp', 'on', true);
  UPDATE crm.territory t SET sales_line_id = p_sales_line_id, updated_at = now()
    FROM crm.territory_subtree_ids(p_root_id, CURRENT_DATE) s
   WHERE s.territory_id = t.id AND t.sales_line_id IS DISTINCT FROM p_sales_line_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE crm.account_assignment aa SET sales_line_id = p_sales_line_id
    FROM crm.territory_subtree_ids(p_root_id, CURRENT_DATE) s
   WHERE s.territory_id = aa.territory_id AND aa.sales_line_id IS DISTINCT FROM p_sales_line_id;
  PERFORM set_config('app.sales_line_restamp', '', true);
  RETURN n;
END
$$;

-- ---------------------------------------------------------------------------
-- An account belongs to one territory per line per day.
-- ---------------------------------------------------------------------------
ALTER TABLE crm.account_assignment ADD COLUMN sales_line_id uuid;

UPDATE crm.account_assignment aa
   SET sales_line_id = t.sales_line_id
  FROM crm.territory t
 WHERE t.id = aa.territory_id AND aa.sales_line_id IS DISTINCT FROM t.sales_line_id;

/** The copy is the territory's line, always: stamped on write, refused if written otherwise. */
CREATE OR REPLACE FUNCTION crm.account_assignment_line_stamp()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line uuid;
BEGIN
  SELECT sales_line_id INTO line FROM crm.territory WHERE tenant_id = NEW.tenant_id AND id = NEW.territory_id;
  IF current_setting('app.sales_line_restamp', true) = 'on' THEN
    RETURN NEW;
  END IF;
  NEW.sales_line_id := line;
  RETURN NEW;
END
$$;

CREATE TRIGGER account_assignment_line_stamp
  BEFORE INSERT OR UPDATE ON crm.account_assignment
  FOR EACH ROW EXECUTE FUNCTION crm.account_assignment_line_stamp();

ALTER TABLE crm.account_assignment DROP CONSTRAINT account_assignment_no_overlap;
ALTER TABLE crm.account_assignment ADD CONSTRAINT account_assignment_no_overlap
  EXCLUDE USING gist (
    tenant_id WITH =,
    erp_account_id WITH =,
    (COALESCE(sales_line_id, '00000000-0000-0000-0000-000000000000'::uuid)) WITH =,
    daterange(valid_from, valid_to, '[)') WITH &&
  );

COMMENT ON COLUMN crm.account_assignment.sales_line_id IS
  'A copy of the territory''s sales line (0132), kept so the exclusion can say "one territory per line per day". Maintained by trigger.';

-- ---------------------------------------------------------------------------
-- What a rep may detail.
-- ---------------------------------------------------------------------------
/**
 * Whether a rep's catalogue is restricted on a date, and to which items.
 *
 * Restricted when every territory the rep covers is in a line, and at least one of those lines
 * lists a product on the date. The two halves are separate functions so the catalogue query can
 * evaluate each once rather than per product.
 */
CREATE OR REPLACE FUNCTION crm.rep_catalogue_restricted(p_rep_profile_id uuid, p_on_date date DEFAULT CURRENT_DATE)
RETURNS boolean
LANGUAGE sql STABLE AS $$
  WITH lines AS (
    SELECT DISTINCT t.sales_line_id
      FROM crm.visible_territory_ids(p_rep_profile_id, p_on_date) v
      JOIN crm.territory t ON t.id = v.territory_id
  )
  SELECT EXISTS (SELECT 1 FROM lines)
     AND NOT EXISTS (SELECT 1 FROM lines WHERE sales_line_id IS NULL)
     AND EXISTS (
       SELECT 1 FROM crm.sales_line_product p JOIN lines l ON l.sales_line_id = p.sales_line_id
        WHERE p.valid_from <= p_on_date AND (p.valid_to IS NULL OR p.valid_to > p_on_date)
     );
$$;

CREATE OR REPLACE FUNCTION crm.rep_line_item_ids(p_rep_profile_id uuid, p_on_date date DEFAULT CURRENT_DATE)
RETURNS TABLE (erp_item_id text)
LANGUAGE sql STABLE AS $$
  SELECT DISTINCT p.erp_item_id::text
    FROM crm.visible_territory_ids(p_rep_profile_id, p_on_date) v
    JOIN crm.territory t ON t.id = v.territory_id
    JOIN crm.sales_line_product p ON p.sales_line_id = t.sales_line_id
   WHERE p.valid_from <= p_on_date AND (p.valid_to IS NULL OR p.valid_to > p_on_date);
$$;

COMMENT ON TABLE crm.sales_line IS
  'A sales force by product line (0132, docs/ADR-0012). Set on a root territory and inherited by its tree.';
COMMENT ON TABLE crm.sales_line_product IS
  'Which ERP items a sales line details, dated (0132). A rep''s catalogue follows the lines they cover.';

INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('sales_line', 'erase', NULL, NULL, NULL, NULL, 'crm:0132', now()),
       ('sales_line_product', 'erase', NULL, NULL, NULL, NULL, 'crm:0132', now())
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('sales_line_product', 'erp_item_id', 'reference', 'Item', 'product_snapshot', 'erp_item_id', NULL,
   'An ERP item a sales line details (0132). An orphan is an item the ERP no longer publishes; the listing stays so a past cycle''s catalogue can still be explained.', 'crm:0132')
ON CONFLICT (source_table, source_column) DO NOTHING;
