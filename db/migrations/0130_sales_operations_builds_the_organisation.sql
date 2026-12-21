-- 0130_sales_operations_builds_the_organisation.sql
--
-- The sales organisation can be built and changed from the app (docs/ADR-0012). This file adds
-- WHO may do it and what the tenant calls the levels of its tree; 0131 makes the tree remember
-- its own shape over time, 0132 adds sales lines, and 0133 records and four-eyes every change.
--
-- WHAT WAS MISSING. 0010 modelled the hierarchy (`crm.territory`, region -> district ->
-- territory, a cycle guard), 0011 and 0019 built every scoping and supervision answer on it, and
-- nothing could create or change any of it except SQL in a test script. Every tenant's structure
-- was whatever an operator typed at a psql prompt — with no record of who, and with a reporting
-- line (a manager assignment) granted by one keystroke.
--
-- A THIRD ROLE, `sales_operations`, rather than reusing `administrator`. 0023's argument for
-- roles applies directly: supervision is the wrong gate for configuring a tenant, and the person
-- who redraws territories every cycle is not the person who configures notification endpoints or
-- re-points ledger accounts. A sales-operations analyst needs to move a district without being
-- able to read every rep's sign-in activity; an administrator needs to appoint the analyst
-- without being one. So the administrator APPOINTS (the existing grant route, with its four eyes
-- and no-self-grant rules untouched) and sales operations BUILDS. An administrator can READ the
-- organisation screens, because appointing somebody to look after a thing you cannot see is not
-- an appointment.
--
-- The vocabulary is a CHECK on three tables, each widened here: the grant itself (0023), the
-- four-eyes rule register (0062) and the proposal (0062). Widened in place rather than replaced
-- by a lookup table, for 0023's own reason — "a role nothing checks is worse than no role at
-- all"; adding one means adding the routes that honour it, which means a migration either way.

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['rep_role', 'four_eyes_rule', 'config_proposal'] LOOP
    EXECUTE format('ALTER TABLE crm.%I DROP CONSTRAINT %I', tbl, tbl || '_role_check');
    EXECUTE format(
      'ALTER TABLE crm.%I ADD CONSTRAINT %I CHECK (role IN (''administrator'', ''compliance'', ''sales_operations''))',
      tbl, tbl || '_role_check');
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- What the tenant calls the levels of its tree.
-- ---------------------------------------------------------------------------
-- One row per tenant, two parallel arrays: the name of depth 1, depth 2, and so on, in English
-- and Arabic. "Business unit / Line / Region / Territory" is four levels; the default — no row
-- at all — is the three 0010's comment names (Region / District / Territory), served by the API
-- rather than written here, so a tenant that never opens the screen carries no configuration it
-- did not choose.
--
-- NAMES, NOT RULES. The tree does not require a node at depth 3 to be a "Territory" or a rep to
-- be assigned only at the deepest level: a company with a key-account manager at district level
-- is a company, not a data error, and 0011's visibility rules already answer correctly for any
-- depth. The labels are what the screen calls a node by its depth on the day it is shown.
--
-- A projection-free table under 0061's attribution, because it is exactly what 0061 is for: a
-- tenant-wide setting a screen changes and an auditor asks about.
CREATE TABLE crm.organisation_settings (
  tenant_id        uuid PRIMARY KEY,
  level_names_en   text[] NOT NULL,
  level_names_ar   text[] NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT organisation_settings_levels_paired CHECK (
    cardinality(level_names_en) = cardinality(level_names_ar)
  ),
  -- Eight is deeper than any field force this was drawn for and far shallower than 0010's
  -- 64-hop cycle bound. A deeper tree still works; its extra levels are simply named by number.
  CONSTRAINT organisation_settings_levels_count CHECK (
    cardinality(level_names_en) BETWEEN 1 AND 8
  ),
  CONSTRAINT organisation_settings_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

/**
 * Every level name is a real name: not blank, not a paragraph.
 *
 * A trigger rather than a CHECK because a CHECK cannot iterate an array without a subquery, and
 * a subquery in a CHECK is not allowed.
 */
CREATE OR REPLACE FUNCTION crm.organisation_settings_names_valid()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  n text;
BEGIN
  FOREACH n IN ARRAY NEW.level_names_en || NEW.level_names_ar LOOP
    IF n IS NULL OR length(btrim(n)) = 0 OR length(n) > 60 THEN
      RAISE EXCEPTION 'organisation-level-name: a level name must be 1 to 60 characters, got %', quote_nullable(n)
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER organisation_settings_names_valid
  BEFORE INSERT OR UPDATE ON crm.organisation_settings
  FOR EACH ROW EXECUTE FUNCTION crm.organisation_settings_names_valid();

SELECT crm.apply_tenant_isolation('crm.organisation_settings');
SELECT crm.require_config_attribution('crm.organisation_settings');

COMMENT ON TABLE crm.organisation_settings IS
  'What a tenant calls the levels of its sales organisation, by depth, in English and Arabic (0130, docs/ADR-0012). No row means the default Region / District / Territory. Every write attributed (0061).';

INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('organisation_settings', 'erase', NULL, NULL, NULL, NULL, 'crm:0130', now())
ON CONFLICT (table_name) DO NOTHING;
