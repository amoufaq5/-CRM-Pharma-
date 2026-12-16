-- 0082_a_receipt_confirms_an_issue.sql
--
-- Reps no longer declare stock. The warehouse issues it in the ERP, the CRM learns of the
-- issue by polling, and the rep CONFIRMS what arrived — or reports that it did not arrive as
-- issued. docs/ADR-0005 is the decision; this is its schema.
--
-- Until now `POST /v1/samples/receipts` let a rep write a `receipt` for any lot, any quantity,
-- from any active depot, and the CRM then told the ERP that the stock had left the warehouse.
-- The ledger was append-only and a count reconciled it against physical stock, but the FIRST
-- number in every custody chain was the rep's own word. The owner's decision: a rep must not
-- create or adjust stock; they confirm receipt of stock issued to them.
--
-- FOUR THINGS ARE ADDED, and the last is the one that makes the decision a rule rather than
-- a convention a route remembers:
--
--   1. `crm.rep_stock_location` — which ERP warehouse is a rep's custody location. The ERP has
--      no Warehouse-to-Employee link (0017's header), so the CRM holds the mapping, set by an
--      administrator under 0061's attribution.
--   2. `crm.sample_erp_movement` — every ERP StockMovement observed at a rep location,
--      verbatim. The reconciliation (0084) compares against this, not against a live read.
--   3. `crm.sample_issue` — one ERP issue to one rep, awaiting the rep's confirmation, with the
--      discrepancy the rep may report and the manager's resolution on the same row.
--   4. Every NEW `receipt` in the ledger must name its provenance: the issue it confirms, or —
--      for the exceptional, audited manager/administrator path — who declared it and why. A
--      CHECK, so a future route that forgets cannot write a self-declared receipt.

-- ---------------------------------------------------------------------------
-- 1. A rep's custody location in the ERP.
-- ---------------------------------------------------------------------------
-- One row per rep. The ERP warehouse is conventionally `warehouse_type = 'transit'` or
-- `'virtual'`; the CRM does not insist, because the ERP can change a warehouse's type and a
-- snapshot is a cache (0058), but it does insist that no two reps share one: a location's
-- movements are attributed to its rep, and two reps on one location would make every issue
-- ambiguous.
CREATE TABLE crm.rep_stock_location (
  tenant_id        uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  rep_profile_id   uuid NOT NULL,
  erp_warehouse_id crm.erp_record_id NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rep_profile_id),
  CONSTRAINT rep_stock_location_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX uq_rep_stock_location_warehouse ON crm.rep_stock_location (tenant_id, erp_warehouse_id);
SELECT crm.apply_tenant_isolation('crm.rep_stock_location');
-- Who pointed a rep at a location, and why, is the question an auditor asks the first time
-- stock is attributed to the wrong person.
SELECT crm.require_config_attribution('crm.rep_stock_location');

-- ---------------------------------------------------------------------------
-- 2. What the ERP said happened at a rep location.
-- ---------------------------------------------------------------------------
-- A copy, keyed by the ERP's own id, refreshed by every poll. Not a snapshot in 0005's sense:
-- a StockMovement is append-only in the ERP (`stockMovementLedgerGuard`), so a row here is a
-- fact that was observed, and `last_seen_at` says when it was last confirmed still to exist.
CREATE TABLE crm.sample_erp_movement (
  tenant_id        uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  erp_movement_id  crm.erp_record_id NOT NULL,
  erp_warehouse_id crm.erp_record_id NOT NULL,
  erp_item_id      crm.erp_record_id NOT NULL,
  movement_type    text NOT NULL CHECK (movement_type IN
                     ('receipt', 'issue', 'transfer_in', 'transfer_out', 'adjustment', 'return')),
  -- Signed only for `adjustment`, as the ERP stores it; every other type is positive there.
  quantity         numeric(16,3) NOT NULL,
  reference        text,
  reason           text,
  occurred_at      timestamptz NOT NULL,
  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, erp_movement_id)
);
CREATE INDEX idx_sample_erp_movement_location ON crm.sample_erp_movement (tenant_id, erp_warehouse_id, erp_item_id);
SELECT crm.apply_tenant_isolation('crm.sample_erp_movement');

-- ---------------------------------------------------------------------------
-- 3. An issue awaiting the rep.
-- ---------------------------------------------------------------------------
CREATE TABLE crm.sample_issue (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  -- The ERP StockMovement (a `transfer_in` or `receipt` at the rep's location) this is.
  erp_movement_id    crm.erp_record_id NOT NULL,
  rep_profile_id     uuid NOT NULL,
  erp_location_id    crm.erp_record_id NOT NULL,
  erp_item_id        crm.erp_record_id NOT NULL,
  quantity           numeric(16,3) NOT NULL CHECK (quantity > 0),
  issued_at          timestamptz NOT NULL,
  -- The depot the stock left, when the poll found the depot's half of the pair (a
  -- `transfer_out` with the same reference, item and quantity). NULL is a finding: the ERP
  -- recorded the arrival and not the departure — the depot's write was refused
  -- (`stock_insufficient`) or never made. 0084's reconciliation reports it.
  source_erp_warehouse_id crm.erp_record_id,
  erp_reference      text,
  erp_reason         text,

  -- The lot, as the ERP issue named it. StockMovement has no lot or expiry field (report R3;
  -- ADR-0005's ERP follow-up F1), so the warehouse writes `lot:<number> exp:<YYYY-MM-DD>` in the
  -- movement's reason and the CRM parses it strictly. When it cannot, the issue waits for a
  -- manager to name the lot (`awaiting_lot`) and `lot_note` says why — the rep is never asked
  -- to type a lot number into their own custody record.
  lot_number         text CHECK (lot_number IS NULL OR length(lot_number) BETWEEN 1 AND 64),
  expiry_date        date,
  lot_id             uuid,
  lot_note           text CHECK (lot_note IS NULL OR length(lot_note) BETWEEN 1 AND 500),

  status             text NOT NULL CHECK (status IN
                       ('awaiting_lot', 'awaiting_receipt', 'received', 'disputed', 'resolved')),

  confirmed_by       uuid,
  confirmed_at       timestamptz,

  -- The rep's report that what arrived is not what was issued. Device-minted id, so a queued
  -- report replayed after a lost reply collapses rather than conflicts.
  discrepancy_id     uuid,
  discrepancy_kind   text CHECK (discrepancy_kind IS NULL OR discrepancy_kind IN
                       ('short', 'damaged', 'wrong_lot', 'wrong_expiry')),
  -- What the rep actually has in usable condition, 0..quantity.
  discrepancy_received_quantity numeric(16,3)
                       CHECK (discrepancy_received_quantity IS NULL OR discrepancy_received_quantity >= 0),
  observed_lot_number text CHECK (observed_lot_number IS NULL OR length(observed_lot_number) BETWEEN 1 AND 64),
  observed_expiry_date date,
  discrepancy_note   text CHECK (discrepancy_note IS NULL OR length(discrepancy_note) BETWEEN 1 AND 500),
  disputed_by        uuid,
  disputed_at        timestamptz,

  -- The manager's resolution of a dispute.
  resolution         text CHECK (resolution IS NULL OR resolution IN
                       ('accept_reported', 'confirm_issued', 'nothing_received')),
  resolved_quantity  numeric(16,3) CHECK (resolved_quantity IS NULL OR resolved_quantity >= 0),
  resolution_note    text CHECK (resolution_note IS NULL OR length(resolution_note) BETWEEN 1 AND 500),
  resolved_by        uuid,
  resolved_at        timestamptz,

  discovered_at      timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT sample_issue_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT sample_issue_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_issue_lot_id_fkey
    FOREIGN KEY (tenant_id, lot_id) REFERENCES crm.sample_lot (tenant_id, id) ON DELETE RESTRICT,
  -- No foreign key on `confirmed_by`: `sample_issue_confirmed_fields` pins it to
  -- `rep_profile_id`, which is already a composite reference, so a key would be a second
  -- spelling of a check the row cannot pass without.
  CONSTRAINT sample_issue_disputed_by_fkey
    FOREIGN KEY (tenant_id, disputed_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_issue_resolved_by_fkey
    FOREIGN KEY (tenant_id, resolved_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,

  -- A lot is known for every state past the first.
  CONSTRAINT sample_issue_lot_known CHECK (status = 'awaiting_lot' OR lot_id IS NOT NULL),
  CONSTRAINT sample_issue_lot_note CHECK (status <> 'awaiting_lot' OR lot_note IS NOT NULL),
  -- Confirmation is by the rep the stock was issued to, and by nobody else.
  CONSTRAINT sample_issue_confirmed_fields CHECK (
    (status = 'received') = (confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL)
    AND (confirmed_by IS NULL OR confirmed_by = rep_profile_id)
  ),
  CONSTRAINT sample_issue_disputed_fields CHECK (
    status NOT IN ('disputed', 'resolved') OR (
      discrepancy_id IS NOT NULL AND discrepancy_kind IS NOT NULL
      AND discrepancy_received_quantity IS NOT NULL AND discrepancy_received_quantity <= quantity
      AND discrepancy_note IS NOT NULL AND disputed_by = rep_profile_id AND disputed_at IS NOT NULL
    )
  ),
  CONSTRAINT sample_issue_wrong_lot_named CHECK (
    discrepancy_kind IS DISTINCT FROM 'wrong_lot' OR observed_lot_number IS NOT NULL
  ),
  CONSTRAINT sample_issue_wrong_expiry_named CHECK (
    discrepancy_kind IS DISTINCT FROM 'wrong_expiry' OR observed_expiry_date IS NOT NULL
  ),
  -- Four eyes on the resolution: the rep who reported cannot settle their own report.
  CONSTRAINT sample_issue_resolved_fields CHECK (
    (status = 'resolved') = (resolution IS NOT NULL AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL
                             AND resolution_note IS NOT NULL AND resolved_quantity IS NOT NULL)
    AND (resolved_by IS NULL OR resolved_by <> rep_profile_id)
    AND (resolved_quantity IS NULL OR resolved_quantity <= quantity)
  )
);
CREATE UNIQUE INDEX uq_sample_issue_movement ON crm.sample_issue (tenant_id, erp_movement_id);
CREATE UNIQUE INDEX uq_sample_issue_discrepancy ON crm.sample_issue (tenant_id, discrepancy_id)
  WHERE discrepancy_id IS NOT NULL;
CREATE INDEX idx_sample_issue_rep_open ON crm.sample_issue (tenant_id, rep_profile_id)
  WHERE status IN ('awaiting_lot', 'awaiting_receipt', 'disputed');
SELECT crm.apply_tenant_isolation('crm.sample_issue');

/**
 * An issue moves forward only, and what the ERP said is never edited.
 *
 * awaiting_lot -> awaiting_receipt (a manager named the lot)
 * awaiting_receipt -> received | disputed
 * disputed -> resolved
 *
 * The ERP's facts — the movement, the rep, the item, the quantity, the location — are frozen:
 * an issue that could be re-pointed at another rep or another quantity after the rep confirmed
 * it would make the confirmation mean something the rep never saw.
 */
CREATE OR REPLACE FUNCTION crm.sample_issue_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a sample issue is a custody record and cannot be deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.erp_movement_id <> OLD.erp_movement_id OR NEW.rep_profile_id <> OLD.rep_profile_id
     OR NEW.erp_item_id <> OLD.erp_item_id OR NEW.quantity <> OLD.quantity
     OR NEW.erp_location_id <> OLD.erp_location_id OR NEW.issued_at <> OLD.issued_at
     OR NEW.tenant_id <> OLD.tenant_id THEN
    RAISE EXCEPTION 'what the ERP issued cannot be edited (issue %)', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.lot_id IS NOT NULL AND NEW.lot_id IS DISTINCT FROM OLD.lot_id THEN
    RAISE EXCEPTION 'issue % already names its lot', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'awaiting_lot' AND NEW.status = 'awaiting_receipt')
    OR (OLD.status = 'awaiting_receipt' AND NEW.status IN ('received', 'disputed'))
    OR (OLD.status = 'disputed' AND NEW.status = 'resolved')
  ) THEN
    RAISE EXCEPTION 'sample issue % cannot move from % to %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('received', 'resolved') THEN
    RAISE EXCEPTION 'sample issue % is %, which is final', OLD.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER sample_issue_guard
  BEFORE UPDATE OR DELETE ON crm.sample_issue
  FOR EACH ROW EXECUTE FUNCTION crm.sample_issue_guard();

-- ---------------------------------------------------------------------------
-- 4. A receipt names where it came from.
-- ---------------------------------------------------------------------------
ALTER TABLE crm.sample_transaction ADD COLUMN issue_id uuid;
ALTER TABLE crm.sample_transaction ADD COLUMN declared_by uuid;
ALTER TABLE crm.sample_transaction ADD CONSTRAINT sample_transaction_issue_id_fkey
  FOREIGN KEY (tenant_id, issue_id) REFERENCES crm.sample_issue (tenant_id, id) ON DELETE RESTRICT;
ALTER TABLE crm.sample_transaction ADD CONSTRAINT sample_transaction_declared_by_fkey
  FOREIGN KEY (tenant_id, declared_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT;

-- NOT VALID, deliberately and only for this one: every receipt written before this migration
-- was the rep's own declaration and names neither, and those rows are history — the ledger is
-- append-only, so they can never be rewritten to say otherwise. NOT VALID enforces the rule on
-- every row written from now on and on no row that predates it, which is the honest scope.
-- `crm.sample_receipt_provenance` (0084's reconciliation reads it) names the legacy rows as
-- `undeclared`, so they are counted rather than hidden.
ALTER TABLE crm.sample_transaction ADD CONSTRAINT sample_tx_receipt_provenance CHECK (
  kind <> 'receipt' OR ((issue_id IS NULL) <> (declared_by IS NULL))
) NOT VALID;
ALTER TABLE crm.sample_transaction ADD CONSTRAINT sample_tx_issue_only_on_receipt
  CHECK (issue_id IS NULL OR kind = 'receipt');
-- The exceptional path is four-eyed and explained: the declarer is not the rep whose custody
-- it enters, and the reason is required.
ALTER TABLE crm.sample_transaction ADD CONSTRAINT sample_tx_declaration_fields CHECK (
  declared_by IS NULL OR (
    kind = 'receipt' AND declared_by <> rep_profile_id
    AND reason IS NOT NULL AND length(reason) BETWEEN 1 AND 500
  )
);
-- One receipt per issue. The confirmation and a dispute's resolution both write it, and only
-- one of them ever can.
CREATE UNIQUE INDEX uq_sample_transaction_issue ON crm.sample_transaction (tenant_id, issue_id)
  WHERE issue_id IS NOT NULL;

/**
 * A receipt that confirms an issue must agree with it.
 *
 * Same rep, no more than was issued, and the issued lot — except while the issue is DISPUTED,
 * where the resolution may receive into the lot the rep actually found (`wrong_lot`).
 */
CREATE OR REPLACE FUNCTION crm.sample_transaction_issue_validate()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  iss record;
BEGIN
  IF NEW.issue_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO iss FROM crm.sample_issue WHERE id = NEW.issue_id FOR UPDATE;
  IF iss IS NULL THEN
    RAISE EXCEPTION 'sample issue % does not exist', NEW.issue_id USING ERRCODE = 'check_violation';
  END IF;
  IF iss.rep_profile_id <> NEW.rep_profile_id THEN
    RAISE EXCEPTION 'issue % was made to another rep and cannot be received by %', NEW.issue_id, NEW.rep_profile_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.quantity > iss.quantity THEN
    RAISE EXCEPTION 'issue % was for % unit(s); a receipt of % is more than was issued', NEW.issue_id, iss.quantity, NEW.quantity
      USING ERRCODE = 'check_violation';
  END IF;
  IF iss.status = 'awaiting_receipt' THEN
    IF iss.lot_id <> NEW.lot_id OR NEW.quantity <> iss.quantity THEN
      RAISE EXCEPTION 'a confirmation receives exactly what was issued (% of lot %); report a discrepancy instead',
        iss.quantity, iss.lot_number USING ERRCODE = 'check_violation';
    END IF;
  ELSIF iss.status <> 'disputed' THEN
    RAISE EXCEPTION 'issue % is % and cannot be received now', NEW.issue_id, iss.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER sample_transaction_issue_validate
  BEFORE INSERT ON crm.sample_transaction
  FOR EACH ROW EXECUTE FUNCTION crm.sample_transaction_issue_validate();

-- ---------------------------------------------------------------------------
-- Retention: undecided, with the question, like every custody table since 0051.
-- ---------------------------------------------------------------------------
INSERT INTO crm.data_disposition (table_name, disposition, question) VALUES
  ('rep_stock_location', 'undecided',
   'Which ERP warehouse holds a named rep''s custody stock. Part of the custody chain (it attributes ERP issues to a person), so does it follow sample_transaction''s retention, or is it erasable configuration?'),
  ('sample_erp_movement', 'undecided',
   'A verbatim copy of ERP stock movements at a rep''s custody location. Recomputable from the ERP while the ERP retains them; is the CRM copy evidence in its own right for the reconciliation that cites it?'),
  ('sample_issue', 'undecided',
   'An ERP issue of samples to a named rep, the rep''s confirmation or reported discrepancy, and a manager''s resolution. This is the first link of the custody chain; which regulation governs its retention, and does it follow sample_transaction?')
ON CONFLICT (table_name) DO NOTHING;

COMMENT ON TABLE crm.sample_issue IS
  'One ERP stock issue to one rep (a StockMovement at the rep''s crm.rep_stock_location), awaiting the rep''s confirmation. The receipt in crm.sample_transaction names it by issue_id. docs/ADR-0005.';
COMMENT ON COLUMN crm.sample_transaction.declared_by IS
  'Set only on a receipt that confirms no ERP issue: the manager or administrator who declared it (never the receiving rep), with sample_transaction.reason saying why. docs/ADR-0005.';
