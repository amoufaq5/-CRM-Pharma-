-- 0078_a_person_approves_the_expense_in_the_erp.sql
--
-- A posted expense claim waits for a person in the ERP to approve it (docs/ADR-0003).
--
-- WHAT WAS BROKEN. The CRM created the ERP `Expense` directly in state `approved`, because
-- `reimburse` accepts only `approved`. The ERP the owner ships refuses any create outside a
-- lifecycle's initial state (`lifecycle_state_not_initial`, CrossEngin ADR-0419), whoever
-- sends it, so every posting dead-lettered and no claim could reach reimbursement.
--
-- WHAT REPLACES IT. The create now lands in `draft`, and the CRM asks the ERP to move it
-- `draft --submit--> submitted --approve--> approved`. Each transition is an agent proposal
-- a person approves in the ERP, filed only after the previous one has executed. The claim
-- stays `posted` throughout — it HAS been handed to the ERP — and what changes is the one
-- fact this migration adds: whether the ERP record has reached `approved`.
--
-- WHY A COLUMN AND NOT A NEW CLAIM STATE. The CRM claim's own lifecycle is the CRM's
-- decisions (submitted, approved by a manager, handed over, paid); `posted` already means
-- "handed to the ERP". Whether the ERP's person has signed it off is a fact about the ERP
-- record, observed by the CRM, and the outbox rows behind it are its evidence. A new state
-- would put a second copy of the ERP's lifecycle inside the CRM's.
--
-- `erp_approved_at` is when the CRM OBSERVED the ERP's `approve` executed (or, for a claim
-- posted against an older ERP that accepted an `approved` create, when it observed that
-- delivered create). It is write-once (0044's sealed list) and it is what `reimbursed`
-- requires: the ERP's `reimburse` accepts only `approved`, so a claim marked reimbursed
-- before it would file a reimbursement the ERP can only refuse.
--
-- No back-fill: an existing posted claim is RLS-scoped data and this migration has no tenant
-- context (0032). The `expense_post` sweep sets it on its next pass, from the outbox rows.

ALTER TABLE crm.expense_claim
  ADD COLUMN erp_approved_at timestamptz;

ALTER TABLE crm.expense_claim
  ADD CONSTRAINT expense_claim_erp_approved_fields
  CHECK (erp_approved_at IS NULL OR state IN ('posted', 'reimbursed'));

-- The claims the sweep advances: posted, and not yet seen approved in the ERP.
CREATE INDEX idx_expense_claim_awaiting_erp_approval
  ON crm.expense_claim (tenant_id, posted_at)
  WHERE state = 'posted' AND erp_approved_at IS NULL;

-- 0044's requirement map, restated in full (CREATE OR REPLACE replaces the whole body).
-- One change: `reimbursed` also requires `erp_approved_at`.
CREATE OR REPLACE FUNCTION crm.expense_claim_transition_requires(p_state text)
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_state
    WHEN 'draft'      THEN ARRAY[]::text[]
    WHEN 'submitted'  THEN ARRAY['submitted_at']
    WHEN 'approved'   THEN ARRAY['submitted_at', 'approved_by']
    WHEN 'rejected'   THEN ARRAY['submitted_at', 'rejected_by']
    WHEN 'posted'     THEN ARRAY['submitted_at', 'approved_by', 'posted_at', 'erp_expense_id']
    WHEN 'reimbursed' THEN ARRAY['submitted_at', 'approved_by', 'posted_at', 'erp_expense_id',
                                 'erp_approved_at']
    ELSE NULL
  END;
$$;

-- 0044's sealed list, restated in full. `erp_approved_at` is part of the decision record:
-- once the CRM has seen the ERP approve, nothing may erase or re-date that observation.
CREATE OR REPLACE FUNCTION crm.expense_claim_sealed_columns()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['submitted_at', 'approved_at', 'approved_by', 'rejected_at', 'rejected_by',
               'posted_at', 'erp_expense_id', 'erp_journal_entry_id', 'erp_approved_at'];
$$;

-- 0066's `crm.notification_subject_open`, restated in full. One branch changes: a claim is
-- still open while it is posted and the ERP has not approved it, because that is where a
-- refused ERP approval leaves it, and the `expense_post_blocked` signal about that refusal
-- must outlive the retention prune until the claim moves on.
CREATE OR REPLACE FUNCTION crm.notification_subject_open(p_subject_table text, p_subject_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE p_subject_table
    -- A regulated disposal nobody has completed. The notification is how the rep knows.
    WHEN 'crm.disposal_obligation' THEN EXISTS (
      SELECT 1 FROM crm.disposal_obligation o
       WHERE o.id = p_subject_id AND o.status IN ('open', 'overdue'))
    -- A write the rep believes landed and never did. 0022 raises this; until the row is
    -- revived or abandoned, it is the only thing saying so.
    WHEN 'crm.outbox' THEN EXISTS (
      SELECT 1 FROM crm.outbox b
       WHERE b.id = p_subject_id AND b.state = 'dead')
    -- Material in transit: a transfer_out with no acceptance recorded against it. The
    -- same predicate `outstandingTransfers` uses, so the two cannot disagree.
    WHEN 'crm.sample_transaction' THEN EXISTS (
      SELECT 1 FROM crm.sample_transaction t
       WHERE t.id = p_subject_id AND t.kind = 'transfer_out'
         AND NOT EXISTS (SELECT 1 FROM crm.sample_transaction a WHERE a.transfer_of = t.id))
    -- A plan still waiting on an approver. `draft` is not open in this sense: nobody is
    -- waiting on a draft, and its author can see it in their own list.
    WHEN 'crm.call_plan' THEN EXISTS (
      SELECT 1 FROM crm.call_plan p
       WHERE p.id = p_subject_id AND p.status = 'submitted')
    -- A claim a rep is owed money on and the ERP has not settled: `approved` and not yet
    -- handed over (0031), or `posted` and not yet approved by a person in the ERP (0078).
    -- `reimbursed`, `rejected` and `draft` are not open.
    WHEN 'crm.expense_claim' THEN EXISTS (
      SELECT 1 FROM crm.expense_claim c
       WHERE c.id = p_subject_id
         AND (c.state = 'approved' OR (c.state = 'posted' AND c.erp_approved_at IS NULL)))
    -- 0062. Undecided means somebody still has to look at it. A withdrawn or rejected
    -- proposal is finished, and an APPROVED one is finished too — the change it authorised
    -- either landed in the same transaction or was refused by the write.
    WHEN 'crm.config_proposal' THEN EXISTS (
      SELECT 1 FROM crm.config_proposal cp
       WHERE cp.id = p_subject_id AND cp.decision IS NULL)
    -- 0066. The newest run for its reference, and still finding orphans. A later run that came
    -- back clean closes it: the fault is the live state, not the history of having reported it.
    WHEN 'crm.referential_check_run' THEN EXISTS (
      SELECT 1 FROM crm.referential_check_run r
       WHERE r.id = p_subject_id
         AND r.verdict = 'orphans'
         AND NOT EXISTS (SELECT 1 FROM crm.referential_check_run later
                          WHERE later.tenant_id = r.tenant_id
                            AND later.source_table = r.source_table
                            AND later.source_column = r.source_column
                            AND later.seq > r.seq))
    ELSE false
  END;
$$;
