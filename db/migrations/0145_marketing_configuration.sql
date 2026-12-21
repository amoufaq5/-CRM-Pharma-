-- 0145_marketing_configuration.sql
--
-- What a company decides before a rep can ask for money to be spent on a doctor
-- (docs/ADR-0015): who approves a marketing request, in which currency spend is reported, the
-- exchange rates that report uses, and how much each product may spend in a period.
--
-- FOUR TABLES, ALL TENANT CONFIGURATION, ALL UNDER 0061'S ATTRIBUTION. Every write names its
-- author and a reason in `crm.config_change`; none of them is in `crm.four_eyes_rule`, because none
-- of them moves money by itself — a budget is a ceiling, an approver still has to approve, and a
-- rate changes how a report is cut. A deployment that wants two signatures on a budget adds a rule
-- row. There is NO DELETE on any of them, because 0061 records INSERT and UPDATE only and a
-- deletion would be the one change nobody signed: an approver is stood down with `active = false`,
-- a budget is retired with `active = false`, and a wrong rate is corrected by amending it.
--
-- WHY THE MARKETING APPROVERS ARE A LIST AND NOT A ROLE. `crm.rep_role` (0023) holds the two
-- administrative roles in a CHECK constraint, and a third role would mean replacing that CHECK.
-- Two pieces of work that each replace it in parallel silently drop each other's role — the
-- failure 0104 was written about for `crm.notification_kinds()`. A marketing approver is also not
-- an administrative grant in 0023's sense: it answers "whose signature releases marketing money",
-- not "who configures the tenant". So it is its own small table, appointed by an administrator,
-- with the author and reason of every appointment in the configuration log.

-- ---------------------------------------------------------------------------------------------
-- 1. The policy: one row per tenant, absent meaning every default.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.marketing_policy (
  tenant_id                    uuid PRIMARY KEY,
  -- The currency every cost figure is reported in. NULL until somebody chooses it: a report that
  -- silently picked one would add dirhams to dollars, so the cost card and the acquisition report
  -- refuse, naming this setting, until it is set.
  reporting_currency           char(3) CHECK (reporting_currency IS NULL OR reporting_currency ~ '^[A-Z]{3}$'),
  -- The approval chain. Stamped onto each request when it is filed (0146), so changing the chain
  -- never moves the goalposts for a request already in it.
  require_manager_approval     boolean NOT NULL DEFAULT true,
  require_marketing_approval   boolean NOT NULL DEFAULT true,
  -- The marketing step only when the estimate, in the reporting currency, is at or above this.
  -- NULL: always (when the step is required at all).
  marketing_approval_threshold numeric(14,2) CHECK (marketing_approval_threshold IS NULL OR marketing_approval_threshold >= 0),
  -- A request for a product with no budget covering its date is refused when this is on. Off by
  -- default: a company that has not entered budgets must still be able to ask.
  require_budget               boolean NOT NULL DEFAULT false,
  -- An optional ceiling on the value transferred to one healthcare professional in a calendar
  -- year, in the reporting currency. See ADR-0015 for what it counts.
  hcp_annual_cap               numeric(14,2) CHECK (hcp_annual_cap IS NULL OR hcp_annual_cap > 0),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  -- A chain with no step is a request nobody approves, which is a request approved by default.
  CONSTRAINT marketing_policy_has_a_step
    CHECK (require_manager_approval OR require_marketing_approval),
  -- Both figures are amounts in the reporting currency, and an amount in no currency is nothing.
  CONSTRAINT marketing_policy_amounts_need_a_currency
    CHECK ((marketing_approval_threshold IS NULL AND hcp_annual_cap IS NULL) OR reporting_currency IS NOT NULL),
  CONSTRAINT marketing_policy_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.marketing_policy');
SELECT crm.require_config_attribution('crm.marketing_policy');

-- ---------------------------------------------------------------------------------------------
-- 2. Who signs for marketing.
-- ---------------------------------------------------------------------------------------------
-- `active` has NO default on purpose: 0061 exempts an insert whose every attributable column holds
-- its declared default, and an appointment at "active by default" would be the one appointment
-- nobody signed.
CREATE TABLE crm.marketing_approver (
  tenant_id       uuid NOT NULL,
  rep_profile_id  uuid NOT NULL,
  active          boolean NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rep_profile_id),
  CONSTRAINT marketing_approver_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_approver_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.marketing_approver');
SELECT crm.require_config_attribution('crm.marketing_approver');

/** Whether a rep may sign the marketing step today. */
CREATE OR REPLACE FUNCTION crm.is_marketing_approver(p_rep_profile_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM crm.marketing_approver a
      JOIN crm.rep_profile r ON r.tenant_id = a.tenant_id AND r.id = a.rep_profile_id
     WHERE a.rep_profile_id = p_rep_profile_id AND a.active AND r.status = 'active'
  );
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Exchange rates, entered by the company.
-- ---------------------------------------------------------------------------------------------
-- The CRM holds no rates and mirrors none: the ERP's rates are not in the snapshots, and a report
-- that guessed a rate would be precise about the wrong number. So the company enters the rates it
-- wants its marketing spend reported at, each valid from a date, and an amount in a currency with
-- no rate on its day is reported as UNCONVERTED rather than converted at something.
--
-- `rate` is units of `to_currency` for one unit of `from_currency`. It has no default, so every
-- rate is a choice somebody signed.
CREATE TABLE crm.marketing_fx_rate (
  tenant_id      uuid NOT NULL,
  from_currency  char(3) NOT NULL CHECK (from_currency ~ '^[A-Z]{3}$'),
  to_currency    char(3) NOT NULL CHECK (to_currency ~ '^[A-Z]{3}$'),
  valid_from     date NOT NULL,
  rate           numeric(20,10) NOT NULL CHECK (rate > 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, from_currency, to_currency, valid_from),
  CONSTRAINT marketing_fx_rate_two_currencies CHECK (from_currency <> to_currency),
  CONSTRAINT marketing_fx_rate_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.marketing_fx_rate');
SELECT crm.require_config_attribution('crm.marketing_fx_rate');

/**
 * The rate that converts `p_from` into `p_to` on `p_on`, or NULL when there is none.
 *
 * The latest rate valid on the day, entered in that direction; failing that, the inverse of the
 * latest rate entered the other way. One currency into itself is 1. NULL is the answer a caller
 * must handle — it means "unconverted", never zero.
 *
 * Reads under the caller's tenant context; RLS confines it to the tenant's own rates.
 */
CREATE OR REPLACE FUNCTION crm.marketing_fx(p_from text, p_to text, p_on date)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_from IS NULL OR p_to IS NULL THEN NULL
    WHEN p_from = p_to THEN 1::numeric
    ELSE COALESCE(
      (SELECT r.rate FROM crm.marketing_fx_rate r
        WHERE r.from_currency = p_from AND r.to_currency = p_to AND r.valid_from <= p_on
        ORDER BY r.valid_from DESC LIMIT 1),
      (SELECT 1 / r.rate FROM crm.marketing_fx_rate r
        WHERE r.from_currency = p_to AND r.to_currency = p_from AND r.valid_from <= p_on
        ORDER BY r.valid_from DESC LIMIT 1))
  END;
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. Budgets per product, optionally per territory, per period.
-- ---------------------------------------------------------------------------------------------
-- A budget is a ceiling on what requests for one product may commit in a period. A territory
-- budget is a sub-allocation; a product-wide budget (territory NULL) covers the whole company.
-- A request draws on EVERY active budget that matches it — the territory's and the product's —
-- and is refused when either would be exceeded (ADR-0015).
--
-- No foreign key to the product snapshot, for 0094's reason: the mirror's full sweep deletes an
-- item the ERP drops, and a budget must neither block that nor be cascaded away by it.
CREATE TABLE crm.marketing_budget (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  erp_item_id   crm.erp_record_id NOT NULL,
  territory_id  uuid,
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  amount        numeric(14,2) NOT NULL CHECK (amount > 0),
  -- The currency the ceiling is stated in. Requests in another currency are converted into it at
  -- the rate valid on their date, and one that cannot be converted is refused, naming the rate.
  currency      char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketing_budget_dates CHECK (period_end >= period_start),
  -- 0015's guard rail for a cycle: a span past a year is a mistyped year.
  CONSTRAINT marketing_budget_plausible_length CHECK (period_end - period_start <= 400),
  CONSTRAINT marketing_budget_territory_id_fkey
    FOREIGN KEY (tenant_id, territory_id) REFERENCES crm.territory (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT marketing_budget_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_marketing_budget_item ON crm.marketing_budget (tenant_id, erp_item_id, period_start);

SELECT crm.apply_tenant_isolation('crm.marketing_budget');
SELECT crm.require_config_attribution('crm.marketing_budget');

/**
 * Two active budgets for the same product and territory may not overlap.
 *
 * "How much is left for this product this quarter" must have one answer. A trigger and not an
 * exclusion constraint: `EXCLUDE` over a date range wants btree_gist, which this schema does not
 * install, and a partial unique index would not express overlap anyway.
 */
CREATE OR REPLACE FUNCTION crm.marketing_budget_no_overlap()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.active AND EXISTS (
    SELECT 1 FROM crm.marketing_budget b
     WHERE b.tenant_id = NEW.tenant_id AND b.id <> NEW.id AND b.active
       AND b.erp_item_id = NEW.erp_item_id
       AND b.territory_id IS NOT DISTINCT FROM NEW.territory_id
       AND b.period_start <= NEW.period_end AND NEW.period_start <= b.period_end
  ) THEN
    RAISE EXCEPTION 'marketing-budget-overlap: an active budget for product % and this territory already covers part of % to %',
      NEW.erp_item_id, NEW.period_start, NEW.period_end
      USING ERRCODE = 'exclusion_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER marketing_budget_no_overlap
  BEFORE INSERT OR UPDATE ON crm.marketing_budget
  FOR EACH ROW EXECUTE FUNCTION crm.marketing_budget_no_overlap();

COMMENT ON TABLE crm.marketing_policy IS
  'Marketing-request policy (0145, ADR-0015): reporting currency, approval chain, threshold, budget requirement, per-HCP annual cap. Absent row = defaults.';
COMMENT ON TABLE crm.marketing_approver IS
  'Reps who may sign the marketing step of a marketing request (0145). Appointed and stood down by an administrator, attributed (0061).';
COMMENT ON TABLE crm.marketing_fx_rate IS
  'Exchange rates the company reports marketing spend at (0145). An amount with no rate on its day is reported unconverted, never guessed.';
COMMENT ON TABLE crm.marketing_budget IS
  'Marketing budget per product, optionally per territory, per period (0145). A request draws on every active budget that matches it.';
