-- 0191_the_erp_rates_reach_the_crm.sql
--
-- The ERP's exchange rates are mirrored, every conversion can say which rate it used, and the
-- marketing threshold is judged at the planned date's rate (docs/ADR-0019 §2–§3, closing two of
-- ADR-0015's open items).
--
-- WHAT WAS BROKEN.
--
--   1. The marketing-approval threshold converted a request's estimate at TODAY's rate
--      (`crm.marketing_fx(…, CURRENT_DATE)` in 0146's filing trigger), while every other figure
--      about the same request — the budget it draws on, the doctor's annual cap — converts it at the
--      planned date. A congress in nine months was judged against a rate the request would never be
--      reported at, and whether marketing signed depended on the day the rep pressed the button.
--   2. The CRM held no rates at all. 0145 said why: "the ERP's rates are not in the snapshots", so
--      the company typed in the rates it wanted, and a company that never did saw every foreign
--      amount UNCONVERTED although its own ERP posts every foreign invoice at a dated rate.
--
-- WHAT THIS DOES.
--
--   * Two mirrors, filled by the snapshot refresher like the other five: `crm.currency_snapshot`
--     (the ERP's `Currency` — the id and the ISO code) and `crm.exchange_rate_snapshot` (the ERP's
--     `ExchangeRate` — from, to, type, date, rate, source). Two because the ERP names currencies on a
--     rate by record id, not by code; the code is what every CRM amount carries. `erp_viewer`, which
--     the CRM's agent holds, lists both.
--   * `crm.fx_quote(from, to, on)`: THE rate for a conversion on a day, with WHERE it came from and
--     the DATE of the rate used. The latest rate on or before the day, from either source, in either
--     direction (an inverse is 1 / rate). On a tie of dates the ERP's rate beats the company's own
--     (the ERP is the system of record for money; a company-entered rate fills a pair or a date the
--     ERP does not have), a direct rate beats an inverse one, a `manual` ERP rate beats a published
--     one, and a `spot` rate beats the other types. A day in the future therefore gets the latest
--     rate there is, and `rate_on` says how old it is.
--   * `crm.marketing_fx` keeps its signature and now answers from `crm.fx_quote`, so the budget, the
--     cap, the cost card and the report all see the ERP's rates without each being rewritten.
--   * The filing trigger converts the estimate at the PLANNED date and stamps what it used on the
--     request: the estimate in the reporting currency, the rate, its date and its source. A planned
--     date in the future uses the latest rate, and the request says so (its rate date is before its
--     planned date). Frozen with the rest of the request.

-- ---------------------------------------------------------------------------------------------
-- 1. The mirrors.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.currency_snapshot (
  tenant_id         uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  erp_currency_id   crm.erp_record_id NOT NULL,
  -- Required and unique at the ERP. Not CHECKed to three letters here: the mirror records what the
  -- ERP says, and a rate naming a currency whose code is not ISO is simply never matched.
  code              text NOT NULL,
  name              text,
  decimal_places    integer,
  is_active         boolean,
  erp_updated_at    timestamptz,
  synced_at         timestamptz NOT NULL DEFAULT now(),
  sync_token        uuid,
  PRIMARY KEY (tenant_id, erp_currency_id)
);

CREATE INDEX idx_currency_snapshot_code ON crm.currency_snapshot (tenant_id, code);
SELECT crm.apply_tenant_isolation('crm.currency_snapshot');

CREATE TABLE crm.exchange_rate_snapshot (
  tenant_id              uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  erp_exchange_rate_id   crm.erp_record_id NOT NULL,
  from_currency_id       crm.erp_record_id NOT NULL,
  to_currency_id         crm.erp_record_id NOT NULL,
  rate_type              text,
  rate_date              date NOT NULL,
  -- Units of `to` for one unit of `from`, as the ERP stores it.
  rate                   numeric(20,10) NOT NULL CHECK (rate > 0),
  source                 text,
  erp_updated_at         timestamptz,
  synced_at              timestamptz NOT NULL DEFAULT now(),
  sync_token             uuid,
  PRIMARY KEY (tenant_id, erp_exchange_rate_id)
);

CREATE INDEX idx_exchange_rate_snapshot_pair
  ON crm.exchange_rate_snapshot (tenant_id, from_currency_id, to_currency_id, rate_date DESC);
SELECT crm.apply_tenant_isolation('crm.exchange_rate_snapshot');

COMMENT ON TABLE crm.currency_snapshot IS
  'Mirror of the ERP''s Currency: id, ISO code, name, decimal places, active (0191, ADR-0019). What turns a rate''s currency ids into the codes CRM amounts carry.';
COMMENT ON TABLE crm.exchange_rate_snapshot IS
  'Mirror of the ERP''s ExchangeRate (0191, ADR-0019). Read by crm.fx_quote, which every marketing conversion goes through.';

-- ---------------------------------------------------------------------------------------------
-- 2. The rate for a day, and where it came from.
-- ---------------------------------------------------------------------------------------------
/**
 * The rate converting `p_from` into `p_to` on `p_on`: at most one row of (rate, source, rate_on),
 * none when no rate exists on or before the day. `source` is `same` (one currency into itself,
 * rate 1, dated the day asked), `erp` (the ERP's mirrored rates) or `company` (the rates the company
 * entered under Marketing settings, 0145). See the header for the order.
 *
 * Reads under the caller's tenant context; RLS confines every table it reads to the tenant.
 */
CREATE OR REPLACE FUNCTION crm.fx_quote(p_from text, p_to text, p_on date)
RETURNS TABLE (rate numeric, source text, rate_on date)
LANGUAGE sql STABLE AS $$
  SELECT q.rate, q.source, q.rate_on
    FROM (
      SELECT 1::numeric AS rate, 'same'::text AS source, p_on AS rate_on,
             0 AS source_rank, 0 AS direction_rank, 0 AS origin_rank, 0 AS type_rank, ''::text AS tiebreak
       WHERE p_from IS NOT NULL AND p_from = p_to
      UNION ALL
      SELECT CASE WHEN fc.code = p_from THEN x.rate ELSE 1 / x.rate END,
             'erp', x.rate_date,
             1,
             CASE WHEN fc.code = p_from THEN 0 ELSE 1 END,
             CASE x.source WHEN 'manual' THEN 0 WHEN 'peg' THEN 2 ELSE 1 END,
             CASE x.rate_type WHEN 'spot' THEN 0 ELSE 1 END,
             x.erp_exchange_rate_id::text
        FROM crm.exchange_rate_snapshot x
        JOIN crm.currency_snapshot fc ON fc.tenant_id = x.tenant_id AND fc.erp_currency_id = x.from_currency_id
        JOIN crm.currency_snapshot tc ON tc.tenant_id = x.tenant_id AND tc.erp_currency_id = x.to_currency_id
       WHERE p_from IS NOT NULL AND p_to IS NOT NULL AND p_from <> p_to
         AND x.rate_date <= p_on
         AND ((fc.code = p_from AND tc.code = p_to) OR (fc.code = p_to AND tc.code = p_from))
      UNION ALL
      SELECT CASE WHEN r.from_currency = p_from THEN r.rate ELSE 1 / r.rate END,
             'company', r.valid_from,
             2,
             CASE WHEN r.from_currency = p_from THEN 0 ELSE 1 END,
             0, 0, ''
        FROM crm.marketing_fx_rate r
       WHERE p_from IS NOT NULL AND p_to IS NOT NULL AND p_from <> p_to
         AND r.valid_from <= p_on
         AND ((r.from_currency = p_from AND r.to_currency = p_to) OR (r.from_currency = p_to AND r.to_currency = p_from))
    ) q
   ORDER BY q.source_rank = 0 DESC, q.rate_on DESC, q.source_rank, q.direction_rank, q.origin_rank, q.type_rank, q.tiebreak
   LIMIT 1;
$$;

/**
 * Kept for every caller written against 0145: the rate only, NULL meaning "unconverted", never zero.
 * Now answered by `crm.fx_quote`, so the ERP's mirrored rates count everywhere a rate is read.
 */
CREATE OR REPLACE FUNCTION crm.marketing_fx(p_from text, p_to text, p_on date)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT q.rate FROM crm.fx_quote(p_from, p_to, p_on) q;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. The threshold, at the planned date, stamped.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.marketing_request
  ADD COLUMN threshold_estimate     numeric(14,2),
  ADD COLUMN threshold_rate         numeric(20,10) CHECK (threshold_rate IS NULL OR threshold_rate > 0),
  ADD COLUMN threshold_rate_on      date,
  ADD COLUMN threshold_rate_source  text CHECK (threshold_rate_source IS NULL OR threshold_rate_source IN ('same', 'erp', 'company')),
  ADD CONSTRAINT marketing_request_threshold_rate_whole
    CHECK ((threshold_rate IS NULL) = (threshold_rate_on IS NULL)
       AND (threshold_rate IS NULL) = (threshold_rate_source IS NULL)
       AND (threshold_rate IS NULL) = (threshold_estimate IS NULL));

CREATE OR REPLACE FUNCTION crm.marketing_request_file()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pol         crm.marketing_policy%ROWTYPE;
  quote       record;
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

  -- Whatever a caller put in the threshold columns is replaced: they record what the database used.
  NEW.threshold_estimate := NULL;
  NEW.threshold_rate := NULL;
  NEW.threshold_rate_on := NULL;
  NEW.threshold_rate_source := NULL;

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
      -- At the PLANNED date (0191): the date the budget and the cap convert this request at. A date
      -- in the future gets the latest rate there is, and the stamped rate date says how old it is.
      SELECT * INTO quote FROM crm.fx_quote(NEW.currency, pol.reporting_currency, NEW.planned_on);
      IF FOUND THEN
        NEW.threshold_rate := quote.rate;
        NEW.threshold_rate_on := quote.rate_on;
        NEW.threshold_rate_source := quote.source;
        NEW.threshold_estimate := round(NEW.estimated_cost * quote.rate, 2);
      END IF;
      -- An estimate that cannot be converted is not known to be under the threshold, so marketing
      -- signs it: failing open here would let a currency nobody entered a rate for skip a step.
      IF NEW.threshold_estimate IS NULL OR NEW.threshold_estimate >= pol.marketing_approval_threshold THEN
        steps := steps || 'marketing'::text;
      END IF;
    END IF;
  END IF;
  IF cardinality(steps) = 0 THEN
    steps := ARRAY['manager'];
  END IF;
  NEW.required_steps := steps;
  NEW.created_at := now();
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

/** The threshold stamp is part of what the approvers read, so it is frozen like the rest (0146). */
CREATE OR REPLACE FUNCTION crm.marketing_request_threshold_frozen()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.threshold_estimate, NEW.threshold_rate, NEW.threshold_rate_on, NEW.threshold_rate_source)
     IS DISTINCT FROM
     ROW(OLD.threshold_estimate, OLD.threshold_rate, OLD.threshold_rate_on, OLD.threshold_rate_source) THEN
    RAISE EXCEPTION 'marketing-request-frozen: the rate the threshold was judged at is fixed when the request is filed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER marketing_request_threshold_frozen
  BEFORE UPDATE ON crm.marketing_request
  FOR EACH ROW EXECUTE FUNCTION crm.marketing_request_threshold_frozen();

-- ---------------------------------------------------------------------------------------------
-- 4. The registers every new table and ERP id answers to (0051, 0066).
-- ---------------------------------------------------------------------------------------------
INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('currency_snapshot', 'erp_currency_id', 'mirror_key', 'Currency', NULL, NULL, NULL,
   'The currency mirror''s key (0191). Reconciled by the full sweep, like every mirror.', 'crm:0191'),
  ('exchange_rate_snapshot', 'erp_exchange_rate_id', 'mirror_key', 'ExchangeRate', NULL, NULL, NULL,
   'The exchange-rate mirror''s key (0191). Reconciled by the full sweep, like every mirror.', 'crm:0191'),
  ('exchange_rate_snapshot', 'from_currency_id', 'reference', 'Currency', 'currency_snapshot', 'erp_currency_id', NULL,
   'The currency a mirrored rate converts from (0191). An orphan is a rate whose currency the ERP stopped publishing; crm.fx_quote cannot use it.', 'crm:0191'),
  ('exchange_rate_snapshot', 'to_currency_id', 'reference', 'Currency', 'currency_snapshot', 'erp_currency_id', NULL,
   'The currency a mirrored rate converts into (0191).', 'crm:0191')
ON CONFLICT (source_table, source_column) DO NOTHING;

-- `erase`, 0058's reasoning: a cache of ERP master data with no source left once the tenant is gone.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('currency_snapshot',      'erase', NULL, NULL, NULL, NULL, 'crm:0191', now()),
       ('exchange_rate_snapshot', 'erase', NULL, NULL, NULL, NULL, 'crm:0191', now())
ON CONFLICT (table_name) DO NOTHING;
