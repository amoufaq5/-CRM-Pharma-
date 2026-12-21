-- 0148_cost_per_doctor_registers.sql
--
-- What the cost-per-doctor read needs, and the registers every new table answers to
-- (docs/ADR-0015).
--
-- 1. AN INDEX FOR SAMPLES GIVEN TO A DOCTOR. The cost card sums disbursements per ERP Contact per
--    period (quantity × the item's standard cost). 0017's index on a disbursement is by account,
--    which is the institution and not the doctor; this one is by the doctor, partial because most
--    ledger rows are not disbursements.
-- 2. THE DISPOSITIONS (0051). Every new table is erased with the tenant: configuration, an
--    engagement record, and history about doctors that is personal data with no obligation to keep
--    it. The money a request committed is recorded where money is — the ERP's invoice, or the
--    expense claim the request names (retained, 0051) — and the request is the CRM's record of an
--    approval. The two tables that refuse DELETE (0146, 0147) allow it for a tenant the ERP has
--    deleted, which is the only state in which the erasure runs.
-- 3. THE ERP REFERENCES (0066). Every `crm.erp_record_id` column is declared, or
--    `crm.unregistered_erp_references()` stops being empty.
-- 4. TWO NOTIFICATION KINDS, composed onto the list rather than restated (0104's rule).

CREATE INDEX idx_sample_tx_contact
  ON crm.sample_transaction (tenant_id, erp_contact_id, occurred_at)
  WHERE kind = 'disbursement' AND erp_contact_id IS NOT NULL;

INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('marketing_policy',   'erase', NULL, NULL, NULL, NULL, 'crm:0148', now()),
       ('marketing_approver', 'erase', NULL, NULL, NULL, NULL, 'crm:0148', now()),
       ('marketing_fx_rate',  'erase', NULL, NULL, NULL, NULL, 'crm:0148', now()),
       ('marketing_budget',   'erase', NULL, NULL, NULL, NULL, 'crm:0148', now()),
       ('marketing_request',  'erase', NULL, NULL, NULL, NULL, 'crm:0148', now()),
       ('adoption_stage',     'erase', NULL, NULL, NULL, NULL, 'crm:0148', now()),
       ('hcp_adoption_event', 'erase', NULL, NULL, NULL, NULL, 'crm:0148', now())
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('marketing_budget', 'erp_item_id', 'reference', 'Item', 'product_snapshot', 'erp_item_id', NULL,
   'The product a marketing budget caps (0145). An orphan is an item the ERP stopped publishing; the budget stays so its history reads.', 'crm:0148'),
  ('marketing_request', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'The institution a marketing request''s doctor is reached through (0146), checked against the rep''s territory on the day of filing.', 'crm:0148'),
  ('marketing_request', 'erp_contact_id', 'reference', 'Contact', NULL, NULL,
   'Same question as expense_claim.erp_contact_id: no contact mirror exists, so nothing can answer whether this id is still a Contact at the ERP.',
   'The healthcare professional a marketing request transfers value to (0146). Carried with hcp_name because the CRM cannot resolve it.', 'crm:0148'),
  ('marketing_request', 'erp_item_id', 'reference', 'Item', 'product_snapshot', 'erp_item_id', NULL,
   'The product a marketing request promotes (0146); budgets and the acquisition report are cut by it.', 'crm:0148'),
  ('hcp_adoption_event', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'The institution the doctor whose adoption stage was recorded is reached through (0147).', 'crm:0148'),
  ('hcp_adoption_event', 'erp_contact_id', 'reference', 'Contact', NULL, NULL,
   'Same question as visit.erp_contact_id: no contact mirror exists, so an adoption history cannot be checked against a live Contact.',
   'The healthcare professional an adoption stage is about (0147); the acquisition report counts conversions by it.', 'crm:0148'),
  ('hcp_adoption_event', 'erp_item_id', 'reference', 'Item', 'product_snapshot', 'erp_item_id', NULL,
   'The product an adoption stage is about (0147).', 'crm:0148')
ON CONFLICT (source_table, source_column) DO NOTHING;

DO $$
DECLARE
  added text[] := ARRAY['marketing_request_awaiting_decision', 'marketing_request_decided'];
  merged text[];
  missing text[];
BEGIN
  SELECT array_agg(k ORDER BY ord) INTO merged
    FROM (SELECT k, min(ord) AS ord
            FROM unnest(crm.notification_kinds() || added) WITH ORDINALITY AS u(k, ord)
           GROUP BY k) d;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION crm.notification_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT %L::text[] $f$',
    merged);
  SELECT array_agg(k) INTO missing FROM unnest(added) k WHERE k <> ALL (crm.notification_kinds());
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'crm.notification_kinds() lost %', missing;
  END IF;
END
$$;
