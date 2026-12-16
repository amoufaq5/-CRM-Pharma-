-- 0084_what_the_erp_issued_and_what_came_back.sql
--
-- The periodic comparison ADR-0005 promises: for each rep with an ERP stock location, what
-- the ERP says that location holds against what the CRM's ledger says was received into it
-- and returned out of it. A difference is reported to the rep's supervisors, not repaired —
-- which side is wrong is a question about the physical stock, and only a person can go and
-- look.
--
-- Also the bookkeeping 0082 needs: the issue poll and the reconciliation as scheduled jobs,
-- three notification kinds, and the subject predicates that close those notices.

CREATE TABLE crm.sample_reconciliation (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  -- Orders runs without trusting a clock, as 0066's referential check does.
  seq              bigint GENERATED ALWAYS AS IDENTITY,
  run_at           timestamptz NOT NULL DEFAULT now(),
  rep_profile_id   uuid NOT NULL,
  erp_location_id  crm.erp_record_id NOT NULL,
  -- How many findings the run made; 0 is a clean run, and a clean run is what closes the notice.
  difference_count integer NOT NULL CHECK (difference_count >= 0),
  -- A digest of the findings, so a run that finds the SAME differences again does not notify again.
  fingerprint      text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  findings         jsonb NOT NULL CHECK (jsonb_typeof(findings) = 'array'),
  CONSTRAINT sample_reconciliation_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_reconciliation_differences_match CHECK (difference_count = jsonb_array_length(findings))
);
CREATE INDEX idx_sample_reconciliation_rep ON crm.sample_reconciliation (tenant_id, rep_profile_id, seq DESC);
SELECT crm.apply_tenant_isolation('crm.sample_reconciliation');

COMMENT ON TABLE crm.sample_reconciliation IS
  'One comparison of a rep''s CRM sample ledger against what the ERP issued to and received back from their stock location (ADR-0005). Append-only history; the newest run per rep is the live answer.';

CREATE OR REPLACE FUNCTION crm.sample_reconciliation_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a reconciliation run is a record of what was found; it is append-only'
    USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER sample_reconciliation_append_only
  BEFORE UPDATE ON crm.sample_reconciliation
  FOR EACH ROW EXECUTE FUNCTION crm.sample_reconciliation_append_only();

-- ---------------------------------------------------------------------------
-- The shared lists. Each is REDEFINED IN FULL, as every migration that adds to them does.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.notification_kinds()
RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['disposal_obligation_raised',
               'disposal_obligation_overdue',
               'call_plan_submitted',
               'call_plan_approved',
               'call_plan_returned',
               'sample_transfer_awaiting_acceptance',
               'sample_transfer_recalled',
               'erp_write_failed',
               'expense_post_blocked',
               'config_change_awaiting_approval',
               'config_change_approval_overdue',
               'referential_orphans_found',
               -- 0082/0084, ADR-0005: stock reaches a rep only as an ERP issue they confirm.
               'sample_issue_awaiting_receipt',
               'sample_issue_disputed',
               'sample_reconciliation_difference'];
$$;

CREATE OR REPLACE FUNCTION crm.scheduled_jobs()
RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['relay_drain',
               'snapshot_incremental',
               'snapshot_full',
               'expiry_sweep',
               'notify_dispatch',
               'notify_prune',
               'expense_post',
               'tenant_deletion_watch',
               'notify_approvals',
               'referential_check',
               -- 0082. Reads what the ERP moved into each rep's stock location.
               'sample_issue_poll',
               -- 0084. Compares it with the CRM's ledger.
               'sample_reconcile'];
$$;

CREATE OR REPLACE FUNCTION crm.notification_subject_open(p_subject_table text, p_subject_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE p_subject_table
    WHEN 'crm.disposal_obligation' THEN EXISTS (
      SELECT 1 FROM crm.disposal_obligation o
       WHERE o.id = p_subject_id AND o.status IN ('open', 'overdue'))
    WHEN 'crm.outbox' THEN EXISTS (
      SELECT 1 FROM crm.outbox b
       WHERE b.id = p_subject_id AND b.state = 'dead')
    WHEN 'crm.sample_transaction' THEN EXISTS (
      SELECT 1 FROM crm.sample_transaction t
       WHERE t.id = p_subject_id AND t.kind = 'transfer_out'
         AND NOT EXISTS (SELECT 1 FROM crm.sample_transaction a WHERE a.transfer_of = t.id))
    WHEN 'crm.call_plan' THEN EXISTS (
      SELECT 1 FROM crm.call_plan p
       WHERE p.id = p_subject_id AND p.status = 'submitted')
    WHEN 'crm.expense_claim' THEN EXISTS (
      SELECT 1 FROM crm.expense_claim c
       WHERE c.id = p_subject_id
         AND (c.state = 'approved' OR (c.state = 'posted' AND c.erp_approved_at IS NULL)))
    WHEN 'crm.config_proposal' THEN EXISTS (
      SELECT 1 FROM crm.config_proposal cp
       WHERE cp.id = p_subject_id AND cp.decision IS NULL)
    WHEN 'crm.referential_check_run' THEN EXISTS (
      SELECT 1 FROM crm.referential_check_run r
       WHERE r.id = p_subject_id
         AND r.verdict = 'orphans'
         AND NOT EXISTS (SELECT 1 FROM crm.referential_check_run later
                          WHERE later.tenant_id = r.tenant_id
                            AND later.source_table = r.source_table
                            AND later.source_column = r.source_column
                            AND later.seq > r.seq))
    -- 0082. An issue somebody still has to act on: the rep to confirm it, or a manager to
    -- name its lot or resolve the difference reported against it.
    WHEN 'crm.sample_issue' THEN EXISTS (
      SELECT 1 FROM crm.sample_issue i
       WHERE i.id = p_subject_id AND i.status IN ('awaiting_lot', 'awaiting_receipt', 'disputed'))
    -- 0084. The newest run for its rep, still finding differences. A later clean run closes it.
    WHEN 'crm.sample_reconciliation' THEN EXISTS (
      SELECT 1 FROM crm.sample_reconciliation r
       WHERE r.id = p_subject_id
         AND r.difference_count > 0
         AND NOT EXISTS (SELECT 1 FROM crm.sample_reconciliation later
                          WHERE later.tenant_id = r.tenant_id
                            AND later.rep_profile_id = r.rep_profile_id
                            AND later.seq > r.seq))
    ELSE false
  END;
$$;

INSERT INTO crm.data_disposition (table_name, disposition, question) VALUES
  ('sample_reconciliation', 'undecided',
   'Each comparison of a rep''s sample ledger against the ERP, with its findings. Evidence of sample accountability; follows sample_transaction''s retention.')
ON CONFLICT (table_name) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 0066's register: every crm.erp_record_id column says what it names and how it is checked.
-- ---------------------------------------------------------------------------
INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('rep_stock_location', 'erp_warehouse_id', 'reference', 'Warehouse', 'warehouse_snapshot', 'erp_warehouse_id', NULL,
   'The ERP warehouse that is a rep''s stock location (0082). An orphan means issues to that rep can no longer be read: the poll asks the ERP for movements at a warehouse it no longer has.', 'crm:0084'),
  ('sample_erp_movement', 'erp_movement_id', 'mirror_key', 'StockMovement', NULL, NULL, NULL,
   'The key of the CRM''s partial mirror of the ERP''s stock movements at rep locations (0082). Only movements at a location are mirrored, so it is not a full mirror and nothing is checked against it but issues.', 'crm:0084'),
  ('sample_erp_movement', 'erp_warehouse_id', 'reference', 'Warehouse', 'warehouse_snapshot', 'erp_warehouse_id', NULL,
   'The rep location a mirrored stock movement happened at.', 'crm:0084'),
  ('sample_erp_movement', 'erp_item_id', 'reference', 'Item', 'product_snapshot', 'erp_item_id', NULL,
   'The item a mirrored stock movement moved. Checked against the product mirror, like sample_lot.erp_item_id.', 'crm:0084'),
  ('sample_issue', 'erp_movement_id', 'reference', 'StockMovement', 'sample_erp_movement', 'erp_movement_id', NULL,
   'The ERP transfer an issue was created from. An orphan would be an issue with no movement behind it, which the ingest cannot produce; it is checked because that claim is the whole of ADR-0005.', 'crm:0084'),
  ('sample_issue', 'erp_location_id', 'reference', 'Warehouse', 'warehouse_snapshot', 'erp_warehouse_id', NULL,
   'The rep location the issue arrived at.', 'crm:0084'),
  ('sample_issue', 'erp_item_id', 'reference', 'Item', 'product_snapshot', 'erp_item_id', NULL,
   'The item issued.', 'crm:0084'),
  ('sample_issue', 'source_erp_warehouse_id', 'reference', 'Warehouse', 'warehouse_snapshot', 'erp_warehouse_id', NULL,
   'The depot whose transfer_out carried the issue''s reference. Nullable: an unpaired issue names none, and the reconciliation reports it.', 'crm:0084'),
  ('sample_reconciliation', 'erp_location_id', 'reference', 'Warehouse', 'warehouse_snapshot', 'erp_warehouse_id', NULL,
   'The location a reconciliation compared against, as it was at the time; history, so an orphan says the warehouse has since gone.', 'crm:0084');
