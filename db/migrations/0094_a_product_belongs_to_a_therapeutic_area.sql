-- 0094_a_product_belongs_to_a_therapeutic_area.sql
--
-- The CRM's own therapeutic taxonomy: areas, the classes within them, and which ERP item belongs
-- to which class (docs/ADR-0004, "Therapeutic product taxonomy"; ERP_INTEGRATION_REPORT risk R5).
--
-- WHY THE CRM OWNS IT. R5: the ERP's `Item` has a free-text `category` and nothing a pharma
-- field force plans against — no therapeutic area, no class, no indication. A call plan
-- prescribes products by position (0015) and a visit details them (0012), and a manager asking
-- "how much of this cycle's detailing went to cardiology" had no column to group by. The ERP is
-- the system of record for the ITEM; the CRM is the system of engagement, and how products are
-- grouped for engagement is an engagement fact. So the taxonomy lives here, keyed on the ERP's
-- item id, and nothing is written back to the ERP.
--
-- ONE SIGNATURE, ATTRIBUTED — NOT FOUR EYES. The repo's rule for two people (0062) is a change
-- that is irreversible in effect while reversible on paper: arming an unattended write-off, or
-- moving money to another ledger account. Re-grouping a product moves no stock and no money and
-- is undone by grouping it back; what it changes is how a report is cut. So every write here is
-- under 0061's attribution (an author and a reason, logged in `crm.config_change`), and none is
-- in `crm.four_eyes_rule`. A deployment that wants four eyes on it adds a rule row.
--
-- NO DELETE. 0061 records INSERT and UPDATE and not DELETE, so a deletion here would be the one
-- change nobody signed. An area or class is retired with `active = false` and a product is
-- unclassified by setting `class_id` to NULL — both ordinary, attributed amendments.
--
-- NO FOREIGN KEY TO THE PRODUCT SNAPSHOT. `crm.product_snapshot` is a mirror the full sweep
-- deletes from when the ERP drops an item, and a classification must not block that sweep or be
-- cascaded away by it: the route checks the item is in the snapshot when it is classified, and a
-- report names a classified item the mirror no longer holds rather than dropping it.

CREATE TABLE crm.therapeutic_area (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  -- A short code a report and an export can carry (`CARDIO`, `ONC`), unique per tenant.
  code        text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
  -- Both languages the field app ships in, required: a rep reading Arabic must not meet an
  -- English area name in the middle of an Arabic screen, and a missing translation is refused
  -- here rather than discovered on a device.
  name_en     text NOT NULL CHECK (length(trim(name_en)) BETWEEN 1 AND 120),
  name_ar     text NOT NULL CHECK (length(trim(name_ar)) BETWEEN 1 AND 120),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT therapeutic_area_tenant_key UNIQUE (tenant_id, id),
  CONSTRAINT therapeutic_area_code_key UNIQUE (tenant_id, code),
  CONSTRAINT therapeutic_area_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.therapeutic_area');
SELECT crm.require_config_attribution('crm.therapeutic_area');

CREATE TABLE crm.therapeutic_class (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  area_id     uuid NOT NULL,
  -- Unique per tenant, not per area: a class code (`C10-STATIN`) names one class in a report
  -- whatever area it sits under, and moving a class between areas must not collide.
  code        text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
  name_en     text NOT NULL CHECK (length(trim(name_en)) BETWEEN 1 AND 120),
  name_ar     text NOT NULL CHECK (length(trim(name_ar)) BETWEEN 1 AND 120),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT therapeutic_class_tenant_key UNIQUE (tenant_id, id),
  CONSTRAINT therapeutic_class_code_key UNIQUE (tenant_id, code),
  -- Composite, like every reference inside `crm` since 0035. RESTRICT: an area is retired, not
  -- deleted, and a class is not part of one area in the way a call-plan line is part of a plan.
  CONSTRAINT therapeutic_class_area_id_fkey
    FOREIGN KEY (tenant_id, area_id) REFERENCES crm.therapeutic_area (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT therapeutic_class_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_therapeutic_class_area ON crm.therapeutic_class (tenant_id, area_id);

SELECT crm.apply_tenant_isolation('crm.therapeutic_class');
SELECT crm.require_config_attribution('crm.therapeutic_class');

-- ONE CLASS PER PRODUCT. A product with two areas (a combination product, a molecule licensed in
-- two indications) is real, and the honest answer for a report is still one row per product: a
-- second row would count its detailing twice in any area total. The class a company plans the
-- product under is the one that goes here.
CREATE TABLE crm.product_classification (
  tenant_id    uuid NOT NULL,
  erp_item_id  crm.erp_record_id NOT NULL,
  -- NULL is "unclassified on purpose": the row is the record that somebody removed it.
  class_id     uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, erp_item_id),
  CONSTRAINT product_classification_class_id_fkey
    FOREIGN KEY (tenant_id, class_id) REFERENCES crm.therapeutic_class (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT product_classification_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_product_classification_class ON crm.product_classification (tenant_id, class_id);

SELECT crm.apply_tenant_isolation('crm.product_classification');
SELECT crm.require_config_attribution('crm.product_classification');

-- A product may be filed only under a class that is in use, and a class only under an area that
-- is in use. Checked here and not only in the route, because the route is one writer and the
-- psql prompt is another. Retiring an area or class that still holds products is ALLOWED — the
-- products keep their history — and the admin screen lists them so they can be moved.
CREATE OR REPLACE FUNCTION crm.taxonomy_parent_active()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'therapeutic_class' THEN
    -- Asked only when the class is being FILED (created, moved, or brought back into use), so
    -- renaming a class under an area that was retired later is not refused for the area's sake.
    IF NEW.active AND (TG_OP = 'INSERT' OR NEW.area_id IS DISTINCT FROM OLD.area_id OR NOT OLD.active)
       AND NOT EXISTS (
      SELECT 1 FROM crm.therapeutic_area a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.area_id AND a.active
    ) THEN
      RAISE EXCEPTION 'taxonomy-area-retired: a class cannot be filed under a retired therapeutic area'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF TG_TABLE_NAME = 'product_classification' THEN
    IF NEW.class_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.class_id IS DISTINCT FROM OLD.class_id) AND NOT EXISTS (
      SELECT 1 FROM crm.therapeutic_class c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.class_id AND c.active
    ) THEN
      RAISE EXCEPTION 'taxonomy-class-retired: a product cannot be filed under a retired therapeutic class'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER therapeutic_class_parent_active
  BEFORE INSERT OR UPDATE ON crm.therapeutic_class
  FOR EACH ROW EXECUTE FUNCTION crm.taxonomy_parent_active();
CREATE TRIGGER product_classification_parent_active
  BEFORE INSERT OR UPDATE ON crm.product_classification
  FOR EACH ROW EXECUTE FUNCTION crm.taxonomy_parent_active();

COMMENT ON TABLE crm.therapeutic_area IS
  'The CRM''s therapeutic areas (0094, risk R5). Engagement taxonomy owned by the CRM; retired with active = false, never deleted; every write attributed (0061).';
COMMENT ON TABLE crm.therapeutic_class IS
  'Therapeutic classes within an area (0094). One area each; code unique per tenant.';
COMMENT ON TABLE crm.product_classification IS
  'Which class each ERP item is planned and reported under (0094). One class per product; class_id NULL is a deliberate unclassification.';

-- ERASE with the tenant, all three: tenant configuration, no personal data, nothing retained
-- against them — the reports they cut are recomputed from visits and plans, which carry their own
-- dispositions.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('therapeutic_area', 'erase', NULL, NULL, NULL, NULL, 'crm:0094', now()),
       ('therapeutic_class', 'erase', NULL, NULL, NULL, NULL, 'crm:0094', now()),
       ('product_classification', 'erase', NULL, NULL, NULL, NULL, 'crm:0094', now())
ON CONFLICT (table_name) DO NOTHING;

-- The classification names an ERP item, so it is a reference in 0066's register: an item the
-- ERP stops publishing leaves a classification behind, which the nightly orphan check reports
-- and `GET /v1/taxonomy/products` marks `inMirror: false`. The row is kept rather than deleted
-- on purpose — a historical detailing report still groups that item's calls by its area.
INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('product_classification', 'erp_item_id', 'reference', 'Item', 'product_snapshot', 'erp_item_id', NULL,
   'The ERP item a therapeutic class is assigned to (0094). An orphan is an item the ERP no longer publishes; its classification stays so history keeps its area.', 'crm:0094')
ON CONFLICT (source_table, source_column) DO NOTHING;
