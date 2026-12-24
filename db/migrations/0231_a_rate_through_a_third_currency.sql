-- 0231_a_rate_through_a_third_currency.sql
--
-- A currency pair with no direct rate is converted through a third currency (docs/ADR-0023 §4,
-- closing ADR-0019's open item "no triangulation").
--
-- WHAT WAS MISSING. `crm.fx_quote` (0191) answered only from a rate between the two currencies
-- themselves, in either direction. A company reporting in AED with a request in EGP and rates
-- AED→USD and EGP→USD — the ordinary shape of a Gulf company's books, where everything is quoted
-- against the dollar — got no conversion at all: the request was "unconverted", left out of every
-- total and sent to marketing as an estimate nobody could compare with the threshold.
--
-- THE RULE.
--
--   * A direct rate, when there is one, wins exactly as before: triangulation is only asked when
--     0191's question has no answer.
--   * Otherwise the pair converts through ONE third currency, tried in order: the company's
--     functional currency (a new, optional marketing setting — the CRM mirrors no accounting book,
--     so the company names it), then USD, then EUR. The first that converts is used.
--   * BOTH LEGS MUST HAVE A RATE FOR THE SAME DATE. The date used is the latest such date on or
--     before the day asked. Two legs from different days would combine a rate nobody quoted on any
--     one day; a cross rate is only as dated as its staler leg, and requiring one date says it.
--   * Each leg is chosen on that date by 0191's own precedence (the ERP's over the company's, a
--     direct rate over an inverse, a manual ERP rate over a provider's and a peg last, spot first).
--   * The arithmetic is exact decimal arithmetic — `numeric`, never a float — and the cross rate is
--     rounded to the precision every rate is stored at, ten decimal places (`numeric(20,10)`). An
--     inverse leg is `1 / rate` at numeric precision before the product is rounded.
--   * A pair with no path stays unconverted, as before. There is no second hop.
--
-- THE BASIS IS RECORDED. `crm.fx_quote` gains `via` and `legs` (both legs: from, to, the rate as
-- used, whether it was inverted, where it came from and its date), and `source` reads
-- `triangulated`. A marketing request stamps the legs with its threshold (`threshold_rate_basis`),
-- frozen like the rest of the stamp, so a triangulated threshold is always distinguishable from a
-- quoted one.

-- ---------------------------------------------------------------------------------------------
-- 1. The company's functional currency, the first currency a pair is converted through.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.marketing_policy
  ADD COLUMN functional_currency char(3)
    CHECK (functional_currency IS NULL OR functional_currency ~ '^[A-Z]{3}$');

COMMENT ON COLUMN crm.marketing_policy.functional_currency IS
  'The company''s functional currency, the first a pair with no direct rate is converted through (0231, docs/ADR-0023). NULL: USD, then EUR.';

-- ---------------------------------------------------------------------------------------------
-- 2. Every rate for a pair, ranked.
-- ---------------------------------------------------------------------------------------------
/**
 * 0191's two sources for one pair, every rate dated on or before `p_on`, each with the ranks
 * `crm.fx_quote` orders by. `rate` converts `p_from` into `p_to` (an inverse is `1 / stored`).
 */
CREATE OR REPLACE FUNCTION crm.fx_pair_rates(p_from text, p_to text, p_on date)
RETURNS TABLE (rate numeric, source text, rate_on date, inverted boolean,
               source_rank integer, direction_rank integer, origin_rank integer, type_rank integer, tiebreak text)
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN fc.code = p_from THEN x.rate ELSE 1 / x.rate END,
         'erp'::text, x.rate_date,
         fc.code <> p_from,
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
         r.from_currency <> p_from,
         2,
         CASE WHEN r.from_currency = p_from THEN 0 ELSE 1 END,
         0, 0, ''
    FROM crm.marketing_fx_rate r
   WHERE p_from IS NOT NULL AND p_to IS NOT NULL AND p_from <> p_to
     AND r.valid_from <= p_on
     AND ((r.from_currency = p_from AND r.to_currency = p_to) OR (r.from_currency = p_to AND r.to_currency = p_from));
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. The quote, with a third currency when there is no direct rate.
-- ---------------------------------------------------------------------------------------------
-- The return type grows, which CREATE OR REPLACE cannot do. `crm.marketing_fx` is a SQL function
-- whose body is not tracked as a dependency, so dropping this one does not touch it; it is
-- re-created below all the same, so the version the database runs is the one this file states.
DROP FUNCTION IF EXISTS crm.fx_quote(text, text, date);

/**
 * The rate converting `p_from` into `p_to` on `p_on`: at most one row. `source` is `same`, `erp`,
 * `company` (0191) or `triangulated`; for `triangulated`, `via` names the third currency and `legs`
 * holds both legs as used. See the header for the order.
 */
CREATE FUNCTION crm.fx_quote(p_from text, p_to text, p_on date)
RETURNS TABLE (rate numeric, source text, rate_on date, via text, legs jsonb)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  third    text;
  on_date  date;
  leg_in   record;
  leg_out  record;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_on IS NULL THEN
    RETURN;
  END IF;
  IF p_from = p_to THEN
    RETURN QUERY SELECT 1::numeric, 'same'::text, p_on, NULL::text, NULL::jsonb;
    RETURN;
  END IF;

  RETURN QUERY
    SELECT r.rate, r.source, r.rate_on, NULL::text, NULL::jsonb
      FROM crm.fx_pair_rates(p_from, p_to, p_on) r
     ORDER BY r.rate_on DESC, r.source_rank, r.direction_rank, r.origin_rank, r.type_rank, r.tiebreak
     LIMIT 1;
  IF FOUND THEN
    RETURN;
  END IF;

  FOR third IN
    SELECT u.c
      FROM unnest(ARRAY[(SELECT p.functional_currency::text FROM crm.marketing_policy p LIMIT 1), 'USD', 'EUR'])
           WITH ORDINALITY AS u(c, ord)
     WHERE u.c IS NOT NULL AND u.c <> p_from AND u.c <> p_to
     GROUP BY u.c
     ORDER BY min(u.ord)
  LOOP
    SELECT max(a.rate_on) INTO on_date
      FROM crm.fx_pair_rates(p_from, third, p_on) a
      JOIN crm.fx_pair_rates(third, p_to, p_on) b ON b.rate_on = a.rate_on;
    CONTINUE WHEN on_date IS NULL;

    SELECT * INTO leg_in FROM crm.fx_pair_rates(p_from, third, on_date) r
     WHERE r.rate_on = on_date
     ORDER BY r.source_rank, r.direction_rank, r.origin_rank, r.type_rank, r.tiebreak LIMIT 1;
    SELECT * INTO leg_out FROM crm.fx_pair_rates(third, p_to, on_date) r
     WHERE r.rate_on = on_date
     ORDER BY r.source_rank, r.direction_rank, r.origin_rank, r.type_rank, r.tiebreak LIMIT 1;

    RETURN QUERY SELECT
      round(leg_in.rate * leg_out.rate, 10),
      'triangulated'::text,
      on_date,
      third,
      jsonb_build_array(
        jsonb_build_object('from', p_from, 'to', third, 'rate', leg_in.rate::text, 'inverse', leg_in.inverted,
                           'source', leg_in.source, 'rateOn', on_date),
        jsonb_build_object('from', third, 'to', p_to, 'rate', leg_out.rate::text, 'inverse', leg_out.inverted,
                           'source', leg_out.source, 'rateOn', on_date));
    RETURN;
  END LOOP;
END
$$;

/** 0145's signature, answered by `crm.fx_quote`: the rate only, NULL meaning unconverted. */
CREATE OR REPLACE FUNCTION crm.marketing_fx(p_from text, p_to text, p_on date)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT q.rate FROM crm.fx_quote(p_from, p_to, p_on) q;
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. A request's threshold stamp records a triangulated basis.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.marketing_request DROP CONSTRAINT IF EXISTS marketing_request_threshold_rate_source_check;
ALTER TABLE crm.marketing_request
  ADD COLUMN threshold_rate_basis jsonb,
  ADD CONSTRAINT marketing_request_threshold_rate_source_check
    CHECK (threshold_rate_source IS NULL OR threshold_rate_source IN ('same', 'erp', 'company', 'triangulated')),
  -- The legs are there exactly when the rate was built from them.
  ADD CONSTRAINT marketing_request_threshold_rate_basis_paired
    CHECK ((threshold_rate_source IS NOT DISTINCT FROM 'triangulated') = (threshold_rate_basis IS NOT NULL)),
  ADD CONSTRAINT marketing_request_threshold_rate_basis_shape
    CHECK (threshold_rate_basis IS NULL
           OR (jsonb_typeof(threshold_rate_basis) = 'array' AND jsonb_array_length(threshold_rate_basis) = 2));

COMMENT ON COLUMN crm.marketing_request.threshold_rate_basis IS
  'The two legs a triangulated threshold rate was built from (0231): from, to, the rate as used, inverse, source and date. NULL for a direct or same-currency rate.';

/** 0191's filing trigger, stamping the legs as well. Otherwise exactly 0191's text. */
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

  NEW.threshold_estimate := NULL;
  NEW.threshold_rate := NULL;
  NEW.threshold_rate_on := NULL;
  NEW.threshold_rate_source := NULL;
  NEW.threshold_rate_basis := NULL;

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
      SELECT * INTO quote FROM crm.fx_quote(NEW.currency, pol.reporting_currency, NEW.planned_on);
      IF FOUND THEN
        NEW.threshold_rate := quote.rate;
        NEW.threshold_rate_on := quote.rate_on;
        NEW.threshold_rate_source := quote.source;
        NEW.threshold_rate_basis := quote.legs;
        NEW.threshold_estimate := round(NEW.estimated_cost * quote.rate, 2);
      END IF;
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

CREATE OR REPLACE FUNCTION crm.marketing_request_threshold_frozen()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.threshold_estimate, NEW.threshold_rate, NEW.threshold_rate_on, NEW.threshold_rate_source, NEW.threshold_rate_basis)
     IS DISTINCT FROM
     ROW(OLD.threshold_estimate, OLD.threshold_rate, OLD.threshold_rate_on, OLD.threshold_rate_source, OLD.threshold_rate_basis) THEN
    RAISE EXCEPTION 'marketing-request-frozen: the rate the threshold was judged at is fixed when the request is filed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
