-- 0260_places_and_currencies_follow_ups.sql
--
-- The follow-ups ADR-0022 and ADR-0023 left open (docs/ADR-0026).
--
-- 1. SPECIALTIES FROM A FILE. ADR-0022 let a keeper of the doctor register file one doctor at a
--    time, from the doctor's page. A company moving onto the CRM has hundreds. An import takes a
--    CSV of `erp_contact_id,specialty_code`, answers a dry run line by line, and on apply files the
--    lines it can and names every line it refused. Each filing is the same attributed write a
--    single one is (0061, through `crm.contact_specialty`'s recorder), so every one lands in
--    `crm.config_change` with who and why; `crm.contact_specialty_import` records the import itself
--    — who, why, the file's digest and the counts — so a filing that came from a file can be told
--    from one made by hand and traced to the file.
--
-- 2. A LINK MOVED TO THE PHARMACY ALREADY IN THE REGISTER SAYS SO. ADR-0022's device re-points a
--    queued doctor → pharmacy link at the existing pharmacy when the pharmacy it was queued with is
--    refused as a duplicate. Once accepted, nothing said it had been moved. The link now carries
--    what it was queued with (`redirected_from_id`, `redirected_from_name`) and the server's reason
--    for refusing that pharmacy (`redirected_reason`), fixed with the rest of the link; the doctor's
--    page shows it, and the rep is told once (`place_link_redirected`).
--
-- 3. A SECOND HOP. 0231 converted a pair with no direct rate through ONE third currency. A pair
--    that needs two — KWD → EUR → USD → SAR, where the company has KWD↔EUR, EUR↔USD and USD↔SAR
--    and nothing else — stayed unconverted. `crm.fx_quote` now tries two intermediate currencies,
--    drawn from the same three (the functional currency, USD, EUR), when no single one converts,
--    under 0231's rules: all three legs on ONE date, the latest on or before the day asked, each leg
--    by 0191's precedence, exact numeric arithmetic, rounded once to ten places. `via` names the
--    intermediate currencies in order, comma-separated (`EUR,USD`), and `legs` holds all three.
--    A request's threshold stamp may now carry three legs.

-- ---------------------------------------------------------------------------------------------
-- 1. A specialty import.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE crm.contact_specialty_import (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  imported_by  uuid NOT NULL,
  imported_at  timestamptz NOT NULL DEFAULT now(),
  reason       text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 1000),
  -- The file, by its digest: the same bytes imported twice are recognisable.
  sha256       text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  row_count    integer NOT NULL CHECK (row_count >= 0),
  filed        integer NOT NULL CHECK (filed >= 0),
  changed      integer NOT NULL CHECK (changed >= 0),
  unchanged    integer NOT NULL CHECK (unchanged >= 0),
  refused      integer NOT NULL CHECK (refused >= 0),
  CONSTRAINT contact_specialty_import_counts CHECK (filed + changed + unchanged + refused = row_count),
  CONSTRAINT contact_specialty_import_imported_by_fkey
    FOREIGN KEY (tenant_id, imported_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT contact_specialty_import_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_contact_specialty_import_at ON crm.contact_specialty_import (tenant_id, imported_at DESC);
SELECT crm.apply_tenant_isolation('crm.contact_specialty_import');

/** An import is a record of what happened: written once, never edited, never deleted by the API. */
CREATE OR REPLACE FUNCTION crm.contact_specialty_import_frozen()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'contact-specialty-import-fixed: an import is recorded once and not edited'
    USING ERRCODE = 'check_violation';
END
$$;

-- DELETE is not guarded, for 0061's reason: a tenant erasure removes these rows with a plain
-- statement (`crm.data_disposition` says `erase`).
CREATE TRIGGER contact_specialty_import_frozen
  BEFORE UPDATE ON crm.contact_specialty_import
  FOR EACH ROW EXECUTE FUNCTION crm.contact_specialty_import_frozen();

COMMENT ON TABLE crm.contact_specialty_import IS
  'A CSV import of doctor specialties (0260, docs/ADR-0026): who, why, the file''s digest and what it did. Each filing it made is in crm.config_change under the same author and reason.';

-- ---------------------------------------------------------------------------------------------
-- 2. A link re-pointed from a refused duplicate keeps what it was queued with.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE crm.prescriber_pharmacy_link
  ADD COLUMN redirected_from_id uuid,
  ADD COLUMN redirected_from_name text
    CHECK (redirected_from_name IS NULL OR length(btrim(redirected_from_name)) BETWEEN 1 AND 200),
  ADD COLUMN redirected_reason text
    CHECK (redirected_reason IS NULL OR length(btrim(redirected_reason)) BETWEEN 1 AND 1000),
  -- All three, or none: a redirect names what it came from and why.
  ADD CONSTRAINT prescriber_pharmacy_link_redirect_whole
    CHECK ((redirected_from_id IS NULL) = (redirected_from_name IS NULL)
           AND (redirected_from_id IS NULL) = (redirected_reason IS NULL)),
  ADD CONSTRAINT prescriber_pharmacy_link_redirect_elsewhere
    CHECK (redirected_from_id IS NULL OR redirected_from_id <> pharmacy_id);

COMMENT ON COLUMN crm.prescriber_pharmacy_link.redirected_from_id IS
  'The device-minted id of the pharmacy this link was queued with, when the server refused that pharmacy as a duplicate and the device re-pointed the link here (0260, docs/ADR-0026). Never a pharmacy in the register.';
COMMENT ON COLUMN crm.prescriber_pharmacy_link.redirected_from_name IS
  'The name the rep gave the refused pharmacy (0260).';
COMMENT ON COLUMN crm.prescriber_pharmacy_link.redirected_reason IS
  'The server''s sentence refusing the queued pharmacy, as the device received it (0260).';

/** 0137's guard, with 0260's redirect: part of the link's fixed identity, and never a real pharmacy. */
CREATE OR REPLACE FUNCTION crm.prescriber_pharmacy_link_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ph_status text;
  ph_creator uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'pharmacy-link-not-deletable: a link is ended with a date, never deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT crm.rep_can_see_account(NEW.created_by, NEW.erp_account_id::text, NEW.valid_from) THEN
      RAISE EXCEPTION 'pharmacy-link-outside-territory: % did not cover account % on %',
        NEW.created_by, NEW.erp_account_id, NEW.valid_from
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT status, created_by INTO ph_status, ph_creator FROM crm.pharmacy
     WHERE tenant_id = NEW.tenant_id AND id = NEW.pharmacy_id;
    IF ph_status IS NULL OR NOT (ph_status = 'active' OR (ph_status = 'pending' AND ph_creator = NEW.created_by)) THEN
      RAISE EXCEPTION 'pharmacy-link-pharmacy: a doctor is linked to a pharmacy in use (this one is %)', COALESCE(ph_status, 'unknown')
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.valid_to IS NOT NULL THEN
      RAISE EXCEPTION 'pharmacy-link-born-open: a link starts open and is ended afterwards' USING ERRCODE = 'check_violation';
    END IF;
    -- A redirect says the pharmacy it was queued with was refused, so that id is not in the
    -- register. If it is, the claim is false and the link is refused rather than mislabelled.
    IF NEW.redirected_from_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM crm.pharmacy p WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.redirected_from_id) THEN
      RAISE EXCEPTION 'pharmacy-link-redirect-real: % is a pharmacy in the register, so this link was not moved away from it', NEW.redirected_from_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.erp_account_id, NEW.erp_contact_id, NEW.pharmacy_id, NEW.share_pct, NEW.note,
      NEW.valid_from, NEW.created_by, NEW.created_at,
      NEW.redirected_from_id, NEW.redirected_from_name, NEW.redirected_reason)
     IS DISTINCT FROM
     (OLD.id, OLD.erp_account_id, OLD.erp_contact_id, OLD.pharmacy_id, OLD.share_pct, OLD.note,
      OLD.valid_from, OLD.created_by, OLD.created_at,
      OLD.redirected_from_id, OLD.redirected_from_name, OLD.redirected_reason) THEN
    RAISE EXCEPTION 'pharmacy-link-fixed: a link is ended and recorded again, not edited'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.valid_to IS NOT NULL THEN
    RAISE EXCEPTION 'pharmacy-link-ended: this link ended on % already', OLD.valid_to
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.valid_to IS NOT NULL AND NOT crm.rep_can_see_account(NEW.ended_by, NEW.erp_account_id::text, CURRENT_DATE) THEN
    RAISE EXCEPTION 'pharmacy-link-outside-territory: % does not cover account % today', NEW.ended_by, NEW.erp_account_id
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- The notice to the rep whose link was moved. Widening `crm.notification_kinds()` is 0181's shape.
DO $$
DECLARE
  added text[] := ARRAY['place_link_redirected'];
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

-- ---------------------------------------------------------------------------------------------
-- 3. A rate through two intermediate currencies.
-- ---------------------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS crm.fx_quote(text, text, date);

/**
 * The rate converting `p_from` into `p_to` on `p_on`: at most one row. `source` is `same`, `erp`,
 * `company` (0191) or `triangulated`. For `triangulated`, `via` names the intermediate currencies in
 * order, comma-separated, and `legs` holds every leg as used: two legs through one currency (0231),
 * three through two (0260). A direct rate wins; one intermediate is tried before two.
 */
CREATE FUNCTION crm.fx_quote(p_from text, p_to text, p_on date)
RETURNS TABLE (rate numeric, source text, rate_on date, via text, legs jsonb)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  candidates text[];
  third    text;
  fourth   text;
  on_date  date;
  leg_a    record;
  leg_b    record;
  leg_c    record;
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

  -- The intermediate currencies, in 0231's order, each once, neither end of the pair.
  SELECT COALESCE(array_agg(c ORDER BY ord), ARRAY[]::text[]) INTO candidates
    FROM (SELECT u.c, min(u.ord) AS ord
            FROM unnest(ARRAY[(SELECT p.functional_currency::text FROM crm.marketing_policy p LIMIT 1), 'USD', 'EUR'])
                 WITH ORDINALITY AS u(c, ord)
           WHERE u.c IS NOT NULL AND u.c <> p_from AND u.c <> p_to
           GROUP BY u.c) d;

  -- One intermediate (0231).
  FOREACH third IN ARRAY candidates LOOP
    SELECT max(a.rate_on) INTO on_date
      FROM crm.fx_pair_rates(p_from, third, p_on) a
      JOIN crm.fx_pair_rates(third, p_to, p_on) b ON b.rate_on = a.rate_on;
    CONTINUE WHEN on_date IS NULL;

    SELECT * INTO leg_a FROM crm.fx_pair_rates(p_from, third, on_date) r
     WHERE r.rate_on = on_date
     ORDER BY r.source_rank, r.direction_rank, r.origin_rank, r.type_rank, r.tiebreak LIMIT 1;
    SELECT * INTO leg_b FROM crm.fx_pair_rates(third, p_to, on_date) r
     WHERE r.rate_on = on_date
     ORDER BY r.source_rank, r.direction_rank, r.origin_rank, r.type_rank, r.tiebreak LIMIT 1;

    RETURN QUERY SELECT
      round(leg_a.rate * leg_b.rate, 10),
      'triangulated'::text,
      on_date,
      third,
      jsonb_build_array(
        jsonb_build_object('from', p_from, 'to', third, 'rate', leg_a.rate::text, 'inverse', leg_a.inverted,
                           'source', leg_a.source, 'rateOn', on_date),
        jsonb_build_object('from', third, 'to', p_to, 'rate', leg_b.rate::text, 'inverse', leg_b.inverted,
                           'source', leg_b.source, 'rateOn', on_date));
    RETURN;
  END LOOP;

  -- Two intermediates (0260): every ordered pair of distinct candidates, in their order. All three
  -- legs on one date, for 0231's reason: a cross rate is only as dated as its stalest leg.
  FOREACH third IN ARRAY candidates LOOP
    FOREACH fourth IN ARRAY candidates LOOP
      CONTINUE WHEN fourth = third;
      SELECT max(a.rate_on) INTO on_date
        FROM crm.fx_pair_rates(p_from, third, p_on) a
        JOIN crm.fx_pair_rates(third, fourth, p_on) b ON b.rate_on = a.rate_on
        JOIN crm.fx_pair_rates(fourth, p_to, p_on) c ON c.rate_on = a.rate_on;
      CONTINUE WHEN on_date IS NULL;

      SELECT * INTO leg_a FROM crm.fx_pair_rates(p_from, third, on_date) r
       WHERE r.rate_on = on_date
       ORDER BY r.source_rank, r.direction_rank, r.origin_rank, r.type_rank, r.tiebreak LIMIT 1;
      SELECT * INTO leg_b FROM crm.fx_pair_rates(third, fourth, on_date) r
       WHERE r.rate_on = on_date
       ORDER BY r.source_rank, r.direction_rank, r.origin_rank, r.type_rank, r.tiebreak LIMIT 1;
      SELECT * INTO leg_c FROM crm.fx_pair_rates(fourth, p_to, on_date) r
       WHERE r.rate_on = on_date
       ORDER BY r.source_rank, r.direction_rank, r.origin_rank, r.type_rank, r.tiebreak LIMIT 1;

      RETURN QUERY SELECT
        round(leg_a.rate * leg_b.rate * leg_c.rate, 10),
        'triangulated'::text,
        on_date,
        third || ',' || fourth,
        jsonb_build_array(
          jsonb_build_object('from', p_from, 'to', third, 'rate', leg_a.rate::text, 'inverse', leg_a.inverted,
                             'source', leg_a.source, 'rateOn', on_date),
          jsonb_build_object('from', third, 'to', fourth, 'rate', leg_b.rate::text, 'inverse', leg_b.inverted,
                             'source', leg_b.source, 'rateOn', on_date),
          jsonb_build_object('from', fourth, 'to', p_to, 'rate', leg_c.rate::text, 'inverse', leg_c.inverted,
                             'source', leg_c.source, 'rateOn', on_date));
      RETURN;
    END LOOP;
  END LOOP;
END
$$;

/** 0145's signature, answered by `crm.fx_quote`: the rate only, NULL meaning unconverted. */
CREATE OR REPLACE FUNCTION crm.marketing_fx(p_from text, p_to text, p_on date)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT q.rate FROM crm.fx_quote(p_from, p_to, p_on) q;
$$;

-- A threshold stamp built through two intermediates carries three legs.
ALTER TABLE crm.marketing_request DROP CONSTRAINT IF EXISTS marketing_request_threshold_rate_basis_shape;
ALTER TABLE crm.marketing_request
  ADD CONSTRAINT marketing_request_threshold_rate_basis_shape
    CHECK (threshold_rate_basis IS NULL
           OR (jsonb_typeof(threshold_rate_basis) = 'array' AND jsonb_array_length(threshold_rate_basis) BETWEEN 2 AND 3));

COMMENT ON COLUMN crm.marketing_request.threshold_rate_basis IS
  'The legs a triangulated threshold rate was built from (0231, 0260): two through one intermediate currency, three through two; each with from, to, the rate as used, inverse, source and date. NULL for a direct or same-currency rate.';

-- ---------------------------------------------------------------------------------------------
-- 4. Registers.
-- ---------------------------------------------------------------------------------------------
-- `erase`: who imported which file is the company's own administration of its doctor register;
-- the filings it made are in `crm.config_change`, which has its own disposition.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('contact_specialty_import', 'erase', NULL, NULL, NULL, NULL, 'crm:0260', now())
ON CONFLICT (table_name) DO NOTHING;
