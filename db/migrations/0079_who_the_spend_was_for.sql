-- 0079_who_the_spend_was_for.sql
--
-- An expense claim names the account and the healthcare professional it was for (docs/ADR-0004).
--
-- WHAT IS MISSING. Pharma transparency rules (the EFPIA disclosure code, the US Sunshine Act and
-- their national equivalents) report transfers of value PER HEALTHCARE PROFESSIONAL: the dinner, the
-- congress registration, the travel paid for a named doctor. A CRM claim says how much was spent,
-- in which category and on which day, and nothing about who it was spent on. The ledger posting
-- carries the S&M account and the claimant; neither is the recipient. So a compliance officer asked
-- "what did we spend on Dr X this year" had no answer short of reading every description by hand.
--
-- WHAT THE CRM ALREADY RECORDS ABOUT AN HCP, and why this reuses it rather than inventing a third
-- vocabulary. A visit (0012) and a sample disbursement (0017) name an HCP as `erp_contact_id`, the
-- ERP Contact the person is, at an `erp_account_id`, the institution they practise at. The
-- disbursement also carries `recipient_name`, because there is no contact mirror (0066 records that
-- as an open question) and an id alone cannot be read by the person writing the report. A claim
-- gets the same three facts under the same names:
--
--   * `erp_account_id` — the account the spend related to. Validated against the rep's territory
--     ON THE DAY THE MONEY WAS SPENT (`incurred_on`), as a visit is on the day it happened: an
--     account that moved territory in July does not invalidate June's dinner.
--   * `erp_contact_id` — the healthcare professional it benefited. Requires an account, because an
--     HCP is reached through the institution the rep covers and that is the only thing the CRM can
--     check about them.
--   * `hcp_name` — who that is, in words, as the rep recorded it. Required exactly when the contact
--     is named, for `recipient_name`'s reason: a transparency report listing contact ids is a report
--     nobody can file.
--
-- ALL NULLABLE. A taxi to a hospital, a hotel for a cycle meeting, a stationery order benefit no
-- healthcare professional; forcing a name onto them would make the report list spend that was never
-- a transfer of value. The report reads only claims that name one.
--
-- FROZEN ONCE THE CLAIM LEAVES DRAFT, with the rest of its substance (0047): an approver decided on
-- a claim that said who it was for, and re-pointing it afterwards would move a transfer of value
-- from one doctor's disclosure to another's without anybody seeing it.

ALTER TABLE crm.expense_claim
  ADD COLUMN erp_account_id crm.erp_record_id,
  ADD COLUMN erp_contact_id crm.erp_record_id,
  ADD COLUMN hcp_name       text;

-- One constraint per rule, so a refusal names which rule was broken.
ALTER TABLE crm.expense_claim
  ADD CONSTRAINT expense_claim_hcp_is_named
    CHECK ((erp_contact_id IS NULL) = (hcp_name IS NULL)),
  ADD CONSTRAINT expense_claim_hcp_at_an_account
    CHECK (erp_contact_id IS NULL OR erp_account_id IS NOT NULL),
  -- Trimmed and bounded like `sample_transaction.recipient_name`, so the report cannot group one
  -- person as two because of a trailing space.
  ADD CONSTRAINT expense_claim_hcp_name_shape
    CHECK (hcp_name IS NULL OR (length(hcp_name) BETWEEN 1 AND 200 AND hcp_name = btrim(hcp_name)));

-- The report's access path: per professional, per period. Partial, because most claims name nobody.
CREATE INDEX idx_expense_claim_hcp
  ON crm.expense_claim (tenant_id, erp_contact_id, incurred_on)
  WHERE erp_contact_id IS NOT NULL;

/**
 * A claim may name only an account its rep covered on the day the money was spent.
 *
 * 0013's rule for a visit, applied to a claim. Checked on INSERT and whenever any of the three
 * facts it depends on moves — the substance freeze (0047) already stops all three moving once the
 * claim has left draft, so in practice this fires while a rep is still writing the claim.
 *
 * Named `vet_account` and not `check_account` on purpose: Postgres fires same-event triggers in name
 * order, and this must sort AFTER `freeze_substance`. An approved claim whose account someone tries
 * to change is a substance edit and must be refused as one — not reported as "the rep did not cover
 * that account", which would invite the writer to pick a covered account and try again.
 */
CREATE OR REPLACE FUNCTION crm.expense_claim_vet_account()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.erp_account_id IS NOT NULL
     AND NOT crm.rep_can_see_account(NEW.rep_profile_id, NEW.erp_account_id::text, NEW.incurred_on) THEN
    RAISE EXCEPTION
      'expense-claim-account: rep % did not cover account % on % — a claim can name only an account in the rep''s territory on the day the money was spent',
      NEW.rep_profile_id, NEW.erp_account_id, NEW.incurred_on
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER expense_claim_vet_account
  BEFORE INSERT OR UPDATE OF erp_account_id, rep_profile_id, incurred_on ON crm.expense_claim
  FOR EACH ROW EXECUTE FUNCTION crm.expense_claim_vet_account();

-- 0047's frozen list, restated in full (CREATE OR REPLACE replaces the whole body). Three
-- additions: who the spend was for is part of what an approver read.
CREATE OR REPLACE FUNCTION crm.expense_claim_frozen_columns()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['rep_profile_id', 'crm_category', 'amount', 'currency', 'incurred_on',
               'description', 'receipt_url', 'erp_ledger_account_code',
               'erp_cost_center_code', 'erp_account_id', 'erp_contact_id', 'hcp_name'];
$$;

-- 0066's register: every `crm.erp_record_id` column is declared, or
-- `crm.unregistered_erp_references()` stops being empty.
INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('expense_claim', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'The account an expense claim was spent in relation to. Nullable — most spend benefits no account — and checked against the rep''s territory on the day it was incurred, so an orphan is an ERP deletion nobody told us about.',
   'crm:0079'),
  ('expense_claim', 'erp_contact_id', 'reference', 'Contact', NULL, NULL,
   'Same question as visit.erp_contact_id: no contact mirror exists, so nothing can answer whether this id is still a Contact at the ERP — and here it is what a transparency report groups by.',
   'The healthcare professional an expense benefited, as named by the rep. Carried with hcp_name because the CRM cannot resolve it.',
   'crm:0079');
