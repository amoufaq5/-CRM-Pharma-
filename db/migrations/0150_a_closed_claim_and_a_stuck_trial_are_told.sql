-- 0150_a_closed_claim_and_a_stuck_trial_are_told.sql
--
-- Two notification kinds two ADRs left without a reader (docs/ADR-0016).
--
--   expense_withdrawn     ADR-0004's open end: a manager closing a claim the ERP refused told
--                         nobody, so a rep who was not looking at the claim never learnt that
--                         money they expected will not be paid. To the claimant, once per claim.
--   billing_trial_stuck   ADR-0010's open end: a company whose CRM-line step can never succeed
--                         (no price in the catalog, a refused key) keeps FULL access while the
--                         step retries for ever, and the only trace was a log line. To the
--                         administrators, once per error text per threshold the attempts cross.
--
-- Composed onto the shared list (0104's pattern: never restate, never drop), so another slice
-- adding its own kind in the same release cannot drop these or be dropped by them.

DO $$
DECLARE
  merged text[];
BEGIN
  SELECT array_agg(k ORDER BY ord) INTO merged
    FROM (SELECT k, min(ord) AS ord
            FROM unnest(crm.notification_kinds() || ARRAY['expense_withdrawn', 'billing_trial_stuck'])
                 WITH ORDINALITY AS u(k, ord)
           GROUP BY k) d;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION crm.notification_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT %L::text[] $f$',
    merged);

  IF 'expense_withdrawn' <> ALL (crm.notification_kinds()) OR 'billing_trial_stuck' <> ALL (crm.notification_kinds()) THEN
    RAISE EXCEPTION 'crm.notification_kinds() lost a kind 0150 added';
  END IF;
END
$$;
