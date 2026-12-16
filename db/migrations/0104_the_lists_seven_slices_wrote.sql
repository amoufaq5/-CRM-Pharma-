-- 0104_the_lists_seven_slices_wrote.sql
--
-- The shared lists, after seven pieces of work landed migrations in parallel.
--
-- WHY THIS FILE EXISTS. Two functions are the single declaration of a list several parts of the
-- schema read: `crm.notification_kinds()` (what a notification, an endpoint rule and a push may
-- name) and `crm.scheduled_jobs()` (what a scheduled job may be). Each migration that grew one
-- used to REDEFINE IT IN FULL, copying the list as it stood when that work began. Migrations run
-- in filename order, so when two pieces of work written side by side both restate a list, the
-- higher-numbered file silently drops whatever the lower-numbered one added — no error, and the
-- dropped kind's notifications start failing the CHECK at the moment they are first raised.
--
-- Measured on a fresh database with every migration applied, the lists came out whole, by luck
-- of numbering rather than by design:
--
--   crm.notification_kinds()  restated in full by 0084 (sample custody, ADR-0005: three kinds)
--                             and grown by 0093 (the ERP standing, ADR-0008: one kind). 0093
--                             composes onto whatever the function already returns instead of
--                             restating it, so the higher-numbered file kept 0084's three.
--   crm.scheduled_jobs()      restated in full by 0084 only (two jobs); nothing after it grows it.
--
-- No other function is redefined by more than one of the seven: 0084 also restates
-- `crm.notification_subject_open` and 0083 `crm.commit_sample_count`, and no other migration from
-- the same period touches either. The data_disposition, four_eyes_rule and erp_reference_register
-- additions are INSERTs keyed by table or column and union by construction.
--
-- WHAT THIS DOES. It writes each list down once, as the union, so the final definition can be
-- read in one place — and it composes rather than restates, as 0093 does, so a migration written
-- in parallel and numbered below this one cannot be dropped by it either. Then it ASSERTS that
-- every name the seven pieces of work introduced is present, so a list that lost one stops the
-- migration here instead of at the first notification of that kind.
--
-- The TypeScript halves are fenced already: `endpoint-rules.contract.test.ts` asserts
-- `crm.notification_kinds()` is exactly `NOTIFICATION_KINDS`, `scheduler.contract.test.ts` the
-- same for the jobs, and `subject-coverage.contract.test.ts` that `notification_subject_open`
-- has a branch for every subject a producer names.

DO $$
DECLARE
  declared_kinds text[] := ARRAY[
    'disposal_obligation_raised',
    'disposal_obligation_overdue',
    'call_plan_submitted',
    'call_plan_approved',
    'call_plan_returned',
    'sample_transfer_awaiting_acceptance',
    'sample_transfer_recalled',
    'erp_write_failed',
    'expense_post_blocked',
    'config_change_awaiting_approval',
    'config_change_approval_overdue',
    'referential_orphans_found',
    -- 0082/0084 (ADR-0005): stock reaches a rep only as an ERP issue they confirm.
    'sample_issue_awaiting_receipt',
    'sample_issue_disputed',
    'sample_reconciliation_difference',
    -- 0093 (ADR-0008): the ERP changed what it will take from this tenant.
    'erp_tenant_standing_changed'];
  declared_jobs text[] := ARRAY[
    'relay_drain',
    'snapshot_incremental',
    'snapshot_full',
    'expiry_sweep',
    'notify_dispatch',
    'notify_prune',
    'expense_post',
    'tenant_deletion_watch',
    'notify_approvals',
    'referential_check',
    -- 0082 and 0084 (ADR-0005).
    'sample_issue_poll',
    'sample_reconcile'];
  merged text[];
  missing text[];
BEGIN
  -- The declared order first, then anything a lower-numbered migration added that this file
  -- does not name, in the order it had: never dropped, never reordered ahead of the declaration.
  SELECT array_agg(k ORDER BY ord) INTO merged
    FROM (SELECT k, min(ord) AS ord
            FROM unnest(declared_kinds || crm.notification_kinds()) WITH ORDINALITY AS u(k, ord)
           GROUP BY k) d;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION crm.notification_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT %L::text[] $f$',
    merged);

  SELECT array_agg(k ORDER BY ord) INTO merged
    FROM (SELECT k, min(ord) AS ord
            FROM unnest(declared_jobs || crm.scheduled_jobs()) WITH ORDINALITY AS u(k, ord)
           GROUP BY k) d;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION crm.scheduled_jobs() RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT %L::text[] $f$',
    merged);

  SELECT array_agg(k) INTO missing FROM unnest(declared_kinds) k WHERE k <> ALL (crm.notification_kinds());
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'crm.notification_kinds() lost %', missing;
  END IF;
  SELECT array_agg(k) INTO missing FROM unnest(declared_jobs) k WHERE k <> ALL (crm.scheduled_jobs());
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'crm.scheduled_jobs() lost %', missing;
  END IF;
END
$$;
