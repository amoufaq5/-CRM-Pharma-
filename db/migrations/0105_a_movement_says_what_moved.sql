-- 0105_a_movement_says_what_moved.sql
--
-- The ERP's stock movements now say what moved and whose custody it left (the ERP's ADR-0522),
-- and the CRM stops working around their absence. docs/ADR-0009 is the decision; this is its
-- schema.
--
-- WHAT CHANGED AT THE ERP, in the five places ADR-0005 recorded as follow-ups:
--
--   F1/F2  `StockMovement` carries `lot_number`, `expiry_date` and `serial_numbers`, enforced
--          against `Item.tracking` (none | lot | serial) and the new `Item.expiry_tracked`.
--   F3     A `transfer_in` names its `transfer_out_movement_id`, a `transfer_out` its
--          `destination_warehouse_id`, and the list sorts and filters on `created_at`, which the
--          server stamps — so a poll can ask for what is new.
--   F4     A warehouse can be a person's: `warehouse_type = 'field_custody'` with a
--          `custodian_employee_id`.
--   F5     Two movement types take stock out of custody by name: `sample_disbursement` (with a
--          `recipient_reference`) and `destruction` (with a responsible employee and a different,
--          active witness).
--
-- WHAT THIS ADDS, in the order the code uses it:
--
--   1. `crm.sample_erp_movement` keeps what the movement now says, and admits the two new types.
--      Its CHECK listed the six types the ERP had; once the CRM mirrors disbursements and
--      destructions, the poll at a rep's location reads them back, and a CHECK that refused them
--      would fail that location's savepoint on every poll for ever.
--   2. `crm.sample_issue` keeps the serials the warehouse issued, how its lot was learnt and how
--      its depot was found, and a rep may report that the serials differ (`wrong_serials`).
--   3. `crm.sample_poll_watermark`: where each location's last poll got to, so the next one asks
--      the ERP only for what is new.
--   4. The snapshots learn `Item.tracking`/`expiry_tracked` and `Warehouse.custodian_employee_id`,
--      so the CRM can tell what a movement of an item must name, and whose custody a location is.
--   5. `crm.sample_transaction.witness_rep_profile_id`: the witness of any destruction, controlled
--      or not, on the ledger row itself — the ERP needs it on the mirror.
--   6. `crm.hcp_reference`: the stable, non-identifying reference the ERP's
--      `recipient_reference` carries instead of a prescriber's name.
--   7. `crm.sample_movement_unmirrored`: a custody exit the CRM could not mirror, and why, so the
--      reconciliation can say so rather than the ERP's balance silently disagreeing.
--   8. `crm.outbox.dead_facts`: the structured half of an ERP refusal (a `stock_insufficient`
--      shortfall: SKU, warehouse, available, requested, lot), beside the sentence.

-- ---------------------------------------------------------------------------
-- 1. What the ERP said happened, now with what moved.
-- ---------------------------------------------------------------------------
ALTER TABLE crm.sample_erp_movement DROP CONSTRAINT sample_erp_movement_movement_type_check;
ALTER TABLE crm.sample_erp_movement ADD CONSTRAINT sample_erp_movement_movement_type_check
  CHECK (movement_type IN ('receipt', 'issue', 'transfer_in', 'transfer_out', 'adjustment', 'return',
                           'sample_disbursement', 'destruction'));
ALTER TABLE crm.sample_erp_movement
  ADD COLUMN lot_number               text CHECK (lot_number IS NULL OR length(lot_number) BETWEEN 1 AND 64),
  ADD COLUMN expiry_date              date,
  -- One per unit, as the ERP requires of a serial-tracked item. At most the ERP's own limit.
  ADD COLUMN serial_numbers           text[]
    CHECK (serial_numbers IS NULL OR cardinality(serial_numbers) BETWEEN 1 AND 10000),
  ADD COLUMN transfer_out_movement_id crm.erp_record_id,
  ADD COLUMN destination_warehouse_id crm.erp_record_id,
  -- The ERP's `created_at`: when the ERP recorded it, which the server stamps and a client
  -- cannot set. NULL for a row observed before this migration. What the watermark advances by.
  ADD COLUMN erp_created_at           timestamptz;

-- ---------------------------------------------------------------------------
-- 2. An issue keeps what the warehouse said it issued.
-- ---------------------------------------------------------------------------
ALTER TABLE crm.sample_issue
  -- The serial numbers on the ERP's transfer: what left the warehouse. A confirmation names
  -- these units; a rep who finds others reports `wrong_serials`. NULL for an item the ERP does
  -- not serial-track, and for every issue ingested before the ERP could say.
  ADD COLUMN issued_serials   text[],
  -- What the rep found instead, on a `wrong_serials` report.
  ADD COLUMN observed_serials text[],
  -- How the lot was learnt: from the movement's own `lot_number` (the ERP's ADR-0522), from the
  -- legacy `lot:<n> exp:<date>` convention in its `reason`, or named by a manager. NULL for an
  -- issue ingested before this column existed.
  ADD COLUMN lot_source       text CHECK (lot_source IS NULL OR lot_source IN ('movement', 'reason', 'manager')),
  -- How the depot was found: the `transfer_in`'s `transfer_out_movement_id` (exact), or the
  -- legacy match on `reference` (the first transfer_out found wins). NULL when it was not found.
  ADD COLUMN source_pairing   text CHECK (source_pairing IS NULL OR source_pairing IN ('link', 'reference'));

ALTER TABLE crm.sample_issue ADD CONSTRAINT sample_issue_issued_serials_count CHECK (
  issued_serials IS NULL OR cardinality(issued_serials) = quantity
);
ALTER TABLE crm.sample_issue DROP CONSTRAINT sample_issue_discrepancy_kind_check;
ALTER TABLE crm.sample_issue ADD CONSTRAINT sample_issue_discrepancy_kind_check CHECK (
  discrepancy_kind IS NULL OR discrepancy_kind IN ('short', 'damaged', 'wrong_lot', 'wrong_expiry', 'wrong_serials')
);
-- A `wrong_serials` report names the units that came, and the count it reports is theirs.
ALTER TABLE crm.sample_issue ADD CONSTRAINT sample_issue_wrong_serials_named CHECK (
  discrepancy_kind IS DISTINCT FROM 'wrong_serials'
  OR (observed_serials IS NOT NULL AND cardinality(observed_serials) = discrepancy_received_quantity)
);
ALTER TABLE crm.sample_issue ADD CONSTRAINT sample_issue_observed_serials_only_on_report CHECK (
  observed_serials IS NULL OR discrepancy_kind = 'wrong_serials'
);

/**
 * What the warehouse issued is what the ERP said, once: the serials join the facts 0082's guard
 * freezes. A separate trigger rather than a redefinition of `sample_issue_guard`, which would
 * restate 0082's function in full to add one line.
 */
CREATE OR REPLACE FUNCTION crm.sample_issue_serials_frozen()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.issued_serials IS DISTINCT FROM OLD.issued_serials THEN
    RAISE EXCEPTION 'the serials the ERP issued cannot be edited (issue %)', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER sample_issue_serials_frozen
  BEFORE UPDATE ON crm.sample_issue
  FOR EACH ROW EXECUTE FUNCTION crm.sample_issue_serials_frozen();

/**
 * A confirmation receives the units the warehouse issued, by serial.
 *
 * While an issue is `awaiting_receipt` its receipt is the rep saying "it all arrived as issued",
 * so a unit it names must be one the ERP's transfer named. A rep who found other serials reports
 * `wrong_serials`, and a manager's resolution — while the issue is `disputed` — receives what the
 * resolution decides. A separate trigger rather than a redefinition of 0083's
 * `sample_unit_movement_apply`, for the reason above.
 */
CREATE OR REPLACE FUNCTION crm.sample_unit_movement_issued_serial()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  issued text[];
  serial text;
BEGIN
  SELECT i.issued_serials INTO issued
    FROM crm.sample_transaction t JOIN crm.sample_issue i ON i.id = t.issue_id
   WHERE t.id = NEW.transaction_id AND t.kind = 'receipt' AND i.status = 'awaiting_receipt';
  IF issued IS NULL THEN RETURN NEW; END IF;
  SELECT u.serial INTO serial FROM crm.sample_unit u WHERE u.id = NEW.unit_id;
  IF NOT (serial = ANY (issued)) THEN
    RAISE EXCEPTION 'unit % was not issued by the warehouse; report the serials that arrived as wrong_serials', serial
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER sample_unit_movement_issued_serial
  BEFORE INSERT ON crm.sample_unit_movement
  FOR EACH ROW EXECUTE FUNCTION crm.sample_unit_movement_issued_serial();

-- ---------------------------------------------------------------------------
-- 3. Where each location's poll got to.
-- ---------------------------------------------------------------------------
-- One row per ERP location the poll reads. `created_at_watermark` is the largest ERP
-- `created_at` the poll has seen there; the next poll asks for everything recorded since it,
-- less an overlap (the ERP stamps `created_at` before a write commits, so a slow write can
-- become visible after a faster one stamped later — ten minutes covers the ERP's statement and
-- idle-in-transaction timeouts). NULL until a poll has read an ERP that says `created_at`.
CREATE TABLE crm.sample_poll_watermark (
  tenant_id            uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  erp_warehouse_id     crm.erp_record_id NOT NULL,
  created_at_watermark timestamptz,
  -- `incremental` read only what was new; `full` read every movement at the location (an ERP
  -- that cannot filter on created_at, or the first poll of a location).
  last_mode            text NOT NULL CHECK (last_mode IN ('incremental', 'full')),
  last_read            integer NOT NULL CHECK (last_read >= 0),
  last_polled_at       timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, erp_warehouse_id)
);
SELECT crm.apply_tenant_isolation('crm.sample_poll_watermark');

-- ---------------------------------------------------------------------------
-- 4. What the snapshots now carry.
-- ---------------------------------------------------------------------------
-- No CHECK on `tracking`: the snapshot mirrors what the ERP says, and a fourth value the ERP adds
-- must not turn every item into a rejected record. The code reads the three it knows.
ALTER TABLE crm.product_snapshot
  ADD COLUMN tracking       text,
  ADD COLUMN expiry_tracked boolean;
ALTER TABLE crm.warehouse_snapshot
  ADD COLUMN custodian_employee_id crm.erp_record_id;
-- The custody lookup: which active field-custody location an employee holds.
CREATE INDEX idx_warehouse_snapshot_custodian ON crm.warehouse_snapshot (tenant_id, custodian_employee_id)
  WHERE custodian_employee_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. A destruction names its witness on the ledger row.
-- ---------------------------------------------------------------------------
-- 0083 recorded the witness on each controlled UNIT's movement, so a destruction of a lot counted
-- by quantity had nowhere to say who saw it. The ERP's `destruction` needs a witness on every
-- destruction, so the CRM records it on the row the mirror is built from.
ALTER TABLE crm.sample_transaction ADD COLUMN witness_rep_profile_id uuid;
ALTER TABLE crm.sample_transaction ADD CONSTRAINT sample_transaction_witness_rep_profile_id_fkey
  FOREIGN KEY (tenant_id, witness_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT;
ALTER TABLE crm.sample_transaction ADD CONSTRAINT sample_tx_witness_fields CHECK (
  witness_rep_profile_id IS NULL OR (kind = 'destruction' AND witness_rep_profile_id <> rep_profile_id)
);

-- ---------------------------------------------------------------------------
-- 6. Who a sample was handed to, as the ERP may know it.
-- ---------------------------------------------------------------------------
-- The ERP's `sample_disbursement` requires a `recipient_reference`. It must not be a name — the
-- ERP keeps it beside the movement for as long as it keeps stock history — and it must not be
-- an id the ERP can resolve to a person on its own (`erp_contact_id` is an ERP Contact). So the
-- CRM mints one random id per healthcare professional and sends `crm:hcp:<id>`: stable, so the
-- ERP can count what one recipient was given; opaque, so only the CRM can say who it is; and
-- severable, because deleting this row is what makes every reference to the person in the ERP
-- unresolvable without touching the ERP.
--
-- Keyed by the ERP Contact when the hand-over named one, and otherwise by the account and the
-- name the rep recorded — two doctors at one hospital are two recipients.
CREATE TABLE crm.hcp_reference (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  erp_account_id crm.erp_record_id NOT NULL,
  erp_contact_id crm.erp_record_id,
  -- lower(btrim(recipient_name)) when no contact is named; NULL when one is.
  recipient_key  text CHECK (recipient_key IS NULL OR (length(recipient_key) BETWEEN 1 AND 200
                                                       AND recipient_key = lower(btrim(recipient_key)))),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hcp_reference_keyed_once CHECK ((erp_contact_id IS NULL) <> (recipient_key IS NULL))
);
CREATE UNIQUE INDEX uq_hcp_reference_contact ON crm.hcp_reference (tenant_id, erp_contact_id)
  WHERE erp_contact_id IS NOT NULL;
CREATE UNIQUE INDEX uq_hcp_reference_named ON crm.hcp_reference (tenant_id, erp_account_id, recipient_key)
  WHERE recipient_key IS NOT NULL;
SELECT crm.apply_tenant_isolation('crm.hcp_reference');

/** A reference the ERP already holds must keep meaning the same person: it is never re-pointed. */
CREATE OR REPLACE FUNCTION crm.hcp_reference_frozen()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'an HCP reference is never re-pointed (reference %); delete it to sever it', OLD.id
    USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER hcp_reference_frozen
  BEFORE UPDATE ON crm.hcp_reference
  FOR EACH ROW EXECUTE FUNCTION crm.hcp_reference_frozen();

-- ---------------------------------------------------------------------------
-- 7. A custody movement the CRM could not tell the ERP about, and why.
-- ---------------------------------------------------------------------------
-- A disbursement or destruction is mirrored at the rep's custody location, and an accepted
-- transfer between reps as a transfer between their two locations. When that cannot be done —
-- the rep has no location, an unwitnessed destruction, a rep or witness not linked to an ERP
-- employee — the movement is still recorded here (the ledger is the CRM's), and this row is
-- what the reconciliation reads to say the ERP will never hear of it.
CREATE TABLE crm.sample_movement_unmirrored (
  tenant_id      uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  transaction_id uuid NOT NULL,
  reason         text NOT NULL CHECK (reason IN (
                   'no_custody_location', 'counterparty_no_custody_location', 'no_witness',
                   'rep_not_linked', 'witness_not_linked')),
  recorded_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transaction_id),
  CONSTRAINT sample_movement_unmirrored_transaction_id_fkey
    FOREIGN KEY (tenant_id, transaction_id) REFERENCES crm.sample_transaction (tenant_id, id) ON DELETE RESTRICT
);
SELECT crm.apply_tenant_isolation('crm.sample_movement_unmirrored');

-- ---------------------------------------------------------------------------
-- 8. The structured half of an ERP refusal.
-- ---------------------------------------------------------------------------
-- The ERP's `stock_insufficient` now carries `shortfall` {itemId, sku, warehouseId,
-- warehouseCode, available, requested, lotNumber}, and its other stock refusals name a field or
-- a mismatch. The relay keeps that object here when it dead-letters a row, so a manager's
-- screen and the reconciliation read the figures rather than parsing the sentence.
ALTER TABLE crm.outbox ADD COLUMN dead_facts jsonb
  CHECK (dead_facts IS NULL OR jsonb_typeof(dead_facts) = 'object');

-- ---------------------------------------------------------------------------
-- Registers.
-- ---------------------------------------------------------------------------
-- The watermark is a cursor over the ERP's data, recomputable by a full poll: nothing of a
-- person's is in it, and a tenant's erasure takes it with the rest.
INSERT INTO crm.data_disposition (table_name, disposition, decided_by, decided_at) VALUES
  ('sample_poll_watermark', 'erase', 'crm:0105', now())
ON CONFLICT (table_name) DO NOTHING;
INSERT INTO crm.data_disposition (table_name, disposition, question) VALUES
  ('hcp_reference', 'undecided',
   'The CRM''s pseudonym for a healthcare professional a sample was handed to, sent to the ERP as recipient_reference. Deleting a row severs every ERP stock movement naming it from the person. Does it follow the HCP''s own erasure (Article 17 for the prescriber), or the custody chain''s retention that the disbursement itself follows?'),
  ('sample_movement_unmirrored', 'undecided',
   'A custody movement the CRM could not mirror to the ERP, and why. Evidence for the reconciliation of a named rep''s custody; does it follow sample_transaction''s retention?')
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('sample_erp_movement', 'transfer_out_movement_id', 'reference', 'StockMovement', NULL, NULL,
   'The depot''s transfer_out is at a warehouse the CRM does not poll, so it is in no CRM mirror; checking it would need the poll to copy the departure as well as the arrival.',
   'The ERP transfer_out a transfer_in at a rep location says it received (the ERP''s ADR-0522). The issue''s depot is read from it.', 'crm:0105'),
  ('sample_erp_movement', 'destination_warehouse_id', 'reference', 'Warehouse', 'warehouse_snapshot', 'erp_warehouse_id', NULL,
   'Where a transfer_out at a rep location said it was going.', 'crm:0105'),
  ('sample_poll_watermark', 'erp_warehouse_id', 'reference', 'Warehouse', 'warehouse_snapshot', 'erp_warehouse_id', NULL,
   'The location a poll watermark belongs to. An orphan is a location the ERP no longer has, whose watermark nothing reads.', 'crm:0105'),
  ('warehouse_snapshot', 'custodian_employee_id', 'reference', 'Employee', 'rep_snapshot', 'erp_employee_id', NULL,
   'Whose custody a field_custody warehouse is (the ERP''s ADR-0522). The CRM resolves a rep''s location by it.', 'crm:0105'),
  ('hcp_reference', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'The account the healthcare professional was reached at.', 'crm:0105'),
  ('hcp_reference', 'erp_contact_id', 'reference', 'Contact', NULL, NULL,
   'There is no contact mirror (0066''s open question), so whether the ERP still has this Contact cannot be checked here.',
   'The ERP Contact the healthcare professional is, when the hand-over named one.', 'crm:0105');

COMMENT ON TABLE crm.hcp_reference IS
  'One pseudonymous reference per healthcare professional a sample was handed to; sent to the ERP as recipient_reference = crm:hcp:<id>. Never re-pointed; deleting it severs the ERP''s movements from the person. docs/ADR-0009.';
COMMENT ON TABLE crm.sample_movement_unmirrored IS
  'A disbursement, destruction or accepted transfer the CRM could not mirror to the ERP, and why. Read by the daily reconciliation. docs/ADR-0009.';
COMMENT ON TABLE crm.sample_poll_watermark IS
  'The largest ERP StockMovement.created_at the issue poll has seen at each location, so the next poll reads only what is new. docs/ADR-0009.';
