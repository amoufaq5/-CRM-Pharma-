-- 0232_a_count_request_and_a_licence_are_subjects.sql
--
-- The three notification kinds 0180 and 0181 added are checked against their subject like every
-- other kind (docs/ADR-0023 §5, closing ADR-0018's last open item).
--
-- WHAT WAS MISSING. `sample_count_awaiting_approval`, `sample_count_adjustment_decided` and
-- `hcp_licence_expiring` were raised with no subject at all, so `crm.notification_subject_open`
-- could not be asked about them: a notice about a request still waiting for a manager pruned at the
-- normal retention horizon like a notice about something long settled, and a notice about a
-- licence that had since been renewed was kept or pruned without anybody asking whether it still
-- said something true. (ADR-0018 described this as the inbox not hiding the notice; the inbox has
-- never filtered by subject. What reads the subject is retention, and that is what this fixes.)
--
-- NOW. The three are raised naming their subject, `crm.sample_count_adjustment` or
-- `crm.hcp_licence`, and this function has a branch for each:
--
--   * a count's request is OPEN while it waits for a decision, and — after a rejection — while the
--     count it sent back is still open with no newer request, because the rep still has to recount.
--     An approval or a withdrawal settles it.
--   * a licence is OPEN while it is still one of `crm.hcp_licences_expiring` for the company's
--     warning window: not revoked, running out within the window, and with no successor. A renewal
--     that moves its end date out of the window, a successor licence, a revocation or the date
--     passing all settle it.
--
-- RESTATED WHOLE, from the version the database runs (0084), because there is no other way to
-- extend a function several migrations have touched (0062's note). `crm.notification_subject_unknown`
-- is restated with it: 0084 added two branches (`crm.sample_issue`, `crm.sample_reconciliation`)
-- without telling that list, so retention counted their notices as pointing at an unknown table.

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
    WHEN 'crm.sample_issue' THEN EXISTS (
      SELECT 1 FROM crm.sample_issue i
       WHERE i.id = p_subject_id AND i.status IN ('awaiting_lot', 'awaiting_receipt', 'disputed'))
    WHEN 'crm.sample_reconciliation' THEN EXISTS (
      SELECT 1 FROM crm.sample_reconciliation r
       WHERE r.id = p_subject_id
         AND r.difference_count > 0
         AND NOT EXISTS (SELECT 1 FROM crm.sample_reconciliation later
                          WHERE later.tenant_id = r.tenant_id
                            AND later.rep_profile_id = r.rep_profile_id
                            AND later.seq > r.seq))
    -- 0232. A request a manager still has to decide, or a rejection whose count the rep still has
    -- to recount: the count is open again and no newer request has been filed for it.
    WHEN 'crm.sample_count_adjustment' THEN EXISTS (
      SELECT 1 FROM crm.sample_count_adjustment a
       WHERE a.id = p_subject_id
         AND (a.status = 'pending'
              OR (a.status = 'rejected'
                  AND EXISTS (SELECT 1 FROM crm.sample_count c WHERE c.id = a.count_id AND c.status = 'open')
                  AND NOT EXISTS (SELECT 1 FROM crm.sample_count_adjustment later
                                   WHERE later.count_id = a.count_id AND later.requested_at > a.requested_at))))
    -- 0232. A licence still running out with nothing taking over, by the same function the warning
    -- sweep reads, at the company's own warning window.
    WHEN 'crm.hcp_licence' THEN EXISTS (
      SELECT 1 FROM crm.hcp_licence h
       WHERE h.id = p_subject_id
         AND EXISTS (
           SELECT 1 FROM crm.hcp_licences_expiring(
                    CURRENT_DATE,
                    COALESCE((SELECT p.warn_days FROM crm.hcp_licence_policy p WHERE p.tenant_id = h.tenant_id), 30)) e
            WHERE e.licence_id = h.id))
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION crm.notification_subject_unknown(p_subject_table text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_subject_table IS NOT NULL
     AND p_subject_table NOT IN ('crm.disposal_obligation', 'crm.outbox',
                                 'crm.sample_transaction', 'crm.call_plan',
                                 'crm.expense_claim', 'crm.config_proposal',
                                 'crm.referential_check_run', 'crm.sample_issue',
                                 'crm.sample_reconciliation', 'crm.sample_count_adjustment',
                                 'crm.hcp_licence');
$$;
