-- 0080_a_claim_the_erp_refused_can_be_closed.sql
--
-- A claim a person refused in the ERP can be withdrawn, and corrected by a new claim (docs/ADR-0004).
--
-- WHAT IS BROKEN. ADR-0003's open end, in its own words: "A person rejecting a step leaves the claim
-- `posted` and refused in the ERP; there is no CRM state for 'the ERP rejected it'. Retrying files a
-- fresh request; abandoning it is an operator decision with no CRM-side route." So a claim whose
-- create, submit or approve a person in the ERP declined has exactly one way forward — ask again —
-- and when the decline was RIGHT (the wrong amount, a personal dinner, a duplicate) there is no way
-- forward at all. The claim sits `posted`, `crm.notification_subject_open` keeps the warning about it
-- alive for ever, its dead outbox row sits in two failed-writes lists for ever, and the rep cannot
-- file the corrected claim without the old one still reading as money they are owed.
--
-- WHAT REPLACES IT. A seventh state, `withdrawn`: the CRM's own decision that this claim will not be
-- paid, taken by a manager after the ERP refused it. Terminal, like `rejected` and `reimbursed`.
--
--   posted --(the ERP refused a step, and a manager closes it)--> withdrawn
--
-- WHY NOT `rejected`. `rejected` means a CRM manager declined a SUBMITTED claim: it carries no ERP
-- record, no posting, no snapshot past submit — and 0006's CHECKs say so (`approved_at` is null in
-- it). A withdrawn claim WAS approved in the CRM and WAS handed to the ERP; erasing that by reusing
-- `rejected` would make the record say a manager declined something two managers in fact approved.
-- The difference is what an auditor reads first.
--
-- WHY ONLY FROM A REFUSAL. A claim waiting for a person in the ERP has nothing wrong with it, and one
-- the ERP approved is money the company has agreed to pay. Withdrawing either would race the ERP: the
-- proposal in front of a person is still live and could be approved a minute later, leaving an
-- `approved` ERP record behind a claim the CRM says will never be paid. So the transition requires,
-- in the database, that the claim's ERP chain has STOPPED — a `dead` step row for it, nothing pending
-- or in flight, and `erp_approved_at` null — which is exactly what `erpApprovalStatus` reports as
-- `refused_in_erp`.
--
-- THE AUDIT TRAIL is three things that stay:
--   * `withdrawn_at`, `withdrawn_by`, `withdrawal_reason` on the claim, write-once (0044's sealed
--     list), the actor four-eyed against the claimant as every other decision on this table is;
--   * the claim's dead ERP rows are moved to `abandoned` in the same transaction, with a reason
--     naming the withdrawal — `abandoned` means "nobody will ever send this" (0068/0069), which is
--     now true, and it takes them out of the retry path so a stale retry cannot file a step for a
--     claim the CRM has closed;
--   * a correction is a NEW claim that names the one it corrects (`corrects_claim_id`), so the two
--     are linked in both directions and neither replaces the other.
--
-- WHY A NEW CLAIM AND NOT A RE-OPENED ONE. 0044 and 0047 hold that a decision once recorded is not
-- rewritten and that a claim's substance is frozen once it leaves draft; "a correction is a new claim"
-- has been this table's answer since 0006. Re-opening a withdrawn claim to draft would let its amount
-- change under two approvals that were given against the old amount. A correction carries its own
-- approvals, its own ERP record (the deterministic id is per claim, so it cannot collide with the
-- refused one) and its own receipt.
--
-- WHAT THE ERP KEEPS. The refused chain leaves an ERP `Expense` in `draft` (the submit was declined)
-- or `submitted` (the approve was), or none at all (the create was declined). The CRM files nothing
-- further: the ERP's `reject` would be one more proposal a person must approve, against a record a
-- person has just declined to move. The route reports which state the record was left in so a finance
-- user can reject or delete it there — ADR-0004 records this as open.

-- ---------------------------------------------------------------------------
-- 1. The state and its record.
-- ---------------------------------------------------------------------------
ALTER TABLE crm.expense_claim DROP CONSTRAINT expense_claim_state_check;
ALTER TABLE crm.expense_claim ADD CONSTRAINT expense_claim_state_check
  CHECK (state IN ('draft','submitted','approved','rejected','posted','reimbursed','withdrawn'));

ALTER TABLE crm.expense_claim
  ADD COLUMN withdrawn_at       timestamptz,
  ADD COLUMN withdrawn_by       uuid,
  ADD COLUMN withdrawal_reason  text,
  ADD COLUMN corrects_claim_id  uuid;

-- A withdrawn claim was approved and posted, so it keeps `approved_at` — 0006's pairing widened by
-- one state rather than a withdrawn row violating it.
ALTER TABLE crm.expense_claim DROP CONSTRAINT expense_claim_approved_fields;
ALTER TABLE crm.expense_claim ADD CONSTRAINT expense_claim_approved_fields
  CHECK ((state IN ('approved','posted','reimbursed','withdrawn')) = (approved_at IS NOT NULL));

-- The state and its evidence, in both directions and in separate constraints (0068's lesson: a
-- single biconditional over three columns has a hole a reason set alone slips through).
ALTER TABLE crm.expense_claim
  ADD CONSTRAINT expense_claim_withdrawn_fields
    CHECK ((state = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  ADD CONSTRAINT expense_claim_withdrawal_says_why
    CHECK ((withdrawn_at IS NULL) = (withdrawal_reason IS NULL)),
  ADD CONSTRAINT expense_claim_withdrawal_reason_shape
    CHECK (withdrawal_reason IS NULL OR length(withdrawal_reason) BETWEEN 10 AND 1000),
  ADD CONSTRAINT expense_claim_withdraw_four_eyes
    CHECK (withdrawn_by IS NULL OR withdrawn_by <> rep_profile_id),
  ADD CONSTRAINT expense_claim_correction_not_itself
    CHECK (corrects_claim_id IS NULL OR corrects_claim_id <> id);

-- Composite, like every reference in this schema since 0035/0037: a claim cannot name another
-- tenant's rep as the person who withdrew it, nor another tenant's claim as the one it corrects.
ALTER TABLE crm.expense_claim
  ADD CONSTRAINT expense_claim_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE crm.expense_claim
  ADD CONSTRAINT expense_claim_withdrawn_by_fkey
    FOREIGN KEY (tenant_id, withdrawn_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT expense_claim_corrects_claim_id_fkey
    FOREIGN KEY (tenant_id, corrects_claim_id) REFERENCES crm.expense_claim (tenant_id, id) ON DELETE RESTRICT;

-- One correction per claim. A UNIQUE constraint rather than a partial unique index: NULLs are
-- distinct, so every claim that corrects nothing is unaffected, and the shape stays the one
-- `unique-index-tenant.contract.test.ts` counts without a predicate.
ALTER TABLE crm.expense_claim
  ADD CONSTRAINT expense_claim_one_correction UNIQUE (tenant_id, corrects_claim_id);

-- ---------------------------------------------------------------------------
-- 2. 0044's three maps, restated in full (CREATE OR REPLACE replaces the whole body).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.expense_claim_transitions()
RETURNS TABLE (from_state text, to_state text)
LANGUAGE sql IMMUTABLE AS $$
  SELECT * FROM (VALUES
    ('draft'::text,     'submitted'::text),
    ('submitted',       'approved'),
    ('submitted',       'rejected'),
    ('approved',        'posted'),
    ('posted',          'reimbursed'),
    ('posted',          'withdrawn')
  ) AS t (from_state, to_state);
$$;

-- `withdrawn` inherits `posted`'s set and adds the actor. `withdrawn_at` and the reason are paired
-- with the state by the CHECKs above and so are deliberately not asked for twice (0044's rule: one
-- authority per column).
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
    WHEN 'withdrawn'  THEN ARRAY['submitted_at', 'approved_by', 'posted_at', 'erp_expense_id',
                                 'withdrawn_by']
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION crm.expense_claim_sealed_columns()
RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['submitted_at', 'approved_at', 'approved_by', 'rejected_at', 'rejected_by',
               'posted_at', 'erp_expense_id', 'erp_journal_entry_id', 'erp_approved_at',
               'withdrawn_at', 'withdrawn_by', 'withdrawal_reason', 'corrects_claim_id'];
$$;

-- ---------------------------------------------------------------------------
-- 3. Withdrawal only once the ERP chain has stopped.
-- ---------------------------------------------------------------------------
/**
 * `posted -> withdrawn` needs the ERP to have refused, and to be waiting on nothing.
 *
 * Its own trigger rather than another branch of 0044's lifecycle function, because it asks a
 * question about ANOTHER table: the lifecycle map is a statement about the claim alone and stays
 * IMMUTABLE-shaped, and the probes that walk it disable it by name.
 *
 * "Refused" is the outbox's own evidence, the same rows `decideErpApproval` reads: a `dead` row for
 * this claim's ERP `Expense`. "Waiting on nothing" is no row for it `pending` or `in_flight` — a
 * revived step is back in front of a person, and withdrawing then would race their decision.
 */
CREATE OR REPLACE FUNCTION crm.expense_claim_check_withdrawal()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'withdrawn' AND OLD.state IS DISTINCT FROM 'withdrawn' THEN
    IF OLD.erp_approved_at IS NOT NULL THEN
      RAISE EXCEPTION
        'expense-claim-withdrawal: expense claim % was approved in the ERP on %, so it is money the company has agreed to pay and cannot be withdrawn — reverse it in the ERP',
        OLD.id, OLD.erp_approved_at
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM crm.outbox o
                WHERE o.tenant_id = NEW.tenant_id
                  AND o.source_table = 'crm.expense_claim' AND o.source_id = NEW.id
                  AND o.state IN ('pending', 'in_flight')) THEN
      RAISE EXCEPTION
        'expense-claim-withdrawal: expense claim % still has an ERP write waiting to be sent or in front of a person in the ERP, so the ERP has not refused it — withdrawing now would race that decision',
        NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM crm.outbox o
                    WHERE o.tenant_id = NEW.tenant_id
                      AND o.source_table = 'crm.expense_claim' AND o.source_id = NEW.id
                      AND o.state = 'dead') THEN
      RAISE EXCEPTION
        'expense-claim-withdrawal: expense claim % has no refused ERP write, so nothing in the ERP has declined it — a claim is withdrawn only after a person in the ERP refused it',
        NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER expense_claim_check_withdrawal
  BEFORE UPDATE OF state ON crm.expense_claim
  FOR EACH ROW EXECUTE FUNCTION crm.expense_claim_check_withdrawal();

-- ---------------------------------------------------------------------------
-- 4. A correction corrects a claim that will not be paid, of the same rep.
-- ---------------------------------------------------------------------------
/**
 * The claim a correction names must be the same rep's, and finished without payment.
 *
 * Same rep: a correction is the claimant restating their own spend, and naming a colleague's claim
 * would let one rep's money be "corrected" into another's. Finished without payment: `withdrawn` or
 * `rejected`. Correcting a live claim would leave two claims for one spend, both payable.
 *
 * Read under the caller's own row security, like 0037's guards: another tenant's claim reads as
 * absent, which the composite key also refuses.
 */
CREATE OR REPLACE FUNCTION crm.expense_claim_check_correction()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original_rep   uuid;
  original_state text;
BEGIN
  IF NEW.corrects_claim_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT c.rep_profile_id, c.state INTO original_rep, original_state
    FROM crm.expense_claim c
   WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.corrects_claim_id;
  IF original_state IS NULL THEN
    RAISE EXCEPTION
      'expense-claim-correction: there is no expense claim % in this tenant to correct',
      NEW.corrects_claim_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF original_rep <> NEW.rep_profile_id THEN
    RAISE EXCEPTION
      'expense-claim-correction: expense claim % belongs to another rep, and a correction restates the claimant''s own spend',
      NEW.corrects_claim_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF original_state NOT IN ('withdrawn', 'rejected') THEN
    RAISE EXCEPTION
      'expense-claim-correction: expense claim % is %, and only a withdrawn or rejected claim can be corrected — correcting a claim that may still be paid would leave two payable claims for one spend',
      NEW.corrects_claim_id, original_state
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER expense_claim_check_correction
  BEFORE INSERT OR UPDATE OF corrects_claim_id ON crm.expense_claim
  FOR EACH ROW EXECUTE FUNCTION crm.expense_claim_check_correction();
