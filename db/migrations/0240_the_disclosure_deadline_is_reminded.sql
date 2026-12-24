-- 0240_the_disclosure_deadline_is_reminded.sql
--
-- THE DISCLOSURE DEADLINE IS REMINDED (docs/ADR-0024). The yearly transfers-of-value disclosure
-- is due within six months of the year's end (EFPIA Disclosure Code, Section 2.02), and nothing
-- reminded compliance.
--
-- Two notification kinds, raised by the scheduler's nightly `expiry_sweep` pass from
-- `remindDisclosureDeadline` (packages/api/src/handlers/disclosure-deadline.ts):
--
--   * `disclosure_deadline_approaching` — within sixty days of 30 June, and the previous year's
--     disclosure is not finished (some country the year's transfers belong to has no current final
--     export, or some transfer cannot yet be placed). A warning.
--   * `disclosure_deadline_passed` — after 30 June, still not finished. Urgent.
--
-- Each to every compliance officer and administrator, once per person per year: the dedup key is
-- `disclosure_deadline:<year>:<stage>`, which `crm.notification`'s unique key on (tenant, recipient,
-- dedup_key) already makes idempotent. No table and no job: the reminder reads what exists.
--
-- Widening `crm.notification_kinds()` is 0181's shape: the function is the single declaration the
-- CHECK calls, rewritten here with the new kinds appended and nothing lost, whatever order other
-- migrations added theirs in.

DO $$
DECLARE
  added text[] := ARRAY['disclosure_deadline_approaching', 'disclosure_deadline_passed'];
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
