-- 0190_a_disbursement_keeps_its_cost.sql
--
-- A sample handed to a doctor keeps the unit cost it had when it was handed over
-- (docs/ADR-0019 §1, closing ADR-0015's "no cost history").
--
-- WHAT WAS BROKEN. The cost card and the acquisition report cost a disbursement at quantity × the
-- item's standard cost from the product mirror (`crm.product_snapshot.standard_cost`). The mirror
-- holds the ERP's CURRENT standard cost and nothing else, so a sample given in March was costed at
-- December's figure, and a cost change at the ERP silently re-priced every sample a rep had ever
-- handed out — last quarter's CAC moved because purchasing renegotiated a contract.
--
-- THE ANSWER: SNAPSHOT IT ON THE ROW. When a disbursement is recorded, the database copies the
-- item's standard cost and its currency from the mirror onto the ledger row. The ledger is
-- append-only (0018), so the figure is fixed for ever. It is the cost the CRM KNEW when it heard of
-- the hand-over — the mirror's last read of the ERP's `Item`, at most one refresh old — which is
-- the closest the CRM can get without the ERP's cost history (the ERP keeps none either: `Item`
-- has one `standard_cost`).
--
-- WHY A TRIGGER AND NOT THE ROUTE. Disbursements arrive by three paths — the online route, the
-- offline sync flush, and an administrator's tools — and the copy must not depend on each
-- remembering. The trigger also refuses to trust a caller: whatever a client put in the two
-- columns is replaced by what the mirror says, and every kind but a disbursement has them NULL.
--
-- ROWS RECORDED BEFORE THIS MIGRATION have no snapshot and keep none: inventing a past cost would
-- be precise about the wrong number. The reports cost them at today's figure, as before, and SAY
-- SO — each line carries its cost basis, and the totals name how much was costed at the current
-- cost (packages/api/src/handlers/marketing-reports.ts). A disbursement of an item the mirror has
-- no cost for keeps NULL too, and falls back the same way.

ALTER TABLE crm.sample_transaction
  ADD COLUMN unit_cost          numeric(14,4) CHECK (unit_cost IS NULL OR unit_cost >= 0),
  ADD COLUMN unit_cost_currency char(3) CHECK (unit_cost_currency IS NULL OR unit_cost_currency ~ '^[A-Z]{3}$');

-- An amount in no currency is nothing, and a currency with no amount says nothing.
ALTER TABLE crm.sample_transaction
  ADD CONSTRAINT sample_transaction_unit_cost_pair
    CHECK ((unit_cost IS NULL) = (unit_cost_currency IS NULL)),
  ADD CONSTRAINT sample_transaction_unit_cost_disbursement_only
    CHECK (unit_cost IS NULL OR kind = 'disbursement');

CREATE OR REPLACE FUNCTION crm.sample_transaction_cost_snapshot()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c   numeric;
  ccy text;
BEGIN
  NEW.unit_cost := NULL;
  NEW.unit_cost_currency := NULL;
  IF NEW.kind <> 'disbursement' THEN
    RETURN NEW;
  END IF;
  SELECT ps.standard_cost, ps.currency::text INTO c, ccy
    FROM crm.sample_lot l
    JOIN crm.product_snapshot ps ON ps.tenant_id = l.tenant_id AND ps.erp_item_id = l.erp_item_id
   WHERE l.id = NEW.lot_id AND l.tenant_id = NEW.tenant_id;
  -- A cost with no currency cannot be reported in any currency, so it is not snapshotted at all
  -- (and the line is costed at the current figure, which says so, once the mirror has both).
  IF c IS NOT NULL AND ccy ~ '^[A-Z]{3}$' THEN
    NEW.unit_cost := c;
    NEW.unit_cost_currency := ccy;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER sample_transaction_cost_snapshot
  BEFORE INSERT ON crm.sample_transaction
  FOR EACH ROW EXECUTE FUNCTION crm.sample_transaction_cost_snapshot();

COMMENT ON COLUMN crm.sample_transaction.unit_cost IS
  'The item''s standard cost from the product mirror when this disbursement was recorded (0190, ADR-0019). NULL for every other kind, for rows recorded before 0190, and for an item the mirror had no cost for — the reports then cost the line at the current figure and say so.';
COMMENT ON COLUMN crm.sample_transaction.unit_cost_currency IS
  'The currency of unit_cost (0190).';
