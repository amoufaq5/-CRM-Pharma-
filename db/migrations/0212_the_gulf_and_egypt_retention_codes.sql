-- 0212_the_gulf_and_egypt_retention_codes.sql
--
-- THE THREE RETENTION CODES THE ERP ADDED (docs/ADR-0021 §9).
--
-- 0051 takes the ERP's retention-obligation codes verbatim, so that a deletion recorded on both
-- sides of the boundary reads as one record rather than two dialects. The ERP has since added
-- three, one per jurisdiction whose e-invoices it keeps (its ADR-0538, ADR-0545):
-- `ksa_vat_einvoices_6y` (Saudi VAT Implementing Regulations, Art. 66), `uae_tax_records_5y` (the
-- UAE Tax Procedures Law) and `egy_tax_records_5y` (Egypt's Unified Tax Procedures Law No. 206 of
-- 2020, Art. 38). The service-token gate's §16 compares the two vocabularies by reading the ERP's
-- source, and its re-run found them apart. They are added here, in the ERP's order and spelling;
-- the function is widened, never narrowed, so every row it already admits it still admits.

CREATE OR REPLACE FUNCTION crm.retention_obligations()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY[
    -- The ERP's, spelled as the ERP spells them.
    'tax_records_7y',
    'medical_records_10y',
    'audit_logs_3y',
    'financial_transactions_7y',
    'anti_money_laundering_5y',
    'ksa_vat_einvoices_6y',
    'uae_tax_records_5y',
    'egy_tax_records_5y',
    'none',
    -- This CRM's.
    'drug_sample_custody',
    'deletion_evidence'
  ];
$$;
