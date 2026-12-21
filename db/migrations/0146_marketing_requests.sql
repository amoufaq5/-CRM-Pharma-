-- 0146_marketing_requests.sql
--
-- A rep asks for marketing money to be spent on a named doctor (docs/ADR-0015).
--
-- WHAT IS BEING RECORDED. A congress sponsorship, a CME meeting, a speaker programme, printed
-- materials, extra samples: each is a TRANSFER OF VALUE to a healthcare professional, which pharma
-- transparency rules (the EFPIA disclosure code, the US Sunshine Act and their national
-- equivalents) report per professional, per year, per category. So the request names the doctor
-- the way an expense claim does since 0079 — the ERP Contact id, the account they practise at, and
-- their name in words — and carries the three facts a disclosure needs beyond the amount: its
-- category, whom it was paid to, and the professional's country of practice.
--
-- THE LIFECYCLE.
--
--     submitted --(each required step approves)--> approved --(actual cost)--> completed
--         |  \                                        |
--         |   `--(any step refuses)--> refused        `--(requester)--> cancelled
--         `--(requester)--> cancelled
--
-- There is no draft. A request is filed complete or not at all; the field app keeps a half-typed
-- form as a form draft on the phone (app/draft.ts), which is where an unfinished thought belongs.
--
-- THE APPROVAL CHAIN IS STAMPED, NOT LOOKED UP. `required_steps` is computed by the database from
-- the tenant's policy (0145) at the moment of filing and frozen with the rest of the request.
-- Re-reading the policy at each step would let an administrator who removes the marketing step
-- release requests a manager had only half-approved, and one who adds it strand requests a
-- marketing approver was never told about.
--
-- FOUR EYES, IN THE SCHEMA. No step is decided by the requester, and the marketing step is not
-- decided by whoever decided the manager step — two steps signed by one person are one signature.
-- The same rule 0015 states for a call plan and 0044 for a claim, as CHECKs, so the psql prompt is
-- held to it as firmly as the route.
--
-- FROZEN ONCE FILED. Everything an approver read is immutable: the doctor, the product, the type,
-- the date, the estimate and the justification. A request that needs changing is cancelled and
-- filed again, so the approval in the record is always an approval of what the record says.

CREATE TABLE crm.marketing_request (
  -- The caller may mint it, so a retried POST from a phone collapses into the same row.
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL,
  -- Who asked. The approval steps are judged against this person.
  rep_profile_id        uuid NOT NULL,

  -- The doctor, as 0079 names one: the ERP Contact, the institution the rep reaches them through,
  -- and the name a report can be read by.
  erp_account_id        crm.erp_record_id NOT NULL,
  erp_contact_id        crm.erp_record_id NOT NULL,
  hcp_name              text NOT NULL CHECK (length(hcp_name) BETWEEN 1 AND 200 AND hcp_name = btrim(hcp_name)),
  -- The product the spend promotes. Budgets and the acquisition report are per product.
  erp_item_id           crm.erp_record_id NOT NULL,
  -- The territory the account was in on the day of filing, stamped by the database. Territory
  -- budgets and the report's territory breakdown read this, so a later re-territorialisation does
  -- not move spend that was approved against the old one.
  territory_id          uuid,
  -- Optional: the visit this request came out of. Must be the requester's, at the same account.
  visit_id              uuid,

  request_type          text NOT NULL CHECK (request_type IN (
                          'congress_sponsorship',  -- a congress or conference: registration, travel, stay
                          'cme_meeting',           -- a CME or medical meeting the company organises or funds
                          'speaker_programme',     -- the doctor speaks for the company: a fee for service
                          'materials',             -- promotional or educational materials
                          'extra_samples',         -- samples beyond the call plan's allocation
                          'other')),
  planned_on            date NOT NULL,
  estimated_cost        numeric(14,2) NOT NULL CHECK (estimated_cost > 0),
  currency              char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  justification         text NOT NULL CHECK (length(btrim(justification)) BETWEEN 10 AND 2000),

  -- Transfer-of-value facts (ADR-0015 §3). The category follows the EFPIA disclosure template's
  -- columns, which most national codes copy; `paid_to` says whether the money went to the doctor,
  -- to their institution on the doctor's behalf, or to a third party (a congress organiser, a
  -- travel agency) — all three are disclosed against the doctor, and a report must say which.
  tov_category          text NOT NULL CHECK (tov_category IN (
                          'donation_grant',
                          'event_registration',
                          'event_travel_accommodation',
                          'event_sponsorship',
                          'fee_for_service',
                          'fee_for_service_expenses',
                          'other')),
  paid_to               text NOT NULL DEFAULT 'third_party' CHECK (paid_to IN ('hcp', 'hco', 'third_party')),
  -- Country of principal practice, ISO 3166-1 alpha-2. Disclosure is filed per country.
  hcp_country           char(2) CHECK (hcp_country IS NULL OR hcp_country ~ '^[A-Z]{2}$'),

  -- Stamped by the database at filing from `crm.marketing_policy` (0145). Never empty.
  required_steps        text[] NOT NULL,

  state                 text NOT NULL DEFAULT 'submitted'
                          CHECK (state IN ('submitted', 'approved', 'refused', 'cancelled', 'completed')),

  manager_decided_by    uuid,
  manager_decided_at    timestamptz,
  manager_note          text CHECK (manager_note IS NULL OR length(manager_note) BETWEEN 1 AND 1000),
  marketing_decided_by  uuid,
  marketing_decided_at  timestamptz,
  marketing_note        text CHECK (marketing_note IS NULL OR length(marketing_note) BETWEEN 1 AND 1000),

  refused_by            uuid,
  refused_at            timestamptz,
  refused_step          text CHECK (refused_step IS NULL OR refused_step IN ('manager', 'marketing')),
  refusal_reason        text CHECK (refusal_reason IS NULL OR length(btrim(refusal_reason)) BETWEEN 10 AND 1000),

  cancelled_at          timestamptz,
  cancellation_reason   text CHECK (cancellation_reason IS NULL OR length(btrim(cancellation_reason)) BETWEEN 3 AND 1000),

  -- What it actually cost, once it happened. In its own currency: a congress billed in euros is
  -- recorded in euros and converted at report time, never at entry.
  actual_cost           numeric(14,2) CHECK (actual_cost IS NULL OR actual_cost >= 0),
  actual_currency       char(3) CHECK (actual_currency IS NULL OR actual_currency ~ '^[A-Z]{3}$'),
  actual_on             date,
  actual_recorded_by    uuid,
  actual_recorded_at    timestamptz,
  -- Optional evidence. When the rep paid it and claimed it back, the expense claim (0006) IS the
  -- record of the payment, with its receipt attached (0033): naming it here takes the amount, the
  -- currency and the date from the claim, and the cost-per-doctor read counts the spend once —
  -- here, and not again as an expense. Otherwise a free-text reference (an invoice number).
  expense_claim_id      uuid,
  actual_reference      text CHECK (actual_reference IS NULL OR length(btrim(actual_reference)) BETWEEN 1 AND 200),

  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  -- Whose turn it is, derived so the approval queue is an index scan and never disagrees with the
  -- columns it is derived from. NULL when the request is waiting on nobody.
  pending_step          text GENERATED ALWAYS AS (
                          CASE
                            WHEN state <> 'submitted' THEN NULL
                            WHEN 'manager' = ANY (required_steps) AND manager_decided_at IS NULL THEN 'manager'
                            WHEN 'marketing' = ANY (required_steps) AND marketing_decided_at IS NULL THEN 'marketing'
                          END) STORED,

  -- One request per claim: a claim settles one transfer of value, and counting it twice is the
  -- double-count the link exists to prevent.
  CONSTRAINT marketing_request_expense_claim_key UNIQUE (tenant_id, expense_claim_id),

  CONSTRAINT marketing_request_steps_known
    CHECK (cardinality(required_steps) >= 1 AND required_steps <@ ARRAY['manager', 'marketing']::text[]),

  -- (a) <= (b) is implication, as in 0015.
  CONSTRAINT marketing_request_manager_pair
    CHECK ((manager_decided_by IS NULL) = (manager_decided_at IS NULL)),
  CONSTRAINT marketing_request_marketing_pair
    CHECK ((marketing_decided_by IS NULL) = (marketing_decided_at IS NULL)),
  CONSTRAINT marketing_request_manager_only_if_required
    CHECK (manager_decided_at IS NULL OR 'manager' = ANY (required_steps)),
  CONSTRAINT marketing_request_marketing_only_if_required
    CHECK (marketing_decided_at IS NULL OR 'marketing' = ANY (required_steps)),

  -- FOUR EYES.
  CONSTRAINT marketing_request_four_eyes_manager
    CHECK (manager_decided_by IS NULL OR manager_decided_by <> rep_profile_id),
  CONSTRAINT marketing_request_four_eyes_marketing
    CHECK (marketing_decided_by IS NULL OR (marketing_decided_by <> rep_profile_id
                                            AND marketing_decided_by IS DISTINCT FROM manager_decided_by)),
  CONSTRAINT marketing_request_four_eyes_refusal
    CHECK (refused_by IS NULL OR refused_by <> rep_profile_id),

  -- A state and the fields it asserts cannot disagree.
  CONSTRAINT marketing_request_approved_pair
    CHECK ((state IN ('approved', 'completed')) <=
           (('manager' <> ALL (required_steps) OR manager_decided_at IS NOT NULL)
            AND ('marketing' <> ALL (required_steps) OR marketing_decided_at IS NOT NULL))),
  CONSTRAINT marketing_request_refused_pair
    CHECK ((state = 'refused') = (refused_at IS NOT NULL AND refused_by IS NOT NULL
                                  AND refused_step IS NOT NULL AND refusal_reason IS NOT NULL)),
  CONSTRAINT marketing_request_cancelled_pair
    CHECK ((state = 'cancelled') = (cancelled_at IS NOT NULL AND cancellation_reason IS NOT NULL)),
  CONSTRAINT marketing_request_actual_pair
    CHECK ((state = 'completed') = (actual_cost IS NOT NULL AND actual_currency IS NOT NULL AND actual_on IS NOT NULL
                                    AND actual_recorded_by IS NOT NULL AND actual_recorded_at IS NOT NULL)),
  CONSTRAINT marketing_request_evidence_only_when_completed
    CHECK (state = 'completed' OR (expense_claim_id IS NULL AND actual_reference IS NULL)),

  CONSTRAINT marketing_request_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_request_territory_id_fkey
    FOREIGN KEY (tenant_id, territory_id) REFERENCES crm.territory (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_request_visit_id_fkey
    FOREIGN KEY (tenant_id, visit_id) REFERENCES crm.visit (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_request_manager_decided_by_fkey
    FOREIGN KEY (tenant_id, manager_decided_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_request_marketing_decided_by_fkey
    FOREIGN KEY (tenant_id, marketing_decided_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_request_refused_by_fkey
    FOREIGN KEY (tenant_id, refused_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_request_actual_recorded_by_fkey
    FOREIGN KEY (tenant_id, actual_recorded_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_request_expense_claim_id_fkey
    FOREIGN KEY (tenant_id, expense_claim_id) REFERENCES crm.expense_claim (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_request_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_marketing_request_rep     ON crm.marketing_request (tenant_id, rep_profile_id, created_at DESC);
CREATE INDEX idx_marketing_request_hcp     ON crm.marketing_request (tenant_id, erp_contact_id, planned_on);
CREATE INDEX idx_marketing_request_item    ON crm.marketing_request (tenant_id, erp_item_id, planned_on);
CREATE INDEX idx_marketing_request_pending ON crm.marketing_request (tenant_id, pending_step) WHERE pending_step IS NOT NULL;

SELECT crm.apply_tenant_isolation('crm.marketing_request');

/**
 * A request at filing: the rep covers the account today, the visit is theirs, and the chain is
 * stamped from the policy.
 *
 * Today and not on `planned_on`: a congress next spring is asked for now, by the rep who covers the
 * doctor now, and the account's territory next spring is unknown.
 */
CREATE OR REPLACE FUNCTION crm.marketing_request_file()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pol         crm.marketing_policy%ROWTYPE;
  estimate    numeric;
  steps       text[] := ARRAY[]::text[];
BEGIN
  IF NEW.state <> 'submitted'
     OR NEW.manager_decided_at IS NOT NULL OR NEW.marketing_decided_at IS NOT NULL
     OR NEW.refused_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NEW.actual_cost IS NOT NULL THEN
    RAISE EXCEPTION 'marketing-request-born-decided: a marketing request is filed submitted, with no decision and no actual cost'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT crm.rep_can_see_account(NEW.rep_profile_id, NEW.erp_account_id::text, CURRENT_DATE) THEN
    RAISE EXCEPTION 'marketing-request-account: rep % does not cover account % today — a request can name only a doctor at an account in the rep''s territory',
      NEW.rep_profile_id, NEW.erp_account_id
      USING ERRCODE = 'check_violation';
  END IF;

  -- The territory of the account today. One territory per account per day (0010's no-overlap).
  SELECT aa.territory_id INTO NEW.territory_id
    FROM crm.account_assignment aa
   WHERE aa.tenant_id = NEW.tenant_id AND aa.erp_account_id = NEW.erp_account_id
     AND aa.valid_from <= CURRENT_DATE AND (aa.valid_to IS NULL OR aa.valid_to > CURRENT_DATE)
   LIMIT 1;

  IF NEW.visit_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM crm.visit v
     WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.visit_id
       AND v.rep_profile_id = NEW.rep_profile_id AND v.erp_account_id = NEW.erp_account_id
       AND (v.erp_contact_id IS NULL OR v.erp_contact_id = NEW.erp_contact_id)
  ) THEN
    RAISE EXCEPTION 'marketing-request-visit: visit % is not the requester''s visit to this doctor''s account', NEW.visit_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO pol FROM crm.marketing_policy WHERE tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN
    pol.require_manager_approval := true;
    pol.require_marketing_approval := true;
  END IF;
  IF pol.require_manager_approval THEN
    steps := steps || 'manager'::text;
  END IF;
  IF pol.require_marketing_approval THEN
    IF pol.marketing_approval_threshold IS NULL THEN
      steps := steps || 'marketing'::text;
    ELSE
      estimate := NEW.estimated_cost * crm.marketing_fx(NEW.currency, pol.reporting_currency, CURRENT_DATE);
      -- An estimate that cannot be converted is not known to be under the threshold, so marketing
      -- signs it: failing open here would let a currency nobody entered a rate for skip a step.
      IF estimate IS NULL OR estimate >= pol.marketing_approval_threshold THEN
        steps := steps || 'marketing'::text;
      END IF;
    END IF;
  END IF;
  -- The threshold can take the only step away; then a manager signs, whatever the policy said.
  IF cardinality(steps) = 0 THEN
    steps := ARRAY['manager'];
  END IF;
  NEW.required_steps := steps;
  NEW.created_at := now();
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER marketing_request_file
  BEFORE INSERT ON crm.marketing_request
  FOR EACH ROW EXECUTE FUNCTION crm.marketing_request_file();

/**
 * Every change after filing: the transition is one the lifecycle allows, the substance has not
 * moved, a step is decided once and in order, and an expense claim named as the evidence is one
 * that paid for this doctor.
 */
CREATE OR REPLACE FUNCTION crm.marketing_request_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  claim record;
BEGIN
  IF ROW(NEW.rep_profile_id, NEW.erp_account_id, NEW.erp_contact_id, NEW.hcp_name, NEW.erp_item_id,
         NEW.territory_id, NEW.visit_id, NEW.request_type, NEW.planned_on, NEW.estimated_cost,
         NEW.currency, NEW.justification, NEW.tov_category, NEW.paid_to, NEW.hcp_country,
         NEW.required_steps, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.rep_profile_id, OLD.erp_account_id, OLD.erp_contact_id, OLD.hcp_name, OLD.erp_item_id,
         OLD.territory_id, OLD.visit_id, OLD.request_type, OLD.planned_on, OLD.estimated_cost,
         OLD.currency, OLD.justification, OLD.tov_category, OLD.paid_to, OLD.hcp_country,
         OLD.required_steps, OLD.created_at) THEN
    RAISE EXCEPTION 'marketing-request-frozen: request % was approved as filed — cancel it and file another', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.state IN ('refused', 'cancelled', 'completed') THEN
    RAISE EXCEPTION 'marketing-request-closed: request % is % and does not change', OLD.id, OLD.state
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.state <> OLD.state AND NOT (
       (OLD.state = 'submitted' AND NEW.state IN ('approved', 'refused', 'cancelled'))
    OR (OLD.state = 'approved'  AND NEW.state IN ('completed', 'cancelled'))) THEN
    RAISE EXCEPTION 'marketing-request-transition: request % cannot move from % to %', OLD.id, OLD.state, NEW.state
      USING ERRCODE = 'check_violation';
  END IF;

  -- A decision once recorded is not rewritten.
  IF (OLD.manager_decided_at IS NOT NULL AND ROW(NEW.manager_decided_by, NEW.manager_decided_at, NEW.manager_note)
        IS DISTINCT FROM ROW(OLD.manager_decided_by, OLD.manager_decided_at, OLD.manager_note))
     OR (OLD.marketing_decided_at IS NOT NULL AND ROW(NEW.marketing_decided_by, NEW.marketing_decided_at, NEW.marketing_note)
        IS DISTINCT FROM ROW(OLD.marketing_decided_by, OLD.marketing_decided_at, OLD.marketing_note)) THEN
    RAISE EXCEPTION 'marketing-request-decided: a step of request % has already been decided', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  -- In order: when both steps are required, marketing decides after the manager.
  IF NEW.marketing_decided_at IS NOT NULL AND OLD.marketing_decided_at IS NULL
     AND 'manager' = ANY (NEW.required_steps) AND NEW.manager_decided_at IS NULL THEN
    RAISE EXCEPTION 'marketing-request-order: request % waits for the manager before marketing', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'refused' AND OLD.state <> 'refused' AND NEW.refused_step IS DISTINCT FROM OLD.pending_step THEN
    RAISE EXCEPTION 'marketing-request-order: request % is waiting for the % step, not %', OLD.id, OLD.pending_step, NEW.refused_step
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.state = 'completed' AND OLD.state <> 'completed' THEN
    IF NEW.actual_on > CURRENT_DATE THEN
      RAISE EXCEPTION 'marketing-request-actual-future: the actual cost of request % is recorded once it has been spent, not before (%)',
        OLD.id, NEW.actual_on USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.expense_claim_id IS NOT NULL THEN
      SELECT c.amount, c.currency, c.incurred_on, c.state, c.erp_contact_id INTO claim
        FROM crm.expense_claim c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.expense_claim_id;
      IF NOT FOUND OR claim.erp_contact_id IS DISTINCT FROM NEW.erp_contact_id
         OR claim.state NOT IN ('approved', 'posted', 'reimbursed') THEN
        RAISE EXCEPTION 'marketing-request-claim: expense claim % does not name this doctor, or the company has not agreed to bear it', NEW.expense_claim_id
          USING ERRCODE = 'check_violation';
      END IF;
      -- The claim is the record of what was paid, so it is what the request says was paid.
      NEW.actual_cost := claim.amount;
      NEW.actual_currency := claim.currency;
      NEW.actual_on := claim.incurred_on;
    END IF;
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER marketing_request_guard
  BEFORE UPDATE ON crm.marketing_request
  FOR EACH ROW EXECUTE FUNCTION crm.marketing_request_guard();

/**
 * A request is a record of a decision about money. Nothing deletes one — except the erasure of the
 * whole tenant (0051/0052), which runs only once the ERP has deleted the company and is the one
 * DELETE this register (0148) says the table answers to.
 */
CREATE OR REPLACE FUNCTION crm.marketing_request_no_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM crm.tenant t WHERE t.tenant_id = OLD.tenant_id AND t.status = 'erp_deleted') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'crm.marketing_request is not deleted: cancel it instead (id %)', OLD.id
    USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER marketing_request_no_delete
  BEFORE DELETE ON crm.marketing_request
  FOR EACH ROW EXECUTE FUNCTION crm.marketing_request_no_delete();

/**
 * What a request is worth, in `p_currency`, for budgets and caps: the actual cost when recorded,
 * otherwise the estimate. NULL when it cannot be converted, which a caller must report rather than
 * read as zero.
 */
CREATE OR REPLACE FUNCTION crm.marketing_request_value(r crm.marketing_request, p_currency text)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN r.actual_cost IS NOT NULL THEN r.actual_cost * crm.marketing_fx(r.actual_currency, p_currency, r.actual_on)
    ELSE r.estimated_cost * crm.marketing_fx(r.currency, p_currency, r.planned_on)
  END;
$$;

COMMENT ON TABLE crm.marketing_request IS
  'A rep''s request for marketing spend on a named doctor (0146, ADR-0015): manager then marketing approval (four-eyed), budgets, actual cost, transfer-of-value facts. Frozen once filed; never deleted.';
