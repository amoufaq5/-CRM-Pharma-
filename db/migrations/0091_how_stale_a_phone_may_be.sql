-- How stale a phone's reference data may be before the app warns, and before it stops a rep
-- acting on it (docs/ADR-0006).
--
-- The field app works offline by design: the rep's accounts, the products they detail and the
-- lots in their bag are cached on the device and every write goes through the outbox. That is
-- right for a day without signal and wrong for a fortnight. A price list or a product's
-- status changes, a lot is recalled; a device that last synchronised a week ago is quoting and
-- handing out against a world that has moved. So the app measures the age of its last
-- successful synchronisation and:
--
--   * after `reference_warn_hours` (default 24) it says so on every screen;
--   * after `reference_block_hours` (default 168, seven days) it refuses the actions that
--     DEPEND on that data — handing out samples, chiefly — until it has synchronised again.
--
-- Reading a stale list is never blocked. A rep with no signal for eight days must still be able
-- to see their round and record that a visit happened; what they must not do is commit stock or
-- quote on data the server may have overruled.
--
-- PER TENANT, under 0061's attribution: these are policy parameters a compliance officer sets,
-- and the question asked about them is never "what is it" but "who moved it and why" — so a
-- change is attributed and reasoned and lands in `crm.config_change`.
--
-- FOUR EYES ON THE BLOCK, NOT ON THE WARNING (0062). Lengthening the block is the one change
-- here that lets reps commit stock on older data, which is a compliance decision one officer
-- should not take alone. 0062's vocabulary has no "only when it increases" direction — a rule
-- is `any_change`, `to_true` or `to_false` — so tightening it needs two people as well. That is
-- accepted: the default is the recommended figure, a tenant rarely moves it, and a rule that
-- relaxed itself for one direction would need the old value inside `crm.four_eyes_required`,
-- which is a change to the mechanism for every table rather than a row for this one. The
-- warning moves nothing a rep can do, so one signature is enough.
--
-- THE HARD CEILING IS 30 DAYS, in the CHECK rather than in a route. A tenant that wanted reps to
-- hand out samples against data a month old has not made a policy choice; it has turned the
-- control off, and the schema refuses to express that.
--
-- WHAT IS NOT CONFIGURABLE: the rule that an offline hand-out may never exceed the rep's
-- confirmed holdings. That is custody, not freshness — the ledger refuses an overdraw anyway
-- (0018) — and the app enforces it so the queue never fills with refusals the rep learns about
-- a week later.

CREATE TABLE crm.offline_policy (
  tenant_id              uuid PRIMARY KEY,
  reference_warn_hours   integer NOT NULL DEFAULT 24  CHECK (reference_warn_hours BETWEEN 1 AND 720),
  reference_block_hours  integer NOT NULL DEFAULT 168 CHECK (reference_block_hours BETWEEN 1 AND 720),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  -- A warning that comes after the block would never be seen: the screen would go from
  -- nothing to refused. The warning must come first, by at least an hour.
  CONSTRAINT offline_policy_warn_before_block CHECK (reference_warn_hours < reference_block_hours),

  -- 0075's rule: every tenant-scoped table references the registry, RESTRICT.
  CONSTRAINT offline_policy_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.offline_policy');
SELECT crm.require_config_attribution('crm.offline_policy');

INSERT INTO crm.four_eyes_rule (table_name, column_name, direction, role, note) VALUES
  ('offline_policy', 'reference_block_hours', 'any_change', 'compliance',
   'How long a phone may go without synchronising before it stops reps handing out samples on its cached data. Lengthening it lets stock be committed against product and price data the server may have overruled, which one compliance officer should not decide alone. 0062 has no increase-only direction, so tightening it takes two people as well.');

COMMENT ON TABLE crm.offline_policy IS
  'How old a device''s last synchronisation may be before the field app warns (reference_warn_hours) and before it refuses actions that depend on product and price data (reference_block_hours). Attributed (0061); the block is four-eyed (0062).';

INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('offline_policy', 'erase', NULL, NULL, NULL, NULL, 'crm:0091', now())
ON CONFLICT (table_name) DO NOTHING;
